import "./isolated-home.ts"; // first: downloads land in a throwaway data/ folder
import assert from "node:assert/strict";
import { createReadStream } from "node:fs";
import { before, test } from "node:test";
import { createAccountSet, placeInSet, setDefaultSet, type AccountSet } from "../src/accounts.ts";
import { calendar } from "../src/calendar.ts";
import { Intake, type IntakeDeps } from "../src/drive/intake.ts";
import { DEFAULT_EDIT } from "../src/edit/settings.ts";
import type { DriveFile } from "../src/drive/client.ts";
import { publishers } from "../src/platforms/index.ts";
import type { Transcript } from "../src/edit/transcribe.ts";
import { ReviewService } from "../src/review/service.ts";
import { AnalyticsStore } from "../src/analytics/store.ts";
import { DAYS, type CompiledCampaign, type PostInstruction } from "../src/campaigns/spec.ts";
import { CampaignStore, releaseHeldFile } from "../src/campaigns/store.ts";
import { ExternalStore } from "../src/resources/external.ts";
import { CampaignWorker, dayKey, localAt } from "../src/campaigns/worker.ts";
import { ProductionStore } from "../src/produce/store.ts";
import { account, newStore, tmp, verticalSilent } from "./helpers.ts";

const MIN = 60_000;
let clip: string;
before(() => { clip = verticalSilent(tmp(), 4); });

/** "Name_m.d.yy_h.mm.am" for a local time. */
function driveName(name: string, at: number) {
  const d = new Date(at);
  const h = d.getHours() % 12 || 12;
  return `${name}_${d.getMonth() + 1}.${d.getDate()}.${String(d.getFullYear()).slice(2)}_${h}.${String(d.getMinutes()).padStart(2, "0")}.${d.getHours() < 12 ? "am" : "pm"}.mp4`;
}

const words: Transcript = { words: [{ text: "Gatekeeping", start: 0.2, end: 0.9 }, { text: "matters.", start: 1.0, end: 1.6 }], language: null };

type Caption = (input: Parameters<IntakeDeps["writeCaption"]>[0]) => Promise<{ title: string; caption: string } | null>;

function setup(opts: { transcript?: Transcript; caption?: Caption; frames?: IntakeDeps["frames"]; platforms?: ("x" | "tiktok" | "facebook")[] } = {}) {
  const store = newStore();
  const accts = (opts.platforms ?? ["x", "tiktok"]).map((p) => store.upsertAccount(account(p)));
  const clock = { now: new Date().setSeconds(0, 0) };
  const reviews = new ReviewService(store, { publishers, runner: { tick() {} }, dir: tmp() });
  const deps: IntakeDeps = {
    download: async () => createReadStream(clip),
    transcribe: async () => opts.transcript ?? words,
    writeCaption: opts.caption ?? (async () => ({ title: "Why gatekeeping matters", caption: "Gatekeeping matters. #gatekeeping" })),
    frames: opts.frames ?? (async () => [Buffer.from("a frame")]),
    reviews,
    now: () => clock.now,
  };
  const intake = new Intake(store, publishers, deps);
  const file = (name: string, id = "f1", uploadedAt = clock.now): DriveFile => ({ id, name, mimeType: "video/mp4", size: 1, md5Checksum: "m", createdTime: new Date(uploadedAt).toISOString() });
  /** The worker finished the edit (stand-in for EditWorker). */
  const finishEdit = (driveId: string, durationSec = 3) => {
    const editId = store.driveFile(driveId)!.editId!;
    store.updateEdit(editId, { state: "ready", outputPath: clip, durationSec, progress: 1 });
  };
  const posts = () => (store.db.prepare("SELECT COUNT(*) AS n FROM posts").get() as { n: number }).n;
  /** The edit went to review; the review is made ready (the exact file) and returned. */
  const reviewOf = async (driveId = "f1") => {
    await intake.tick();
    const f = store.driveFile(driveId)!;
    assert.equal(f.state, "reviewing", f.note ?? "");
    await reviews.tick();
    const r = reviews.reviews.get(f.reviewId!)!;
    assert.equal(r.state, "pending", r.error ?? "");
    assert.equal(r.subjectKind, "edit");
    assert.equal(r.subjectId, f.editId);
    assert.equal(r.requestedVia, "drive");
    return r;
  };
  /** The user taps Approve; the intake records the post the review made. */
  const approve = async (driveId = "f1") => {
    const r = await reviewOf(driveId);
    const out = await reviews.approve(r.id, { via: "window" });
    assert.ok(out.ok, out.message);
    await intake.tick();
    return reviews.reviews.get(r.id)!;
  };
  return { store, accts, clock, deps, intake, reviews, file, finishEdit, posts, reviewOf, approve };
}

test("valid file's edit waits for review; approving schedules the exact file at the filename time with SELF_ONLY TikTok", async () => {
  const { store, clock, intake, file, finishEdit, posts, approve } = setup();
  const at = clock.now + 2 * 60 * MIN;
  await intake.handle(file(driveName("Gatekeeping", at)));
  const rec = store.driveFile("f1")!;
  assert.equal(rec.state, "processing", rec.note ?? "");
  assert.equal(rec.scheduledAt, at);
  assert.equal(rec.title, "Why gatekeeping matters");
  await intake.tick();
  assert.equal(posts(), 0, "the edit isn't ready yet");

  finishEdit("f1");
  await intake.tick();
  assert.equal(store.driveFile("f1")!.state, "reviewing");
  assert.equal(posts(), 0, "nothing posts before the user approves");
  assert.equal(store.edit(store.driveFile("f1")!.editId!)!.approvedAt, null, "Drive edits aren't approved by themselves any more");
  const r = await approve();
  const done = store.driveFile("f1")!;
  assert.equal(done.state, "scheduled", done.note ?? "");
  assert.equal(done.postId, r.postId);
  const post = store.post(done.postId!)!;
  assert.equal(post.scheduledAt, at);
  assert.equal(post.reviewId, r.id);
  assert.equal(post.approvedSha256, r.masterSha256, "the post uploads exactly the file that was reviewed");
  assert.equal(post.sourcePath, r.masterPath);
  assert.equal(post.caption, "Gatekeeping matters. #gatekeeping");
  assert.equal(post.tiktok!.privacyLevel, "SELF_ONLY");
  assert.equal(post.tiktok!.brandContent, false);
  assert.equal(post.tiktok!.brandOrganic, false);
  assert.ok(store.edit(done.editId!)!.approvedAt, "approving the review approves the edit");
  assert.equal(store.jobsForPost(post.id).length, 2);
  assert.equal(store.jobsForPost(post.id)[0].nextRunAt, at);
});

test("a _RAW file skips the edit and posts the video as uploaded", async () => {
  const { store, clock, intake, file, posts } = setup();
  const at = clock.now + 2 * 60 * MIN;
  await intake.handle(file(driveName("Gatekeeping", at).replace(".mp4", "_RAW.mp4")));
  const rec = store.driveFile("f1")!;
  assert.equal(rec.state, "processing", rec.note ?? "");
  assert.equal(rec.editId, null, "no edit is made");
  assert.equal(rec.title, "Why gatekeeping matters", "the caption is still written from the transcript");
  await intake.tick();
  assert.equal(posts(), 1);
  const done = store.driveFile("f1")!;
  assert.equal(done.state, "scheduled", done.note ?? "");
  assert.equal(done.note, null);
  const post = store.post(done.postId!)!;
  assert.equal(post.scheduledAt, at);
  assert.equal(post.editId, null);
  assert.equal(post.requireEdit, false);
  assert.equal(post.sourcePath, done.sourcePath);
  assert.equal(store.jobsForPost(post.id).length, 2);
});

