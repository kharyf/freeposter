// Reviews: the only way an agent gets a video posted. One row per request; the user approves, rejects or asks for
// a redo in the window (or through the same API the window uses). Every change of state is one guarded UPDATE from
// 'pending', so a second click or two callers racing can decide a review only once.
import type { Store } from "../db.ts";
import type { PhotoSet } from "../photos.ts";
import type { TikTokOptions } from "../types.ts";

// Databases made before reviews were window-only still have columns for the cards sent to a chat app (view_path,
// step, card_* and so on); nothing reads or writes them any more, and they all default to NULL or 0.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS reviews (
  id INTEGER PRIMARY KEY,
  subject_kind TEXT NOT NULL,
  subject_id INTEGER,
  revision INTEGER NOT NULL DEFAULT 1,
  source_path TEXT NOT NULL,
  master_path TEXT,
  master_sha256 TEXT,
  duration_sec REAL,
  draft TEXT NOT NULL,
  state TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  requested_via TEXT NOT NULL,
  decided_at INTEGER,
  decided_via TEXT,
  reason TEXT,
  note TEXT,
  at_sec REAL,
  post_id INTEGER,
  error TEXT,
  auto INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS reviews_one_open ON reviews(subject_kind, subject_id) WHERE state IN ('preparing', 'pending');
