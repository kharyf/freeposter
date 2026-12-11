import { config, redirectUri } from "../config.ts";
import { pkceChallenge } from "../crypto.ts";
import { FatalError, httpFailure, requestJson, RetryableError } from "../http.ts";
import { readFileSync } from "node:fs";
import type { Account, TokenSet } from "../types.ts";
import { Gone, NeedsPermission, PlanLimited, expiresIn, pollUntil, readChunk, unconfirmedPost, type PhotoPublishContext, type Publisher } from "./base.ts";

// Docs: https://docs.x.com/x-api/media/quickstart/media-upload-chunked
const API = "https://api.x.com/2";
const CHUNK = 4 * 1024 * 1024;
const creds = () => config.credentials.x;
const basic = () => `Basic ${Buffer.from(`${creds().id}:${creds().secret}`).toString("base64")}`;

/** X counts URLs as 23 characters and most emoji/CJK as 2. Close enough to reject before upload. */
export function xLength(text: string): number {
  let n = 0;
  const withoutUrls = text.replace(/https?:\/\/\S+/g, () => {
    n += 23;
    return "";
  });
  for (const ch of withoutUrls) n += (ch.codePointAt(0) ?? 0) > 0x10ff ? 2 : 1;
  return n;
}

function toTokens(t: any): TokenSet {
  return { accessToken: t.access_token, refreshToken: t.refresh_token ?? null, expiresAt: expiresIn(t.expires_in), refreshExpiresAt: null };
}