test("a _RAW file is checked against each platform's limits at its own length", async () => {
  const { store, clock, intake, file } = setup({ platforms: ["x", "facebook"] });
  await intake.handle(file(driveName("Short", clock.now + 60 * MIN).replace(".mp4", "_raw.mp4")));
  await intake.tick();
  const rec = store.driveFile("f1")!;
  assert.equal(rec.state, "scheduled", rec.note ?? "");
  assert.deepEqual(store.jobsForPost(rec.postId!).map((j) => j.platform).sort(), ["facebook", "x"], "the 4 s clip fits both");
});

test("a _RAW file with no speech is captioned from its frames and posts as uploaded", async () => {
  const seen: Parameters<Caption>[0][] = [];
  const { store, intake, file } = setup({
    transcript: { words: [], language: null },
    caption: async (input) => (seen.push(input), { title: "Sleep tips", caption: "Sleep better. #sleep" }),
  });
  await intake.handle(file("Music_RAW.mp4"));
  assert.equal(seen[0].transcript, "");
  assert.equal(seen[0].frames!.length, 1);
  await intake.tick();
  const rec = store.driveFile("f1")!;
  assert.equal(rec.state, "scheduled", rec.note ?? "");
  const post = store.post(rec.postId!)!;
  assert.equal(post.editId, null);
  assert.equal(post.caption, "Sleep better. #sleep");
});

test("a _RAW file whose transcription fails is still captioned and posted", async () => {
  const { store, deps, file } = setup();
  deps.transcribe = async () => { throw new Error("transcription failed: no model"); };
  const intake = new Intake(store, publishers, deps);
  await intake.handle(file("Clip_RAW.mp4"));
  await intake.tick();
  const rec = store.driveFile("f1")!;
  assert.equal(rec.state, "scheduled", rec.note ?? "");
  assert.equal(rec.caption, "Gatekeeping matters. #gatekeeping");
});

test("TikTok interaction settings come from the Drive settings, privacy never does", async () => {
  const { store, clock, intake, file, finishEdit, approve } = setup();
  store.setPref("defaults.tiktok", { allowComment: false, allowDuet: true, allowStitch: false, privacyLevel: "PUBLIC_TO_EVERYONE" });
  await intake.handle(file(driveName("T", clock.now + 60 * MIN)));
  finishEdit("f1");
  await approve();
  const post = store.post(store.driveFile("f1")!.postId!)!;
  assert.deepEqual(post.tiktok, { privacyLevel: "SELF_ONLY", disableComment: true, disableDuet: false, disableStitch: true, brandContent: false, brandOrganic: false });
});

test("invalid name and late file are not posted", async () => {
  const { store, clock, intake, file, posts } = setup();
  await intake.handle(file("Gatekeeping_2.30.26_5.30.pm.mp4", "bad"));
  assert.equal(store.driveFile("bad")!.state, "invalid");
  assert.match(store.driveFile("bad")!.note!, /not a real date/);
  await intake.handle(file(driveName("Old", clock.now - 2 * 60 * MIN), "late"));
  assert.equal(store.driveFile("late")!.state, "late");
  await intake.handle(file(driveName("Far", clock.now + 400 * 24 * 60 * MIN), "far"));
  assert.equal(store.driveFile("far")!.state, "invalid");
  assert.match(store.driveFile("far")!.note!, /year/);
  await intake.tick();
  assert.equal(posts(), 0);
});

test("within grace posts as soon as it's approved", async () => {
  const { store, clock, intake, file, finishEdit, approve } = setup();
  await intake.handle(file(driveName("Soon", clock.now - 10 * MIN)));
  finishEdit("f1");
  const r = await approve();
  assert.equal(r.draft.scheduledAt, null, "its time has come: the review says it posts on approval");
  assert.equal(store.post(store.driveFile("f1")!.postId!)!.scheduledAt, null);
});

test("edit still running at scheduled time waits and never posts original", async () => {
  const { store, clock, intake, file, finishEdit, posts, approve } = setup();
  const at = clock.now + 5 * MIN;
  await intake.handle(file(driveName("Slow", at)));
  clock.now = at + 20 * MIN;
  await intake.tick();
  assert.equal(posts(), 0, "no post while the edit is unfinished, even past its time");
  finishEdit("f1");
  const r = await approve();
  assert.equal(posts(), 1);
  const rec = store.driveFile("f1")!;
  const post = store.post(rec.postId!)!;
  assert.notEqual(post.sourcePath, rec.sourcePath, "the reviewed edit posts, not the original");
  assert.equal(post.approvedSha256, r.masterSha256);
  assert.equal(post.scheduledAt, null, "past its time: it posts once approved");
});

test("failed edit holds edit_failed and retry resumes", async () => {
  const { store, clock, intake, file, posts } = setup();
  await intake.handle(file(driveName("Broken", clock.now + 60 * MIN)));
  store.updateEdit(store.driveFile("f1")!.editId!, { state: "failed", error: "ffmpeg exploded" });
  await intake.tick();
  assert.equal(store.driveFile("f1")!.state, "edit_failed");
  assert.match(store.driveFile("f1")!.note!, /ffmpeg exploded/);
  assert.equal(posts(), 0);
  const failedEdit = store.driveFile("f1")!.editId;
  await intake.retryEdit("f1");
  const rec = store.driveFile("f1")!;
  assert.equal(rec.state, "processing");
  assert.notEqual(rec.editId, failedEdit);
  assert.equal(store.edit(rec.editId!)!.state, "queued");
});

test("transcription failure holds edit_failed", async () => {
  const { store, clock, deps, file } = setup();
  deps.transcribe = async () => { throw new Error("transcription failed: no model"); };
  const intake = new Intake(store, publishers, deps);
  await intake.handle(file(driveName("Mute", clock.now + 60 * MIN)));
  assert.equal(store.driveFile("f1")!.state, "edit_failed");
  assert.match(store.driveFile("f1")!.note!, /no model/);
});

test("no speech: the caption is written from the video's frames", async () => {
  const seen: Parameters<Caption>[0][] = [];
  const { store, clock, intake, file, finishEdit, approve } = setup({
    transcript: { words: [], language: null },
    caption: async (input) => (seen.push(input), { title: "5 tips for better sleep", caption: "Sleep better tonight. #sleep" }),
  });
  await intake.handle(file(driveName("Music", clock.now + 60 * MIN)));
  assert.deepEqual(seen[0].frames, [Buffer.from("a frame")]);
  const rec = store.driveFile("f1")!;
  assert.equal(rec.state, "processing");
  assert.equal(rec.caption, "Sleep better tonight. #sleep");
  assert.ok(rec.editId, "the edit still runs");
  finishEdit("f1");
  await approve();
  assert.equal(store.driveFile("f1")!.state, "scheduled");
});

