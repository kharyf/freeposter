// Creating and showing posts: shared by the web page's upload route and the MCP endpoint.
import { isManifestSource } from "./edit/create.ts";
import { captionProblem, postedCaption } from "./mentions.ts";
import { publicSettings } from "./edit/settings.ts";
import { createHash } from "node:crypto";
import { createWriteStream, unlinkSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { FALLBACK_CAPTION, fallbackText } from "./caption.ts";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { sharedFrom } from "./accounts.ts";
import { dataDir } from "./config.ts";
import { randomToken } from "./crypto.ts";
import type { Store } from "./db.ts";
import { r2Configured } from "./hosting/r2.ts";
import { probe } from "./media.ts";
import { isPhotoProfile, PHOTO_LIMITS, PHOTO_PLATFORM_NAMES, PULLS_BY_URL, type PhotoSet } from "./photos.ts";
import type { Publisher } from "./platforms/base.ts";
import type { Account, Edit, Job, Platform, Post, TikTokOptions } from "./types.ts";

const MAX_SCHEDULE_AHEAD_MS = 365 * 86_400_000;

/** Parses a schedule time (epoch ms); blank = post now. */
export function parseSchedule(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === "") return null;
  const at = Number(raw);
  if (!Number.isInteger(at)) throw new Error("the scheduled time is not a valid date");
  if (at < Date.now() - 60_000) throw new Error("the scheduled time has already passed; pick a time in the future");
  if (at > Date.now() + MAX_SCHEDULE_AHEAD_MS) throw new Error("posts can be scheduled up to a year ahead");
  return at;
}

/** Copies a video into data/uploads, hashing it on the way. The caller deletes it if the post is refused. */
export async function saveUpload(source: Readable, filename: string): Promise<{ path: string; sha256: string }> {
  const path = join(dataDir, "uploads", `${randomToken(12)}${extname(filename).toLowerCase() || ".mp4"}`);
  const hash = createHash("sha256");
  const tap = new Transform({ transform(chunk, _enc, cb) { hash.update(chunk); cb(null, chunk); } });
  try {
    await pipeline(source, tap, createWriteStream(path));
  } catch (err) {
    try { unlinkSync(path); } catch {}
    throw err;
  }
  return { path, sha256: hash.digest("hex") };
}

export interface Draft {
  sourcePath: string;
  sha256: string;
  caption: string;
  title: string;
  accountIds: number[];
  tiktok: TikTokOptions | null;
  scheduledAt: number | null;
  /** publish this approved edit instead of the original */
  editId?: number | null;
  requireEdit?: boolean;
  /** the edit's Fancy cover (see coverOf) */
  cover?: Post["cover"];
  /** set (see captionTopicFor) when the caption was left blank: the AI writes it before the post goes out */
  captionTopic?: string | null;
  /** a photo post's images (see Post.photos) */
  photos?: PhotoSet | null;
  /** the post goes through PhonePoster (the phone), which uses local files: photos need no R2 hosting */
  viaPhonePoster?: boolean;
  /**
   * a campaign's video: one too long for some of its accounts still goes to the others. The runner refuses the
   * uploads that are too long, so the post ends partially posted and says why.
   */
  allowTooLong?: boolean;
}

/**
 * Null when the user wrote a caption. Otherwise what the AI is told the video is called, and the title if it
 * can't caption it: the user's title, else the file's name without its extension, else "Video".
 */
export function captionTopicFor(caption: string, title: string, filename = ""): string | null {
  if (caption.trim()) return null;
  return title.trim() || basename(filename.replace(/\\/g, "/")).replace(/\.[^.]{1,5}$/, "").trim() || "Video";
}

/** The cover a post of this edit carries: its frame's time in the edited video and the image. Null for edits without one. */
export function coverOf(edit: Pick<Edit, "cover"> | null | undefined): Post["cover"] {
  return edit?.cover ? { atMs: Math.round(edit.cover.atSec * 1000), imagePath: edit.cover.path } : null;
}

/** Thrown when the same file already went, or is due to go, to some of the chosen accounts. */
export class DuplicateError extends Error {}

/**
 * Rejects everything knowable before upload (unknown accounts, accounts Meta shares to, caption limits, durations, TikTok rules,
 * and unless allowed, a repeat of the same file), so nothing is half-posted because of a caption problem.
 */
export async function checkDraft(store: Store, publishers: Record<Platform, Publisher>, d: Draft, allowDuplicate = false) {
  const mention = captionProblem(d.caption);
  if (mention) throw new Error(mention);
  if (!d.accountIds.length) throw new Error("pick at least one account");
  const accounts = d.accountIds.map((id) => store.account(id));
  if (accounts.some((a) => !a)) throw new Error("unknown account selected");
  if (d.photos) return checkPhotoDraft(store, publishers, d, d.photos, accounts as Account[], allowDuplicate);
  // A video-less slideshow has no source video, only its edit's output, so it can't be posted without the edit.
  if (isManifestSource(d.sourcePath) && !d.editId) throw new Error("attach a video file");
  const src = isManifestSource(d.sourcePath) ? null : await probe(d.sourcePath); // rejects non-video files before anything is queued
  let durationSec = src?.durationSec ?? 0;
  if (d.editId) {
    const edit = store.edit(d.editId);
    if (!edit) throw new Error("unknown edit");
    if (edit.state !== "ready" || !edit.outputPath) throw new Error("the edit isn't finished yet");
    if (!edit.approvedAt) throw new Error("preview and approve the edit in FreePoster before posting it");
    durationSec = (await probe(edit.outputPath)).durationSec;
  }

  // A caption the AI will write is checked as its fallback; whatever it writes is checked against these accounts.
  const text = d.captionTopic ? { caption: FALLBACK_CAPTION, title: d.title || fallbackText(d.captionTopic).title } : {};
  const problems: string[] = [];
  const tooLong: string[] = [];
  for (const a of accounts as Account[]) {
    const p = publishers[a.platform];
    const head = sharedFrom(store, a);
    if (head) problems.push(`${p.label} (${a.name}): Meta shares posts from ${head.name} to this account, so post to ${head.name} instead`);
    const reason = p.validate({ ...d, caption: postedCaption(d.caption), ...text, id: 0, createdAt: 0 }, a);
    if (reason) problems.push(`${p.label} (${a.name}): ${reason}`);
    const max = p.maxDurationSec(a);
    if (durationSec > max + 0.05) tooLong.push(`${p.label} (${a.name}): accepts up to ${max}s; the video is ${durationSec.toFixed(1)}s`);
    if (durationSec < p.minDurationSec) problems.push(`${p.label} (${a.name}): needs at least ${p.minDurationSec}s`);
  }
  if (!d.allowTooLong || tooLong.length === accounts.length) problems.push(...tooLong);
  if (problems.length) throw new Error(problems.join("\n"));
  checkDuplicates(store, publishers, d.sha256, accounts as Account[], allowDuplicate, "video");
  return { accounts: accounts as Account[], durationSec };
}

