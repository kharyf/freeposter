// The review gate: only the user's Approve (the window, through its API) makes a post, a review is decided once
// however often it's clicked, and the post uploads exactly the file that was approved.
import "./isolated-home.ts";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { before, test } from "node:test";
import { config } from "../src/config.ts";
import type { Publisher } from "../src/platforms/base.ts";
import { publishers as real } from "../src/platforms/index.ts";
import { parseTime, ReviewService } from "../src/review/service.ts";
import { Runner } from "../src/runner.ts";
import { buildServer } from "../src/server.ts";
import type { Platform } from "../src/types.ts";
import { account, newStore, tmp, verticalSilent } from "./helpers.ts";

const HOST = { host: `localhost:${config.port}` };
let video: string;
before(() => { video = verticalSilent(tmp(), 2); });

async function setup() {
  const dir = tmp();
  const store = newStore(dir);
  const x = store.upsertAccount(account("x"));
  const uploaded: string[] = [];
  const publishers = { ...real, x: { ...real.x, publish: async (ctx: any) => { uploaded.push(ctx.videoPath); return { url: "https://x.com/u/status/1" }; } } } as Record<Platform, Publisher>;
  const runner = new Runner(store, publishers, join(dir, "renders"));
  mkdirSync(join(dir, "renders"), { recursive: true });
  const reviews = new ReviewService(store, { publishers, runner, dir: join(dir, "reviews") });

  /** An edit an agent asked to post, prepared and waiting for the user. */
  const sendReview = async (caption = "ship it", scheduledAt: number | null = null, fancy: { notes: string[]; cover: { path: string; atSec: number } | null } = { notes: [], cover: null }) => {
    const edit = store.createEdit(video, randomBytes(32).toString("hex"), { tighten: true, captions: true, reframe: true, audio: true, punchIn: true });
    store.updateEdit(edit.id, { state: "ready", outputPath: video, durationSec: 2, progress: 1, ...fancy });
    const review = await reviews.request({ subject: { kind: "edit", id: edit.id }, accountIds: [x.id], caption, title: "", scheduledAt, tiktok: null, allowDuplicate: true, via: "agent" });
    await reviews.tick();
    assert.equal(reviews.reviews.get(review.id)!.state, "pending", reviews.reviews.get(review.id)!.error ?? "");
    return { edit, review: reviews.reviews.get(review.id)! };
  };
  const approve = (id: number) => reviews.approve(id, { via: "window" });
  const posts = () => store.recentPosts().length;
  /** Approving starts the post at once (runner.tick); waits until its jobs are done. */
  const settle = async (postId: number) => {
    for (let i = 0; i < 200; i++) {
      if (store.jobsForPost(postId).every((j) => j.state === "published" || j.state === "failed")) return;
      runner.tick();
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`post ${postId} didn't finish`);
  };
  const server = () => buildServer(store, new Runner(store, real, tmp()), real, {}, undefined, undefined, undefined, { service: reviews });
  return { store, x, runner, reviews, sendReview, approve, posts, uploaded, settle, server };
}

const NOTE = "Blender isn't available (not installed): 1 graphic made with HyperFrames instead";
const coverFile = () => { const p = join(tmp(), "cover.jpg"); writeFileSync(p, Buffer.from([0xff, 0xd8, 0xff, 0xd9])); return p; };

test("the window review shows the notes and the cover, and serves only that cover", async () => {
  const { store, sendReview, server } = await setup();
  const { review } = await sendReview("hi", null, { notes: [NOTE], cover: { path: coverFile(), atSec: 1 } });
  const plain = await sendReview("plain");
  const app = server();
  const list = (await app.inject({ method: "GET", url: "/api/reviews", headers: HOST })).json();
  const mine = list.pending.find((r: any) => r.id === review.id);
  assert.equal(mine.coverUrl, `/api/reviews/${review.id}/cover`);
  assert.deepEqual(mine.notes, [NOTE]);
  const basic = list.pending.find((r: any) => r.id === plain.review.id);
  assert.equal(basic.coverUrl, null);
  assert.deepEqual(basic.notes, []);
  const img = await app.inject({ method: "GET", url: mine.coverUrl, headers: HOST });
  assert.equal(img.statusCode, 200);
  assert.match(String(img.headers["content-type"]), /^image\/jpeg/);
  assert.deepEqual([...img.rawPayload], [0xff, 0xd8, 0xff, 0xd9]);
  assert.equal((await app.inject({ method: "GET", url: `/api/reviews/${plain.review.id}/cover`, headers: HOST })).statusCode, 404);
  assert.equal((await app.inject({ method: "GET", url: "/api/reviews/9999/cover", headers: HOST })).statusCode, 404);
  // The cover file goes away: 404, not an error.
  store.updateEdit(review.subjectId!, { cover: { path: join(tmp(), "gone.jpg"), atSec: 1 } });
  assert.equal((await app.inject({ method: "GET", url: mine.coverUrl, headers: HOST })).statusCode, 404);
  await app.close();
});

