import assert from "node:assert/strict";
import { test } from "node:test";
import { DriveWatcher } from "../src/drive/watcher.ts";
import { ExternalStore } from "../src/resources/external.ts";
import type { DriveFile } from "../src/drive/client.ts";
import { account, json, mockFetch, newStore } from "./helpers.ts";

const FOLDER = "1gz2qTGVjYyDM9vTB8Ik0DmaBWyMAISry";

/** A Drive API stand-in whose folder listing the test changes between polls. */
function drive(store = newStore()) {
  store.saveDriveTokens({ accessToken: "at-1", refreshToken: "rt-1", expiresAt: Date.now() + 3_600_000 }, "me@example.com");
  store.setDriveFolder(FOLDER);
  // `changes` is what the change feed reports on its next read (then it's empty again); `feed` 410s an old token.
  const state = { files: [] as Partial<DriveFile>[], changes: [] as any[], feedStatus: 200, tokenStatus: 200, folder: FOLDER, tokens: 0 };
  const asDrive = (f: Partial<DriveFile>) => ({ mimeType: "video/mp4", createdTime: "2026-11-01T10:00:00Z", ...f, size: String(f.size ?? 0) });
  const fake = mockFetch((url) => {
    if (url.startsWith("https://oauth2.googleapis.com/token")) {
      return state.tokenStatus === 200 ? json({ access_token: "at-2", expires_in: 3600 }) : json({ error: "invalid_grant" }, state.tokenStatus);
    }
    if (url.startsWith("https://www.googleapis.com/drive/v3/files?")) {
      const q = new URL(url).searchParams.get("q")!;
      assert.match(q, new RegExp(`'${state.folder}' in parents`));
      assert.match(q, /trashed=false/);
      assert.match(q, /mimeType contains 'video\/'/);
      return json({ files: state.files.map(asDrive) });
    }
    if (url.startsWith("https://www.googleapis.com/drive/v3/changes/startPageToken")) return json({ startPageToken: `t${++state.tokens}` });
    if (url.startsWith("https://www.googleapis.com/drive/v3/changes?")) {
      if (state.feedStatus !== 200) return json({ error: { message: "Invalid page token" } }, state.feedStatus);
      const changes = state.changes.map((c) => ({ ...c, file: c.file && { parents: [state.folder], ...asDrive(c.file) } }));
      state.changes = [];
      return json({ changes, newStartPageToken: `t${++state.tokens}` });
    }
    return new Response("not found", { status: 404 });
  });
  const handed: DriveFile[] = [];
  const watcher = new DriveWatcher(store, (f) => { handed.push(f); });
  return { store, state, fake, handed, watcher };
}

test("existing files at connect are ignored", async (t) => {
  const { store, state, fake, handed, watcher } = drive();
  t.after(fake.restore);
  state.files = [{ id: "old", name: "Old_11.1.26_5.30.pm.mp4", size: 10, md5Checksum: "a" }];
  await watcher.poll();
  await watcher.poll();
  assert.deepEqual(handed, []);
  assert.equal(store.driveFile("old")!.state, "ignored");
  assert.match(store.driveFile("old")!.note!, /already in the folder/);
});

test("file not picked up until its upload finishes", async (t) => {
  const { state, fake, handed, watcher, store } = drive();
  t.after(fake.restore);
  await watcher.poll(); // baseline: empty folder
  state.changes = [{ file: { id: "new", name: "New_11.2.26_9.00.am.mp4", size: 100 } }];
  state.files = [{ id: "new", name: "New_11.2.26_9.00.am.mp4", size: 100 }];
  await watcher.poll();
  assert.equal(handed.length, 0, "no checksum yet: still uploading");
  assert.equal(store.driveFile("new")!.state, "pending");
  state.files = [{ id: "new", name: "New_11.2.26_9.00.am.mp4", size: 200, md5Checksum: "m" }];
  await watcher.poll(); // the folder is listed while an upload is finishing, even if the feed is quiet
  assert.equal(handed.length, 1);
  assert.equal(handed[0].id, "new");
  assert.equal(handed[0].size, 200);
  assert.equal(store.driveFile("new")!.uploadedAt, Date.parse("2026-11-01T10:00:00Z"), "Drive's upload time is kept");
});

