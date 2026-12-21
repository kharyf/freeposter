// What happens to a video dropped in the watched Drive folder: read the posting time from its name (or its upload day),
// download it, transcribe it, edit it while the AI providers write its title and caption, then send the edit to the
// user for review in the window. The name also picks
// the editing style and the account set (else the defaults); those are fixed when the file arrives. Approve schedules
// it to that set's accounts at the time in its name (at once if that has passed); Reject posts nothing; Redo
// makes a new edit (FreePoster does it when the reason is one setting and there's no note, the user's agent
// otherwise, with revise_edit) and the new edit comes back for review. A name ending in _RAW was already edited elsewhere: it
// skips the edit and the review, and posts as uploaded (still transcribed for its caption). A video with no speech
// is captioned from its frames, and when that (or the AI) fails it gets the caption #fyp. Every step is saved, so a
// restart picks up where it stopped.
// A file whose name a confirmed campaign's "post" line mentions is "held" once its edit is ready (a _RAW one once
// captioned): it isn't reviewed or scheduled by its filename, the campaign posts it (and its day sets the time, so
// a filename time already past doesn't make it late). It stays held while the campaign is edited, unconfirmed or
// disabled: it leaves the hold only when the user releases it (Campaigns tab) or the campaign is deleted, and then
// goes on by its filename, never on another day than its filename's (after that day it is late). A file already
// reviewing or scheduled when the campaign was confirmed is left be.
// Only the FreePoster folder (External Resources @defaultgoogledrive) posts by filename, to the default set. A file
// from any other folder posts only through a campaign that tags that folder (user, 2026-12-20): it is held for such a
// campaign, with the campaign's account set, or set aside ("ignored") with a note. Released, or left without its
// campaign, it is set aside too: never posted by its filename.
import type { Readable } from "node:stream";
import { accountSets, defaultSetId, defaultTikTok, setAccounts, setToken } from "../accounts.ts";
import { driveFileTaken, holderFor, holderOf, isDefaultFolder, taggingCampaigns, type Campaign } from "../campaigns/store.ts";
import { ExternalStore } from "../resources/external.ts";
import { captionVideo, transcriptText, type CaptionDeps } from "../caption.ts";
import type { Store } from "../db.ts";
import { DEFAULT_EDIT, type EditSettings } from "../edit/settings.ts";
import { allStyles, campaignOnly, defaultStyleId, styleById, styleToken } from "../edit/styles.ts";
import type { Transcript } from "../edit/transcribe.ts";
import { probe } from "../media.ts";
import type { Publisher } from "../platforms/base.ts";
import { saveUpload } from "../posts.ts";
import { SUGGESTED, type ReviewService } from "../review/service.ts";
import type { Review } from "../review/store.ts";
import type { Account, DriveChoice, DriveFileRecord, Platform } from "../types.ts";
import { uploadedAt, type DriveFile } from "./client.ts";
import { parseDriveName, type NameVocabulary } from "./filename.ts";

export interface IntakeDeps extends CaptionDeps {
  download: (driveId: string) => Promise<Readable>;
  /** shared with the edit, so each video is transcribed once */
  transcribe: (sourcePath: string, sha256: string) => Promise<Transcript>;
  /** where an edit waits for the user's decision before anything posts */
  reviews: ReviewService;
  now?: () => number;
}

/** "punch-in zooms off" for the settings change a redo makes. */
const SETTING_NAMES: Record<string, string> = { punchIn: "punch-in zooms", reframe: "speaker framing", audio: "sound clean-up", tighten: "tightening", captions: "captions" };
const describeChange = (change: Record<string, unknown>) =>
  Object.entries(change).map(([k, v]) => `${SETTING_NAMES[k] ?? k} ${v ? "on" : "off"}`).join(", ");

const GRACE_MS = 30 * 60_000;
const YEAR_MS = 365 * 86_400_000;
const DOWNLOAD_RETRY_MS = 5 * 60_000;

const log = (f: Pick<DriveFileRecord, "name">, msg: string) => console.log(`[drive ${f.name}] ${msg}`);

export class Intake {
  store: Store;
  publishers: Record<Platform, Publisher>;
  deps: IntakeDeps;
  now: () => number;
  /** files being worked on in this process, so overlapping calls don't repeat a step */
  busy = new Set<string>();