test("the window plays the exact file that would post", async () => {
  const { sendReview, server } = await setup();
  const { review } = await sendReview();
  const app = server();
  const list = (await app.inject({ method: "GET", url: "/api/reviews", headers: HOST })).json();
  const mine = list.pending.find((r: any) => r.id === review.id);
  assert.equal(mine.videoUrl, `/api/reviews/${review.id}/video`);
  assert.equal(mine.waiting_for, "the user's decision");
  const res = await app.inject({ method: "GET", url: mine.videoUrl, headers: HOST });
  assert.equal(res.statusCode, 200);
  assert.ok(res.rawPayload.length > 0);
  await app.close();
});

test("Approve posts exactly the approved file, once, however often it's clicked", async () => {
  const { sendReview, approve, posts, reviews, store, settle, uploaded, server } = await setup();
  const { review } = await sendReview();
  const app = server();
  // Two clicks at once, then a third: one post.
  const [a, b] = await Promise.all([
    app.inject({ method: "POST", url: `/api/reviews/${review.id}/approve`, headers: HOST }),
    app.inject({ method: "POST", url: `/api/reviews/${review.id}/approve`, headers: HOST }),
  ]);
  assert.deepEqual([a.statusCode, b.statusCode].sort(), [200, 409]);
  const again = await approve(review.id);
  assert.equal(again.ok, false);
  assert.match(again.message, /Already approved/);
  await app.close();
  assert.equal(posts(), 1);
  const done = reviews.reviews.get(review.id)!;
  assert.equal(done.state, "approved");
  assert.equal(done.decidedVia, "window");

  const post = store.post(done.postId!)!;
  assert.equal(post.approvedSha256, done.masterSha256);
  await settle(post.id);
  const job = store.jobsForPost(post.id)[0];
  assert.equal(job.state, "published", job.error ?? "");
  assert.equal(job.uploadedSha256, done.masterSha256);
  assert.deepEqual(uploaded, [done.masterPath], "uploaded as is, not re-rendered");
  assert.equal(reviews.audit().ok, true);
});

test("an approved edit's post carries the cover as a time in ms and the image; a basic edit's post has none", async () => {
  const { sendReview, approve, posts, reviews, store } = await setup();
  const cover = { path: coverFile(), atSec: 2.5 };
  const fancy = await sendReview("hi", null, { notes: [], cover });
  await approve(fancy.review.id);
  const post = store.post(reviews.reviews.get(fancy.review.id)!.postId!)!;
  assert.deepEqual(post.cover, { atMs: 2500, imagePath: cover.path });

  const plain = await sendReview("plain");
  await approve(plain.review.id);
  assert.equal(posts(), 2);
  assert.equal(store.post(reviews.reviews.get(plain.review.id)!.postId!)!.cover, null);
});

test("Approve then Reject: it stays approved", async () => {
  const { sendReview, approve, reviews, posts } = await setup();
  const { review } = await sendReview();
  await approve(review.id);
  const rejected = await reviews.reject(review.id, { via: "window", reason: "none" });
  assert.equal(rejected.ok, false);
  assert.equal(reviews.reviews.get(review.id)!.state, "approved");
  assert.equal(posts(), 1);
});

test("Approve on an old version is refused: the review is superseded", async () => {
  const { sendReview, approve, reviews, posts, store } = await setup();
  const { review, edit } = await sendReview();
  // The agent revised the edit (revise_edit): the old one is replaced.
  store.closeEdit(edit.id, "superseded");
  const out = await approve(review.id);
  assert.equal(out.ok, false);
  assert.equal(reviews.reviews.get(review.id)!.state, "superseded");
  assert.equal(posts(), 0);
});

