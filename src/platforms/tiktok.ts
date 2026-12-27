import { config, redirectUri } from "../config.ts";
import { AuthError, FatalError, RetryableError, httpFailure, request, requestJson } from "../http.ts";
import type { Account, TokenSet } from "../types.ts";
import { Gone, NeedsPermission, StillProcessing, coverMs, expiresIn, firstLine, hostPhotos, pollUntil, readChunk, releasePhotos, utf16Length, type PhotoPublishContext, type Publisher } from "./base.ts";

// Docs: https://developers.tiktok.com/doc/content-posting-api-reference-direct-post
const API = "https://open.tiktokapis.com/v2";
const MB = 1024 * 1024;
const creds = () => config.credentials.tiktok;

export interface CreatorInfo {
  creator_avatar_url: string;
  creator_username: string;
  creator_nickname: string;
  privacy_level_options: string[];
  comment_disabled: boolean;
  duet_disabled: boolean;
  stitch_disabled: boolean;
  max_video_post_duration_sec: number;
}

/**
 * TikTok chunk rules: files under 5 MB go in one chunk; otherwise every chunk is 5–64 MB except the
 * last, which absorbs the remainder (up to 128 MB). total_chunk_count = floor(size / chunk_size).
 * A single-chunk upload must declare chunk_size = video_size, or TikTok answers "The chunk size is invalid".
 */
export function chunkPlan(size: number, preferred = 10 * MB) {
  if (size < 5 * MB) return { chunkSize: size, count: 1 };
  const chunkSize = Math.min(Math.max(preferred, 5 * MB), 64 * MB, size);
  const count = Math.floor(size / chunkSize);
  if (count > 1) return { chunkSize, count };
  // One chunk would hold the whole file, which TikTok allows only up to 64 MB; above that, split in two.
  if (size <= 64 * MB) return { chunkSize: size, count: 1 };
  return { chunkSize: Math.floor(size / 2), count: 2 };
}

export function chunkRange(size: number, plan: { chunkSize: number; count: number }, index: number) {
  const start = index * plan.chunkSize;
  const end = index === plan.count - 1 ? size - 1 : start + plan.chunkSize - 1;
  return { start, end };
}

/** TikTok wraps every response in { data, error: { code, message } }; code "ok" means success. */
async function tiktok(path: string, token: string, json: unknown = {}) {
  const r = await requestJson(`${API}${path}`, { headers: { authorization: `Bearer ${token}` }, json });
  const code = r.error?.code;
  if (code && code !== "ok") {
    const msg = `TikTok ${code}: ${r.error.message}`;
    if (code === "rate_limit_exceeded" || code === "spam_risk_too_many_pending_share") throw new RetryableError(msg, 10 * 60_000);
    if (code === "spam_risk_too_many_posts") throw new RetryableError(`${msg} (daily post cap reached)`, 6 * 3_600_000);
    throw new FatalError(msg);
  }
  return r.data;
}

export async function creatorInfo(account: Account): Promise<CreatorInfo> {
  return tiktok("/post/publish/creator_info/query/", account.accessToken);
}

/** A Display API request (video.list scope); NeedsPermission when the account signed in without that scope. */
async function displayApi(path: string, account: Account, json: unknown): Promise<any> {
  let r: any;
  try {
    r = await requestJson(`${API}${path}`, { headers: { authorization: `Bearer ${account.accessToken}` }, json });
  } catch (err) {
    if (httpFailure(err)?.body?.error?.code !== "scope_not_authorized") throw err;
    throw new NeedsPermission("sign in to TikTok again to allow analytics");
  }
  if (r.error?.code === "scope_not_authorized") throw new NeedsPermission("sign in to TikTok again to allow analytics");
  return r;
}

export interface TikTokVideo {
  id: string;
  title: string;
  url: string | null;
  cover: string | null;
  createdAt: number | null;
  views: number | null;
  likes: number | null;
  comments: number | null;
  shares: number | null;
}