export const x: Publisher = {
  platform: "x",
  label: "X",
  minDurationSec: 0.5,
  maxDurationSec: () => config.xMaxVideoSeconds,

  validate(post) {
    const limit = config.xMaxChars;
    const len = xLength(post.caption);
    if (len > limit) return `X allows ${limit} characters on this account; the caption counts as ${len}`;
    return null;
  },

  authorizeUrl(state, verifier) {
    const q = new URLSearchParams({
      response_type: "code",
      client_id: creds().id,
      redirect_uri: redirectUri("x"),
      scope: "tweet.read tweet.write users.read media.write offline.access",
      state,
      code_challenge: pkceChallenge(verifier),
      code_challenge_method: "S256",
    });
    return `https://x.com/i/oauth2/authorize?${q}`;
  },

  async exchangeCode(code, verifier) {
    const t = await requestJson(`${API}/oauth2/token`, {
      headers: { authorization: basic() },
      form: { grant_type: "authorization_code", code, redirect_uri: redirectUri("x"), code_verifier: verifier, client_id: creds().id },
    });
    const me = await requestJson(`${API}/users/me`, { headers: { authorization: `Bearer ${t.access_token}` } });
    return [
      {
        platform: "x",
        externalId: me.data.id,
        name: `@${me.data.username}`,
        ...toTokens(t),
        meta: { username: me.data.username },
      },
    ];
  },

  async refresh(account: Account) {
    if (!account.refreshToken) return null;
    // X rotates refresh tokens: the old one stops working once this succeeds.
    const t = await requestJson(`${API}/oauth2/token`, {
      headers: { authorization: basic() },
      form: { grant_type: "refresh_token", refresh_token: account.refreshToken, client_id: creds().id },
    });
    return toTokens(t);
  },

  async publish(ctx) {
    const { account, post, videoPath, videoSize, progress } = ctx;
    const auth = { authorization: `Bearer ${account.accessToken}` };

    if (!progress.mediaId) {
      const init = await requestJson(`${API}/media/upload/initialize`, {
        headers: auth,
        json: { media_type: "video/mp4", total_bytes: videoSize, media_category: "tweet_video" },
      });
      Object.assign(progress, { mediaId: init.data.id, nextSegment: 0 });
      ctx.save(progress);
    }

    const segments = Math.ceil(videoSize / CHUNK);
    for (let i = progress.nextSegment ?? segments; i < segments; i++) {
      const form = new FormData();
      form.append("segment_index", String(i));
      form.append("media", new Blob([await readChunk(videoPath, i * CHUNK, CHUNK)]), "chunk.mp4");
      await requestJson(`${API}/media/upload/${progress.mediaId}/append`, { headers: auth, body: form });
      progress.nextSegment = i + 1;
      ctx.save(progress);
      ctx.log(`uploaded segment ${i + 1}/${segments}`);
    }

    if (!progress.finalized) {
      await requestJson(`${API}/media/upload/${progress.mediaId}/finalize`, { headers: auth, method: "POST" });
      progress.finalized = true;
      ctx.save(progress);
    }

    if (!progress.processed) {
      await pollUntil("X media processing", async () => {
        const s = await requestJson(`${API}/media/upload?command=STATUS&media_id=${progress.mediaId}`, { headers: auth });
        const info = s.data?.processing_info;
        if (!info || info.state === "succeeded") return true;
        if (info.state === "failed") throw new FatalError(`X could not process the video: ${JSON.stringify(info.error ?? info)}`);
        return undefined;
      });
      progress.processed = true;
      ctx.save(progress);
    }

    if (!progress.tweetId) {
      if (progress.tweetRequested) progress.tweetId = await findRecentTweet(account, post.caption);
      if (!progress.tweetId) {
        progress.tweetRequested = true;
        ctx.save(progress);
        const t = await requestJson(`${API}/tweets`, {
          headers: auth,
          json: { text: post.caption, media: { media_ids: [progress.mediaId] } },
        });
        progress.tweetId = t.data.id;
      }
      ctx.save(progress);
    }

    return { url: `https://x.com/${account.meta.username}/status/${progress.tweetId}` };
  },

  photoProfile: "x",
  publishPhotos,

  analyticsScopes: ["tweet.read"],

  async metrics(ctx) {
    const tweetId = ctx.progress.tweetId;
    if (!tweetId) throw new Gone("no X post id recorded for this job");
    // non_public_metrics (owner-only) stop being served 30 days after the post.
    const withPrivate = Date.now() - ctx.publishedAt <= 30 * 86_400_000;
    let r;
    try {
      r = await getTweet(ctx.account, tweetId, withPrivate);
    } catch (err) {
      // 401/403 here usually means the plan or token can't read non_public_metrics: retry once without them.
      const status = httpFailure(err)?.status;
      if (!withPrivate || (status !== 401 && status !== 403)) throw err;
      r = await getTweet(ctx.account, tweetId, false);
    }
    if (r.title === "UsageCapExceeded") throw new PlanLimited("limited by X's plan");
    const t = r.data;
    if (!t) throw new Gone("the X post no longer exists"); // a 200 carrying only errors[] (resource-not-found)

    const raw: Record<string, number> = {};
    const take = (m: Record<string, unknown> | undefined) => {
      for (const [k, v] of Object.entries(m ?? {})) if (typeof v === "number" && !(k in raw)) raw[k] = v;
    };
    // The video's own view count is on its media object (media.fields=public_metrics.view_count).
    const mediaKeys: string[] = t.attachments?.media_keys ?? [];
    const media = (r.includes?.media ?? []).find((m: any) => mediaKeys.includes(m.media_key) && typeof m.public_metrics?.view_count === "number");
    take(media?.public_metrics);
    take(media?.non_public_metrics);
    take(t.non_public_metrics);
    take(t.public_metrics);
    // The video's playback quartiles (owner-only, 30 days) as a five-point curve from the people who started it.
    const pb = media?.non_public_metrics ?? {};
    const quartiles = [pb.playback_0_count, pb.playback_25_count, pb.playback_50_count, pb.playback_75_count, pb.playback_100_count];
    const retention = quartiles.every((n) => typeof n === "number") && quartiles[0] > 0 ? quartiles.map((n) => n / quartiles[0]) : null;
    if (typeof media?.public_metrics?.view_count === "number") return { views: media.public_metrics.view_count, viewsKind: "views", raw, retention };
    return { views: raw.impression_count ?? null, viewsKind: "impressions", raw, retention };
  },
};

const isNotFound = (e: any) => typeof e?.type === "string" && e.type.endsWith("resource-not-found");

/** 429 and X's usage-cap error both mean the plan won't serve this; the body's title is the structured marker. */
function usageCap(err: unknown): boolean {
  const f = httpFailure(err);
  return f?.status === 429 || f?.body?.title === "UsageCapExceeded";
}

