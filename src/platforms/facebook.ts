import { openAsBlob } from "node:fs";
import { config } from "../config.ts";
import { AuthError, FatalError, requestJson } from "../http.ts";
import { Gone, hostPhotos, pollUntil, releasePhotos, unconfirmedPost, type PhotoPublishContext, type Publisher } from "./base.ts";
import { graph, graphInsights, metaAuthorizeUrl, metaPages } from "./meta.ts";

// Docs: https://developers.facebook.com/docs/video-api/guides/reels-publishing
// Facebook only allows API publishing to Pages; personal profiles are not reachable.

/** how long a just-finished reel may be reported as nonexistent before we believe it */
const NOT_FOUND_GRACE_MS = 5 * 60_000;

const INSIGHT_METRICS = [
  "total_video_views", "total_video_plays", "total_video_avg_time_watched", "total_video_impressions_unique",
  "total_video_reactions_by_type_total", "total_video_stories_by_action_type",
].join(",");
// Graph API v24+ rejects legacy video metrics on Reels with (#100) "The value must be a valid insights metric".
const REELS_INSIGHT_METRICS = [
  "fb_reels_total_plays", "blue_reels_play_count", "post_video_avg_time_watched", "post_video_view_time",
  "post_video_likes_by_reaction_type", "post_video_social_actions",
].join(",");
const REELS_CORE_METRICS = "fb_reels_total_plays,blue_reels_play_count,post_video_avg_time_watched";
// Reels only, so asked for separately: a metric Graph won't give (or has retired) must not cost the views above.
const RETENTION_METRICS = "post_video_retention_graph,post_video_avg_time_watched";

const isInvalidInsightMetric = (err: unknown) =>
  err instanceof FatalError && err.graph?.code === 100 && /valid insights metric|invalid metric/i.test(err.graph.message ?? "");