/** The account's public videos, newest first, however they were posted; cursor is null on the last page. */
export async function listVideos(account: Account, cursor?: number): Promise<{ videos: TikTokVideo[]; cursor: number | null }> {
  const fields = "id,title,video_description,create_time,cover_image_url,share_url,view_count,like_count,comment_count,share_count";
  const r = await displayApi(`/video/list/?fields=${fields}`, account, { max_count: 20, ...(cursor === undefined ? {} : { cursor }) });
  if (r.error?.code && r.error.code !== "ok") throw new FatalError(`TikTok ${r.error.code}: ${r.error.message}`);
  const videos = (r.data?.videos ?? []).map((v: any): TikTokVideo => ({
    id: String(v.id), title: v.title || v.video_description || "", url: v.share_url ?? null, cover: v.cover_image_url ?? null,
    createdAt: v.create_time ? v.create_time * 1000 : null,
    views: v.view_count ?? null, likes: v.like_count ?? null, comments: v.comment_count ?? null, shares: v.share_count ?? null,
  }));
  return { videos, cursor: r.data?.has_more ? r.data.cursor ?? null : null };
}

function toTokens(t: any): TokenSet {
  return {
    accessToken: t.access_token,
    refreshToken: t.refresh_token,
    expiresAt: expiresIn(t.expires_in),
    refreshExpiresAt: expiresIn(t.refresh_expires_in),
  };
}