test("no speech and frames that don't say what it's about: #fyp, without waiting", async () => {
  const { store, clock, intake, file, finishEdit, approve } = setup({ transcript: { words: [], language: null }, caption: async () => null });
  await intake.handle(file(driveName("Music", clock.now + 60 * MIN)));
  const rec = store.driveFile("f1")!;
  assert.equal(rec.state, "processing");
  assert.equal(rec.caption, "#fyp");
  assert.equal(rec.title, "Music", "the title is the file's name");
  assert.match(rec.note!, /frames didn't show/);
  finishEdit("f1");
  await approve();
  const done = store.driveFile("f1")!;
  assert.equal(done.state, "scheduled", done.note ?? "");
  assert.equal(store.post(done.postId!)!.caption, "#fyp");
});

test("no speech and no readable frames: #fyp", async () => {
  const { store, clock, intake, file } = setup({ transcript: { words: [], language: null }, caption: async () => null, frames: async () => { throw new Error("ffmpeg"); } });
  await intake.handle(file(driveName("Music", clock.now + 60 * MIN)));
  assert.equal(store.driveFile("f1")!.caption, "#fyp");
  assert.match(store.driveFile("f1")!.note!, /no frames/);
});

test("caption failure falls back to #fyp instead of waiting", async () => {
  const { store, clock, intake, file, finishEdit, approve } = setup({ caption: async () => { throw new Error("caption writing failed: X allows 280"); } });
  await intake.handle(file(driveName("Wordy", clock.now + 60 * MIN)));
  const rec = store.driveFile("f1")!;
  assert.equal(rec.state, "processing");
  assert.equal(rec.caption, "#fyp");
  assert.match(rec.note!, /280.*#fyp/);
  finishEdit("f1");
  await approve();
  assert.equal(store.driveFile("f1")!.state, "scheduled");
});

test("files an older version held for a caption are captioned on restart", async () => {
  const { store, clock, deps, intake, file, finishEdit, posts, approve } = setup();
  await intake.handle(file(driveName("Held", clock.now + 60 * MIN)));
  store.upsertDriveFile("f1", { state: "needs_caption", caption: null, title: null, note: "no speech to write a caption from; add a title and caption" });
  await new Intake(store, publishers, deps).resume();
  const rec = store.driveFile("f1")!;
  assert.equal(rec.state, "processing");
  assert.equal(rec.caption, "Gatekeeping matters. #gatekeeping");
  assert.equal(rec.note, null);
  finishEdit("f1");
  await approve();
  assert.equal(posts(), 1);
});

test("restart mid-pipeline sends one review and creates exactly one post", async () => {
  const { store, clock, deps, intake, reviews, file, finishEdit, posts, approve } = setup();
  await intake.handle(file(driveName("Crash", clock.now + 60 * MIN)));
  finishEdit("f1");
  const again = new Intake(store, publishers, deps);
  await Promise.all([again.resume(), intake.tick(), again.tick()]);
  await again.tick();
  await intake.tick();
  await reviews.tick();
  await intake.tick();
  assert.equal(reviews.reviews.inState("preparing", "pending").length, 1, "one card waits for the user");
  await approve();
  assert.equal(posts(), 1);
});

test("restart during download picks the file up again", async () => {
  const { store, clock, intake, file, finishEdit, posts, approve } = setup();
  store.upsertDriveFile("f1", { name: driveName("Mid", clock.now + 60 * MIN), state: "downloading" });
  await intake.resume();
  assert.equal(store.driveFile("f1")!.state, "processing");
  finishEdit("f1");
  await approve();
  assert.equal(posts(), 1);
  assert.ok(file);
});

test("platform too short for edited video is skipped with a note", async () => {
  const { store, accts, clock, intake, file, finishEdit, reviewOf, approve } = setup({ platforms: ["x", "facebook"] });
  await intake.handle(file(driveName("Long", clock.now + 60 * MIN)));
  finishEdit("f1", 120);
  const r = await reviewOf();
  assert.deepEqual(r.draft.accountIds, [accts[0].id], "the review covers only the accounts that can take it");
  await approve();
  const rec = store.driveFile("f1")!;
  assert.equal(rec.state, "scheduled", rec.note ?? "");
  const jobs = store.jobsForPost(rec.postId!);
  assert.deepEqual(jobs.map((j) => j.platform), ["x"]);
  assert.match(rec.note!, /Facebook/);
  assert.ok(accts.length === 2);
});

test("no accounts left fails with the reasons", async () => {
  const { store, clock, intake, file, finishEdit, posts, reviews } = setup({ platforms: ["facebook"] });
  await intake.handle(file(driveName("TooLong", clock.now + 60 * MIN)));
  finishEdit("f1", 120);
  await intake.tick();
  assert.equal(store.driveFile("f1")!.state, "failed");
  assert.equal(reviews.reviews.recent().length, 0, "nothing to review");
  assert.match(store.driveFile("f1")!.note!, /Facebook/);
  assert.equal(posts(), 0);
});

test("a file for an empty default set is refused with the reason", async () => {
  const { store, clock, intake, file, posts } = setup();
  const empty = createAccountSet(store, "Client A") as AccountSet;
  setDefaultSet(store, empty.id);
  await intake.handle(file(driveName("Early", clock.now + 60 * MIN)));
  const rec = store.driveFile("f1")!;
  assert.equal(rec.state, "invalid");
  assert.match(rec.note!, /the account set ClientA has no accounts to post to/);
  assert.equal(posts(), 0);
});

test("a file naming an account set is refused with the reason, and nothing is posted", async () => {
  const { store, clock, intake, file, posts } = setup();
  createAccountSet(store, "Client A");
  await intake.handle(file(driveName("Named", clock.now + 60 * MIN).replace(".mp4", "_Basic_ClientA.mp4")));
  const rec = store.driveFile("f1")!;
  assert.equal(rec.state, "invalid");
  assert.match(rec.note!, /account sets aren't named in Drive file names any more/);
  assert.equal(rec.sourcePath, null, "it isn't downloaded");
  assert.equal(posts(), 0);
});

test("a file with no set keeps the default set it arrived with, after the default changes", async () => {
  const { store, accts, clock, intake, file, finishEdit, approve } = setup();
  const client = createAccountSet(store, "Client A") as AccountSet;
  placeInSet(store, client.id, [accts[0].id]);
  await intake.handle(file(driveName("Plain", clock.now + 60 * MIN)));
  assert.equal(store.driveFile("f1")!.choice!.setId, 1, "no set in the name: the default set");
  setDefaultSet(store, client.id);
  finishEdit("f1");
  const r = await approve();
  assert.deepEqual(r.draft.accountIds, [accts[1].id], "still Personal Brand's");
});

test("a set emptied while its video waits fails the video with the reason", async () => {
  const { store, accts, clock, intake, file, finishEdit, posts } = setup();
  await intake.handle(file(driveName("Early", clock.now + 60 * MIN)));
  for (const a of accts) store.deleteAccount(a.id);
  finishEdit("f1");
  await intake.tick();
  const rec = store.driveFile("f1")!;
  assert.equal(rec.state, "failed");
  assert.match(rec.note!, /PersonalBrand has no accounts/);
  assert.equal(posts(), 0);
});

test("a file already on its way before this change keeps the older name rules and today's defaults", async () => {
  const { store, accts, clock, intake, finishEdit, approve } = setup();
  const at = clock.now + 60 * MIN;
  // Underscores in the name were allowed then; it's part-way through, with no saved choice.
  store.upsertDriveFile("f1", { name: driveName("My_Old_Video", at), state: "processing", scheduledAt: at, sourcePath: clip, sha256: "x", caption: "Hi", title: "Hi",
    editId: store.createEdit(clip, "x", DEFAULT_EDIT).id });
  finishEdit("f1");
  const r = await approve();
  assert.deepEqual([...r.draft.accountIds].sort(), accts.map((a) => a.id).sort());
  assert.deepEqual(store.driveFile("f1")!.choice, { name: "My_Old_Video", styleId: "basic", setId: 1, raw: false, latest: at });
});

test("the calendar lists each post at its time with its style and set, and videos still on their way", async () => {
  const { store, clock, intake, file, finishEdit, approve } = setup();
  const at = clock.now + 60 * MIN;
  await intake.handle(file(driveName("First", at)));
  await intake.handle(file(driveName("Second", at + 30 * MIN).replace(".mp4", "_RAW.mp4"), "f2"));
  finishEdit("f1");
  await approve();
  const entries = calendar(store, clock.now - 86_400_000, clock.now + 2 * 86_400_000);
  assert.deepEqual(entries.map((e) => [e.name, e.at, e.style, e.set, e.raw]), [
    ["First", at, "Basic", "PersonalBrand", false],
    ["Second", at + 30 * MIN, null, "PersonalBrand", true],
  ]);
  assert.equal(entries[0].status, "scheduled");
  assert.equal(entries[0].accounts.length, 2);
  assert.ok(entries[0].key.startsWith("post:"));
  assert.ok(entries[1].key.startsWith("post:"), "RAW: a post as soon as it's captioned");
  // One still downloading shows at its time, before it's a post.
  store.upsertDriveFile("f3", { name: "Third.mp4", state: "downloading", scheduledAt: at + 40 * MIN, choice: { name: "Third", styleId: "basic", setId: 1, raw: false, latest: at + 40 * MIN } });
  const third = calendar(store, at + 31 * MIN, at + 86_400_000);
  assert.deepEqual(third.map((e) => [e.key, e.name, e.style, e.set, e.status]), [["drive:f3", "Third", "Basic", "PersonalBrand", "downloading"]]);
});

/** "m.d.yy" for a local day */
const dateKey = (d: Date) => `${d.getMonth() + 1}.${d.getDate()}.${String(d.getFullYear()).slice(2)}`;
const noon = (days = 0) => { const d = new Date(); d.setDate(d.getDate() + days); return d.setHours(12, 0, 0, 0); };
const dayStart = (days = 0) => new Date(noon(days)).setHours(0, 0, 0, 0);

test("a name with no time posts as soon as possible on its date", async () => {
  const { store, clock, intake, file, finishEdit, approve } = setup();
  clock.now = noon();
  await intake.handle(file(`Today_${dateKey(new Date(noon()))}.mp4`));
  assert.equal(store.driveFile("f1")!.scheduledAt, clock.now, "today: right away");
  clock.now += 20 * MIN; // the edit takes a while; still the same day, so not late
  finishEdit("f1");
  await approve();
  const rec = store.driveFile("f1")!;
  assert.equal(rec.state, "scheduled", rec.note ?? "");
  assert.equal(rec.note, null);
  assert.equal(store.post(rec.postId!)!.scheduledAt, null, "it posts as soon as it's approved");

  await intake.handle(file(`Later_${dateKey(new Date(noon(2)))}.mp4`, "f2"));
  assert.equal(store.driveFile("f2")!.scheduledAt, dayStart(2), "a later date: as soon as that day starts");
});

test("a name with no date uses the day it was uploaded", async () => {
  const { store, clock, intake, file } = setup();
  clock.now = noon();
  await intake.handle(file("Evening_3.00.pm.mp4"));
  assert.equal(store.driveFile("f1")!.scheduledAt, dayStart() + 15 * 60 * MIN);
  await intake.handle(file("Anytime.mp4", "f2"));
  assert.equal(store.driveFile("f2")!.scheduledAt, clock.now, "no date or time: right away");
});

test("a date with no time is late once that day is over", async () => {
  const { store, clock, intake, file, posts } = setup();
  clock.now = noon();
  await intake.handle(file(`Yesterday_${dateKey(new Date(noon(-1)))}.mp4`));
  assert.equal(store.driveFile("f1")!.state, "late");
  assert.match(store.driveFile("f1")!.note!, /already passed/);
  // No date: the upload day counts, not the day FreePoster first saw it.
  await intake.handle(file("Undated.mp4", "f2", noon(-1)));
  assert.equal(store.driveFile("f2")!.state, "late");
  await intake.tick();
  assert.equal(posts(), 0);
});

// ---- the review: Approve (above), Reject, Redo, and a review that ends undecided ----

test("Reject: nothing posts and the file says so", async () => {
  const { store, clock, intake, reviews, file, finishEdit, posts, reviewOf } = setup();
  await intake.handle(file(driveName("Nope", clock.now + 60 * MIN)));
  finishEdit("f1");
  const r = await reviewOf();
  assert.ok((await reviews.reject(r.id, { via: "window", reason: "cuts", note: "too choppy" })).ok);
  await intake.tick();
  const rec = store.driveFile("f1")!;
  assert.equal(rec.state, "rejected");
  assert.match(rec.note!, /cuts: too choppy/);
  assert.equal(posts(), 0);
  await intake.tick();
  assert.equal(posts(), 0, "a rejected file stays rejected");
});

test("Redo for one setting with no note: FreePoster makes the new edit, which comes back for review", async () => {
  const { store, clock, intake, reviews, file, finishEdit, posts, reviewOf, approve } = setup();
  await intake.handle(file(driveName("Zoomy", clock.now + 60 * MIN)));
  finishEdit("f1");
  const first = await reviewOf();
  const oldEdit = store.driveFile("f1")!.editId!;
  const out = await reviews.redo(first.id, { via: "window", reason: "zooms", note: null });
  assert.ok(out.ok, out.message);
  assert.match(out.message, /punch-in zooms off/);
  const rec = store.driveFile("f1")!;
  assert.equal(rec.state, "processing", "back to editing");
  assert.notEqual(rec.editId, oldEdit);
  assert.equal(store.edit(rec.editId!)!.parentEditId, oldEdit);
  assert.equal(store.edit(rec.editId!)!.settings.punchIn, false);
  assert.equal(store.edit(oldEdit)!.state, "superseded", "the old edit can't be posted");
  await intake.tick();
  assert.equal(store.driveFile("f1")!.state, "processing", "waits for the new edit");
  finishEdit("f1");
  const second = await approve();
  assert.notEqual(second.id, first.id, "a new review, of the new edit");
  assert.equal(second.subjectId, rec.editId);
  assert.equal(store.driveFile("f1")!.state, "scheduled");
  assert.equal(posts(), 1);
});

test("Redo with a note: waits for the agent's revise_edit, then sends the new edit for review", async () => {
  const { store, clock, intake, reviews, file, finishEdit, reviewOf } = setup();
  await intake.handle(file(driveName("Cut", clock.now + 60 * MIN)));
  finishEdit("f1");
  const first = await reviewOf();
  const oldEdit = store.edit(store.driveFile("f1")!.editId!)!;
  const out = await reviews.redo(first.id, { via: "window", reason: "cuts", note: "keep the joke at 0:02" });
  assert.ok(out.ok, out.message);
  assert.equal(reviews.reviews.get(first.id)!.atSec, 2);
  await intake.tick();
  let rec = store.driveFile("f1")!;
  assert.equal(rec.state, "reviewing");
  assert.equal(rec.editId, oldEdit.id, "FreePoster can't read the note: no new edit yet");
  assert.match(rec.note!, /Waiting for your agent.*keep the joke/);
  // What revise_edit does.
  const next = store.createEdit(oldEdit.sourcePath, oldEdit.sha256, { ...oldEdit.settings, keep: [{ start: 1.5, end: 2.5 }] }, oldEdit.id);
  store.closeEdit(oldEdit.id, "superseded");
  await intake.tick();
  rec = store.driveFile("f1")!;
  assert.equal(rec.state, "processing");
  assert.equal(rec.editId, next.id);
  finishEdit("f1");
  const second = await reviewOf();
  assert.equal(second.subjectId, next.id);
});

test("an agent's own review of the Drive edit is the one followed, not a second card", async () => {
  const { store, accts, clock, intake, reviews, file, finishEdit, posts } = setup();
  await intake.handle(file(driveName("Both", clock.now + 60 * MIN)));
  finishEdit("f1");
  const editId = store.driveFile("f1")!.editId!;
  const agents = await reviews.request({ subject: { kind: "edit", id: editId }, accountIds: [accts[0].id], caption: "c", title: "t", scheduledAt: null, tiktok: null, allowDuplicate: false, via: "agent" });
  await intake.tick();
  assert.equal(store.driveFile("f1")!.reviewId, agents.id);
  assert.equal(reviews.reviews.recent().length, 1);
  await reviews.tick();
  assert.ok((await reviews.approve(agents.id, { via: "window" })).ok);
  await intake.tick();
  assert.equal(store.driveFile("f1")!.state, "scheduled");
  assert.equal(posts(), 1);
});

test("a review that expires undecided can be sent again", async () => {
  const { store, clock, intake, reviews, file, finishEdit, reviewOf, approve } = setup();
  await intake.handle(file(driveName("Later", clock.now + 60 * MIN)));
  finishEdit("f1");
  const r = await reviewOf();
  assert.ok(r.expiresAt > Date.now() + 70 * 3_600_000, "Drive reviews last 72 hours, not until the post time");
  store.db.prepare("UPDATE reviews SET expires_at = ? WHERE id = ?").run(Date.now() - 1, r.id);
  await reviews.tick();
  await intake.tick();
  const rec = store.driveFile("f1")!;
  assert.equal(rec.state, "unreviewed");
  assert.match(rec.note!, /without a decision/);
  await intake.reviewAgain("f1");
  assert.equal(store.driveFile("f1")!.state, "reviewing");
  assert.notEqual(store.driveFile("f1")!.reviewId, r.id);
  // reviewOf ticks again first, which keeps it reviewing.
  await approve();
  assert.equal(store.driveFile("f1")!.state, "scheduled");
});

// ---- files a campaign's "post" line names are held by the campaign ----

/** A confirmed campaign whose "post" line today names `name` at `time`, and the worker that runs it. */
function holdBy(s: ReturnType<typeof setup>, name: string, time = "23:59", campaignName = "Launch Week") {
  const cs = new CampaignStore(s.store);
  const today = DAYS[new Date(s.clock.now).getDay()];
  const days = Object.fromEntries(DAYS.map((d) => [d, []])) as unknown as CompiledCampaign["days"];
  const line: PostInstruction = { kind: "post", name, at: time, style: null, types: [], source: `post ${name}_${time}` };
  const id = cs.create({ name: campaignName, text: "the text", accountSetId: null, defaultPostTimes: ["09:00"] });
  cs.confirm(id, { version: 1, days: { ...days, [today]: [line] }, rules: [] });
  const ps = new ProductionStore(s.store);
  const worker = new CampaignWorker({
    store: s.store, reviews: s.reviews, ai: null, now: () => s.clock.now, dir: tmp(),
    productions: {
      productions: ps,
      createStaged: async () => { throw new Error("nothing is made here"); },
      borrowGpu: async <T>(fn: () => Promise<T>) => ({ value: await fn() }),
    },
  });
  const tick = async () => { await worker.tick(); await worker.idle(); };
  const task = () => cs.tasksOn(id, dayKey(s.clock.now))[0];
  return { cs, id, worker, tick, task };
}

/** Early today, so a post line late today is still ahead. */
const morning = () => new Date().setHours(8, 0, 0, 0);

test("a file a confirmed campaign posts is held: no review and no post by its filename", async () => {
  const s = setup();
  s.clock.now = morning();
  holdBy(s, "gatekeeping");
  await s.intake.handle(s.file(driveName("Gatekeeping", s.clock.now + 2 * 60 * MIN)));
  s.finishEdit("f1");
  await s.intake.tick();
  await s.intake.tick();
  const f = s.store.driveFile("f1")!;
  assert.equal(f.state, "held", f.note ?? "");
  assert.equal(f.note, "held by campaign Launch Week");
  assert.equal(f.reviewId, null);
  assert.equal(s.reviews.reviews.recent().length, 0, "nothing goes to review by its filename");
  assert.equal(s.posts(), 0);
});

test("a held _RAW file isn't posted as uploaded", async () => {
  const s = setup();
  s.clock.now = morning();
  holdBy(s, "Gatekeeping");
  await s.intake.handle(s.file(driveName("Gatekeeping", s.clock.now + 2 * 60 * MIN).replace(".mp4", "_RAW.mp4")));
  await s.intake.tick();
  const f = s.store.driveFile("f1")!;
  assert.equal(f.state, "held", f.note ?? "");
  assert.equal(s.posts(), 0);
});

test("a held file whose filename time has passed isn't refused as late: the campaign's day sets its time", async () => {
  const s = setup();
  s.clock.now = morning();
  holdBy(s, "Gatekeeping");
  await s.intake.handle(s.file(driveName("Gatekeeping", s.clock.now - 3 * 60 * MIN)));
  s.finishEdit("f1");
  await s.intake.tick();
  assert.equal(s.store.driveFile("f1")!.state, "held", s.store.driveFile("f1")!.note ?? "");
});

test("a held file stays held while its campaign's text is edited and not yet confirmed again", async () => {
  const s = setup();
  s.clock.now = morning();
  const h = holdBy(s, "Gatekeeping");
  await s.intake.handle(s.file(driveName("Gatekeeping", s.clock.now + 2 * 60 * MIN)));
  s.finishEdit("f1");
  await s.intake.tick();
  assert.equal(s.store.driveFile("f1")!.state, "held");
  // Edited: the campaign is paused until the new text is confirmed, but it still holds what it held.
  h.cs.setText(h.id, "new text");
  for (let i = 0; i < 3; i++) await s.intake.tick();
  const f = s.store.driveFile("f1")!;
  assert.equal(f.state, "held", f.note ?? "");
  assert.equal(s.reviews.reviews.recent().length, 0, "nothing goes to review by its filename");
  assert.equal(s.posts(), 0);
});

test("a held _RAW file stays held under a text edit, and never posts unreviewed", async () => {
  const s = setup();
  s.clock.now = morning();
  const h = holdBy(s, "Gatekeeping");
  await s.intake.handle(s.file(driveName("Gatekeeping", s.clock.now + 2 * 60 * MIN).replace(".mp4", "_RAW.mp4")));
  await s.intake.tick();
  assert.equal(s.store.driveFile("f1")!.state, "held");
  h.cs.setText(h.id, "fixed a typo");
  for (let i = 0; i < 3; i++) await s.intake.tick();
  assert.equal(s.store.driveFile("f1")!.state, "held", s.store.driveFile("f1")!.note ?? "");
  assert.equal(s.posts(), 0);
});

test("a held file stays held while its campaign is disabled", async () => {
  const s = setup();
  s.clock.now = morning();
  const h = holdBy(s, "Gatekeeping");
  await s.intake.handle(s.file(driveName("Gatekeeping", s.clock.now + 2 * 60 * MIN).replace(".mp4", "_RAW.mp4")));
  await s.intake.tick();
  h.cs.setEnabled(h.id, false);
  for (let i = 0; i < 3; i++) await s.intake.tick();
  assert.equal(s.store.driveFile("f1")!.state, "held");
  assert.equal(s.posts(), 0);
});

test("a held file stays held when the campaign is confirmed again without its post line", async () => {
  const s = setup();
  s.clock.now = morning();
  const h = holdBy(s, "Gatekeeping");
  await s.intake.handle(s.file(driveName("Gatekeeping", s.clock.now + 2 * 60 * MIN)));
  s.finishEdit("f1");
  await s.intake.tick();
  assert.equal(s.store.driveFile("f1")!.state, "held");
  h.cs.setText(h.id, "post Other_9pm");
  const days = Object.fromEntries(DAYS.map((d) => [d, []])) as unknown as CompiledCampaign["days"];
  const other: PostInstruction = { kind: "post", name: "Other", at: "21:00", style: null, types: [], source: "post Other_9pm" };
  h.cs.confirm(h.id, { version: 1, days: { ...days, [DAYS[new Date(s.clock.now).getDay()]]: [other] }, rules: [] });
  for (let i = 0; i < 3; i++) await s.intake.tick();
  assert.equal(s.store.driveFile("f1")!.state, "held", "only the user (or deleting the campaign) lets it go");
  assert.equal(s.reviews.reviews.recent().length, 0);
});

test("a held file the user releases goes on by its filename, at its filename's time", async () => {
  const s = setup();
  s.clock.now = morning();
  const h = holdBy(s, "Gatekeeping");
  const at = s.clock.now + 2 * 60 * MIN;
  await s.intake.handle(s.file(driveName("Gatekeeping", at)));
  s.finishEdit("f1");
  await s.intake.tick();
  assert.equal(s.store.driveFile("f1")!.heldBy, h.id, "the campaign that holds it is recorded");
  assert.deepEqual(releaseHeldFile(s.store, "f1"), { ok: true });
  await h.tick();
  assert.equal(h.task()?.choices.driveId, undefined, "the campaign doesn't take a released file");
  const r = await s.approve();
  const f = s.store.driveFile("f1")!;
  assert.equal(f.state, "scheduled", f.note ?? "");
  assert.equal(s.store.post(f.postId!)!.scheduledAt, at, "its filename's time");
  assert.equal(r.requestedVia, "drive");
  assert.equal(s.posts(), 1);
});

test("a released _RAW file posts at its filename's time on its filename's day", async () => {
  const s = setup();
  s.clock.now = morning();
  holdBy(s, "Gatekeeping");
  const at = s.clock.now + 2 * 60 * MIN;
  await s.intake.handle(s.file(driveName("Gatekeeping", at).replace(".mp4", "_RAW.mp4")));
  await s.intake.tick();
  assert.equal(releaseHeldFile(s.store, "f1").ok, true);
  await s.intake.tick();
  await s.intake.tick();
  const f = s.store.driveFile("f1")!;
  assert.equal(f.state, "scheduled", f.note ?? "");
  assert.equal(s.store.post(f.postId!)!.scheduledAt, at);
});

test("a held _RAW file released after its filename's day is late, not posted", async () => {
  const s = setup();
  s.clock.now = morning();
  holdBy(s, "Gatekeeping");
  await s.intake.handle(s.file(driveName("Gatekeeping", s.clock.now + 2 * 60 * MIN).replace(".mp4", "_RAW.mp4")));
  await s.intake.tick();
  s.clock.now += 24 * 60 * MIN; // the next morning
  assert.equal(releaseHeldFile(s.store, "f1").ok, true);
  for (let i = 0; i < 3; i++) await s.intake.tick();
  const f = s.store.driveFile("f1")!;
  assert.equal(f.state, "late", f.note ?? "");
  assert.match(f.note!, /day had passed/);
  assert.equal(s.posts(), 0);
});

test("a file a campaign has taken can't be released", async () => {
  const s = setup();
  s.clock.now = morning();
  const h = holdBy(s, "Gatekeeping");
  await s.intake.handle(s.file(driveName("Gatekeeping", s.clock.now + 2 * 60 * MIN)));
  s.finishEdit("f1");
  await s.intake.tick();
  await h.tick();
  const out = releaseHeldFile(s.store, "f1");
  assert.equal(out.ok, false);
  assert.match((out as { error: string }).error, /already taken/);
  assert.equal(releaseHeldFile(s.store, "nope").ok, false);
});

test("a held file whose campaign is deleted goes on by its filename", async () => {
  const s = setup();
  s.clock.now = morning();
  const h = holdBy(s, "Gatekeeping");
  const at = s.clock.now + 2 * 60 * MIN;
  await s.intake.handle(s.file(driveName("Gatekeeping", at)));
  s.finishEdit("f1");
  await s.intake.tick();
  s.store.db.prepare("DELETE FROM campaigns WHERE id = ?").run(h.id);
  const r = await s.approve();
  assert.equal(r.requestedVia, "drive");
  assert.equal(s.store.post(s.store.driveFile("f1")!.postId!)!.scheduledAt, at);
});

test("an orphaned held _RAW file past its filename's day is late, never posted now", async () => {
  const s = setup();
  s.clock.now = morning();
  const h = holdBy(s, "Gatekeeping");
  await s.intake.handle(s.file(driveName("Gatekeeping", s.clock.now + 2 * 60 * MIN).replace(".mp4", "_RAW.mp4")));
  await s.intake.tick();
  s.store.db.prepare("DELETE FROM campaigns WHERE id = ?").run(h.id);
  s.clock.now += 24 * 60 * MIN;
  for (let i = 0; i < 3; i++) await s.intake.tick();
  assert.equal(s.store.driveFile("f1")!.state, "late", s.store.driveFile("f1")!.note ?? "");
  assert.equal(s.posts(), 0);
});

test("a file already scheduled by its filename keeps that schedule; the campaign's post line says so and posts nothing", async () => {
  const s = setup();
  s.clock.now = morning();
  await s.intake.handle(s.file(driveName("Gatekeeping", s.clock.now + 2 * 60 * MIN)));
  s.finishEdit("f1");
  await s.approve();
  const before = s.store.driveFile("f1")!;
  assert.equal(before.state, "scheduled");
  const h = holdBy(s, "Gatekeeping");
  await s.intake.tick();
  await h.tick();
  const t = h.task();
  assert.equal(t.state, "missed", t.error ?? "");
  assert.equal(t.error, "already scheduled by its filename");
  const after = s.store.driveFile("f1")!;
  assert.equal(after.state, "scheduled");
  assert.equal(after.postId, before.postId);
  assert.equal(s.posts(), 1);
});

test("intake and the campaign worker over one held file make exactly one post, the campaign's", async () => {
  const s = setup();
  s.clock.now = morning();
  const h = holdBy(s, "Gatekeeping");
  await s.intake.handle(s.file(driveName("Gatekeeping", s.clock.now + 2 * 60 * MIN)));
  s.finishEdit("f1");
  const editId = s.store.driveFile("f1")!.editId!;
  for (let i = 0; i < 3; i++) { await s.intake.tick(); await h.tick(); }
  const t = h.task();
  assert.equal(t.state, "reviewing", t.error ?? "");
  assert.equal(t.editId, editId, "the file's own edit");
  await s.reviews.tick();
  const r = s.reviews.reviews.get(t.reviewId!)!;
  assert.equal(r.state, "pending", r.error ?? "");
  assert.equal(r.requestedVia, "campaign");
  assert.equal(r.subjectKind, "edit");
  assert.equal(r.subjectId, editId);
  assert.equal(r.draft.caption, "Gatekeeping matters. #gatekeeping", "the caption intake wrote");
  assert.equal(r.draft.scheduledAt, localAt(dayKey(s.clock.now), "23:59"), "the campaign day's date at the line's time");
  assert.equal(s.reviews.reviews.recent().length, 1, "only the campaign's review");
  assert.ok((await s.reviews.approve(r.id, { via: "window" })).ok);
  for (let i = 0; i < 3; i++) { await s.intake.tick(); await h.tick(); }
  const done = h.task();
  assert.equal(done.state, "scheduled", done.error ?? "");
  const f = s.store.driveFile("f1")!;
  assert.equal(f.state, "scheduled", "used: it can't be taken twice");
  assert.equal(f.postId, done.postId);
  assert.equal(s.store.post(done.postId!)!.scheduledAt, localAt(dayKey(s.clock.now), "23:59"));
  const labels = new AnalyticsStore(s.store).labels(done.postId!)!;
  assert.equal(labels.source, "recorded");
  assert.equal(labels.labelledBy, "campaign");
  assert.equal(labels.campaignId, h.id);
  assert.equal(labels.campaignTaskId, done.id);
  // The campaign is edited afterwards: the used file isn't released to post again by its filename.
  h.cs.setText(h.id, "new text");
  for (let i = 0; i < 3; i++) { await s.intake.tick(); await h.tick(); await s.reviews.tick(); }
  assert.equal(s.posts(), 1);
  assert.equal(s.reviews.reviews.recent().length, 1);
});

test("a held file its campaign has taken isn't released when the campaign is edited mid-review", async () => {
  const s = setup();
  s.clock.now = morning();
  const h = holdBy(s, "Gatekeeping");
  await s.intake.handle(s.file(driveName("Gatekeeping", s.clock.now + 2 * 60 * MIN)));
  s.finishEdit("f1");
  await s.intake.tick();
  await h.tick(); // takes the file
  await h.tick(); // asks for its review
  assert.equal(h.task().state, "reviewing", h.task().error ?? "");
  h.cs.setText(h.id, "new text");
  for (let i = 0; i < 3; i++) await s.intake.tick();
  assert.equal(s.store.driveFile("f1")!.state, "held");
  assert.equal(s.reviews.reviews.recent().length, 1);
});

test("a held _RAW file goes through the campaign's review, then posts once", async () => {
  const s = setup();
  s.clock.now = morning();
  const h = holdBy(s, "Gatekeeping");
  await s.intake.handle(s.file(driveName("Gatekeeping", s.clock.now + 2 * 60 * MIN).replace(".mp4", "_RAW.mp4")));
  await s.intake.tick();
  await h.tick();
  await h.tick();
  const t = h.task();
  assert.equal(t.state, "reviewing", t.error ?? "");
  await s.reviews.tick();
  const r = s.reviews.reviews.get(t.reviewId!)!;
  assert.equal(r.subjectKind, "file");
  assert.equal(r.requestedVia, "campaign");
  assert.equal(r.state, "pending", r.error ?? "");
  assert.ok((await s.reviews.approve(r.id, { via: "window" })).ok);
  for (let i = 0; i < 2; i++) { await s.intake.tick(); await h.tick(); }
  assert.equal(h.task().state, "scheduled", h.task().error ?? "");
  assert.equal(s.store.driveFile("f1")!.postId, h.task().postId);
  assert.equal(s.posts(), 1);
});

test("a file reviewing by its filename before the campaign was confirmed still goes by its filename after a Redo", async () => {
  const s = setup();
  s.clock.now = morning();
  const at = s.clock.now + 2 * 60 * MIN;
  await s.intake.handle(s.file(driveName("Gatekeeping", at)));
  s.finishEdit("f1");
  const first = await s.reviewOf();
  const h = holdBy(s, "Gatekeeping");
  await h.tick();
  assert.equal(h.task().error, "already scheduled by its filename");
  const out = await s.reviews.redo(first.id, { via: "window", reason: "zooms", note: null });
  assert.ok(out.ok, out.message);
  assert.equal(s.store.driveFile("f1")!.state, "processing");
  s.finishEdit("f1");
  const second = await s.approve();
  assert.equal(second.requestedVia, "drive", "its filename's review, not held");
  const f = s.store.driveFile("f1")!;
  assert.equal(f.state, "scheduled", f.note ?? "");
  assert.equal(s.store.post(f.postId!)!.scheduledAt, at);
  assert.equal(s.posts(), 1);
});

test("a file exempted from late at arrival is late at the hold point if no campaign holds its name any more", async () => {
  const s = setup();
  s.clock.now = morning();
  const h = holdBy(s, "Gatekeeping");
  await s.intake.handle(s.file(driveName("Gatekeeping", s.clock.now - 3 * 60 * MIN)));
  h.cs.setText(h.id, "new text");
  h.cs.confirm(h.id, { version: 1, days: Object.fromEntries(DAYS.map((d) => [d, []])) as unknown as CompiledCampaign["days"], rules: [] });
  s.finishEdit("f1");
  await s.intake.tick();
  const f = s.store.driveFile("f1")!;
  assert.equal(f.state, "late", f.note ?? "");
  assert.equal(s.reviews.reviews.recent().length, 0);
  assert.equal(s.posts(), 0);
});

test("rejecting the campaign's review of a held file marks the Drive file rejected, and says re-uploading posts it", async () => {
  const s = setup();
  s.clock.now = morning();
  const h = holdBy(s, "Gatekeeping");
  await s.intake.handle(s.file(driveName("Gatekeeping", s.clock.now + 2 * 60 * MIN)));
  s.finishEdit("f1");
  await s.intake.tick();
  await h.tick();
  await h.tick();
  await s.reviews.tick();
  const t = h.task();
  assert.ok((await s.reviews.reject(t.reviewId!, { via: "window", reason: "none", note: null })).ok);
  await h.tick();
  await s.intake.tick();
  const f = s.store.driveFile("f1")!;
  assert.equal(f.state, "rejected", f.note ?? "");
  assert.match(f.note!, /upload it again/);
  assert.equal(s.posts(), 0);
});

test("a post line whose Drive file already went out by its filename is missed, not posted again", async () => {
  const s = setup();
  s.clock.now = morning();
  await s.intake.handle(s.file(driveName("Gatekeeping", s.clock.now + 2 * 60 * MIN)));
  s.finishEdit("f1");
  await s.approve();
  // It went out: posts' jobs are published; the Drive file stays as the intake left it ("scheduled").
  const postId = s.store.driveFile("f1")!.postId!;
  s.store.db.prepare("UPDATE jobs SET state = 'published' WHERE post_id = ?").run(postId);
  const h = holdBy(s, "Gatekeeping");
  await h.tick();
  assert.equal(h.task().state, "missed");
  assert.equal(h.task().error, "already scheduled by its filename");
  assert.equal(s.posts(), 1);
});

// ---- a folder other than the FreePoster folder posts only through the campaigns that tag it (user, 2026-12-20) ----

/** An External Resources Drive folder row; returns its id. */
function folder(s: ReturnType<typeof setup>, slug: string) {
  const r = new ExternalStore(s.store).add({ type: "folder", slug, link: `https://drive.google.com/drive/folders/${slug}0123456789` });
  assert.ok(typeof r !== "string", String(r));
  return r.id;
}

/** A file the watcher found in a folder row, handed to the intake. */
async function arrive(s: ReturnType<typeof setup>, name: string, externalId: number, id = "f1") {
  s.store.upsertDriveFile(id, { name, state: "queued", size: 1, uploadedAt: s.clock.now, externalId });
  await s.intake.handle(s.file(name, id));
}

/** A campaign posting `name` today that tags @vanticoutputs, posting to its own account set (Vantic: the x account). */
function vanticCampaign(s: ReturnType<typeof setup>, name: string) {
  const h = holdBy(s, name, "23:59", "Vantic");
  h.cs.setAutorunInstructions(h.id, "Post 10 videos a day from the @vanticoutputs folder.");
  const set = createAccountSet(s.store, "Vantic") as AccountSet;
  placeInSet(s.store, set.id, [s.accts[0].id]);
  h.cs.setAccountSet(h.id, set.id);
  return { ...h, set };
}

test("a file in a tagged folder is held for its campaign, with the campaign's account set", async () => {
  const s = setup();
  s.clock.now = morning();
  const vantic = folder(s, "vanticoutputs");
  const h = vanticCampaign(s, "InvestF1H1");
  await arrive(s, "InvestF1H1_RAW.mp4", vantic);
  await s.intake.tick();
  const f = s.store.driveFile("f1")!;
  assert.equal(f.state, "held", f.note ?? "");
  assert.equal(f.heldBy, h.id);
  assert.equal(f.choice!.setId, h.set.id, "the campaign's set, not the default set");
  assert.equal(s.posts(), 0);
});

test("a file in a tagged folder whose filename time has passed is held, not late", async () => {
  const s = setup();
  s.clock.now = morning();
  const vantic = folder(s, "vanticoutputs");
  vanticCampaign(s, "InvestF1H1");
  await arrive(s, driveName("InvestF1H1", s.clock.now - 3 * 60 * MIN).replace(".mp4", "_RAW.mp4"), vantic);
  await s.intake.tick();
  assert.equal(s.store.driveFile("f1")!.state, "held", s.store.driveFile("f1")!.note ?? "");
});

test("a file in a folder no campaign tags is set aside, never downloaded or posted", async () => {
  const s = setup();
  s.clock.now = morning();
  const other = folder(s, "otherfolder");
  holdBy(s, "InvestF1H1"); // a campaign naming it, but tagging no folder: it takes from the FreePoster folder only
  await arrive(s, "InvestF1H1_RAW.mp4", other);
  await s.intake.tick();
  const f = s.store.driveFile("f1")!;
  assert.equal(f.state, "ignored");
  assert.equal(f.note, "no campaign tags @otherfolder, so FreePoster doesn't post from it");
  assert.equal(f.sourcePath, null, "it isn't downloaded");
  assert.equal(s.posts(), 0);
  assert.equal(s.reviews.reviews.recent().length, 0);
});

test("a file in a tagged folder that no row names is set aside", async () => {
  const s = setup();
  s.clock.now = morning();
  const vantic = folder(s, "vanticoutputs");
  vanticCampaign(s, "InvestF1H1");
  await arrive(s, "Stray_RAW.mp4", vantic);
  const f = s.store.driveFile("f1")!;
  assert.equal(f.state, "ignored");
  assert.equal(f.note, "no campaign that tags @vanticoutputs has a Drive row named Stray; files from @vanticoutputs only post through those campaigns");
  assert.equal(f.sourcePath, null);
  assert.equal(s.posts(), 0);
});

test("a file arriving in a tagged folder while its campaign is stopped is held", async () => {
  const s = setup();
  s.clock.now = morning();
  const vantic = folder(s, "vanticoutputs");
  const h = vanticCampaign(s, "InvestF1H1");
  h.cs.setEnabled(h.id, false);
  await arrive(s, "InvestF1H1_RAW.mp4", vantic);
  await s.intake.tick();
  assert.equal(s.store.driveFile("f1")!.state, "held", s.store.driveFile("f1")!.note ?? "");
  assert.equal(s.posts(), 0);
});

test("a released tagged-folder file is set aside, not posted by its filename", async () => {
  const s = setup();
  s.clock.now = morning();
  const vantic = folder(s, "vanticoutputs");
  vanticCampaign(s, "InvestF1H1");
  await arrive(s, "InvestF1H1_RAW.mp4", vantic);
  await s.intake.tick();
  assert.deepEqual(releaseHeldFile(s.store, "f1"), { ok: true });
  await s.intake.tick();
  await s.intake.tick();
  const f = s.store.driveFile("f1")!;
  assert.equal(f.state, "ignored");
  assert.equal(f.note, "files from @vanticoutputs only post through the campaigns that tag it; nothing was posted");
  assert.equal(s.posts(), 0);
  assert.equal(s.reviews.reviews.recent().length, 0);
});

test("a tagged-folder file whose campaign is deleted is set aside", async () => {
  const s = setup();
  s.clock.now = morning();
  const vantic = folder(s, "vanticoutputs");
  const h = vanticCampaign(s, "InvestF1H1");
  await arrive(s, "InvestF1H1_RAW.mp4", vantic);
  await s.intake.tick();
  s.store.db.prepare("DELETE FROM campaigns WHERE id = ?").run(h.id);
  await s.intake.tick();
  await s.intake.tick();
  assert.equal(s.store.driveFile("f1")!.state, "ignored");
  assert.equal(s.posts(), 0);
});

test("a FreePoster-folder file named by a campaign that tags another folder goes by its filename", async () => {
  const s = setup();
  s.clock.now = morning();
  folder(s, "vanticoutputs");
  const home = folder(s, "defaultgoogledrive");
  vanticCampaign(s, "Gatekeeping");
  await arrive(s, driveName("Gatekeeping", s.clock.now + 2 * 60 * MIN), home);
  s.finishEdit("f1");
  const r = await s.reviewOf();
  assert.equal(r.requestedVia, "drive");
  assert.equal(s.store.driveFile("f1")!.choice!.setId, 1, "the FreePoster folder posts to the default set");
});

test("resume corrects a held tagged-folder file recorded under the default set", async () => {
  const s = setup();
  s.clock.now = morning();
  const vantic = folder(s, "vanticoutputs");
  const h = vanticCampaign(s, "InvestF1H1");
  s.store.upsertDriveFile("f1", { name: "InvestF1H1_RAW.mp4", state: "held", size: 1, externalId: vantic, heldBy: h.id, note: "held by campaign Vantic",
    choice: { name: "InvestF1H1", styleId: null, setId: 1, raw: true, latest: s.clock.now } });
  await s.intake.resume();
  assert.equal(s.store.driveFile("f1")!.choice!.setId, h.set.id);
  assert.equal(s.store.driveFile("f1")!.state, "held");
});

// ---- a campaign's post line takes Drive files only from its source folders ----

test("a post line of a campaign tagging a folder doesn't take a same-named held file from the FreePoster folder", async () => {
  const s = setup();
  s.clock.now = morning();
  folder(s, "vanticoutputs");
  const home = folder(s, "defaultgoogledrive");
  const h = vanticCampaign(s, "InvestF1H1");
  s.store.upsertDriveFile("home1", { name: "InvestF1H1_RAW.mp4", state: "held", size: 1, uploadedAt: s.clock.now, externalId: home, sourcePath: clip, sha256: "x", caption: "Hi",
    choice: { name: "InvestF1H1", styleId: null, setId: 1, raw: true, latest: s.clock.now } });
  await h.tick();
  assert.equal((h.task().choices as { driveId?: string }).driveId, undefined, "not from the FreePoster folder");
  assert.equal(s.store.driveFile("home1")!.state, "held");
});

test("a post line takes the held file from its tagged folder", async () => {
  const s = setup();
  s.clock.now = morning();
  const vantic = folder(s, "vanticoutputs");
  const h = vanticCampaign(s, "InvestF1H1");
  s.store.upsertDriveFile("v1", { name: "InvestF1H1_RAW.mp4", state: "held", size: 1, uploadedAt: s.clock.now, externalId: vantic, sourcePath: clip, sha256: "x", caption: "Hi",
    heldBy: h.id, choice: { name: "InvestF1H1", styleId: null, setId: h.set.id, raw: true, latest: s.clock.now } });
  await h.tick();
  assert.equal((h.task().choices as { driveId?: string }).driveId, "v1");
});

test("a FreePoster-folder file going out by its filename doesn't make a tagging campaign's post line missed", async () => {
  const s = setup();
  s.clock.now = morning();
  folder(s, "vanticoutputs");
  const home = folder(s, "defaultgoogledrive");
  const h = vanticCampaign(s, "InvestF1H1");
  s.store.upsertDriveFile("home1", { name: "InvestF1H1.mp4", state: "reviewing", size: 1, uploadedAt: s.clock.now, externalId: home,
    choice: { name: "InvestF1H1", styleId: "basic", setId: 1, raw: false, latest: s.clock.now } });
  await h.tick();
  assert.notEqual(h.task().state, "missed", h.task().error ?? "");
});