export const facebook: Publisher = {
  platform: "facebook",
  label: "Facebook Page Reels",
  minDurationSec: 3,
  maxDurationSec: () => 90,

  validate() {
    return null;
  },

  authorizeUrl(state) {
    return metaAuthorizeUrl("facebook", state, ["pages_show_list", "pages_read_engagement", "pages_manage_posts", "business_management", "read_insights"]);
  },

  async exchangeCode(code) {
    const pages = await metaPages("facebook", code, "id,name,access_token,tasks");
    const usable = pages.filter((p) => !p.tasks || p.tasks.includes("CREATE_CONTENT"));
    if (!usable.length) throw new FatalError("no Facebook Pages you can post to were shared with the app (personal profiles can't be posted to via the API)");
    return usable.map((p) => ({
      platform: "facebook" as const,
      externalId: p.id,
      name: p.name,
      accessToken: p.access_token,
      refreshToken: null,
      expiresAt: null,
      refreshExpiresAt: null,
      meta: {},
    }));
  },

  async refresh() {
    return null;
  },

  async publish(ctx) {
    const { account, post, videoPath, videoSize, progress } = ctx;
    const token = account.accessToken;
    const pageId = account.externalId;

    if (!progress.videoId) {
      const s = await requestJson(`${graph()}/${pageId}/video_reels`, {
        form: { upload_phase: "start", access_token: token },
      });
      Object.assign(progress, { videoId: s.video_id, uploadUrl: s.upload_url });
      ctx.save(progress);
    }

    if (!progress.uploaded) {
      await requestJson(progress.uploadUrl ?? `https://rupload.facebook.com/video-upload/${config.graphVersion}/${progress.videoId}`, {
        headers: { authorization: `OAuth ${token}`, offset: "0", file_size: String(videoSize) },
        body: await openAsBlob(videoPath),
      });
      progress.uploaded = true;
      ctx.save(progress);
    }

    const status = async () =>
      requestJson(`${graph()}/${progress.videoId}?fields=status,permalink_url&access_token=${token}`);

    if (!progress.finished) {
      // If an earlier attempt sent "finish" and crashed, publishing will already have started.
      const before = progress.finishRequested ? await status() : null;
      const phase = before?.status?.publishing_phase?.status;
      if (!phase || phase === "not_started") {
        progress.finishRequested = true;
        ctx.save(progress);
        await requestJson(`${graph()}/${pageId}/video_reels`, {
          form: {
            upload_phase: "finish",
            video_id: progress.videoId,
            video_state: "PUBLISHED",
            description: post.caption,
            access_token: token,
          },
        });
      }
      progress.finished = true;
      ctx.save(progress);
    }

    const v = await pollUntil("Facebook processing", async () => {
      let r;
      try {
        r = await status();
      } catch (err) {
        // For a short while after "finish", Graph can report the new reel as nonexistent (code 100,
        // subcode 33) even though it is publishing. Keep polling; give up only if it stays missing.
        if (!(err instanceof FatalError && err.graph?.code === 100 && err.graph.error_subcode === 33)) throw err;
        progress.notFoundSince ??= Date.now();
        ctx.save(progress);
        if (Date.now() - progress.notFoundSince > NOT_FOUND_GRACE_MS) throw err;
        return undefined;
      }
      const st = r.status ?? {};
      for (const phase of ["uploading_phase", "processing_phase", "publishing_phase"]) {
        if (st[phase]?.status === "error") {
          throw new FatalError(`Facebook ${phase.replace("_", " ")} failed: ${JSON.stringify(st[phase].errors ?? st[phase])}`);
        }
      }
      if (st.video_status === "error") throw new FatalError("Facebook could not process the video");
      return st.publishing_phase?.status === "complete" ? r : undefined;
    }, { intervalMs: 10_000 });

    const link: string = v.permalink_url ?? `/reel/${progress.videoId}`;
    return { url: link.startsWith("http") ? link : `https://www.facebook.com${link}` };
  },

  photoProfile: "facebook",
  publishPhotos,

  analyticsScopes: ["read_insights"],

  async metrics(ctx) {
    const videoId = ctx.progress.videoId;
    if (!videoId) throw new Gone("no Facebook video id recorded for this job");
    let data: { name: string; value: unknown }[];
    try {
      data = await graphInsights(`${graph()}/${videoId}/video_insights?metric=${INSIGHT_METRICS}`, ctx.account.accessToken, "Facebook");
    } catch (err) {
      if (!isInvalidInsightMetric(err)) throw err;
      try {
        data = await graphInsights(`${graph()}/${videoId}/video_insights?metric=${REELS_INSIGHT_METRICS}`, ctx.account.accessToken, "Facebook");
      } catch (err2) {
        if (!isInvalidInsightMetric(err2)) throw err2;
        data = await graphInsights(`${graph()}/${videoId}/video_insights?metric=${REELS_CORE_METRICS}`, ctx.account.accessToken, "Facebook");
      }
    }
    const raw: Record<string, number> = {};
    for (const d of data) {
      if (typeof d.value === "number") raw[d.name] = d.value;
      else if (d.name === "total_video_reactions_by_type_total" || d.name === "post_video_likes_by_reaction_type") raw.reactions = sum(d.value);
      else if (d.name === "total_video_stories_by_action_type" || d.name === "post_video_social_actions") {
        const by = (d.value ?? {}) as Record<string, number>;
        if (typeof by.share === "number") raw.shares = by.share;
        if (typeof by.comment === "number") raw.comments = by.comment;
      }
    }
    let retention: number[] | null = null;
    try {
      for (const d of await graphInsights(`${graph()}/${videoId}/video_insights?metric=${RETENTION_METRICS}`, ctx.account.accessToken, "Facebook")) {
        if (d.name === "post_video_retention_graph") retention = retentionCurve(d.value);
        else if (typeof d.value === "number") raw[d.name] = d.value;
      }
    } catch {
      // The curve is extra: the reading above stands without it.
    }
    const views = raw.total_video_views ?? raw.total_video_plays ?? raw.fb_reels_total_plays ?? raw.blue_reels_play_count ?? null;
    return { views, viewsKind: "views", raw, retention };
  },
};