export const tiktokPublisher: Publisher = {
  platform: "tiktok",
  label: "TikTok",
  minDurationSec: 3,
  maxDurationSec: (account) => Number(account.meta.maxDurationSec ?? 600),

  validate(post) {
    if (!post.tiktok?.privacyLevel) return "choose a TikTok privacy level (TikTok requires an explicit choice)";
    if (post.tiktok.brandContent && post.tiktok.privacyLevel === "SELF_ONLY") {
      return "branded content cannot be posted with 'Only me' visibility";
    }
    if (post.photos) {
      if (utf16Length(post.title) > PHOTO_TITLE_MAX) return `TikTok photo titles are limited to ${PHOTO_TITLE_MAX} characters`;
      if (utf16Length(post.caption) > PHOTO_DESCRIPTION_MAX) return `TikTok photo descriptions are limited to ${PHOTO_DESCRIPTION_MAX} characters`;
      return null;
    }
    if (utf16Length(post.caption) > 2200) return "TikTok captions are limited to 2200 characters";
    return null;
  },

  photoProfile: "tiktok",
  publishPhotos,

  authorizeUrl(state) {
    const q = new URLSearchParams({
      client_key: creds().id,
      scope: "user.info.basic,video.publish,video.list",
      response_type: "code",
      redirect_uri: redirectUri("tiktok"),
      state,
      disable_auto_auth: "1", // always show the consent page, even to an account that already allowed FreePoster
    });
    return `https://www.tiktok.com/v2/auth/authorize/?${q}`;
  },

  async exchangeCode(code) {
    const t = await requestJson(`${API}/oauth/token/`, {
      form: {
        client_key: creds().id,
        client_secret: creds().secret,
        code,
        grant_type: "authorization_code",
        redirect_uri: redirectUri("tiktok"),
      },
    });
    if (t.error && t.error !== "ok") throw new FatalError(`TikTok token exchange: ${t.error} ${t.error_description ?? ""}`);
    if (!String(t.scope ?? "").includes("video.publish")) throw new FatalError("the video.publish permission was not granted");
    const tokens = toTokens(t);
    const info = await creatorInfo({ accessToken: tokens.accessToken } as Account);
    return [
      {
        platform: "tiktok",
        externalId: t.open_id,
        name: `@${info.creator_username}`,
        ...tokens,
        meta: { username: info.creator_username, maxDurationSec: info.max_video_post_duration_sec },
      },
    ];
  },

  async refresh(account) {
    if (!account.refreshToken) return null;
    const t = await requestJson(`${API}/oauth/token/`, {
      form: {
        client_key: creds().id,
        client_secret: creds().secret,
        grant_type: "refresh_token",
        refresh_token: account.refreshToken,
      },
    });
    if (t.error && t.error !== "ok") throw new FatalError(`TikTok refresh: ${t.error} ${t.error_description ?? ""}`);
    return toTokens(t);
  },

  async publish(ctx) {
    const { account, post, videoPath, videoSize, durationSec, progress } = ctx;
    const opts = post.tiktok!;

    if (!progress.publishId) {
      // TikTok requires a fresh creator_info check right before every post.
      const info = await creatorInfo(account);
      if (!info.privacy_level_options.includes(opts.privacyLevel)) {
        throw new FatalError(`privacy "${opts.privacyLevel}" is not allowed for this account (allowed: ${info.privacy_level_options.join(", ")})`);
      }
      if (durationSec > info.max_video_post_duration_sec) {
        throw new FatalError(`this account can post up to ${info.max_video_post_duration_sec}s; the video is ${Math.ceil(durationSec)}s`);
      }
      const plan = chunkPlan(videoSize);
      const data = await tiktok("/post/publish/video/init/", account.accessToken, {
        post_info: {
          title: post.caption,
          privacy_level: opts.privacyLevel,
          disable_comment: opts.disableComment || info.comment_disabled,
          disable_duet: opts.disableDuet || info.duet_disabled,
          disable_stitch: opts.disableStitch || info.stitch_disabled,
          video_cover_timestamp_ms: coverMs(post, durationSec) ?? 1000,
          brand_content_toggle: opts.brandContent,
          brand_organic_toggle: opts.brandOrganic,
        },
        source_info: {
          source: "FILE_UPLOAD",
          video_size: videoSize,
          chunk_size: plan.chunkSize,
          total_chunk_count: plan.count,
        },
      });
      Object.assign(progress, { publishId: data.publish_id, uploadUrl: data.upload_url, plan, nextChunk: 0 });
      ctx.save(progress);
    }

    if (progress.nextChunk < progress.plan.count) {
      try {
        for (let i = progress.nextChunk; i < progress.plan.count; i++) {
          const { start, end } = chunkRange(videoSize, progress.plan, i);
          await request(progress.uploadUrl, {
            method: "PUT",
            headers: { "content-type": "video/mp4", "content-range": `bytes ${start}-${end}/${videoSize}` },
            body: await readChunk(videoPath, start, end - start + 1),
          });
          progress.nextChunk = i + 1;
          ctx.save(progress);
          ctx.log(`uploaded chunk ${i + 1}/${progress.plan.count}`);
        }
      } catch (err) {
        if (err instanceof FatalError) {
          // Upload URLs expire after an hour. Nothing is posted until the upload completes,
          // so starting a fresh publish_id cannot create a duplicate.
          ctx.save({});
          throw new RetryableError(`TikTok upload failed, restarting upload: ${err.message}`);
        }
        throw err;
      }
    }

    const done = await pollUntil("TikTok processing", async () => {
      const s = await tiktok("/post/publish/status/fetch/", account.accessToken, { publish_id: progress.publishId });
      if (s.status === "FAILED") throw new FatalError(`TikTok rejected the post: ${s.fail_reason}`);
      return s.status === "PUBLISH_COMPLETE" ? s : undefined;
    });

    const username = account.meta.username as string;
    // The field name really is misspelled in TikTok's API.
    const postId = done.publicaly_available_post_id?.[0];
    if (postId) return { url: `https://www.tiktok.com/@${username}/video/${postId}` };
    return {
      url: `https://www.tiktok.com/@${username}`,
      note:
        opts.privacyLevel === "SELF_ONLY"
          ? "Posted as 'Only me', so TikTok gives no public link."
          : "Published; TikTok has not exposed the public post ID yet (it is usually still in moderation).",
    };
  },

  analyticsScopes: ["video.list"],

  async metrics(ctx) {
    const videoId = ctx.job.resultUrl?.match(/\/video\/(\d+)/)?.[1];
    if (!videoId) throw new StillProcessing("TikTok has not exposed the post id yet");
    const r = await displayApi("/video/query/?fields=id,view_count,like_count,comment_count,share_count", ctx.account, { filters: { video_ids: [videoId] } });
    const video = r.data?.videos?.find((v: any) => String(v.id) === videoId);
    if (!video) throw new Gone(`TikTok video ${videoId} no longer exists or is private`);
    const raw: Record<string, number> = {};
    for (const [k, v] of Object.entries(video)) if (k !== "id" && typeof v === "number") raw[k] = v;
    return { views: raw.view_count ?? null, viewsKind: "views", raw, retention: null };
  },
};

