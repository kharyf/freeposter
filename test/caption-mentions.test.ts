import "./isolated-home.ts";
import assert from "node:assert/strict";
import test from "node:test";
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