  constructor(store: Store, publishers: Record<Platform, Publisher>, deps: IntakeDeps) {
    this.store = store;
    this.publishers = publishers;
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    deps.reviews.autoRedo = (r) => this.applyRedo(r);
  }

  /** A new file from the watcher (already recorded as "queued"). */
  async handle(f: DriveFile) {
    if (!this.store.driveFile(f.id)) this.store.upsertDriveFile(f.id, { name: f.name, state: "queued", size: f.size, uploadedAt: uploadedAt(f) });
    await this.advance(f.id);
  }

  /** After a restart: carry on with every file that was part-way through. */
  async resume() {
    this.correctCampaignSets();
    // Older versions held files without a caption for the user to write one; caption them now instead.
    for (const f of this.store.driveFilesIn(["needs_caption"])) this.store.upsertDriveFile(f.driveId, { state: "processing", caption: null, title: null, note: null });
    const open = this.store.driveFilesIn(["queued", "downloading", "transcribing"]);
    // A caption that was being written when FreePoster stopped is written again.
    const uncaptioned = this.store.driveFilesIn(["processing"]).filter((f) => f.caption === null);
    await Promise.all([...open, ...uncaptioned].map((f) => this.advance(f.driveId)));
  }

  /**
   * Runs every few seconds: sends files whose edit and caption are ready for review, follows reviews to their
   * decision, posts _RAW files once captioned, and retries failed downloads.
   */
  async tick() {
    for (const f of this.store.driveFilesIn(["downloading"])) {
      if (!this.busy.has(f.driveId) && this.now() - f.updatedAt > DOWNLOAD_RETRY_MS) void this.advance(f.driveId);
    }
    for (const f of this.store.driveFilesIn(["held"])) {
      if (!this.busy.has(f.driveId)) this.release(f);
    }
    for (const f of this.store.driveFilesIn(["processing"])) {
      if (this.busy.has(f.driveId)) continue;
      if (this.isRaw(f)) {
        if (f.caption !== null && !this.hold(f)) await this.schedule(f);
        continue;
      }
      const edit = f.editId ? this.store.edit(this.follow(f)) : undefined;
      if (!edit || edit.state === "failed") {
        this.store.upsertDriveFile(f.driveId, { state: "edit_failed", note: `the edit failed: ${edit?.error ?? "it is missing"}` });
        continue;
      }
      if (f.caption !== null && edit.state === "ready" && !this.hold(f)) await this.requestReview(this.store.driveFile(f.driveId)!);
    }
    for (const f of this.store.driveFilesIn(["reviewing"])) {
      if (!this.busy.has(f.driveId)) this.followReview(f);
    }
  }

  /**
   * At the point it would go to review (or, _RAW, be scheduled) by its filename. A campaign's post line names it:
   * "held" for the campaign, and nothing goes out by its filename. A file already sent for review by its filename
   * (it's back here after a Redo, or to be sent again) is never held: it carries on by its filename. One whose
   * filename time had passed when it arrived (let through because a campaign held its name then) is late now that
   * none does. A file from a campaign's folder is held or set aside, never let through. True when it stops here.
   */
  private hold(f: DriveFileRecord): boolean {
    const fromCampaignFolder = !isDefaultFolder(this.store, f.externalId);
    if (!fromCampaignFolder && (f.filenameReviewAt || f.releasedAt)) return false;
    const campaign = holderFor(this.store, this.choice(f)?.name ?? "", f.externalId);
    if (campaign === undefined) return fromCampaignFolder ? this.setAside(f, this.asideNote(f)) : this.lateAtArrival(f);
    this.store.upsertDriveFile(f.driveId, { state: "held", heldBy: campaign.id, note: `held by campaign ${campaign.name}` });
    log(f, `held by campaign ${campaign.name}`);
    return true;
  }

  /** The end of its filename's day (the local day of its time, or of its date when it has no time). */
  private filenameDayEnd(f: DriveFileRecord): number | null {
    const latest = this.choice(f)?.latest ?? f.scheduledAt;
    return latest === null ? null : new Date(latest).setHours(23, 59, 59, 999);
  }

  /** Its filename's day is over: it's marked late (true), so it never goes out by its filename on another day. */
  private pastFilenameDay(f: DriveFileRecord, why: string): boolean {
    const end = this.filenameDayEnd(f);
    if (end === null || this.now() <= end) return false;
    this.store.upsertDriveFile(f.driveId, { state: "late", note: `${why}, and its filename's day had passed; nothing was posted by its filename` });
    log(f, `late: ${why} after its filename's day`);
    return true;
  }