const PHOTO_TITLE_MAX = 90;
const PHOTO_DESCRIPTION_MAX = 4000;

/**
 * A photo carousel (docs: content-posting-api-reference-photo-post). TikTok downloads the images from R2, so they
 * stay there until TikTok reports the post complete or failed. The publish_id is saved the moment init answers:
 * a resumed job only polls it and never inits a second post.
 */
async function publishPhotos(ctx: PhotoPublishContext): Promise<{ url: string; note?: string }> {
  const { account, post, progress } = ctx;
  const opts = post.tiktok!;

  if (!progress.publishId) {
    // TikTok requires a fresh creator_info check right before every post.
    const info = await creatorInfo(account);
    if (!info.privacy_level_options.includes(opts.privacyLevel)) {
      await releasePhotos(ctx);
      throw new FatalError(`privacy "${opts.privacyLevel}" is not allowed for this account (allowed: ${info.privacy_level_options.join(", ")})`);
    }
    const urls = await hostPhotos(ctx);
    let data;
    try {
      data = await tiktok("/post/publish/content/init/", account.accessToken, {
        post_mode: "DIRECT_POST",
        media_type: "PHOTO",
        post_info: {
          title: post.title.trim() || firstLine(post.caption, PHOTO_TITLE_MAX),
          description: post.caption,
          privacy_level: opts.privacyLevel,
          disable_comment: opts.disableComment || info.comment_disabled,
          auto_add_music: opts.autoAddMusic ?? true,
          brand_content_toggle: opts.brandContent,
          brand_organic_toggle: opts.brandOrganic,
        },
        source_info: { source: "PULL_FROM_URL", photo_cover_index: post.photos!.coverIndex, photo_images: urls },
      });
    } catch (err) {
      // A refused post is over (a token refresh retries with the same images); a retryable failure keeps them.
      if (err instanceof FatalError && !(err instanceof AuthError)) await releasePhotos(ctx);
      if (err instanceof FatalError && err.message.includes("url_ownership_unverified")) {
        throw new FatalError(`TikTok can't download the images from ${new URL(urls[0]).host}: verify that domain in TikTok for Developers → your app → URL properties, then post again. (${err.message})`);
      }
      throw err;
    }
    progress.publishId = data.publish_id;
    ctx.save(progress);
  }

  let done;
  try {
    done = await pollUntil("TikTok photo post", async () => {
      const s = await tiktok("/post/publish/status/fetch/", account.accessToken, { publish_id: progress.publishId });
      if (s.status === "FAILED") throw new FatalError(`TikTok rejected the photo post: ${s.fail_reason}`);
      return s.status === "PUBLISH_COMPLETE" ? s : undefined;
    });
  } catch (err) {
    if (err instanceof FatalError && !(err instanceof AuthError)) await releasePhotos(ctx);
    throw err;
  }
  await releasePhotos(ctx);

  const username = account.meta.username as string;
  const postId = done.publicaly_available_post_id?.[0];
  if (postId) return { url: `https://www.tiktok.com/@${username}/photo/${postId}` };
  return {
    url: `https://www.tiktok.com/@${username}`,
    note: opts.privacyLevel === "SELF_ONLY"
      ? "Posted as 'Only me', so TikTok gives no public link."
      : "Published; TikTok has not exposed the public post ID yet (it is usually still in moderation).",
  };
}
