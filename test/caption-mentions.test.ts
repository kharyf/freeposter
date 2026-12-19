import "./isolated-home.ts";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { join } from "node:path";
import test from "node:test";
import { Store } from "../src/db.ts";
import { ReviewStore } from "../src/review/store.ts";
import { DEFAULT_EDIT } from "../src/edit/settings.ts";
import { publishers } from "../src/platforms/index.ts";
import { checkDraft } from "../src/posts.ts";
import { Runner } from "../src/runner.ts";
import { buildServer } from "../src/server.ts";
import { account, mcpFixture, newStore, sha256, tmp, verticalSilent } from "./helpers.ts";

test("a draft whose caption has a plain @name is refused before anything else", async () => {
  const store = newStore();
  await assert.rejects(
    checkDraft(store, publishers, { sourcePath: "x.mp4", sha256: "", caption: "hi @nike", title: "", accountIds: [], tiktok: null, scheduledAt: null } as any),
    /write \^@name for a mention/,
  );
});

test("editing an upcoming post's caption to a plain @name is refused", async () => {
  const store = newStore();
  const x = store.upsertAccount(account("x"));
  const clip = verticalSilent(tmp(), 2);
  const edit = store.createEdit(clip, sha256(clip), DEFAULT_EDIT);
  store.updateEdit(edit.id, { state: "ready", outputPath: clip, durationSec: 2 });
  store.approveEdit(edit.id);
  const id = store.createPost({ caption: "hi", title: "", sourcePath: clip, sha256: sha256(clip), tiktok: null, scheduledAt: Date.now() + 3_600_000, editId: edit.id }, [x.id]);
  const app = buildServer(store, new Runner(store, publishers, tmp()), publishers);
  const bad = await app.inject({ method: "PATCH", url: `/api/posts/${id}`, payload: { caption: "hi @nike" } });
  assert.equal(bad.statusCode, 400);
  assert.match(bad.json().error, /write \^@name for a mention/);
  const ok = await app.inject({ method: "PATCH", url: `/api/posts/${id}`, payload: { caption: "hi ^@nike" } });
  assert.equal(ok.statusCode, 200, ok.body);
});

test("an agent's caption with a plain @name is a tool error; ^@name posts as @name", async () => {
  const { dir, store, call, published, prepared, approve } = mcpFixture();
  const x = store.upsertAccount(account("x"));
  const video = verticalSilent(dir);
  const bad = await call("publish_video", { video_path: video, account_ids: [x.id], caption: "hi @nike" });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /write \^@name for a mention/);
  const r = await call("publish_video", { video_path: video, account_ids: [x.id], caption: "hi ^@nike" });
  assert.equal(r.isError, undefined, r.content[0].text);
  const review = await prepared(r.structuredContent.id);
  assert.equal(review.state, "pending", review.error ?? "");
  const decided = await approve(r.structuredContent.id);
  assert.equal(decided.ok, true, decided.error);
  const postId = decided.review.post_id;
  for (let i = 0; i < 100 && store.jobsForPost(postId)[0].state !== "published"; i++) await new Promise((res) => setTimeout(res, 100));
  assert.deepEqual(published, ["hi @nike"]);
  assert.equal(store.post(postId)!.caption, "hi ^@nike", "stored as written; only the platform gets @");
});

test("on upgrade, unposted captions' @names become ^@ once; posted ones, emails and URLs are left alone", () => {
  const dir = tmp();
  const key = randomBytes(32);
  const path = join(dir, "up.db");
  const store = new Store(path, key);
  const x = store.upsertAccount(account("x"));
  const clip = verticalSilent(dir, 1);
  const post = (caption: string) => store.createPost({ caption, title: "", sourcePath: clip, sha256: sha256(clip), tiktok: null, scheduledAt: Date.now() + 3_600_000 }, [x.id]);
  const waiting = post("hey @nike, mail me@x.com or https://x.com/@me");
  const posted = post("old @nike");
  store.db.prepare("UPDATE jobs SET state = 'published' WHERE post_id = ?").run(posted);
  store.upsertDriveFile("d", { name: "D.mp4", state: "reviewing", caption: "from @a" });
  const reviews = new ReviewStore(store);
  const { review } = reviews.create({ subjectKind: "file", subjectId: null, revision: 1, sourcePath: clip, draft: { caption: "see @a", title: "", accountIds: [x.id], tiktok: null, scheduledAt: null } as any, expiresAt: Date.now() + 1e6, requestedVia: "agent" });
  store.deletePref("captions.caretMentions"); // as if this database predates ^@
  store.db.close();

  const again = new Store(path, key);
  assert.equal(again.post(waiting)!.caption, "hey ^@nike, mail me@x.com or https://x.com/@me");
  assert.equal(again.post(posted)!.caption, "old @nike");
  assert.equal(again.driveFile("d")!.caption, "from ^@a");
  assert.equal(new ReviewStore(again).get(review.id)!.draft.caption, "see ^@a");
  again.db.close();
  const third = new Store(path, key);
  assert.equal(third.post(waiting)!.caption, "hey ^@nike, mail me@x.com or https://x.com/@me", "a second open changes nothing");
  third.db.close();
});

test("the page counts a caption as posted (^@ab is 3) and warns about a plain @ as you type", () => {
  const html = readFileSync("public/index.html", "utf8");
  const line = /const postedCaptionText = [^\n]+/.exec(html);
  assert.ok(line, "postedCaptionText is in the page");
  const posted = vm.runInNewContext(`${line![0]}; postedCaptionText`);
  assert.equal(posted("^@ab").length, 3);
  assert.equal(posted("mail me^@x"), "mail me^@x", "only at a tag start");
  assert.ok(html.includes("xLength(postedCaptionText(text))"));
  assert.ok(html.includes("postedCaptionText(text).length"));
  assert.ok(html.includes('id="captionMention"'));
  assert.ok(html.includes("write ^@name for a mention"));
});