  /** Its filename's time had already passed when it reached the folder: it's marked late (true). */
  private lateAtArrival(f: DriveFileRecord): boolean {
    const choice = this.choice(f);
    if (!choice || choice.latest >= (f.uploadedAt ?? f.createdAt) - GRACE_MS) return false;
    this.store.upsertDriveFile(f.driveId, { state: "late", note: "no campaign posts it any more, and its filename's time had already passed when it reached the folder" });
    return true;
  }

  /**
   * A held file stays held, whatever its campaign's state (edited, unconfirmed, disabled), until the user releases it
   * or its campaign is deleted; one a campaign task has taken is never released. A released file carries on by its
   * filename: late if its filename's day has passed (or its filename time had passed when it arrived), else as if
   * never held. An orphan whose name another campaign now posts is held for that one instead.
   */
  private release(f: DriveFileRecord) {
    if (driveFileTaken(this.store, f.driveId)) return;
    let why: string;
    if (f.releasedAt) {
      why = "you released it from its campaign";
    } else {
      const holder = holderOf(this.store, f);
      if (holder) {
        if (f.heldBy == null) this.store.upsertDriveFile(f.driveId, { heldBy: holder.id });
        return;
      }
      const other = holderFor(this.store, this.choice(f)?.name ?? "", f.externalId);
      if (other) {
        this.store.upsertDriveFile(f.driveId, { heldBy: other.id, note: `held by campaign ${other.name}` });
        return;
      }
      why = "the campaign that held it was deleted";
    }
    // A campaign's folder never posts by filename.
    if (!isDefaultFolder(this.store, f.externalId)) {
      const slug = this.folderSlug(f);
      this.setAside(f, `files from @${slug} only post through the campaigns that tag it; nothing was posted`);
      log(f, `set aside: ${why}`);
      return;
    }
    if (this.pastFilenameDay(f, why) || this.lateAtArrival(f)) return;
    this.store.upsertDriveFile(f.driveId, { state: "processing", heldBy: null, note: null });
    log(f, `no longer held by a campaign: ${why}`);
  }

  /** The file's edit, moved on to its newest revision (revise_edit, after a redo); returns its id. */
  private follow(f: DriveFileRecord): number {
    const latest = this.store.latestRevision(f.editId!);
    if (latest !== f.editId) this.store.upsertDriveFile(f.driveId, { editId: latest });
    return latest;
  }

  /** "Send for review again": a new review of the same edit, after the last one expired or couldn't be made. */
  async reviewAgain(driveId: string) {
    const f = this.store.driveFile(driveId);
    if (!f || f.state !== "unreviewed") return;
    this.store.upsertDriveFile(driveId, { state: "processing", reviewId: null, note: null });
    await this.tick();
  }

  /** Where the file's review got to: the post it made, a rejection, a redo, or a review that ended undecided. */
  private followReview(f: DriveFileRecord) {
    const r = f.reviewId === null ? undefined : this.deps.reviews.reviews.get(f.reviewId);
    if (!r) {
      this.store.upsertDriveFile(f.driveId, { state: "processing", reviewId: null });
      return;
    }
    switch (r.state) {
      case "preparing":
      case "pending":
        return;
      case "approved": {
        if (r.postId === null) return; // the review service finishes making the post
        // A name with no time is on time until its day ends.
        const latest = this.choice(f)?.latest ?? f.scheduledAt;
        const late = latest !== null && r.decidedAt !== null && r.decidedAt - latest > 60_000;
        const note = [late ? "approved after its scheduled time; posted at once" : "", f.note ?? ""].filter(Boolean).join("; ") || null;
        this.store.linkDrivePost(f.driveId, r.postId, note);
        log(f, `approved; post ${r.postId}`);
        return;
      }
      case "rejected": {
        const why = [r.reason && r.reason !== "none" ? r.reason : "", r.note ?? ""].filter(Boolean).join(": ");
        this.store.upsertDriveFile(f.driveId, { state: "rejected", note: `you rejected it${why ? ` (${why})` : ""}; nothing was posted` });
        log(f, "rejected");
        return;
      }
      case "redo":
      case "superseded": {
        // A redo (or a revise_edit on its own) makes a newer edit: wait for that one, then review it.
        const latest = f.editId === null ? null : this.store.latestRevision(f.editId);
        if (latest !== null && latest !== f.editId) {
          this.store.upsertDriveFile(f.driveId, { state: "processing", editId: latest, reviewId: null, note: `redoing it (edit ${latest}); it comes back for review` });
          return;
        }
        if (r.state === "superseded") {
          // Replaced by another review of the same edit (an agent asked as well): follow that one.
          const other = this.openReviewFor(f.editId);
          if (other) this.store.upsertDriveFile(f.driveId, { reviewId: other.id });
          else this.store.upsertDriveFile(f.driveId, { state: "unreviewed", note: `its review was closed: ${r.error ?? "the edit changed"}` });
          return;
        }
        const waiting = "Waiting for your agent to make the change you asked for";
        if (!f.note?.startsWith(waiting)) this.store.upsertDriveFile(f.driveId, { note: `${waiting}${r.note ? `: "${r.note}"` : ""}` });
        return;
      }
      case "expired":
      case "failed":
        this.store.upsertDriveFile(f.driveId, {
          state: "unreviewed",
          note: r.state === "expired" ? "its review ended without a decision; send it for review again" : `its review couldn't be made: ${r.error ?? "unknown error"}`,
        });
        return;
    }
  }