test("a finished upload is found from the change feed on the next poll, without listing the folder", async (t) => {
  const { state, fake, handed, watcher } = drive();
  t.after(fake.restore);
  await watcher.poll(); // baseline
  const before = fake.calls.filter((c) => c.url.includes("/drive/v3/files?")).length;
  state.changes = [{ file: { id: "up", name: "Gatekeepers.mov", mimeType: "video/quicktime", size: 5, md5Checksum: "m" } }];
  await watcher.poll();
  assert.deepEqual(handed.map((f) => f.id), ["up"]);
  assert.equal(handed[0].mimeType, "video/quicktime");
  assert.equal(fake.calls.filter((c) => c.url.includes("/drive/v3/files?")).length, before, "only the change feed was read");
  const feed = fake.calls.filter((c) => c.url.includes("/drive/v3/changes?")).map((c) => new URL(c.url).searchParams.get("pageToken"));
  await watcher.poll();
  const next = fake.calls.filter((c) => c.url.includes("/drive/v3/changes?")).map((c) => new URL(c.url).searchParams.get("pageToken"));
  assert.notEqual(next.at(-1), feed.at(-1), "each poll reads on from where the last one stopped");
});

test("changes elsewhere in Drive are ignored", async (t) => {
  const { state, fake, handed, watcher } = drive();
  t.after(fake.restore);
  await watcher.poll();
  state.changes = [
    { file: { id: "other", name: "o.mp4", size: 5, md5Checksum: "m", parents: ["someOtherFolder"] } },
    { file: { id: "doc", name: "notes", mimeType: "application/vnd.google-apps.document", size: 0 } },
    { file: { id: "bin", name: "b.mp4", size: 5, md5Checksum: "m", trashed: true } },
    { removed: true, fileId: "gone" },
  ];
  await watcher.poll();
  assert.deepEqual(handed, []);
});

test("a change token Drive no longer accepts falls back to listing the folder", async (t) => {
  const { state, fake, handed, watcher, store } = drive();
  t.after(fake.restore);
  await watcher.poll();
  state.feedStatus = 410;
  state.files = [{ id: "f", name: "F.mp4", size: 5, md5Checksum: "m" }];
  await watcher.poll();
  assert.deepEqual(handed.map((f) => f.id), ["f"]);
  assert.equal(store.driveConnection()!.error, null, "not reported to the user");
  assert.ok(store.driveConnection()!.changesToken, "a fresh token to read on from");
});

test("each drive file handed over once", async (t) => {
  const { state, fake, handed, watcher } = drive();
  t.after(fake.restore);
  await watcher.poll();
  state.files = [{ id: "f", name: "F_11.2.26_9.00.am.mp4", size: 5, md5Checksum: "m" }];
  for (let i = 0; i < 5; i++) {
    state.changes = [{ file: state.files[0] }];
    await watcher.poll();
  }
  assert.equal(handed.length, 1);
});

test("expired access token is refreshed and saved", async (t) => {
  const { store, fake, watcher } = drive();
  t.after(fake.restore);
  store.saveDriveTokens({ accessToken: "at-old", refreshToken: "rt-1", expiresAt: Date.now() - 1000 });
  await watcher.poll();
  assert.equal(store.driveConnection()!.accessToken, "at-2");
  const listCall = fake.calls.find((c) => c.url.includes("/drive/v3/files?"))!;
  assert.equal(listCall.headers.authorization, "Bearer at-2");
});

