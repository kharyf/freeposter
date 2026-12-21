import { open } from "node:fs/promises";
import type { MetricReading } from "../analytics/types.ts";
import { FatalError } from "../http.ts";
import { randomToken } from "../crypto.ts";
import { PHOTO_PREFIX, type R2Host } from "../hosting/r2.ts";
import type { PhotoProfile } from "../photos.ts";
import type { Account, Job, NewAccount, Platform, Post, TokenSet } from "../types.ts";

/** Thrown when the platform is still processing; the runner re-checks later without spending an attempt. */
export class StillProcessing extends Error {
  delayMs: number;
  constructor(message: string, delayMs = 30_000) {
    super(message);
    this.delayMs = delayMs;
  }
}

/** How long a post whose "create" answer was lost may stay unfound before FreePoster stops looking (see unconfirmedPost). */
export const UNCONFIRMED_GRACE_MS = 10 * 60_000;

/**
 * For a create call that was sent but whose answer was lost, and whose post can't be found: keep looking for a while
 * (the platform may not list it yet), then fail without sending it again, so it can never be posted twice.
 */
export function unconfirmedPost(platform: string, where: string, requestedAt: number): never {
  if (Date.now() - requestedAt < UNCONFIRMED_GRACE_MS) throw new StillProcessing(`waiting for ${platform} to list the post`, 60_000);
  throw new FatalError(`${platform} didn't confirm the post after FreePoster sent it; check ${where} before posting again`);
}

/** Thrown by metrics() when the account must sign in again to grant the analytics permission. */
export class NeedsPermission extends Error {}

/** Thrown by metrics() when the video no longer exists or is private. */
export class Gone extends Error {}

/** Thrown by metrics() when the platform's plan or usage cap withholds the numbers (X). */
export class PlanLimited extends Error {}

export interface MetricsContext {
  account: Account;
  job: Job;
  /** the job's checkpoint (videoId, mediaId, tweetId, ...) */
  progress: Record<string, any>;
  /** ms since epoch */
  publishedAt: number;
}

export interface PublishContext {
  account: Account;
  post: Post;
  /** the normalized 1080x1920 H.264/AAC render */
  videoPath: string;
  videoSize: number;
  durationSec: number;
  /** where a video goes for a platform that must fetch it by URL; absent when R2 isn't set up */
  host?: Pick<R2Host, "put" | "remove">;
  /** checkpoint from earlier attempts; publishers must never repeat a step recorded here */
  progress: Record<string, any>;
  save(progress: Record<string, any>): void;
  log(message: string): void;
}

export interface PhotoPublishContext {
  account: Account;
  post: Post;
  /** the post's images as JPEGs prepared for this platform (its photoProfile), in post order */
  photos: { path: string; size: number }[];
  /** where images go for platforms that download them by URL */
  host: Pick<R2Host, "put" | "remove">;
  /** checkpoint from earlier attempts; publishers must never repeat a step recorded here */
  progress: Record<string, any>;
  save(progress: Record<string, any>): void;
  log(message: string): void;
}

export interface Publisher {
  platform: Platform;
  label: string;
  minDurationSec: number;
  maxDurationSec(account: Account): number;
  /** pre-upload checks on caption/title; return a reason to reject, or null */
  validate(post: Post, account: Account): string | null;
  authorizeUrl(state: string, verifier: string): string;
  exchangeCode(code: string, verifier: string): Promise<NewAccount[]>;
  /** null when this account's token can't or needn't be refreshed */
  refresh(account: Account): Promise<TokenSet | null>;
  publish(ctx: PublishContext): Promise<{ url: string; note?: string }>;
  /** how this platform wants a photo post's images prepared; set together with publishPhotos */
  photoProfile?: PhotoProfile;
  /** posts a photo post (see Post.photos); absent on platforms that can't take one */
  publishPhotos?(ctx: PhotoPublishContext): Promise<{ url: string; note?: string }>;
  /** read the published video's numbers; throws NeedsPermission or Gone */
  metrics?(ctx: MetricsContext): Promise<MetricReading>;
  /** the scopes metrics() needs; an account missing any of them "needs permission" */
  analyticsScopes: string[];
}

/**
 * Uploads the photo post's images to R2 for a platform that downloads them, once: each upload is checkpointed
 * (progress.photoKeys / progress.photoUrls), so a retry only uploads what's missing. The public URLs, in order.
 */
export async function hostPhotos(ctx: PhotoPublishContext): Promise<string[]> {
  const p = ctx.progress;
  if (!p.photoBase) {
    p.photoBase = `${PHOTO_PREFIX}${randomToken(16)}`;
    p.photoKeys = [];
    p.photoUrls = [];
    ctx.save(p);
  }
  for (let i = p.photoUrls.length; i < ctx.photos.length; i++) {
    const key = `${p.photoBase}/${i}.jpg`;
    // Recorded before the upload: an upload whose answer was lost is still removed later.
    if (!p.photoKeys.includes(key)) {
      p.photoKeys.push(key);
      ctx.save(p);
    }
    p.photoUrls.push(await ctx.host.put(key, ctx.photos[i].path, "image/jpeg"));
    ctx.save(p);
  }
  return [...p.photoUrls];
}

/** Deletes the photo post's images from R2 once the platform is done with them. Never throws: the sweep is the backstop. */
export async function releasePhotos(ctx: PhotoPublishContext): Promise<void> {
  const keys: string[] = ctx.progress.photoKeys ?? [];
  if (keys.length) {
    try {
      await ctx.host.remove(keys);
    } catch (err) {
      ctx.log(`couldn't remove the hosted images (the sweep will): ${(err as Error).message}`);
    }
  }
  delete ctx.progress.photoKeys;
  delete ctx.progress.photoUrls;
  delete ctx.progress.photoBase;
  ctx.save(ctx.progress);
}

export async function readChunk(path: string, start: number, length: number): Promise<Uint8Array<ArrayBuffer>> {
  const fh = await open(path, "r");
  try {
    const buf = new Uint8Array(length);
    const { bytesRead } = await fh.read(buf, 0, length, start);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

/** The post's cover time in ms, kept inside the video (it must not be past the last frame); null when the post has no cover. */
export function coverMs(post: Post, durationSec: number): number | null {
  if (!post.cover) return null;
  return Math.max(0, Math.min(Math.round(post.cover.atMs), Math.floor(durationSec * 1000) - 1));
}

export const expiresIn = (seconds: number | undefined) =>
  seconds ? Date.now() + Number(seconds) * 1000 : null;

export const firstLine = (text: string, max: number) =>
  (text.split(/\r?\n/).find((l) => l.trim()) ?? "").trim().slice(0, max);

/** Count characters the way most platforms do (UTF-16 code units are what TikTok/IG document). */
export const utf16Length = (s: string) => s.length;

/** Poll `check` until it returns a value or `budgetMs` elapses, then hand back to the runner. */
export async function pollUntil<T>(
  what: string,
  check: () => Promise<T | undefined>,
  { intervalMs = 5_000, budgetMs = 120_000 } = {},
): Promise<T> {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    const result = await check();
    if (result !== undefined) return result;
    if (Date.now() + intervalMs > deadline) throw new StillProcessing(`${what} still processing`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}