CREATE INDEX IF NOT EXISTS reviews_state ON reviews(state);
`;

/**
 * preparing: making the exact file and writing the caption; pending: waiting for the user;
 * approved / rejected / redo: the user decided; superseded: a newer version or request replaced it;
 * expired: nobody decided in time; failed: it couldn't be prepared, or could no longer be posted when approved.
 */
export type ReviewState = "preparing" | "pending" | "approved" | "rejected" | "redo" | "superseded" | "expired" | "failed";
export const REVIEW_STATES: ReviewState[] = ["preparing", "pending", "approved", "rejected", "redo", "superseded", "expired", "failed"];
export const OPEN_STATES: ReviewState[] = ["preparing", "pending"];

/** photos: a campaign's photo carousel (its images are in the draft) */
export type SubjectKind = "edit" | "production" | "file" | "photos";

export const REASONS = { c: "cuts", k: "captions", f: "framing", s: "sound", z: "zooms", o: "other", n: "none" } as const;
export type Reason = (typeof REASONS)[keyof typeof REASONS];
export const isReason = (r: unknown): r is Reason => Object.values(REASONS).includes(r as Reason);

/** Everything about the post the review covers: approving it posts exactly this. */
export interface ReviewDraft {
  accountIds: number[];
  caption: string;
  title: string;
  scheduledAt: number | null;
  tiktok: TikTokOptions | null;
  allowDuplicate: boolean;
  /** set while the caption is still to be written (see captionTopicFor) */
  captionTopic: string | null;
  /** a campaign video made to keep, not post: approving keeps it in the library under this name and makes no post */
  keep?: string | null;
  /**
   * A campaign video whose types (these) may post without approval: once its file is made, it's approved by them
   * if they still all allow it then (see mayPostUnseen); otherwise it waits for the user like any review.
   */
  autoTypes?: number[];
  /** a photo post (subject "photos"): its images in order and the cover; approving posts exactly these */
  photos?: PhotoSet;
  /** a sound from the user's sound library, mixed into the video when its exact file is made */
  sound?: string;
  /** the post goes through PhonePoster, so photos need no R2 hosting */
  viaPhonePoster?: boolean;
  /** a campaign's video: one too long for some of its accounts still goes to the others (see Draft.allowTooLong) */
  allowTooLong?: boolean;
}

export interface Review {
  id: number;
  subjectKind: SubjectKind;
  subjectId: number | null;
  revision: number;
  sourcePath: string;
  masterPath: string | null;
  masterSha256: string | null;
  durationSec: number | null;
  draft: ReviewDraft;
  state: ReviewState;
  expiresAt: number;
  /** drive / campaign: Drive intake or the campaign worker sent its own edit, and follows the decision itself */
  requestedVia: "agent" | "window" | "drive" | "campaign";
  decidedAt: number | null;
  /** type: nobody decided; the video's types allow posting without approval (auto) */
  decidedVia: "window" | "type" | null;
  reason: Reason | null;
  note: string | null;
  atSec: number | null;
  postId: number | null;
  error: string | null;
  /** approved by its types, unseen by the user */
  auto: boolean;
  createdAt: number;
  updatedAt: number;
}

const toReview = (r: any): Review => ({
  id: r.id, subjectKind: r.subject_kind, subjectId: r.subject_id, revision: r.revision, sourcePath: r.source_path,
  masterPath: r.master_path, masterSha256: r.master_sha256, durationSec: r.duration_sec,
  draft: JSON.parse(r.draft), state: r.state, expiresAt: r.expires_at, requestedVia: r.requested_via,
  decidedAt: r.decided_at, decidedVia: r.decided_via,
  reason: r.reason, note: r.note, atSec: r.at_sec, postId: r.post_id, error: r.error, auto: Boolean(r.auto), createdAt: r.created_at, updatedAt: r.updated_at,
});

export interface Decision {
  via: "window";
  reason?: Reason | null;
  note?: string | null;
  atSec?: number | null;
}

export class ReviewStore {
  store: Store;

  constructor(store: Store) {
    this.store = store;
    store.db.exec(SCHEMA);
    // Databases made before types could approve a campaign video.
    const columns = store.db.prepare("PRAGMA table_info(reviews)").all() as { name: string }[];
    if (!columns.some((c) => c.name === "auto")) store.db.exec("ALTER TABLE reviews ADD COLUMN auto INTEGER NOT NULL DEFAULT 0");
  }

  get db() {
    return this.store.db;
  }

  /** A new review; any open review of the same subject is superseded (only one can be open at a time). */
  create(f: { subjectKind: SubjectKind; subjectId: number | null; revision: number; sourcePath: string; draft: ReviewDraft; expiresAt: number; requestedVia: Review["requestedVia"] }): { review: Review; superseded: number[] } {
    const now = Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const old = f.subjectId === null ? [] : (this.db
        .prepare("SELECT id FROM reviews WHERE subject_kind = ? AND subject_id = ? AND state IN ('preparing', 'pending')")
        .all(f.subjectKind, f.subjectId) as { id: number }[]).map((r) => r.id);
      for (const id of old) this.db.prepare("UPDATE reviews SET state = 'superseded', updated_at = ? WHERE id = ?").run(now, id);
      const { lastInsertRowid } = this.db
        .prepare(`INSERT INTO reviews (subject_kind, subject_id, revision, source_path, draft, state, expires_at, requested_via, created_at, updated_at)
                  VALUES (?, ?, ?, ?, ?, 'preparing', ?, ?, ?, ?)`)
        .run(f.subjectKind, f.subjectId, f.revision, f.sourcePath, JSON.stringify(f.draft), f.expiresAt, f.requestedVia, now, now);
      this.db.exec("COMMIT");
      return { review: this.get(Number(lastInsertRowid))!, superseded: old };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  get(id: number): Review | undefined {
    const r = this.db.prepare("SELECT * FROM reviews WHERE id = ?").get(id);
    return r ? toReview(r) : undefined;
  }

  recent(limit = 20): Review[] {
    return this.db.prepare("SELECT * FROM reviews ORDER BY id DESC LIMIT ?").all(limit).map(toReview);
  }

  inState(...states: ReviewState[]): Review[] {
    return this.db.prepare(`SELECT * FROM reviews WHERE state IN (${states.map(() => "?").join(",")}) ORDER BY id`).all(...states).map(toReview);
  }

  /** The review of this post (one post per review). */
  forPost(postId: number): Review | undefined {
    const r = this.db.prepare("SELECT * FROM reviews WHERE post_id = ?").get(postId);
    return r ? toReview(r) : undefined;
  }

  /** The exact file is made and the caption written: the review now waits for the user. */
  prepared(id: number, f: { masterPath: string; masterSha256: string; durationSec: number; draft: ReviewDraft }): boolean {
    const { changes } = this.db
      .prepare(`UPDATE reviews SET state = 'pending', master_path = ?, master_sha256 = ?, duration_sec = ?, draft = ?, updated_at = ?
                WHERE id = ? AND state = 'preparing'`)
      .run(f.masterPath, f.masterSha256, f.durationSec, JSON.stringify(f.draft), Date.now(), id);
    return changes > 0;
  }

  /**
   * The exact file is made and the video's types allow it to post unseen: approved by them in the same step, so it
   * never waits. True only for the call that moved it out of 'preparing'.
   */
  preparedAutoApproved(id: number, f: { masterPath: string; masterSha256: string; durationSec: number; draft: ReviewDraft }): boolean {
    const now = Date.now();
    const { changes } = this.db
      .prepare(`UPDATE reviews SET state = 'approved', auto = 1, decided_via = 'type', decided_at = ?, master_path = ?, master_sha256 = ?,
                duration_sec = ?, draft = ?, updated_at = ? WHERE id = ? AND state = 'preparing'`)
      .run(now, f.masterPath, f.masterSha256, f.durationSec, JSON.stringify(f.draft), now, id);
    return changes > 0;
  }

  /** Closes an open review without a decision (superseded, expired, or it failed). */
  close(id: number, state: "superseded" | "expired" | "failed", error: string | null = null): boolean {
    const { changes } = this.db
      .prepare("UPDATE reviews SET state = ?, error = ?, updated_at = ? WHERE id = ? AND state IN ('preparing', 'pending')")
      .run(state, error, Date.now(), id);
    return changes > 0;
  }

  /**
   * The user's decision. True only for the call that moved it out of 'pending': a second click, or a decision on a
   * review that was superseded or expired meanwhile, changes nothing.
   */
  decide(id: number, to: "approved" | "rejected" | "redo", d: Decision): boolean {
    const now = Date.now();
    const { changes } = this.db
      .prepare("UPDATE reviews SET state = ?, decided_at = ?, decided_via = ?, reason = ?, note = ?, at_sec = ?, updated_at = ? WHERE id = ? AND state = 'pending'")
      .run(to, now, d.via, d.reason ?? null, d.note ?? null, d.atSec ?? null, now, id);
    return changes > 0;
  }

  /** An approved review whose post couldn't be made: it stays approved (the user did approve), with the reason. */
  approvedButFailed(id: number, error: string) {
    this.db.prepare("UPDATE reviews SET state = 'failed', error = ?, updated_at = ? WHERE id = ? AND state = 'approved' AND post_id IS NULL").run(error, Date.now(), id);
  }

  setPost(id: number, postId: number) {
    this.db.prepare("UPDATE reviews SET post_id = ?, updated_at = ? WHERE id = ?").run(postId, Date.now(), id);
  }
}