/**
 * Graph's retention graph (40 equal intervals; Meta doesn't document the value's shape) as fractions of the start:
 * an array, or an object keyed by interval index; a 0–100 scale is brought to 0–1.
 */
export function retentionCurve(value: unknown): number[] | null {
  const entries = Array.isArray(value) ? value.map((v, i) => [i, v] as const)
    : value && typeof value === "object" ? Object.entries(value as Record<string, unknown>).map(([k, v]) => [Number(k), v] as const)
    : [];
  const points = entries.filter(([k, v]) => Number.isFinite(k) && typeof v === "number" && Number.isFinite(v)).sort((a, b) => a[0] - b[0]).map(([, v]) => v as number);
  if (!points.length) return null;
  const scale = Math.max(...points) > 2 ? 100 : 1;
  return points.map((v) => v / scale);
}

const sum = (v: unknown) => Object.values((v ?? {}) as Record<string, unknown>).reduce<number>((a, n) => a + (typeof n === "number" ? n : 0), 0);

/**
 * A Page photo post (docs: graph-api/reference/page/photos): one published photo, or 2–10 unpublished photos attached
 * to one feed post. Each photo id is saved as Facebook answers; the step that makes the post visible is flagged
 * before it's sent, and after a lost answer the post is looked up, never sent again.
 */
async function publishPhotos(ctx: PhotoPublishContext): Promise<{ url: string; note?: string }> {
  const { account, post, progress } = ctx;
  const token = account.accessToken;
  const pageId = account.externalId;
  try {
    if (!progress.postId) {
      if (progress.feedRequested) {
        progress.postId = await findRecentPagePost(pageId, token, post.caption, progress.feedRequestedAt);
        if (!progress.postId) unconfirmedPost("Facebook", "the Page", progress.feedRequestedAt);
      } else {
        const urls = await hostPhotos(ctx);
        progress.photoIds ??= [];
        if (urls.length > 1) {
          for (let i = progress.photoIds.length; i < urls.length; i++) {
            const p = await requestJson(`${graph()}/${pageId}/photos`, { form: { url: urls[i], published: "false", access_token: token } });
            progress.photoIds.push(p.id);
            ctx.save(progress);
          }
        }
        progress.feedRequested = true;
        progress.feedRequestedAt = Date.now();
        ctx.save(progress);
        if (urls.length === 1) {
          const p = await requestJson(`${graph()}/${pageId}/photos`, { form: { url: urls[0], message: post.caption, published: "true", access_token: token } });
          progress.postId = p.post_id ?? p.id;
        } else {
          const f = await requestJson(`${graph()}/${pageId}/feed`, {
            form: { message: post.caption, attached_media: JSON.stringify(progress.photoIds.map((id: string) => ({ media_fbid: id }))), access_token: token },
          });
          progress.postId = f.id;
        }
      }
      ctx.save(progress);
    }
  } catch (err) {
    // A refused post is over; a retryable failure or a token refresh keeps the images for the next try.
    if (err instanceof FatalError && !(err instanceof AuthError)) await releasePhotos(ctx);
    throw err;
  }
  await releasePhotos(ctx);
  return { url: `https://www.facebook.com/${progress.postId}` };
}

/** The Page's newest post with this message, made after `since` (less two minutes for clock skew). */
async function findRecentPagePost(pageId: string, token: string, message: string, since = 0): Promise<string | undefined> {
  const q = new URLSearchParams({ fields: "id,message,created_time", limit: "10", access_token: token });
  const r = await requestJson(`${graph()}/${pageId}/feed?${q}`);
  // Graph writes "+0000"; Date.parse wants "+00:00".
  const at = (t: string) => Date.parse(String(t).replace(/([+-]\d\d)(\d\d)$/, "$1:$2"));
  return (r.data ?? []).find((p: any) => (p.message ?? "") === message && at(p.created_time) >= since - 120_000)?.id;
}