test("Approve after the review expired posts nothing", async () => {
  const { sendReview, approve, reviews, posts, store } = await setup();
  const { review } = await sendReview();
  store.db.prepare("UPDATE reviews SET expires_at = ? WHERE id = ?").run(Date.now() - 1, review.id);
  await approve(review.id);
  assert.equal(reviews.reviews.get(review.id)!.state, "expired");
  assert.equal(posts(), 0);
});

test("a changed file can't be approved, and a post whose file changed afterwards isn't uploaded", async () => {
  const { sendReview, approve, reviews, posts, store, settle, uploaded } = await setup();
  const first = await sendReview();
  appendFileSync(first.review.masterPath!, "x");
  await approve(first.review.id);
  assert.equal(reviews.reviews.get(first.review.id)!.state, "failed");
  assert.equal(posts(), 0);

  // Approved for later, then changed before it went out: the runner checks right before it sends anything.
  const second = await sendReview("another", Date.now() + 3_600_000);
  await approve(second.review.id);
  const postId = reviews.reviews.get(second.review.id)!.postId!;
  appendFileSync(second.review.masterPath!, "x");
  store.reschedulePost(postId, null);
  await settle(postId);
  const job = store.jobsForPost(postId)[0];
  assert.equal(job.state, "failed");
  assert.match(job.error!, /changed after it was approved/);
  assert.deepEqual(uploaded, []);
});

test("Reject closes the review and the edit, with the reason", async () => {
  const { sendReview, reviews, store, posts, server } = await setup();
  const { review, edit } = await sendReview();
  const app = server();
  const res = await app.inject({ method: "POST", url: `/api/reviews/${review.id}/reject`, headers: HOST, payload: { reason: "captions", note: "typo" } });
  await app.close();
  assert.equal(res.statusCode, 200);
  const r = reviews.reviews.get(review.id)!;
  assert.equal(r.state, "rejected");
  assert.equal(r.reason, "captions");
  assert.equal(r.note, "typo");
  assert.equal(store.edit(edit.id)!.state, "rejected");
  assert.equal(posts(), 0);
});

test("Redo takes a reason and a note, maps its time to the source, and tells the agent", async () => {
  const { sendReview, reviews, store, posts } = await setup();
  config.produce.webhookUrl = "http://localhost:9/hook";
  try {
    const { review, edit } = await sendReview();
    // The edit kept 0-5 s and 10-30 s of the source: 0:14 in the edit is 0:19 in the source.
    const cuts = join(tmp(), "cuts.json");
    writeFileSync(cuts, JSON.stringify([{ start: 0, end: 5 }, { start: 10, end: 30 }]));
    store.updateEdit(edit.id, { cutsPath: cuts });
    const out = await reviews.redo(review.id, { via: "window", reason: "cuts", note: "the cut at 0:14 is too early" });
    assert.equal(out.ok, true, out.message);
    const r = reviews.reviews.get(review.id)!;
    assert.equal(r.state, "redo");
    assert.equal(r.reason, "cuts");
    assert.equal(r.atSec, 14);
    const view = reviews.view(r);
    assert.equal((view.redo as any).source_sec, 19);
    const event = store.outbox().find((e) => e.event === "review.redo")!;
    assert.match(JSON.parse(event.body).summary, /revise_edit/);
    assert.equal(posts(), 0);
  } finally {
    config.produce.webhookUrl = "";
  }
});

test("a redo no agent picks up: listed as the agent's, and after a while the window tells the user", async () => {
  const { sendReview, reviews, store, server } = await setup();
  const { review } = await sendReview();
  await reviews.redo(review.id, { via: "window", reason: "captions", note: "fix the spelling at 0:01" });
  assert.deepEqual(reviews.agentTodo().map((r) => r.id), [review.id]);
  assert.equal(reviews.view(reviews.reviews.get(review.id)!).waiting_for, "the agent to make the redo");
  const app = server();
  const unpicked = async () => (await app.inject({ method: "GET", url: "/api/reviews", headers: HOST })).json().unpicked;

  assert.deepEqual(await unpicked(), [], "not before the wait is up");
  store.db.prepare("UPDATE reviews SET decided_at = ? WHERE id = ?").run(Date.now() - 11 * 60_000, review.id);
  const shown = await unpicked();
  assert.equal(shown.length, 1);
  assert.equal(shown[0].id, review.id);
  assert.match(shown[0].message, /No agent has picked up your redo of edit \d+ yet/);

  // An agent reads it from the feed: no longer unpicked, but still the agent's until a new version comes.
  store.markEventsRead([store.eventByKey(`review.redo:${review.id}`)!.id]);
  assert.deepEqual(await unpicked(), []);
  assert.deepEqual(reviews.agentTodo().map((r) => r.id), [review.id]);
  await app.close();

  // The agent makes the new edit: nothing is waiting for it any more.
  const edit = store.edit(review.subjectId!)!;
  store.createEdit(edit.sourcePath, edit.sha256, { ...edit.settings, captions: false }, edit.id);
  assert.deepEqual(reviews.agentTodo(), []);
  assert.deepEqual(reviews.unpicked(), []);
});