  private openReviewFor(editId: number | null): Review | undefined {
    if (editId === null) return undefined;
    return this.deps.reviews.reviews.inState("preparing", "pending").find((x) => x.subjectKind === "edit" && x.subjectId === editId);
  }

  /**
   * A redo of a Drive video's review. With no note and a reason that means one setting (zooms, framing, sound),
   * FreePoster makes the new edit itself; anything else is the agent's to change (revise_edit, from the redo event),
   * and tick() picks up the edit it makes. Returns what FreePoster did, or null.
   */
  applyRedo(r: Review): string | null {
    if (r.subjectKind !== "edit") return null;
    const f = this.store.driveFileForReview(r.id);
    if (!f) return null;
    const edit = this.store.edit(r.subjectId!);
    const change = !r.note && r.reason ? SUGGESTED[r.reason] : undefined;
    if (!edit || !change) return null;
    const next = this.store.createEdit(edit.sourcePath, edit.sha256, { ...edit.settings, ...change }, edit.id);
    if (next.id === edit.id) return null; // already that way: the agent decides what else to change
    this.store.closeEdit(edit.id, "superseded");
    const what = `${describeChange(change)}, edit ${next.id}`;
    this.store.upsertDriveFile(f.driveId, { state: "processing", editId: next.id, reviewId: null, note: `redoing it with ${what}; it comes back for review` });
    log(f, `redo: ${what}`);
    return what;
  }

  /** Makes a new edit after a failed one; the transcript is redone too if that was what failed. */
  async retryEdit(driveId: string) {
    const f = this.store.driveFile(driveId);
    if (!f || f.state !== "edit_failed") return;
    if (!f.sourcePath || !f.sha256) {
      this.store.upsertDriveFile(driveId, { state: "downloading", note: null });
    } else if (f.editId === null) {
      this.store.upsertDriveFile(driveId, { state: "transcribing", note: null });
    } else {
      // "processing" writes the caption too, if it was never written.
      const edit = this.store.createEdit(f.sourcePath, f.sha256, this.editSettings(f));
      this.store.upsertDriveFile(driveId, { state: "processing", editId: edit.id, note: null });
    }
    await this.advance(driveId);
  }

  private async advance(driveId: string) {
    if (this.busy.has(driveId)) return;
    this.busy.add(driveId);
    try {
      for (;;) {
        const f = this.store.driveFile(driveId);
        if (!f) return;
        const next = await this.step(f);
        if (!next) return;
      }
    } finally {
      this.busy.delete(driveId);
    }
  }

