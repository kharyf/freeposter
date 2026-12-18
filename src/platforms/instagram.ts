import { openAsBlob } from "node:fs";
import { config } from "../config.ts";
import { AuthError, FatalError, requestJson } from "../http.ts";
import { Gone, coverMs, hostPhotos, pollUntil, releasePhotos, utf16Length, type PhotoPublishContext, type Publisher } from "./base.ts";
import { graph, graphInsights, metaAuthorizeUrl, metaPages } from "./meta.ts";

// Docs: https://developers.facebook.com/docs/instagram-platform/content-publishing/resumable-uploads
// Requires an Instagram Business/Creator account linked to a Facebook Page.

const INSIGHT_METRICS = "reach,views,likes,comments,shares,saved,total_interactions,ig_reels_avg_watch_time";

export const instagram: Publisher = {
  platform: "instagram",
  label: "Instagram Reels",
  minDurationSec: 3,
  maxDurationSec: () => 900,

  validate(post) {
    if (utf16Length(post.caption) > 2200) return "Instagram captions are limited to 2200 characters";
    if ((post.caption.match(/#[\p{L}\p{N}_]+/gu) ?? []).length > 30) return "Instagram allows at most 30 hashtags";
    if ((post.caption.match(/@[\w.]+/g) ?? []).length > 20) return "Instagram allows at most 20 @mentions";
    return null;
  },

  authorizeUrl(state) {
    return metaAuthorizeUrl("instagram", state, [
      "instagram_basic",
      "instagram_content_publish",
      "pages_show_list",
      "pages_read_engagement",
      "business_management",
      "instagram_manage_insights",
    ]);
  },

  async exchangeCode(code) {
    const pages = await metaPages("instagram", code, "id,name,access_token,instagram_business_account{id,username}");
    const linked = pages.filter((p) => p.instagram_business_account);
    if (!linked.length) {
      throw new FatalError(
        "none of the granted Facebook Pages has a linked Instagram Business/Creator account. Make the Instagram account Professional (Creator or Business), link it to a Page (Facebook Page → Settings → Linked accounts → Instagram), then reconnect and tick that Page when Facebook asks which Pages to allow.",
      );
    }
    return linked.map((p) => ({
      platform: "instagram" as const,
      externalId: p.instagram_business_account.id,
      name: `@${p.instagram_business_account.username}`,
      accessToken: p.access_token,
      refreshToken: null,
      expiresAt: null,
      refreshExpiresAt: null,
      meta: { username: p.instagram_business_account.username, pageId: p.id },
    }));
  },

  async refresh() {
    return null;
  },

  async publish(ctx) {
    const { account, post, videoPath, videoSize, progress } = ctx;
    const token = account.accessToken;
    const userId = account.externalId;
    const auth = { authorization: `OAuth ${token}` };
    const containerStatus = () =>
      requestJson(`${graph()}/${progress.containerId}?fields=status_code,status,video_status`, { headers: auth });

    // On a retry, check the container before sending bytes: it may have expired, failed, or
    // already received the whole file (an upload whose response was lost). Uploading to a
    // container in any of those states fails with "not in the status to upload a video".
    // An upload rupload rejected (400 ProcessingFailedError) leaves the upload phase in error with
    // nothing stored, whatever status_code says (IN_PROGRESS, even FINISHED): start over, as when expired.
    let status: any;
    if (progress.containerId && !progress.uploaded) {
      status = await containerStatus();
      if (status.status_code === "EXPIRED" || status.video_status?.uploading_phase?.status === "error") {
        for (const k of Object.keys(progress)) delete progress[k];
        ctx.save(progress);
        status = undefined;
      } else if (status.status_code === "ERROR") {
        ctx.save({}); // the next attempt starts over with a fresh container
        throw new FatalError(`Instagram rejected the upload container: ${status.status ?? "unknown reason"}; retry to upload again`);
      } else {
        const phase = status.video_status?.uploading_phase;
        const done =
          status.status_code === "FINISHED" ||
          status.status_code === "PUBLISHED" ||
          phase?.status === "complete" ||
          Number(phase?.bytes_transferred ?? 0) >= videoSize;
        if (done) {
          progress.uploaded = true;
          ctx.save(progress);
        }
      }
    }

    if (!progress.containerId) {
      const cover = coverMs(post, ctx.durationSec);
      const c = await requestJson(`${graph()}/${userId}/media`, {
        headers: auth,
        form: {
          media_type: "REELS", upload_type: "resumable", caption: post.caption, share_to_feed: "true",
          ...(cover === null ? {} : { thumb_offset: String(cover) }),
        },
      });
      Object.assign(progress, { containerId: c.id, uploadUri: c.uri });
      ctx.save(progress);
    }

    if (!progress.uploaded) {
      // On a retry, continue from the bytes Instagram already holds.
      const offset = progress.uploadStarted
        ? Number(status?.video_status?.uploading_phase?.bytes_transferred ?? 0)
        : 0;
      progress.uploadStarted = true;
      ctx.save(progress);
      const file = await openAsBlob(videoPath);
      await requestJson(progress.uploadUri ?? `https://rupload.facebook.com/ig-api-upload/${config.graphVersion}/${progress.containerId}`, {
        headers: { ...auth, offset: String(offset), file_size: String(videoSize) },
        body: file.slice(offset),
      });
      progress.uploaded = true;
      ctx.save(progress);
    }

    if (!progress.mediaId) {
      await pollUntil("Instagram processing", async () => {
        const s = await containerStatus();
        if (s.status_code === "ERROR") throw new FatalError(`Instagram could not process the video: ${s.status}`);
        if (s.status_code === "EXPIRED") {
          ctx.save({}); // containers live 24h; the next attempt starts over
          throw new FatalError("Instagram upload container expired before publishing; retry to upload again");
        }
        const processed = s.video_status?.processing_phase?.status;
        return s.status_code === "FINISHED" || (s.status_code === "PUBLISHED" && processed === "complete") ? true : undefined;
      });

      if (progress.publishRequested) {
        // An earlier attempt may have published, then crashed before saving the media id.
        progress.mediaId = await findRecentMedia(userId, token, post.caption, progress.publishRequestedAt);
      }
      if (!progress.mediaId) {
        progress.publishRequested = true;
        progress.publishRequestedAt = Date.now();
        ctx.save(progress);
        const p = await requestJson(`${graph()}/${userId}/media_publish`, {
          headers: auth,
          form: { creation_id: progress.containerId },
        });
        progress.mediaId = p.id;
      }
      ctx.save(progress);
    }

    const m = await requestJson(`${graph()}/${progress.mediaId}?fields=permalink`, { headers: auth });
    return { url: m.permalink };
  },

  photoProfile: "instagram",
  publishPhotos,

  analyticsScopes: ["instagram_manage_insights"],

  async metrics(ctx) {
    const mediaId = ctx.progress.mediaId;
    if (!mediaId) throw new Gone("no Instagram media id recorded for this job");
    const data = await graphInsights(`${graph()}/${mediaId}/insights?metric=${INSIGHT_METRICS}`, ctx.account.accessToken, "Instagram");
    const raw: Record<string, number> = {};
    for (const d of data) if (typeof d.value === "number") raw[d.name] = d.value;
    return { views: raw.views ?? null, viewsKind: "views", raw, retention: null };
  },
};

async function findRecentMedia(userId: string, token: string, caption: string, since = 0): Promise<string | undefined> {
  const r = await requestJson(`${graph()}/${userId}/media?fields=id,caption,timestamp&limit=10`, {
    headers: { authorization: `OAuth ${token}` },
  });
  const match = (r.data ?? []).find(
    (m: any) => (m.caption ?? "") === caption && Date.parse(m.timestamp) >= since - 120_000,
  );
  return match?.id;
}

/**
 * A photo post (docs: instagram-platform/content-publishing): one image container, or 2–10 carousel item containers
 * and a CAROUSEL container holding them. Every container id is saved as soon as Instagram answers, so a resumed job
 * makes only what's missing. A container publishes once, so after a lost publish answer the post is looked up
 * first; publishing it again can't make a second post.
 */
async function publishPhotos(ctx: PhotoPublishContext): Promise<{ url: string; note?: string }> {
  const { account, post, progress } = ctx;
  const userId = account.externalId;
  const auth = { authorization: `OAuth ${account.accessToken}` };
  try {
    if (!progress.mediaId) {
      if (!progress.photoContainerId) {
        const urls = await hostPhotos(ctx);
        if (urls.length === 1) {
          const c = await requestJson(`${graph()}/${userId}/media`, { headers: auth, form: { image_url: urls[0], caption: post.caption } });
          progress.photoContainerId = c.id;
        } else {
          progress.childIds ??= [];
          for (let i = progress.childIds.length; i < urls.length; i++) {
            const c = await requestJson(`${graph()}/${userId}/media`, { headers: auth, form: { image_url: urls[i], is_carousel_item: "true" } });
            progress.childIds.push(c.id);
            ctx.save(progress);
          }
          const c = await requestJson(`${graph()}/${userId}/media`, {
            headers: auth,
            form: { media_type: "CAROUSEL", children: progress.childIds.join(","), caption: post.caption },
          });
          progress.photoContainerId = c.id;
        }
        ctx.save(progress);
      }

      await pollUntil("Instagram photo post", async () => {
        const s = await requestJson(`${graph()}/${progress.photoContainerId}?fields=status_code,status`, { headers: auth });
        if (s.status_code === "ERROR") throw new FatalError(`Instagram could not process the photos: ${s.status ?? "unknown reason"}`);
        if (s.status_code === "EXPIRED") throw new FatalError("Instagram's photo container expired before publishing; make the post again");
        return s.status_code === "FINISHED" || s.status_code === "PUBLISHED" ? true : undefined;
      });

      if (progress.publishRequested) progress.mediaId = await findRecentMedia(userId, account.accessToken, post.caption, progress.publishRequestedAt);
      if (!progress.mediaId) {
        progress.publishRequested = true;
        progress.publishRequestedAt = Date.now();
        ctx.save(progress);
        const p = await requestJson(`${graph()}/${userId}/media_publish`, { headers: auth, form: { creation_id: progress.photoContainerId } });
        progress.mediaId = p.id;
      }
      ctx.save(progress);
    }
  } catch (err) {
    // A refused post is over; a retryable failure or a token refresh keeps the images for the next try.
    if (err instanceof FatalError && !(err instanceof AuthError)) await releasePhotos(ctx);
    throw err;
  }
  // Instagram has copied the images by the time the post is published.
  await releasePhotos(ctx);
  const m = await requestJson(`${graph()}/${progress.mediaId}?fields=permalink`, { headers: auth });
  return { url: m.permalink };
}