test("revoked token stops polling and reports", async (t) => {
  const { store, state, fake, watcher } = drive();
  t.after(fake.restore);
  store.saveDriveTokens({ accessToken: "at-old", refreshToken: "rt-1", expiresAt: Date.now() - 1000 });
  state.tokenStatus = 400;
  await watcher.poll();
  assert.match(store.driveConnection()!.error!, /reconnect/);
  const calls = fake.calls.length;
  await watcher.poll();
  assert.equal(fake.calls.length, calls, "no more calls until the user reconnects");
});

test("changing the folder starts a new baseline", async (t) => {
  const { store, state, fake, handed, watcher } = drive();
  t.after(fake.restore);
  await watcher.poll();
  const ext = new ExternalStore(store);
  ext.update(ext.list()[0].id, { link: "https://drive.google.com/drive/folders/anotherFolder1" });
  state.folder = "anotherFolder1";
  state.files = [{ id: "there", name: "T_11.2.26_9.00.am.mp4", size: 5, md5Checksum: "m" }];
  await watcher.poll();
  state.changes = [{ file: state.files[0] }];
  await watcher.poll();
  assert.deepEqual(handed, []);
});

test("a folder FreePoster can't open is reported, and fixing the link clears it", async (t) => {
  const store = newStore();
  store.saveDriveTokens({ accessToken: "at-1", refreshToken: "rt-1", expiresAt: Date.now() + 3_600_000 }, "me@example.com");
  store.setDriveFolder("missingFolder123");
  const fake = mockFetch((url) =>
    url.includes("/changes/startPageToken") ? json({ startPageToken: "t1" }) : json({ error: { code: 404, message: "File not found: ." } }, 404));
  t.after(fake.restore);
  await new DriveWatcher(store, () => {}).poll();
  assert.match(store.driveConnection()!.error!, /folder/i);
  const ext = new ExternalStore(store);
  ext.update(ext.list()[0].id, { link: "https://drive.google.com/drive/folders/1gz2qTGVjYyDM9vTB8Ik0DmaBWyMAISry" });
  assert.equal(store.driveConnection()!.error, null);
});

test("sync takes deleted videos off the list, cancels their unsent posts, and leaves the rest", async (t) => {
  const { store, state, fake, handed, watcher } = drive();
  t.after(fake.restore);
  await watcher.poll(); // baseline: empty folder
  const acct = store.upsertAccount(account("x"));
  store.upsertDriveFile("kept", { name: "Kept", state: "needs_caption", size: 1, md5: "a" });
  store.upsertDriveFile("gone", { name: "Gone", state: "needs_caption", size: 1, md5: "b" });
  store.upsertDriveFile("busy", { name: "Busy", state: "transcribing", size: 1, md5: "c" });
  store.upsertDriveFile("sched", { name: "Sched", state: "queued", size: 1, md5: "d" });
  const postId = store.createDrivePost("sched", {
    sourcePath: "", sha256: "s", caption: "c", title: "t",
    tiktok: { privacyLevel: "SELF_ONLY", disableComment: false, disableDuet: false, disableStitch: false, brandContent: false, brandOrganic: false },
  }, [acct.id], null)!;
  state.files = [{ id: "kept", name: "Kept", size: 1, md5Checksum: "a" }];

  const out = await watcher.sync();
  assert.deepEqual(out!.removed.sort(), ["Gone", "Sched"]);
  assert.equal(out!.cancelledPosts, 1);
  assert.deepEqual(out!.busy, ["Busy"]);
  assert.equal(store.post(postId), undefined, "the unsent post is cancelled");
  assert.deepEqual(store.driveFiles().map((f) => f.name).sort(), ["Busy", "Kept"]);
  assert.equal(store.driveFile("gone")!.state, "removed", "still remembered, so it's never taken in again");

  // Restored from the trash: already known, so it isn't posted again.
  state.files.push({ id: "gone", name: "Gone", size: 1, md5Checksum: "b" });
  state.changes = [{ file: { id: "gone", name: "Gone", size: 1, md5Checksum: "b" } }];
  await watcher.poll();
  assert.deepEqual(handed, []);
});