  /** Does one step; true when there's another to do right away. */
  private async step(f: DriveFileRecord): Promise<boolean> {
    const id = f.driveId;
    switch (f.state) {
      case "queued": {
        const parsed = parseDriveName(f.name, f.uploadedAt ?? f.createdAt, this.vocabulary());
        if (!parsed.ok) {
          this.store.upsertDriveFile(id, { state: "invalid", note: parsed.reason });
          return false;
        }
        // A campaign's folder posts only through a campaign that tags it and names the file.
        const fromCampaignFolder = !isDefaultFolder(this.store, f.externalId);
        const holder = holderFor(this.store, parsed.name, f.externalId);
        if (fromCampaignFolder && !holder) {
          this.setAside(f, this.asideNote(f, parsed.name));
          return false;
        }
        // The style and set are decided now and kept, whatever happens to the defaults while it waits. A name no
        // longer picks a set: the FreePoster folder's files take the default set, a campaign's folder its campaign's.
        const choice: DriveChoice = {
          name: parsed.name,
          styleId: parsed.raw ? null : (parsed.styleId ?? defaultStyleId(this.store)),
          setId: fromCampaignFolder ? this.campaignSet(holder!) : defaultSetId(this.store),
          raw: parsed.raw,
          latest: parsed.latest,
        };
        const empty = this.emptySetReason(choice.setId);
        if (empty) {
          this.store.upsertDriveFile(id, { state: "invalid", choice, scheduledAt: parsed.at, note: empty });
          return false;
        }
        const now = this.now();
        // A campaign's post line names it: the campaign's day sets its time, so its filename's can't make it late.
        if (!holder && parsed.latest < now - GRACE_MS) {
          const when = parsed.latest === parsed.at ? `its time (${new Date(parsed.at).toLocaleString()})` : `its date (${new Date(parsed.at).toLocaleDateString()})`;
          this.store.upsertDriveFile(id, { state: "late", choice, scheduledAt: parsed.at, note: `${when} had already passed when it reached the folder` });
          return false;
        }
        if (parsed.at > now + YEAR_MS) {
          this.store.upsertDriveFile(id, { state: "invalid", choice, scheduledAt: parsed.at, note: "posts can be scheduled up to a year ahead" });
          return false;
        }
        this.store.upsertDriveFile(id, { state: "downloading", choice, scheduledAt: Math.max(parsed.at, now), note: null });
        return true;
      }
      case "downloading": {
        try {
          log(f, "downloading");
          const saved = await saveUpload(await this.deps.download(id), f.name);
          this.store.upsertDriveFile(id, { state: "transcribing", sourcePath: saved.path, sha256: saved.sha256, note: null });
          return true;
        } catch (err) {
          // Stays "downloading"; tick() tries again in a few minutes.
          this.store.upsertDriveFile(id, { note: `download failed, will try again: ${(err as Error).message}` });
          return false;
        }
      }
      case "transcribing": {
        let transcript: Transcript;
        try {
          log(f, "transcribing");
          transcript = await this.deps.transcribe(f.sourcePath!, f.sha256!);
        } catch (err) {
          // The edit needs the transcript; a _RAW video only wanted it for the caption, so it goes on without.
          if (!this.isRaw(f)) {
            this.store.upsertDriveFile(id, { state: "edit_failed", note: (err as Error).message });
            return false;
          }
          log(f, `transcription failed, captioning from frames: ${(err as Error).message}`);
          transcript = { words: [], language: null };
        }
        // The edit worker picks this up and runs alongside the caption writing below. A _RAW video gets no edit.
        const editId = this.isRaw(f) ? null : this.store.createEdit(f.sourcePath!, f.sha256!, this.editSettings(f)).id;
        this.store.upsertDriveFile(id, { state: "processing", editId });
        await this.caption(this.store.driveFile(id)!, transcript);
        return false;
      }
      case "processing":
        if (f.caption === null) await this.caption(f, await this.deps.transcribe(f.sourcePath!, f.sha256!).catch(() => ({ words: [], language: null })));
        return false;
      default:
        return false;
    }
  }

  /**
   * Always ends with a title and caption: from the speech, or from the frames when nobody speaks, or else the
   * fallback (#fyp), with a note saying why. The text can still be changed under Upcoming before it posts.
   */
  private async caption(f: DriveFileRecord, transcript: Transcript) {
    const text = await captionVideo(
      { topic: this.choice(f)?.name ?? f.name, transcript: transcriptText(transcript), sourcePath: f.sourcePath!, accounts: this.accounts(f) },
      this.deps,
      (m) => log(f, m),
    );
    this.store.upsertDriveFile(f.driveId, text);
  }

  /** A campaign's account set (its own, else the default set). */
  private campaignSet(c: Campaign): number {
    return c.accountSetId ?? defaultSetId(this.store);
  }