async function getTweet(account: Account, id: string, withPrivate: boolean) {
  const fields = withPrivate ? "public_metrics,non_public_metrics" : "public_metrics";
  const q = `tweet.fields=${fields}&expansions=attachments.media_keys&media.fields=${fields}`;
  try {
    return await requestJson(`${API}/tweets/${encodeURIComponent(id)}?${q}`, { headers: { authorization: `Bearer ${account.accessToken}` } });
  } catch (err) {
    const f = httpFailure(err);
    if (usageCap(err)) throw new PlanLimited("limited by X's plan");
    if (f?.status === 404 || f?.body?.errors?.some?.(isNotFound)) throw new Gone("the X post no longer exists");
    throw err;
  }
}

/** After a crash mid-request, look for the post we may already have made instead of posting twice. */
async function findRecentTweet(account: Account, text: string): Promise<string | undefined> {
  const r = await requestJson(`${API}/users/${account.externalId}/tweets?max_results=5`, {
    headers: { authorization: `Bearer ${account.accessToken}` },
  });
  // X appends the media link to the stored text, so compare the prefix.
  return (r.data ?? []).find((t: any) => t.text.startsWith(text.trim()))?.id;
}

/** One image through X's media upload (initialize, one append, finalize); images need no processing wait. Its media id. */
async function uploadImage(auth: Record<string, string>, path: string, size: number): Promise<string> {
  const init = await requestJson(`${API}/media/upload/initialize`, {
    headers: auth,
    json: { media_type: "image/jpeg", total_bytes: size, media_category: "tweet_image" },
  });
  const id = init.data.id;
  const form = new FormData();
  form.append("segment_index", "0");
  form.append("media", new Blob([readFileSync(path)], { type: "image/jpeg" }), "photo.jpg");
  await requestJson(`${API}/media/upload/${id}/append`, { headers: auth, body: form });
  await requestJson(`${API}/media/upload/${id}/finalize`, { headers: auth, method: "POST" });
  return id;
}

/**
 * A post with up to 4 images (X shows them as a grid). X takes the bytes, so R2 isn't used. Each media id is saved
 * as it's made; the post is flagged before it's sent, and after a lost answer it's looked up, never sent again.
 */
async function publishPhotos(ctx: PhotoPublishContext): Promise<{ url: string; note?: string }> {
  const { account, post, progress } = ctx;
  const auth = { authorization: `Bearer ${account.accessToken}` };
  const done = () => ({ url: `https://x.com/${account.meta.username}/status/${progress.tweetId}` });
  if (progress.tweetId) return done();

  if (progress.tweetRequested) {
    progress.tweetId = await findRecentTweet(account, post.caption);
    if (!progress.tweetId) unconfirmedPost("X", "your X profile", progress.tweetRequestedAt);
    ctx.save(progress);
    return done();
  }

  progress.mediaIds ??= [];
  for (let i = progress.mediaIds.length; i < ctx.photos.length; i++) {
    progress.mediaIds.push(await uploadImage(auth, ctx.photos[i].path, ctx.photos[i].size));
    ctx.save(progress);
  }
  progress.tweetRequested = true;
  progress.tweetRequestedAt = Date.now();
  ctx.save(progress);
  try {
    const t = await requestJson(`${API}/tweets`, { headers: auth, json: { text: post.caption, media: { media_ids: progress.mediaIds } } });
    progress.tweetId = t.data.id;
  } catch (err) {
    const failure = httpFailure(err);
    // X answered, so nothing was posted. Media ids expire after about a day: upload the images again.
    if (failure && failure.status === 400 && /media/i.test(JSON.stringify(failure.body ?? ""))) {
      delete progress.mediaIds;
      delete progress.tweetRequested;
      delete progress.tweetRequestedAt;
      ctx.save(progress);
      throw new RetryableError(`X refused the uploaded images (they may have expired); uploading them again: ${(err as Error).message}`);
    }
    if (failure && failure.status < 500) {
      // Any other refusal also means no post was made (a 5xx might have made one, so it stays flagged).
      delete progress.tweetRequested;
      delete progress.tweetRequestedAt;
      ctx.save(progress);
    }
    throw err;
  }
  ctx.save(progress);
  return done();
}