test("sync leaves posts that already went out", async (t) => {
  const { store, state, fake, watcher } = drive();
  t.after(fake.restore);
  await watcher.poll();
  const acct = store.upsertAccount(account("x"));
  store.upsertDriveFile("done", { name: "Done", state: "queued", size: 1, md5: "a" });
  const postId = store.createDrivePost("done", {
    sourcePath: "", sha256: "s", caption: "c", title: "t",
    tiktok: { privacyLevel: "SELF_ONLY", disableComment: false, disableDuet: false, disableStitch: false, brandContent: false, brandOrganic: false },
  }, [acct.id], null)!;
  for (const j of store.jobsForPost(postId)) store.finishJob(j.id, "published", { resultUrl: "https://x.com/p/1" });
  state.files = [];
  const out = await watcher.sync();
  assert.deepEqual(out!.removed, ["Done"]);
  assert.equal(out!.cancelledPosts, 0);
  assert.ok(store.post(postId), "a published post is kept in the history");
  assert.equal(store.driveFiles().length, 0);
});

// ---- several watched folders (External Resources Folder rows with Watch on) ----

const FA = "folderAAAAAAAAAA";
const FB = "folderBBBBBBBBBB";
const FC = "folderCCCCCCCCCC";
const link = (id: string) => `https://drive.google.com/drive/folders/${id}`;

/** A Drive stand-in with a listing per folder; `changes` items carry their own parents. */
function multiDrive() {
  const store = newStore();
  store.saveDriveTokens({ accessToken: "at-1", refreshToken: "rt-1", expiresAt: Date.now() + 3_600_000 }, "me@example.com");
  const ext = new ExternalStore(store);
  const folders: Record<string, Partial<DriveFile>[]> = { [FA]: [], [FB]: [], [FC]: [] };
  const state = { changes: [] as { file: Partial<DriveFile> & { parents: string[] } }[], tokens: 0, listed: [] as string[] };
  const asDrive = (f: Partial<DriveFile>) => ({ mimeType: "video/mp4", createdTime: "2026-11-01T10:00:00Z", ...f, size: String(f.size ?? 0) });
  const fake = mockFetch((url) => {
    if (url.startsWith("https://www.googleapis.com/drive/v3/files?")) {
      const folder = /'([^']+)' in parents/.exec(new URL(url).searchParams.get("q")!)![1];
      state.listed.push(folder);
      return json({ files: (folders[folder] ?? []).map(asDrive) });
    }
    if (url.includes("/changes/startPageToken")) return json({ startPageToken: `t${++state.tokens}` });
    if (url.startsWith("https://www.googleapis.com/drive/v3/changes?")) {
      const changes = state.changes.map((c) => ({ file: { ...asDrive(c.file), parents: c.file.parents } }));
      state.changes = [];
      return json({ changes, newStartPageToken: `t${++state.tokens}` });
    }
    return new Response("not found", { status: 404 });
  });
  const handed: DriveFile[] = [];
  const watcher = new DriveWatcher(store, (f) => { handed.push(f); });
  const watch = (slug: string, id: string, on = true) => {
    const r = ext.add({ type: "folder", slug, link: link(id) });
    if (typeof r === "string") throw new Error(r);
    if (on) ext.update(r.id, { watch: true });
    return ext.get(r.id)!;
  };
  return { store, ext, folders, state, fake, handed, watcher, watch };
}