function checkDuplicates(store: Store, publishers: Record<Platform, Publisher>, sha256: string, accounts: Account[], allowDuplicate: boolean, what: string) {
  if (allowDuplicate) return;
  const dupes = accounts.filter((a) => store.alreadyPublished(sha256, a.id));
  if (dupes.length) {
    throw new DuplicateError(`This exact ${what} was already published, or is waiting to be posted, to: ${dupes.map((a) => `${publishers[a.platform].label} ${a.name}`).join(", ")}`);
  }
}

/** checkDraft for a photo post: platforms that take photos, each one's image cap, a caption, and R2 where it's needed. */
function checkPhotoDraft(store: Store, publishers: Record<Platform, Publisher>, d: Draft, photos: PhotoSet, accounts: Account[], allowDuplicate: boolean) {
  const problems: string[] = [];
  if (!d.caption.trim()) problems.push("write a caption for a photo post");
  const count = photos.items.length;
  for (const a of accounts) {
    const name = `${PHOTO_PLATFORM_NAMES[a.platform]} (${a.name})`;
    const head = sharedFrom(store, a);
    if (head) problems.push(`${name}: Meta shares posts from ${head.name} to this account, so post to ${head.name} instead`);
    if (!isPhotoProfile(a.platform)) {
      problems.push(`${name}: ${PHOTO_PLATFORM_NAMES[a.platform]} can't take photo posts yet`);
      continue;
    }
    const cap = PHOTO_LIMITS[a.platform].maxImages;
    if (count > cap) problems.push(`${name}: takes at most ${cap} images; this post has ${count}`);
    const reason = d.caption.trim() ? publishers[a.platform].validate({ ...d, caption: postedCaption(d.caption), id: 0, createdAt: 0 }, a) : null;
    if (reason) problems.push(`${name}: ${reason}`);
  }
  if (accounts.some((a) => PULLS_BY_URL.has(a.platform)) && !r2Configured() && !d.viaPhonePoster) {
    problems.push("set up photo hosting (R2) in Setup to post photos to TikTok, Instagram or Facebook");
  }
  if (problems.length) throw new Error(problems.join("\n"));
  checkDuplicates(store, publishers, d.sha256, accounts, allowDuplicate, "set of photos");
  return { accounts, durationSec: 0 };
}

/** Whether a video of this length fits the account's platform. */
const fits = (publishers: Record<Platform, Publisher>, a: Account, sec: number) =>
  sec <= publishers[a.platform].maxDurationSec(a) + 0.05 && sec >= publishers[a.platform].minDurationSec;

/** What the page and agents see of an edit, including which accounts the trim made it fit. */
export async function editView(store: Store, publishers: Record<Platform, Publisher>, edit: Edit) {
  const hasSourceVideo = !isManifestSource(edit.sourcePath);
  let sourceDurationSec: number | null = null;
  if (hasSourceVideo) try { sourceDurationSec = (await probe(edit.sourcePath)).durationSec; } catch {}
  return {
    id: edit.id,
    state: edit.state,
    progress: edit.progress,
    error: edit.error,
    settings: publicSettings(edit.settings),
    hasSourceVideo,
    durationSec: edit.durationSec,
    sourceDurationSec,
    approved: Boolean(edit.approvedAt),
    eligible: store.accounts().map((a) => ({
      accountId: a.id,
      original: sourceDurationSec !== null && fits(publishers, a, sourceDurationSec),
      edited: edit.durationSec !== null && fits(publishers, a, edit.durationSec),
    })),
  };
}

/** What the page and agents see of a post: never tokens or file paths. */
export function postView(store: Store, { post, jobs }: { post: Post; jobs: Job[] }) {
  return {
    id: post.id,
    caption: post.caption,
    title: post.title,
    createdAt: post.createdAt,
    scheduledAt: post.scheduledAt,
    editId: post.editId ?? null,
    requireEdit: Boolean(post.requireEdit),
    /** The AI is still writing the caption; the post goes out once it's in */
    captionPending: Boolean(post.captionTopic),
    kind: post.photos ? "photos" as const : "video" as const,
    photoCount: post.photos ? post.photos.items.length : null,
    jobs: jobs.map((j) => ({
      id: j.id,
      platform: j.platform,
      account: store.account(j.accountId)?.name ?? "(disconnected)",
      state: j.state,
      attempts: j.attempts,
      nextRunAt: j.nextRunAt,
      url: j.resultUrl,
      error: j.error,
    })),
  };
}
