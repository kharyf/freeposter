import type { EditSettings } from "./edit/settings.ts";
import type { PhotoSet } from "./photos.ts";

export const PLATFORMS = ["tiktok", "instagram", "facebook", "x", "youtube"] as const;
export type Platform = (typeof PLATFORMS)[number];

export interface Account {
  id: number;
  platform: Platform;
  externalId: string;
  name: string;
  accessToken: string;
  refreshToken: string | null;
  /** epoch ms; null = does not expire (e.g. Facebook Page tokens) */
  expiresAt: number | null;
  refreshExpiresAt: number | null;
  meta: Record<string, unknown>;
}

/** What a platform hands back after OAuth; one login can yield several accounts (Facebook Pages). */
export type NewAccount = Omit<Account, "id">;

export interface TokenSet {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number | null;
  refreshExpiresAt: number | null;
}

export interface TikTokOptions {
  privacyLevel: string;
  disableComment: boolean;
  disableDuet: boolean;
  disableStitch: boolean;
  brandContent: boolean;
  brandOrganic: boolean;
  /** photo posts only: let TikTok add recommended music (default true) */
  autoAddMusic?: boolean;
  /** the favorited TikTok sound PhonePoster adds on the phone (by its title); never used by the API */
  phoneSound?: string;
}

export interface Post {
  id: number;
  caption: string;
  title: string;
  sourcePath: string;
  sha256: string;
  tiktok: TikTokOptions | null;
  createdAt: number;
  /** epoch ms the post is scheduled to go out; null/absent = as soon as possible */
  scheduledAt?: number | null;
  /** the edit to publish instead of the original, once it is ready and approved */
  editId?: number | null;
  /** Drive posts that were edited: never fall back to the original */
  requireEdit?: boolean;
  /**
   * Set while the AI writes the caption of a post made with a blank one: what the video is called (its title or
   * file name). Its jobs wait until the caption is in. Null/absent once it has a caption.
   */
  captionTopic?: string | null;
  /** the review whose approval made this post (agents can only post through one) */
  reviewId?: number | null;
  /** the exact file that was approved: the runner uploads it as it is, and only while it still has this hash */
  approvedSha256?: string | null;
  /** the Fancy cover of the edit this post publishes: the time of its frame in the video, and the JPEG */
  cover?: { atMs: number; imagePath: string } | null;
  /** who made it: the window, a Drive video, or an approved review */
  origin?: PostOrigin;
  /**
   * Set on a photo post: its images in order and the cover. Its sourcePath is the first image and its sha256 is
   * photoSetSha(photos), so duplicate checks work as for videos. Null/absent on a video post.
   */
  photos?: PhotoSet | null;
}

export type PostOrigin = "window" | "drive" | "review" | "legacy";

export type DriveFileState =
  | "pending" // seen, still uploading (size not yet stable)
  | "queued" // handed to the intake
  | "ignored" | "invalid" | "late"
  | "downloading" | "transcribing" | "processing"
  | "reviewing" // the edit waits for the user's decision (a review, in the window)
  | "held" // a campaign's "post" line names it: the campaign posts it, never its filename
  | "rejected" // the user rejected the edit; nothing posts
  | "unreviewed" // its review expired or couldn't be made; "Send for review again" asks again
  | "scheduled" | "edit_failed" | "failed"
  | "needs_caption" // only in older databases; resume() captions these
  | "cancelled" // its post was cancelled in FreePoster
  | "removed"; // deleted from the Drive folder; found by Sync and taken off the list

/** One video seen in the watched Drive folder, and how far FreePoster got with it. */
/**
 * A Drive file's choices, read from its name once, when it arrived, and kept: renaming a set or changing a default
 * afterwards doesn't move a video that's waiting.
 */
export interface DriveChoice {
  /** the name part, the topic its caption is written about */
  name: string;
  styleId: string | null;
  setId: number;
  raw: boolean;
  /** after this it's late (its set time, or the end of a date with no time) */
  latest: number;
}

export interface DriveFileRecord {
  driveId: string;
  name: string;
  state: DriveFileState;
  size: number;
  md5: string | null;
  scheduledAt: number | null;
  sourcePath: string | null;
  sha256: string | null;
  editId: number | null;
  postId: number | null;
  /** the review of its edit, while one is open or until it's followed up */
  reviewId: number | null;
  title: string | null;
  caption: string | null;
  note: string | null;
  /** when it was uploaded to Drive; the date a name without one posts on */
  uploadedAt: number | null;
  /** what its name chose, fixed when it arrived; null until then */
  choice: DriveChoice | null;
  /** when it was first sent for review by its filename; a file that was is never held by a campaign */
  filenameReviewAt?: number | null;
  /** the campaign holding it (state "held"); it stays held until the user releases it or the campaign is deleted */
  heldBy?: number | null;
  /** when the user released it from its campaign: it goes on by its filename and is never held again */
  releasedAt?: number | null;
  /** the External Resources folder row it arrived in */
  externalId?: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface DriveConnection {
  accessToken: string;
  refreshToken: string;
  expiresAt: number | null;
  email: string;
  folderId: string | null;
  baselineDone: boolean;
  /** Where Drive's change feed left off (null until the first look, and after the folder changes) */
  changesToken: string | null;
  error: string | null;
}

/** rejected: the user turned it down; superseded: replaced by a revised edit (revise_edit). Neither can be posted. */
export type EditState = "queued" | "transcribing" | "editing" | "ready" | "failed" | "rejected" | "superseded";

export interface Edit {
  id: number;
  sourcePath: string;
  sha256: string;
  settings: EditSettings;
  /** editKey(sha256, settings): names the cached output and its render */
  key: string;
  state: EditState;
  progress: number;
  outputPath: string | null;
  durationSec: number | null;
  transcriptPath: string | null;
  error: string | null;
  approvedAt: number | null;
  /** the edit this one revises */
  parentEditId: number | null;
  /** the kept source stretches, as JSON: maps a time in the edit back to the source */
  cutsPath: string | null;
  /** what the Fancy style did and couldn't do, for the review card */
  notes: string[];
  /** the Fancy cover frame (a JPEG) and the time in the edit it shows */
  cover: { path: string; atSec: number } | null;
  createdAt: number;
}

export type JobState = "queued" | "running" | "retry" | "waiting_quota" | "published" | "failed";

export interface Job {
  id: number;
  postId: number;
  accountId: number;
  platform: Platform;
  state: JobState;
  attempts: number;
  nextRunAt: number;
  /** platform-specific checkpoint so a restarted job resumes instead of re-posting */
  progress: Record<string, unknown>;
  resultUrl: string | null;
  error: string | null;
  /** sha256 of the file this job uploaded, recorded just before the upload starts */
  uploadedSha256: string | null;
  updatedAt: number;
}