test("each watched folder gets its own baseline; a new video is queued under the folder it arrived in", async (t) => {
  const d = multiDrive();
  t.after(d.fake.restore);
  const a = d.watch("folda", FA);
  const b = d.watch("foldb", FB);
  d.folders[FA] = [{ id: "oldA", name: "OldA.mp4", size: 1, md5Checksum: "a" }];
  d.folders[FB] = [{ id: "oldB", name: "OldB.mp4", size: 1, md5Checksum: "b" }];
  await d.watcher.poll();
  assert.equal(d.handed.length, 0);
  assert.equal(d.store.driveFile("oldA")!.state, "ignored");
  assert.equal(d.store.driveFile("oldB")!.state, "ignored");
  d.state.changes = [{ file: { id: "newB", name: "New_11.2.26_9.00.am.mp4", size: 5, md5Checksum: "n", parents: [FB] } }];
  await d.watcher.poll();
  assert.deepEqual(d.handed.map((f) => f.id), ["newB"]);
  assert.equal(d.store.driveFile("newB")!.externalId, b.id);
  assert.notEqual(a.id, b.id);
});

test("turning on a third folder baselines only that folder", async (t) => {
  const d = multiDrive();
  t.after(d.fake.restore);
  d.watch("folda", FA);
  await d.watcher.poll();
  d.folders[FC] = [{ id: "oldC", name: "OldC.mp4", size: 1, md5Checksum: "c" }];
  d.state.listed = [];
  d.watch("foldc", FC);
  await d.watcher.poll();
  assert.equal(d.store.driveFile("oldC")!.state, "ignored");
  assert.deepEqual(d.handed, []);
  assert.ok(d.state.listed.includes(FC));
});

test("a folder row with Watch off isn't listed or followed", async (t) => {
  const d = multiDrive();
  t.after(d.fake.restore);
  d.watch("folda", FA);
  d.watch("foldb", FB, false);
  await d.watcher.poll();
  d.state.changes = [{ file: { id: "inB", name: "B.mp4", size: 5, md5Checksum: "n", parents: [FB] } }];
  await d.watcher.poll();
  assert.ok(!d.state.listed.includes(FB));
  assert.deepEqual(d.handed, []);
});

test("a video in two watched folders, or moved between them, is handed over once", async (t) => {
  const d = multiDrive();
  t.after(d.fake.restore);
  d.watch("folda", FA);
  d.watch("foldb", FB);
  await d.watcher.poll();
  d.state.changes = [{ file: { id: "both", name: "Both.mp4", size: 5, md5Checksum: "n", parents: [FA, FB] } }];
  await d.watcher.poll();
  d.state.changes = [{ file: { id: "both", name: "Both.mp4", size: 5, md5Checksum: "n", parents: [FB] } }]; // moved to B only
  await d.watcher.poll();
  assert.deepEqual(d.handed.map((f) => f.id), ["both"]);
  assert.equal(d.store.driveFiles(10).filter((f) => f.driveId === "both").length, 1);
});

test("after Google Drive is disconnected and connected again, videos already in a watched folder are left alone", async (t) => {
  const d = multiDrive();
  t.after(d.fake.restore);
  d.watch("folda", FA);
  await d.watcher.poll();
  d.store.deleteDriveConnection();
  d.folders[FA] = [{ id: "whileAway", name: "Away_RAW.mp4", size: 5, md5Checksum: "w" }];
  d.store.saveDriveTokens({ accessToken: "at-9", refreshToken: "rt-9", expiresAt: Date.now() + 3_600_000 }, "me@example.com");
  await d.watcher.poll();
  await d.watcher.poll();
  assert.equal(d.handed.length, 0, "nothing dropped while disconnected is posted");
  assert.equal(d.store.driveFile("whileAway")!.state, "ignored");
});

test("sync leaves the videos of a folder that's no longer watched, and their posts", async (t) => {
  const d = multiDrive();
  t.after(d.fake.restore);
  const a = d.watch("folda", FA);
  const b = d.watch("foldb", FB);
  await d.watcher.poll();
  d.store.upsertDriveFile("fromB", { name: "B.mp4", state: "scheduled", externalId: b.id });
  d.ext.remove(b.id);
  const out = await d.watcher.sync();
  assert.ok(out, "sync ran");
  assert.deepEqual(out!.removed, []);
  assert.equal(d.store.driveFile("fromB")!.state, "scheduled");
  void a;
});