  /** The @slug of the folder row a file came from. */
  private folderSlug(f: DriveFileRecord): string {
    return f.externalId == null ? "defaultgoogledrive" : new ExternalStore(this.store).get(f.externalId)?.slug ?? `folder ${f.externalId}`;
  }

  /** Why a file from a campaign's folder has no campaign to post it. */
  private asideNote(f: DriveFileRecord, name = this.choice(f)?.name ?? f.name): string {
    const slug = this.folderSlug(f);
    if (f.externalId == null || !taggingCampaigns(this.store, f.externalId).length) return `no campaign tags @${slug}, so FreePoster doesn't post from it`;
    return `no campaign that tags @${slug} has a Drive row named ${name}; files from @${slug} only post through those campaigns`;
  }

  /** Sets a file from a campaign's folder aside, with why: it's never posted by its filename. True (it stops here). */
  private setAside(f: DriveFileRecord, note: string): boolean {
    this.store.upsertDriveFile(f.driveId, { state: "ignored", heldBy: null, note });
    log(f, `set aside: ${note}`);
    return true;
  }

  /**
   * Once per start: a held (or campaign-posted) file from a campaign's folder that was given another account set
   * than its campaign's (before files from a campaign's folder took their campaign's set) gets its campaign's.
   */
  private correctCampaignSets() {
    for (const f of this.store.driveFilesIn(["held", "scheduled"])) {
      if (isDefaultFolder(this.store, f.externalId) || f.heldBy == null || !f.choice) continue;
      const c = holderOf(this.store, f);
      if (!c) continue;
      const setId = this.campaignSet(c);
      if (f.choice.setId !== setId) this.store.upsertDriveFile(f.driveId, { choice: { ...f.choice, setId } });
    }
  }

  /** The editing styles and account sets a filename may name, by the word it uses for each. */
  vocabulary(): NameVocabulary {
    return {
      styles: allStyles(this.store).map((s) => ({ id: s.id, token: styleToken(s), ...(campaignOnly(s) ? { campaignOnly: true as const } : {}) })),
      sets: accountSets(this.store).map((s) => ({ id: s.id, token: setToken(s.name) })),
    };
  }

  /**
   * What the file's name chose, as fixed when it arrived. A file already on its way before names carried a style
   * and set is read by the older rules, with the defaults as they are then, and that is kept from then on.
   */
  private choice(f: DriveFileRecord): DriveChoice | null {
    if (f.choice) return f.choice;
    if (f.state === "queued") return null;
    const parsed = parseDriveName(f.name, f.uploadedAt ?? f.createdAt);
    if (!parsed.ok) return null;
    const choice: DriveChoice = {
      name: parsed.name,
      styleId: parsed.raw ? null : defaultStyleId(this.store),
      setId: defaultSetId(this.store),
      raw: parsed.raw,
      latest: parsed.latest,
    };
    this.store.upsertDriveFile(f.driveId, { choice });
    f.choice = choice;
    return choice;
  }

  /** The name ends in _RAW: already edited elsewhere, so it posts as uploaded. */
  private isRaw(f: DriveFileRecord) {
    return this.choice(f)?.raw ?? false;
  }

  /** The edit its style makes. */
  private editSettings(f: DriveFileRecord): EditSettings {
    return styleById(this.store, this.choice(f)?.styleId)?.settings ?? DEFAULT_EDIT;
  }

  /** Why a post to this set can't go anywhere, or null when it can. */
  private emptySetReason(setId: number): string | null {
    const set = accountSets(this.store).find((s) => s.id === setId);
    if (!set) return "its account set no longer exists";
    if (!setAccounts(this.store, setId).length) return `the account set ${setToken(set.name)} has no accounts to post to`;
    return null;
  }

  private setIdOf(f: DriveFileRecord) {
    return this.choice(f)?.setId ?? defaultSetId(this.store);
  }

  /** Where this Drive video posts: the accounts in the set its name chose (else the default set). */
  accounts(f: DriveFileRecord): Account[] {
    return setAccounts(this.store, this.setIdOf(f));
  }

