import "./isolated-home.ts";
import assert from "node:assert/strict";
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createAccountSet, defaultSetId } from "../src/accounts.ts";
import { config } from "../src/config.ts";
import { photoSetFrom, type PhotoSet } from "../src/photos.ts";
import { publishers } from "../src/platforms/index.ts";
import { checkDraft, DuplicateError, postView, type Draft } from "../src/posts.ts";
import { ResourceStore } from "../src/resources/store.ts";
import type { Platform } from "../src/types.ts";
import { account, makeVideo, newStore, tmp } from "./helpers.ts";

const R2 = { accountId: "acct", accessKeyId: "key", secretAccessKey: "secret", bucket: "bucket", publicUrl: "https://media.example.com" };
const BLANK_R2 = { accountId: "", accessKeyId: "", secretAccessKey: "", bucket: "", publicUrl: "" };
const tiktok = { privacyLevel: "SELF_ONLY", disableComment: false, disableDuet: true, disableStitch: true, brandContent: false, brandOrganic: false };

const src = tmp();
const pngPath = makeVideo(src, "pic.png", ["-f", "lavfi", "-i", "testsrc2=size=640x800", "-frames:v", "1"]);

function fixture() {
  const store = newStore();
  const rs = new ResourceStore(store);
  const setId = defaultSetId(store);
  let n = 0;
  /** Adds an image resource (each a distinct copy, so each has its own file) and returns its id. */
  const image = async (set = setId) => {
    const copy = join(tmp(), `pic-${++n}.png`);
    copyFileSync(pngPath, copy);
    const r = await rs.addFile(set, copy, `pic-${n}.png`);
    if (typeof r === "string") throw new Error(r);
    return r.id;
  };
  const acct = (platform: Platform) => store.upsertAccount(account(platform)).id;
  return { store, rs, setId, image, acct };
}

const draftFor = (photos: PhotoSet, accountIds: number[], caption = "Three good places"): Draft => ({
  caption, title: "", sourcePath: photos.items[0].path, sha256: "set", accountIds, tiktok, scheduledAt: null, photos,
});

function withR2<T>(r2: typeof R2, fn: () => Promise<T>): Promise<T> {
  const before = config.r2;
  config.r2 = r2;
  return fn().finally(() => { config.r2 = before; });
}

test("photoSetFrom keeps the order and snapshots each file", async () => {
  const f = fixture();
  const ids = [await f.image(), await f.image(), await f.image()];
  const set = photoSetFrom(f.rs, f.setId, [ids[2], ids[0], ids[1]], 1);
  assert.ok(typeof set !== "string", String(set));
  assert.deepEqual(set.items.map((i) => i.resourceId), [ids[2], ids[0], ids[1]]);
  assert.equal(set.coverIndex, 1);
  assert.equal(set.items[0].path, f.rs.get(ids[2])!.path);
  assert.equal(set.items[0].sha256, f.rs.get(ids[2])!.sha256);
});

test("photoSetFrom refuses what can't be posted", async () => {
  const f = fixture();
  const a = await f.image();
  const other = createAccountSet(f.store, "Other");
  assert.ok(typeof other !== "string");
  const foreign = await f.image(other.id);
  const text = f.rs.addText(f.setId, "Note", "hello");
  assert.ok(typeof text !== "string");
  const gone = await f.image();
  f.rs.remove(gone);
  assert.equal(photoSetFrom(f.rs, f.setId, [], 0), "pick at least one image");
  assert.equal(photoSetFrom(f.rs, f.setId, [foreign], 0), "that image isn't in this account set");
  assert.equal(photoSetFrom(f.rs, f.setId, [text.id], 0), `@${text.tag} is text, not an image`);
  assert.equal(photoSetFrom(f.rs, f.setId, [gone], 0), "no such resource");
  assert.equal(photoSetFrom(f.rs, f.setId, [a, a], 0), "each image can be used once per post");
  assert.equal(photoSetFrom(f.rs, f.setId, [a], 1), "the cover must be one of the post's images");
  assert.equal(photoSetFrom(f.rs, f.setId, Array.from({ length: 36 }, (_, i) => 1000 + i), 0), "a photo post takes at most 35 images");
});