test("a redo FreePoster makes itself isn't the agent's", async () => {
  const { sendReview, reviews } = await setup();
  const { review } = await sendReview();
  reviews.autoRedo = () => "zooms off, edit 99";
  await reviews.redo(review.id, { via: "window", reason: "zooms", note: null });
  assert.equal(reviews.awaitingAgent(reviews.reviews.get(review.id)!), false);
});

test("a database from before reviews were window-only still works, and the old chat bot's settings are dropped", () => {
  const dir = tmp();
  const db = new DatabaseSync(join(dir, "test.db"));
  // The reviews table as it was, with the columns for a chat card, and a stored bot token.
  db.exec(`CREATE TABLE reviews (id INTEGER PRIMARY KEY, subject_kind TEXT NOT NULL, subject_id INTEGER, revision INTEGER NOT NULL DEFAULT 1,
    source_path TEXT NOT NULL, master_path TEXT, master_sha256 TEXT, view_path TEXT, duration_sec REAL, draft TEXT NOT NULL, state TEXT NOT NULL,
    step TEXT, expires_at INTEGER NOT NULL, requested_via TEXT NOT NULL, nonce_hash TEXT, chat_id INTEGER, card_message_id INTEGER,
    card_dirty INTEGER NOT NULL DEFAULT 0, card_version INTEGER NOT NULL DEFAULT 0, send_attempts INTEGER NOT NULL DEFAULT 0,
    next_send_at INTEGER NOT NULL DEFAULT 0, send_error TEXT, prompt_message_id INTEGER, decided_at INTEGER, decided_via TEXT, decided_by INTEGER,
    decision_update_id INTEGER UNIQUE, reason TEXT, note TEXT, at_sec REAL, post_id INTEGER, error TEXT, auto INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE prefs (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO prefs VALUES ('telegram.token', '"secret"'), ('telegram.paired', '{}');`);
  db.close();
  const store = newStore(dir);
  assert.deepEqual(store.db.prepare("SELECT key FROM prefs WHERE key LIKE 'telegram.%'").all(), []);
  const reviews = new ReviewService(store, { publishers: real, runner: { tick() {} }, dir: join(dir, "reviews") });
  const { review } = reviews.reviews.create({ subjectKind: "file", subjectId: null, revision: 1, sourcePath: video, draft: { accountIds: [], caption: "c", title: "", scheduledAt: null, tiktok: null, allowDuplicate: true, captionTopic: null }, expiresAt: Date.now() + 60_000, requestedVia: "agent" });
  assert.ok(reviews.reviews.prepared(review.id, { masterPath: video, masterSha256: "a".repeat(64), durationSec: 2, draft: review.draft }));
  assert.ok(reviews.reviews.decide(review.id, "rejected", { via: "window" }));
  assert.equal(reviews.reviews.decide(review.id, "approved", { via: "window" }), false, "decided once");
});

test("times in notes", () => {
  assert.equal(parseTime("the cut at 0:14 is too early"), 14);
  assert.equal(parseTime("around 1:02.5"), 62.5);
  assert.equal(parseTime("at 14 seconds"), 14);
  assert.equal(parseTime("captions are off"), null);
});

test("the audit catches an upload that isn't the approved file", async () => {
  const { sendReview, approve, reviews, store, settle } = await setup();
  const { review } = await sendReview();
  await approve(review.id);
  await settle(reviews.reviews.get(review.id)!.postId!);
  assert.equal(reviews.audit().ok, true);
  const job = store.jobsForPost(reviews.reviews.get(review.id)!.postId!)[0];
  store.recordUpload(job.id, "f".repeat(64));
  const audit = reviews.audit();
  assert.equal(audit.ok, false);
  assert.match(audit.problems[0].problem, /uploaded ffff/);
});