  /** The set's accounts that can take a video this long, with a note for each that can't; null when there are none. */
  private targets(f: DriveFileRecord, sec: number, edited: boolean): { to: Account[]; notes: string[] } | null {
    const empty = this.emptySetReason(this.setIdOf(f));
    if (empty) {
      this.store.upsertDriveFile(f.driveId, { state: "failed", note: empty });
      return null;
    }
    const chosen = this.accounts(f);
    const notes: string[] = [];
    const to = chosen.filter((a) => {
      const p = this.publishers[a.platform];
      if (this.store.alreadyPublished(f.sha256!, a.id)) {
        notes.push(`${p.label} (${a.name}): this video was already posted there`);
        return false;
      }
      if (sec > p.maxDurationSec(a) + 0.05 || sec < p.minDurationSec) {
        notes.push(`${p.label} (${a.name}): takes ${p.minDurationSec}–${p.maxDurationSec(a)}s; the ${edited ? "edited " : ""}video is ${sec.toFixed(1)}s`);
        return false;
      }
      return true;
    });
    if (!to.length) {
      this.store.upsertDriveFile(f.driveId, { state: "failed", note: `no account could take it. ${notes.join("; ")}` });
      return null;
    }
    return { to, notes };
  }

  /**
   * Sends the ready edit to the user. The review covers the exact file, the accounts, the caption and the time;
   * only their approval makes the post (the review service makes it, and followReview() records it here).
   */
  private async requestReview(f: DriveFileRecord) {
    const edit = this.store.edit(f.editId!)!;
    const open = this.openReviewFor(edit.id);
    if (open) {
      // An agent already asked about this edit: that review is the one the user answers.
      this.store.upsertDriveFile(f.driveId, { state: "reviewing", reviewId: open.id, filenameReviewAt: f.filenameReviewAt ?? this.now() });
      return;
    }
    const target = this.targets(f, edit.durationSec ?? 0, true);
    if (!target) return;
    this.busy.add(f.driveId);
    try {
      const review = await this.deps.reviews.request({
        subject: { kind: "edit", id: edit.id },
        accountIds: target.to.map((a) => a.id),
        caption: f.caption!,
        title: f.title ?? "",
        // A time still ahead posts then; one already reached (a name with no time, or a slow edit) posts on approval.
        scheduledAt: f.scheduledAt !== null && f.scheduledAt > this.now() ? f.scheduledAt : null,
        tiktok: target.to.some((a) => a.platform === "tiktok") ? defaultTikTok(this.store) : null,
        allowDuplicate: false,
        via: "drive",
        expireAtSchedule: false,
      });
      this.store.upsertDriveFile(f.driveId, { state: "reviewing", reviewId: review.id, note: target.notes.join("; ") || null, filenameReviewAt: f.filenameReviewAt ?? this.now() });
      log(f, `edit ${edit.id} sent for review (review ${review.id})`);
    } catch (err) {
      this.store.upsertDriveFile(f.driveId, { state: "unreviewed", note: `it couldn't be sent for review: ${(err as Error).message}` });
    } finally {
      this.busy.delete(f.driveId);
    }
  }

  /** A _RAW name: the video posts as uploaded, with no edit or review (it was edited, and seen, elsewhere). */
  private async schedule(f: DriveFileRecord) {
    let sec: number;
    this.busy.add(f.driveId);
    try {
      sec = (await probe(f.sourcePath!)).durationSec;
    } catch (err) {
      this.store.upsertDriveFile(f.driveId, { state: "failed", note: (err as Error).message });
      return;
    } finally {
      this.busy.delete(f.driveId);
    }
    // Released from a campaign: it never posts by its filename on another day than its filename's.
    if (f.releasedAt && this.pastFilenameDay(f, "you released it from its campaign")) return;
    const target = this.targets(f, sec, false);
    if (!target) return;
    const { to, notes } = target;
    const now = this.now();
    const at = Math.max(f.scheduledAt ?? now, now);
    // A name with no time is on time until its day ends.
    const latest = this.choice(f)?.latest ?? f.scheduledAt;
    if (latest !== null && now - latest > 60_000) notes.unshift("the caption finished after the scheduled time; posted late");
    const postId = this.store.createDrivePost(f.driveId, {
      caption: f.caption!,
      title: f.title ?? "",
      sourcePath: f.sourcePath!,
      sha256: f.sha256!,
      tiktok: to.some((a) => a.platform === "tiktok") ? defaultTikTok(this.store) : null,
      scheduledAt: at,
      editId: null,
      requireEdit: false,
      origin: "drive",
    }, to.map((a) => a.id), notes.join("; ") || null);
    if (postId) log(f, `scheduled as post ${postId} for ${new Date(at).toLocaleString()}`);
  }
}