test("checkDraft refuses a photo post to YouTube", async () => {
  const f = fixture();
  const set = photoSetFrom(f.rs, f.setId, [await f.image()], 0) as PhotoSet;
  await withR2(R2, () => assert.rejects(checkDraft(f.store, publishers, draftFor(set, [f.acct("youtube")])), /YouTube \(@youtubeuser\): YouTube can't take photo posts yet/));
});

test("checkDraft refuses more images than a chosen platform takes", async () => {
  const f = fixture();
  const ids = [];
  for (let i = 0; i < 11; i++) ids.push(await f.image());
  const seven = photoSetFrom(f.rs, f.setId, ids.slice(0, 7), 0) as PhotoSet;
  const eleven = photoSetFrom(f.rs, f.setId, ids, 0) as PhotoSet;
  const tt = f.acct("tiktok");
  await withR2(R2, async () => {
    await assert.rejects(checkDraft(f.store, publishers, draftFor(seven, [tt, f.acct("x")])), /X \(@xuser\): takes at most 4 images; this post has 7/);
    await checkDraft(f.store, publishers, draftFor(seven, [tt]));
    await assert.rejects(checkDraft(f.store, publishers, draftFor(eleven, [f.acct("instagram")])), /Instagram \(@instagramuser\): takes at most 10 images; this post has 11/);
  });
});

test("checkDraft refuses a blank caption on a photo post", async () => {
  const f = fixture();
  const set = photoSetFrom(f.rs, f.setId, [await f.image()], 0) as PhotoSet;
  await withR2(R2, () => assert.rejects(checkDraft(f.store, publishers, draftFor(set, [f.acct("x")], "  ")), /write a caption for a photo post/));
});

test("checkDraft needs R2 for TikTok, Instagram and Facebook but not for X", async () => {
  const f = fixture();
  const set = photoSetFrom(f.rs, f.setId, [await f.image()], 0) as PhotoSet;
  await withR2(BLANK_R2, async () => {
    for (const p of ["tiktok", "instagram", "facebook"] as Platform[]) {
      await assert.rejects(checkDraft(f.store, publishers, draftFor(set, [f.acct(p)])), /set up photo hosting \(R2\) in Setup to post photos to TikTok, Instagram or Facebook/, p);
    }
    await checkDraft(f.store, publishers, draftFor(set, [f.acct("x")]));
  });
});

test("a photo post round-trips through the Store and shows as photos", async () => {
  const f = fixture();
  const set = photoSetFrom(f.rs, f.setId, [await f.image(), await f.image()], 1) as PhotoSet;
  const id = f.store.createPost(draftFor(set, []), [f.acct("x")]);
  assert.deepEqual(f.store.post(id)!.photos, set);
  const view = postView(f.store, { post: f.store.post(id)!, jobs: f.store.jobsForPost(id) });
  assert.equal(view.kind, "photos");
  assert.equal(view.photoCount, 2);
  const videoId = f.store.createPost({ caption: "v", title: "", sourcePath: "v.mp4", sha256: "v", tiktok: null }, []);
  const v = postView(f.store, { post: f.store.post(videoId)!, jobs: [] });
  assert.equal(v.kind, "video");
  assert.equal(v.photoCount, null);
});

test("the same photos to the same account is a duplicate", async () => {
  const f = fixture();
  const set = photoSetFrom(f.rs, f.setId, [await f.image(), await f.image()], 0) as PhotoSet;
  const x = f.acct("x");
  const d = { ...draftFor(set, [x]), sha256: (await import("../src/photos.ts")).photoSetSha(set) };
  f.store.createPost(d, [x]);
  await assert.rejects(checkDraft(f.store, publishers, d), DuplicateError);
  await checkDraft(f.store, publishers, d, true);
});

// ---- POST /api/photo-posts ----

import { readFileSync } from "node:fs";
import { Runner } from "../src/runner.ts";
import { buildServer } from "../src/server.ts";
import { multipart } from "./helpers.ts";

async function routeSetup() {
  const store = newStore();
  const app = buildServer(store, new Runner(store, publishers, tmp()), publishers);
  const ids: number[] = [];
  const data = readFileSync(pngPath);
  for (let i = 0; i < 7; i++) {
    const up = await app.inject({ method: "POST", url: "/api/resources", ...multipart({ setId: "1" }, { name: `p${i}.png`, data: Buffer.concat([data]) }) });
    assert.equal(up.statusCode, 200, up.body);
    ids.push(up.json().id);
  }
  const acct = (p: Platform) => store.upsertAccount(account(p)).id;
  // Scheduled an hour out, so the runner doesn't start the jobs during the test.
  const body = (o: Record<string, unknown>) => ({ setId: 1, coverIndex: 0, caption: "Three good places", title: "", tiktok, scheduledAt: Date.now() + 3_600_000, ...o });
  const post = (o: Record<string, unknown>) => app.inject({ method: "POST", url: "/api/photo-posts", payload: body(o) });
  return { store, app, ids, acct, post };
}

test("POST /api/photo-posts queues one job per account", async () => {
  const t = await routeSetup();
  await withR2(R2, async () => {
    const res = await t.post({ resourceIds: t.ids.slice(0, 2), accounts: [t.acct("tiktok"), t.acct("instagram"), t.acct("x")] });
    assert.equal(res.statusCode, 200, res.body);
    const post = t.store.post(res.json().postId)!;
    assert.equal(post.photos!.items.length, 2);
    assert.equal(post.origin, "window");
    assert.equal(post.captionTopic, null);
    assert.equal(t.store.jobsForPost(post.id).length, 3);
  });
});

test("POST /api/photo-posts refuses 7 images with an X account and queues nothing", async () => {
  const t = await routeSetup();
  await withR2(R2, async () => {
    const res = await t.post({ resourceIds: t.ids, accounts: [t.acct("tiktok"), t.acct("x")] });
    assert.equal(res.statusCode, 400);
    assert.match(res.json().error, /X \(@xuser\): takes at most 4 images; this post has 7/);
    assert.equal(t.store.recentPosts().length, 0);
  });
});

test("POST /api/photo-posts answers 409 for a duplicate", async () => {
  const t = await routeSetup();
  await withR2(R2, async () => {
    const x = t.acct("x");
    assert.equal((await t.post({ resourceIds: t.ids.slice(0, 2), accounts: [x] })).statusCode, 200);
    const again = await t.post({ resourceIds: t.ids.slice(0, 2), accounts: [x] });
    assert.equal(again.statusCode, 409);
    assert.equal(again.json().duplicate, true);
    assert.equal((await t.post({ resourceIds: t.ids.slice(0, 2), accounts: [x], allowDuplicate: true })).statusCode, 200);
  });
});

test("POST /api/photo-posts refuses a bad request body", async () => {
  const t = await routeSetup();
  assert.equal((await t.post({ resourceIds: "1,2", accounts: [t.acct("x")] })).statusCode, 400);
  assert.equal((await t.post({ resourceIds: [t.ids[0]], accounts: [t.acct("x")], setId: "nope" })).json().error, "no such account set");
});

test("GET /api/posts shows a photo post's kind and image count", async () => {
  const t = await routeSetup();
  await withR2(R2, async () => {
    await t.post({ resourceIds: t.ids.slice(0, 3), accounts: [t.acct("x")] });
    const [p] = (await t.app.inject("/api/posts")).json();
    assert.equal(p.kind, "photos");
    assert.equal(p.photoCount, 3);
  });
});

test("cancelling a scheduled photo post keeps the resource images", async () => {
  const { existsSync } = await import("node:fs");
  const t = await routeSetup();
  await withR2(R2, async () => {
    const res = await t.post({ resourceIds: t.ids.slice(0, 2), accounts: [t.acct("x")] });
    const post = t.store.post(res.json().postId)!;
    const del = await t.app.inject({ method: "DELETE", url: `/api/posts/${post.id}` });
    assert.equal(del.statusCode, 200, del.body);
    assert.equal(t.store.post(post.id), undefined, "the post is gone");
    for (const item of post.photos!.items) assert.ok(existsSync(item.path), `resource file ${item.path} must stay`);
  });
});
