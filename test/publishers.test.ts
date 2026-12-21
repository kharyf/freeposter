import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { PublishContext } from "../src/platforms/base.ts";
import { facebook } from "../src/platforms/facebook.ts";
import { instagram } from "../src/platforms/instagram.ts";
import { tiktokPublisher } from "../src/platforms/tiktok.ts";
import { x } from "../src/platforms/x.ts";
import { youtube } from "../src/platforms/youtube.ts";
import type { Account, Platform, Post } from "../src/types.ts";
import { account, json, mockFetch, tmp } from "./helpers.ts";

const MB = 1024 * 1024;
const dir = tmp();
const SIZE = 9 * MB + 321;
const videoPath = join(dir, "video.mp4");
writeFileSync(videoPath, randomBytes(SIZE));

function ctx(platform: Platform, progress: Record<string, any> = {}, post: Partial<Post> = {}, acct: Partial<Account> = {}) {
  const saves: Record<string, any>[] = [];
  const c: PublishContext = {
    account: { id: 1, ...account(platform), ...acct },
    post: { id: 1, caption: "Launch day 🚀 #shorts", title: "", sourcePath: videoPath, sha256: "x", tiktok: null, createdAt: 0, ...post },
    videoPath,
    videoSize: SIZE,
    durationSec: 12,
    progress,
    save: (p) => {
      if (p !== c.progress) c.progress = p;
      saves.push(structuredClone(p));
    },
    log: () => {},
  };
  return { c, saves };
}

const route = (routes: [RegExp | string, (url: string, init: RequestInit) => Response][]) => (url: string, init: RequestInit) => {
  const key = `${init.method ?? "GET"} ${url}`;
  for (const [pattern, respond] of routes) {
    if (typeof pattern === "string" ? key.startsWith(pattern) : pattern.test(key)) return respond(url, init);
  }
  throw new Error(`unexpected request ${key}`);
};

// ---------------- X ----------------

test("X: initialize → append segments → finalize → status → post", async () => {
  const m = mockFetch(route([
    ["POST https://api.x.com/2/media/upload/initialize", () => json({ data: { id: "m1" } })],
    [/^POST https:\/\/api\.x\.com\/2\/media\/upload\/m1\/append/, () => new Response(null, { status: 204 })],
    ["POST https://api.x.com/2/media/upload/m1/finalize", () => json({ data: { id: "m1", processing_info: { state: "pending" } } })],
    ["GET https://api.x.com/2/media/upload?command=STATUS&media_id=m1", () => json({ data: { processing_info: { state: "succeeded" } } })],
    ["POST https://api.x.com/2/tweets", () => json({ data: { id: "t9" } })],
  ]));
  try {
    const { c } = ctx("x");
    const r = await x.publish(c);
    assert.equal(r.url, "https://x.com/xuser/status/t9");
    const appends = m.calls.filter((k) => k.url.includes("/append"));
    assert.equal(appends.length, Math.ceil(SIZE / (4 * MB)));
    assert.equal((appends[2].body as FormData).get("segment_index"), "2");
    const tweet = JSON.parse(m.calls.at(-1)!.body as string);
    assert.deepEqual(tweet, { text: "Launch day 🚀 #shorts", media: { media_ids: ["m1"] } });
    assert.equal(m.calls[0].headers.authorization, "Bearer access-1");
  } finally {
    m.restore();
  }
});

test("X: after a crash mid-post it finds the existing post instead of posting twice", async () => {
  const m = mockFetch(route([
    ["GET https://api.x.com/2/users/x-1/tweets", () => json({ data: [{ id: "t7", text: "Launch day 🚀 #shorts https://t.co/abc" }] })],
  ]));
  try {
    const { c } = ctx("x", { mediaId: "m1", nextSegment: 3, finalized: true, processed: true, tweetRequested: true });
    const r = await x.publish(c);
    assert.equal(r.url, "https://x.com/xuser/status/t7");
    assert.equal(m.calls.filter((k) => k.url.endsWith("/2/tweets")).length, 0);
  } finally {
    m.restore();
  }
});

// ---------------- YouTube ----------------

test("YouTube: resumable session, chunked PUTs, waits for processing, returns Shorts URL", async () => {
  const session = "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=abc";
  const m = mockFetch(route([
    ["POST https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable", () => new Response(null, { status: 200, headers: { location: session } })],
    [`PUT ${session}`, (_u, init) => {
      const range = (init.headers as any)["content-range"] as string;
      const end = Number(range.match(/-(\d+)\//)![1]);
      return end === SIZE - 1 ? json({ id: "vid1" }) : new Response(null, { status: 308, headers: { range: `bytes=0-${end}` } });
    }],
    ["GET https://www.googleapis.com/youtube/v3/videos?part=status,processingDetails&id=vid1", () =>
      json({ items: [{ status: { uploadStatus: "processed", privacyStatus: "public" } }] })],
  ]));
  try {
    const { c } = ctx("youtube", {}, { title: "", caption: "My title line\nmore text" });
    const r = await youtube.publish(c);
    assert.equal(r.url, "https://www.youtube.com/shorts/vid1");
    assert.equal(r.note, undefined);
    const meta = JSON.parse(m.calls[0].body as string);
    assert.equal(meta.snippet.title, "My title line");
    assert.equal(meta.status.privacyStatus, "public");
    const puts = m.calls.filter((k) => k.method === "PUT");
    assert.equal(puts.length, 2);
    assert.equal(puts[1].headers["content-range"], `bytes ${8 * MB}-${SIZE - 1}/${SIZE}`);
  } finally {
    m.restore();
  }
});

test("YouTube: resumes an interrupted upload from the byte the server reports", async () => {
  const session = "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=abc";
  const m = mockFetch(route([
    [`PUT ${session}`, (_u, init) => {
      const range = (init.headers as any)["content-range"] as string;
      if (range === `bytes */${SIZE}`) return new Response(null, { status: 308, headers: { range: "bytes=0-4999999" } });
      return json({ id: "vid2" });
    }],
    [/GET .*videos\?part=status/, () => json({ items: [{ status: { uploadStatus: "processed", privacyStatus: "private" } }] })],
  ]));
  try {
    const { c } = ctx("youtube", { uploadUrl: session });
    const r = await youtube.publish(c);
    const data = m.calls.filter((k) => k.method === "PUT")[1];
    assert.equal(data.headers["content-range"], `bytes 5000000-${SIZE - 1}/${SIZE}`);
    assert.match(r.note!, /private/); // surfaces the unaudited-project lock instead of hiding it
  } finally {
    m.restore();
  }
});

// ---------------- TikTok ----------------

const creator = {
  creator_avatar_url: "", creator_username: "maker", creator_nickname: "Maker",
  privacy_level_options: ["PUBLIC_TO_EVERYONE", "SELF_ONLY"],
  comment_disabled: false, duet_disabled: true, stitch_disabled: false, max_video_post_duration_sec: 600,
};
const tiktokOpts = { privacyLevel: "PUBLIC_TO_EVERYONE", disableComment: false, disableDuet: false, disableStitch: true, brandContent: false, brandOrganic: false };

test("TikTok: creator check → init → chunked upload → publish status → post URL", async () => {
  const m = mockFetch(route([
    ["POST https://open.tiktokapis.com/v2/post/publish/creator_info/query/", () => json({ data: creator, error: { code: "ok" } })],
    ["POST https://open.tiktokapis.com/v2/post/publish/video/init/", () => json({ data: { publish_id: "p1", upload_url: "https://upload.tiktok.test/u1" }, error: { code: "ok" } })],
    ["PUT https://upload.tiktok.test/u1", () => new Response(null, { status: 206 })],
    ["POST https://open.tiktokapis.com/v2/post/publish/status/fetch/", () =>
      json({ data: { status: "PUBLISH_COMPLETE", publicaly_available_post_id: [7123] }, error: { code: "ok" } })],
  ]));
  try {
    const { c } = ctx("tiktok", {}, { tiktok: tiktokOpts });
    const r = await tiktokPublisher.publish(c);
    assert.equal(r.url, "https://www.tiktok.com/@tiktokuser/video/7123");
    const init = JSON.parse(m.calls[1].body as string);
    assert.equal(init.post_info.privacy_level, "PUBLIC_TO_EVERYONE");
    assert.equal(init.post_info.disable_duet, true, "creator-level duet setting wins");
    assert.equal(init.post_info.disable_stitch, true);
    assert.deepEqual(init.source_info, { source: "FILE_UPLOAD", video_size: SIZE, chunk_size: 9 * MB + 321, total_chunk_count: 1 });
    const put = m.calls.find((k) => k.method === "PUT")!;
    assert.equal(put.headers["content-range"], `bytes 0-${SIZE - 1}/${SIZE}`);
  } finally {
    m.restore();
  }
});

test("TikTok: refuses a privacy level the account does not offer, before uploading", async () => {
  const m = mockFetch(route([
    ["POST https://open.tiktokapis.com/v2/post/publish/creator_info/query/", () => json({ data: creator, error: { code: "ok" } })],
  ]));
  try {
    const { c } = ctx("tiktok", {}, { tiktok: { ...tiktokOpts, privacyLevel: "FOLLOWER_OF_CREATOR" } });
    await assert.rejects(tiktokPublisher.publish(c), /not allowed/);
    assert.equal(m.calls.length, 1);
  } finally {
    m.restore();
  }
});

// ---------------- Instagram ----------------

test("Instagram: resumable container → byte upload → FINISHED → publish → permalink", async () => {
  const m = mockFetch(route([
    ["POST https://graph.facebook.com/v24.0/instagram-1/media_publish", () => json({ id: "ig-media-1" })],
    ["POST https://graph.facebook.com/v24.0/instagram-1/media", () => json({ id: "c1", uri: "https://rupload.facebook.com/ig-api-upload/v24.0/c1" })],
    ["POST https://rupload.facebook.com/ig-api-upload/v24.0/c1", () => json({ success: true })],
    ["GET https://graph.facebook.com/v24.0/c1?", () => json({ status_code: "FINISHED" })],
    ["GET https://graph.facebook.com/v24.0/ig-media-1?fields=permalink", () => json({ permalink: "https://www.instagram.com/reel/ABC/" })],
  ]));
  try {
    const { c } = ctx("instagram");
    const r = await instagram.publish(c);
    assert.equal(r.url, "https://www.instagram.com/reel/ABC/");
    const create = new URLSearchParams(m.calls[0].body as string);
    assert.equal(create.get("media_type"), "REELS");
    assert.equal(create.get("upload_type"), "resumable");
    const upload = m.calls[1];
    assert.equal(upload.headers.authorization, "OAuth access-1");
    assert.equal(upload.headers.file_size, String(SIZE));
    assert.equal(upload.headers.offset, "0");
    assert.equal((upload.body as Blob).size, SIZE);
  } finally {
    m.restore();
  }
});

test("Instagram: a retry after a lost publish response finds the post instead of publishing twice", async () => {
  const m = mockFetch(route([
    ["GET https://graph.facebook.com/v24.0/c1?", () => json({ status_code: "PUBLISHED", video_status: { processing_phase: { status: "complete" } } })],
    ["GET https://graph.facebook.com/v24.0/instagram-1/media?", () =>
      json({ data: [{ id: "ig-media-2", caption: "Launch day 🚀 #shorts", timestamp: new Date().toISOString().replace("Z", "+0000") }] })],
    ["GET https://graph.facebook.com/v24.0/ig-media-2?fields=permalink", () => json({ permalink: "https://www.instagram.com/reel/DEF/" })],
  ]));
  try {
    const { c } = ctx("instagram", { containerId: "c1", uploaded: true, publishRequested: true, publishRequestedAt: Date.now() - 1000 });
    const r = await instagram.publish(c);
    assert.equal(r.url, "https://www.instagram.com/reel/DEF/");
    assert.equal(m.calls.filter((k) => k.url.includes("media_publish")).length, 0);
  } finally {
    m.restore();
  }
});

test("Instagram: resumes a partial upload at the byte offset Instagram reports", async () => {
  const m = mockFetch(route([
    ["GET https://graph.facebook.com/v24.0/c1?", (() => {
      let n = 0;
      return () => json(n++ === 0
        ? { status_code: "IN_PROGRESS", video_status: { uploading_phase: { status: "in_progress", bytes_transferred: 4096 } } }
        : { status_code: "FINISHED" });
    })()],
    ["POST https://rupload.facebook.com/ig-api-upload/v24.0/c1", () => json({ success: true })],
    ["POST https://graph.facebook.com/v24.0/instagram-1/media_publish", () => json({ id: "ig-media-3" })],
    ["GET https://graph.facebook.com/v24.0/ig-media-3", () => json({ permalink: "https://www.instagram.com/reel/GHI/" })],
  ]));
  try {
    const { c } = ctx("instagram", { containerId: "c1", uploadUri: "https://rupload.facebook.com/ig-api-upload/v24.0/c1", uploadStarted: true });
    await instagram.publish(c);
    const upload = m.calls.find((k) => k.url.startsWith("https://rupload"))!;
    assert.equal(upload.headers.offset, "4096");
    assert.equal((upload.body as Blob).size, SIZE - 4096);
  } finally {
    m.restore();
  }
});

test("Instagram: a retry after a lost upload response skips re-uploading a container that has the whole file", async () => {
  const m = mockFetch(route([
    ["GET https://graph.facebook.com/v24.0/c1?", (() => {
      let n = 0;
      return () => json(n++ === 0
        ? { status_code: "IN_PROGRESS", video_status: { uploading_phase: { status: "complete", bytes_transferred: SIZE } } }
        : { status_code: "FINISHED" });
    })()],
    ["POST https://graph.facebook.com/v24.0/instagram-1/media_publish", () => json({ id: "ig-media-4" })],
    ["GET https://graph.facebook.com/v24.0/ig-media-4", () => json({ permalink: "https://www.instagram.com/reel/JKL/" })],
  ]));
  try {
    const { c } = ctx("instagram", { containerId: "c1", uploadUri: "https://rupload.facebook.com/ig-api-upload/v24.0/c1", uploadStarted: true });
    const r = await instagram.publish(c);
    assert.equal(r.url, "https://www.instagram.com/reel/JKL/");
    assert.equal(m.calls.filter((k) => k.url.startsWith("https://rupload")).length, 0);
  } finally {
    m.restore();
  }
});

test("Instagram: a retry on an expired container starts over with a new one", async () => {
  const m = mockFetch(route([
    ["GET https://graph.facebook.com/v24.0/old?", () => json({ status_code: "EXPIRED" })],
    ["POST https://graph.facebook.com/v24.0/instagram-1/media_publish", () => json({ id: "ig-media-5" })],
    ["POST https://graph.facebook.com/v24.0/instagram-1/media", () => json({ id: "c2", uri: "https://rupload.facebook.com/ig-api-upload/v24.0/c2" })],
    ["POST https://rupload.facebook.com/ig-api-upload/v24.0/c2", () => json({ success: true })],
    ["GET https://graph.facebook.com/v24.0/c2?", () => json({ status_code: "FINISHED" })],
    ["GET https://graph.facebook.com/v24.0/ig-media-5", () => json({ permalink: "https://www.instagram.com/reel/MNO/" })],
  ]));
  try {
    const { c } = ctx("instagram", { containerId: "old", uploadUri: "https://rupload.facebook.com/ig-api-upload/v24.0/old", uploadStarted: true });
    const r = await instagram.publish(c);
    assert.equal(r.url, "https://www.instagram.com/reel/MNO/");
    const upload = m.calls.find((k) => k.url.startsWith("https://rupload"))!;
    assert.equal(upload.url, "https://rupload.facebook.com/ig-api-upload/v24.0/c2");
    assert.equal(upload.headers.offset, "0");
    assert.equal((upload.body as Blob).size, SIZE);
  } finally {
    m.restore();
  }
});

// The shapes Meta returned for containers whose upload rupload rejected (400 ProcessingFailedError): the upload phase
// is in error with no bytes stored, while status_code still says IN_PROGRESS or even FINISHED.
for (const status_code of ["IN_PROGRESS", "FINISHED"]) {
  test(`Instagram: a retry on a ${status_code} container whose upload errored starts over with a new one`, async () => {
    const m = mockFetch(route([
      ["GET https://graph.facebook.com/v24.0/old?", () => json({
        status_code,
        video_status: {
          uploading_phase: { status: "error", bytes_transferred: 0, source_file_size: 0, errors: [{ code: 1363008, message: "OIL Error[FILE_NOT_FOUND: 6]: File not found." }] },
          processing_phase: { status: "error" },
        },
      })],
      ["POST https://graph.facebook.com/v24.0/instagram-1/media_publish", () => json({ id: "ig-media-6" })],
      ["POST https://graph.facebook.com/v24.0/instagram-1/media", () => json({ id: "c2", uri: "https://rupload.facebook.com/ig-api-upload/v24.0/c2" })],
      ["POST https://rupload.facebook.com/ig-api-upload/v24.0/c2", () => json({ success: true })],
      ["GET https://graph.facebook.com/v24.0/c2?", () => json({ status_code: "FINISHED" })],
      ["GET https://graph.facebook.com/v24.0/ig-media-6", () => json({ permalink: "https://www.instagram.com/reel/PQR/" })],
    ]));
    try {
      const { c } = ctx("instagram", { containerId: "old", uploadUri: "https://rupload.facebook.com/ig-api-upload/v24.0/old", uploadStarted: true });
      const r = await instagram.publish(c);
      assert.equal(r.url, "https://www.instagram.com/reel/PQR/");
      const uploads = m.calls.filter((k) => k.url.startsWith("https://rupload"));
      assert.equal(uploads.length, 1);
      assert.equal(uploads[0].url, "https://rupload.facebook.com/ig-api-upload/v24.0/c2");
      assert.equal(uploads[0].headers.offset, "0");
      assert.equal((uploads[0].body as Blob).size, SIZE);
      const publish = m.calls.find((k) => k.url.endsWith("/media_publish"))!;
      assert.match(String(publish.body), /creation_id=c2/);
    } finally {
      m.restore();
    }
  });
}

// rupload refusing the bytes (400 ProcessingFailedError) sends the Reel by link from R2 instead (option (a), 2026-12-21).
const REFUSED = JSON.stringify({ debug_info: { retriable: false, type: "ProcessingFailedError", message: "Request processing failed" } });
const HOSTING_MESSAGE = "Instagram refused the upload (ProcessingFailedError); set up photo hosting (R2) in Setup so FreePoster can send it by link instead";
const ERRORED_UPLOAD = {
  status_code: "IN_PROGRESS",
  video_status: {
    uploading_phase: { status: "error", bytes_transferred: 0, source_file_size: 0, errors: [{ code: 1363008, message: "OIL Error[FILE_NOT_FOUND: 6]: File not found." }] },
    processing_phase: { status: "error" },
  },
};

/** A recording R2 host on the publish context. */
function hosted(c: PublishContext) {
  const puts: { key: string; path: string; type: string }[] = [];
  const removed: string[] = [];
  c.host = {
    async put(key: string, path: string, type: string) { puts.push({ key, path, type }); return `https://media.example.com/${key}`; },
    async remove(keys: string[]) { removed.push(...keys); },
  };
  return { puts, removed };
}

/** A link (video_url) container's status, as Instagram answers it: asking for video_status is refused (subcode 2207065). */
function linkStatus(body: object) {
  return (url: string) => url.includes("video_status")
    ? new Response(JSON.stringify({ error: { message: "Invalid parameter", code: 100, type: "OAuthException", error_subcode: 2207065, is_transient: false, error_user_msg: "video_status is not a valid parameter for the media type, ." } }), { status: 400 })
    : json(body);
}

/** Container creation answers c1 (resumable) the first time and c2 after. */
function containers() {
  let n = 0;
  return () => json(n++ === 0 ? { id: "c1", uri: "https://rupload.facebook.com/ig-api-upload/v24.0/c1" } : { id: "c2" });
}

test("Instagram: rupload ProcessingFailedError falls back to a link container in the same attempt", async () => {
  const m = mockFetch(route([
    ["POST https://graph.facebook.com/v24.0/instagram-1/media_publish", () => json({ id: "ig-media-7" })],
    ["POST https://graph.facebook.com/v24.0/instagram-1/media", containers()],
    ["POST https://rupload.facebook.com/ig-api-upload/v24.0/c1", () => new Response(REFUSED, { status: 400 })],
    ["GET https://graph.facebook.com/v24.0/c2?", linkStatus({ status_code: "FINISHED" })],
    ["GET https://graph.facebook.com/v24.0/ig-media-7", () => json({ permalink: "https://www.instagram.com/reel/STU/" })],
  ]));
  try {
    const { c } = ctx("instagram");
    const { puts, removed } = hosted(c);
    const r = await instagram.publish(c);
    assert.equal(r.url, "https://www.instagram.com/reel/STU/");
    assert.equal(puts.length, 1);
    assert.match(puts[0].key, /^freeposter\/[A-Za-z0-9_-]{22}\/video\.mp4$/);
    assert.equal(puts[0].path, videoPath);
    assert.equal(puts[0].type, "video/mp4");
    const creates = m.calls.filter((k) => k.url.endsWith("/instagram-1/media"));
    assert.equal(creates.length, 2);
    const byLink = new URLSearchParams(creates[1].body as string);
    assert.equal(byLink.get("media_type"), "REELS");
    assert.equal(byLink.get("video_url"), `https://media.example.com/${puts[0].key}`);
    assert.equal(byLink.get("upload_type"), null);
    assert.equal(byLink.get("caption"), c.post.caption);
    assert.equal(m.calls.filter((k) => k.url.startsWith("https://rupload")).length, 1);
    assert.match(String(m.calls.find((k) => k.url.endsWith("/media_publish"))!.body), /creation_id=c2/);
    assert.deepEqual(removed, [puts[0].key]);
    assert.equal(c.progress.videoKey, undefined);
  } finally {
    m.restore();
  }
});

test("Instagram: a retry on an errored upload goes by link", async () => {
  const m = mockFetch(route([
    ["GET https://graph.facebook.com/v24.0/old?", () => json(ERRORED_UPLOAD)],
    ["POST https://graph.facebook.com/v24.0/instagram-1/media_publish", () => json({ id: "ig-media-8" })],
    ["POST https://graph.facebook.com/v24.0/instagram-1/media", () => json({ id: "c2" })],
    ["GET https://graph.facebook.com/v24.0/c2?", linkStatus({ status_code: "FINISHED" })],
    ["GET https://graph.facebook.com/v24.0/ig-media-8", () => json({ permalink: "https://www.instagram.com/reel/VWX/" })],
  ]));
  try {
    const { c } = ctx("instagram", { containerId: "old", uploadUri: "https://rupload.facebook.com/ig-api-upload/v24.0/old", uploadStarted: true });
    const { puts } = hosted(c);
    const r = await instagram.publish(c);
    assert.equal(r.url, "https://www.instagram.com/reel/VWX/");
    assert.equal(m.calls.filter((k) => k.url.startsWith("https://rupload")).length, 0);
    assert.equal(puts.length, 1);
    assert.match(String(m.calls.find((k) => k.url.endsWith("/media_publish"))!.body), /creation_id=c2/);
  } finally {
    m.restore();
  }
});

test("Instagram: rupload ProcessingFailedError without R2 fails with the hosting message", async () => {
  const m = mockFetch(route([
    ["POST https://graph.facebook.com/v24.0/instagram-1/media", containers()],
    ["POST https://rupload.facebook.com/ig-api-upload/v24.0/c1", () => new Response(REFUSED, { status: 400 })],
  ]));
  try {
    const { c } = ctx("instagram");
    await assert.rejects(instagram.publish(c), (err: Error) => err.message === HOSTING_MESSAGE);
    assert.equal(m.calls.filter((k) => k.url.endsWith("/instagram-1/media")).length, 1);
  } finally {
    m.restore();
  }
});

test("Instagram: other upload errors don't fall back", async () => {
  const other = JSON.stringify({ debug_info: { type: "SomethingElse" } });
  const m = mockFetch(route([
    ["POST https://graph.facebook.com/v24.0/instagram-1/media", containers()],
    ["POST https://rupload.facebook.com/ig-api-upload/v24.0/c1", () => new Response(other, { status: 400 })],
  ]));
  try {
    const { c } = ctx("instagram");
    const { puts } = hosted(c);
    await assert.rejects(instagram.publish(c), /SomethingElse/);
    assert.equal(puts.length, 0);
    assert.equal(c.progress.viaUrl, undefined);
  } finally {
    m.restore();
  }
});

test("Instagram: a link retry reuses the hosted video", async () => {
  const m = mockFetch(route([
    ["POST https://graph.facebook.com/v24.0/instagram-1/media_publish", () => json({ id: "ig-media-9" })],
    ["POST https://graph.facebook.com/v24.0/instagram-1/media", () => json({ id: "c2" })],
    ["GET https://graph.facebook.com/v24.0/c2?", linkStatus({ status_code: "FINISHED" })],
    ["GET https://graph.facebook.com/v24.0/ig-media-9", () => json({ permalink: "https://www.instagram.com/reel/YZA/" })],
  ]));
  try {
    const url = "https://media.example.com/freeposter/k/video.mp4";
    const { c } = ctx("instagram", { viaUrl: true, videoKey: "freeposter/k/video.mp4", videoUrl: url });
    const { puts, removed } = hosted(c);
    await instagram.publish(c);
    assert.equal(puts.length, 0);
    const create = new URLSearchParams(m.calls.find((k) => k.url.endsWith("/instagram-1/media"))!.body as string);
    assert.equal(create.get("video_url"), url);
    assert.deepEqual(removed, ["freeposter/k/video.mp4"]);
  } finally {
    m.restore();
  }
});

test("Instagram: link container error removes the hosted video", async () => {
  const m = mockFetch(route([
    ["GET https://graph.facebook.com/v24.0/c2?", linkStatus({ status_code: "ERROR", status: "Error: 2207076" })],
  ]));
  try {
    const { c, saves } = ctx("instagram", { viaUrl: true, videoKey: "freeposter/k/video.mp4", videoUrl: "https://media.example.com/freeposter/k/video.mp4", containerId: "c2", uploaded: true });
    const { removed } = hosted(c);
    await assert.rejects(instagram.publish(c), /could not process the video: Error: 2207076/);
    assert.deepEqual(removed, ["freeposter/k/video.mp4"]);
    assert.deepEqual(saves.at(-1), {});
  } finally {
    m.restore();
  }
});

test("Instagram: a link container's status is read without video_status", async () => {
  const m = mockFetch(route([
    ["POST https://graph.facebook.com/v24.0/instagram-1/media_publish", () => json({ id: "ig-media-10" })],
    ["GET https://graph.facebook.com/v24.0/c2?", linkStatus({ status_code: "FINISHED" })],
    ["GET https://graph.facebook.com/v24.0/ig-media-10", () => json({ permalink: "https://www.instagram.com/reel/BCD/" })],
  ]));
  try {
    const { c } = ctx("instagram", { viaUrl: true, videoKey: "freeposter/k/video.mp4", videoUrl: "https://media.example.com/freeposter/k/video.mp4", containerId: "c2", uploaded: true });
    hosted(c);
    const r = await instagram.publish(c);
    assert.equal(r.url, "https://www.instagram.com/reel/BCD/");
    const statusCall = m.calls.find((k) => k.url.startsWith("https://graph.facebook.com/v24.0/c2?"))!;
    assert.equal(new URL(statusCall.url).searchParams.get("fields"), "status_code,status");
  } finally {
    m.restore();
  }
});

test("Instagram: a retry on an errored container fails clearly and clears progress for the next attempt", async () => {
  const m = mockFetch(route([
    ["GET https://graph.facebook.com/v24.0/c1?", () => json({ status_code: "ERROR", status: "Error: 2207026" })],
  ]));
  try {
    const { c, saves } = ctx("instagram", { containerId: "c1", uploadStarted: true });
    await assert.rejects(instagram.publish(c), /rejected the upload container: Error: 2207026/);
    assert.deepEqual(saves.at(-1), {});
    assert.equal(m.calls.filter((k) => k.url.startsWith("https://rupload")).length, 0);
  } finally {
    m.restore();
  }
});

// ---------------- Facebook ----------------

test("Facebook: start → upload → finish(PUBLISHED) → publishing complete → reel URL", async () => {
  const m = mockFetch(route([
    [/^POST https:\/\/graph\.facebook\.com\/v24\.0\/facebook-1\/video_reels/, (_u, init) => {
      const phase = new URLSearchParams(init.body as string).get("upload_phase");
      return phase === "start" ? json({ video_id: "v1", upload_url: "https://rupload.facebook.com/video-upload/v24.0/v1" }) : json({ success: true });
    }],
    ["POST https://rupload.facebook.com/video-upload/v24.0/v1", () => json({ success: true })],
    ["GET https://graph.facebook.com/v24.0/v1?", () =>
      json({ status: { video_status: "ready", publishing_phase: { status: "complete" } }, permalink_url: "/reel/555" })],
  ]));
  try {
    const { c } = ctx("facebook");
    const r = await facebook.publish(c);
    assert.equal(r.url, "https://www.facebook.com/reel/555");
    const finish = new URLSearchParams(m.calls[2].body as string);
    assert.equal(finish.get("upload_phase"), "finish");
    assert.equal(finish.get("video_state"), "PUBLISHED");
    assert.equal(finish.get("description"), "Launch day 🚀 #shorts");
  } finally {
    m.restore();
  }
});

test("Facebook: does not send 'finish' again if publishing already started", async () => {
  const m = mockFetch(route([
    ["GET https://graph.facebook.com/v24.0/v1?", () =>
      json({ status: { publishing_phase: { status: "complete" } }, permalink_url: "https://www.facebook.com/reel/556" })],
  ]));
  try {
    const { c } = ctx("facebook", { videoId: "v1", uploaded: true, finishRequested: true });
    const r = await facebook.publish(c);
    assert.equal(r.url, "https://www.facebook.com/reel/556");
    assert.equal(m.calls.filter((k) => k.method === "POST").length, 0);
  } finally {
    m.restore();
  }
});

const notFound = () =>
  json({ error: { message: "Unsupported get request. Object with ID 'v1' does not exist", type: "GraphMethodException", code: 100, error_subcode: 33 } }, 400);

test("Facebook: a reel briefly reported as missing right after 'finish' keeps polling", async () => {
  let n = 0;
  const m = mockFetch(route([
    ["GET https://graph.facebook.com/v24.0/v1?", () =>
      n++ < 2 ? notFound() : json({ status: { publishing_phase: { status: "complete" } }, permalink_url: "/reel/557/" })],
  ]));
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void) => realSetTimeout(fn, 0)) as typeof setTimeout;
  try {
    const { c } = ctx("facebook", { videoId: "v1", uploaded: true, finishRequested: true, finished: true });
    const r = await facebook.publish(c);
    assert.equal(r.url, "https://www.facebook.com/reel/557/");
    assert.equal(n, 3);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    m.restore();
  }
});

test("Facebook: a reel still missing after the grace period fails", async () => {
  const m = mockFetch(route([["GET https://graph.facebook.com/v24.0/v1?", notFound]]));
  try {
    const { c } = ctx("facebook", { videoId: "v1", uploaded: true, finishRequested: true, finished: true, notFoundSince: Date.now() - 6 * 60_000 });
    await assert.rejects(facebook.publish(c), /does not exist/);
  } finally {
    m.restore();
  }
});

// ---------------- pre-upload validation ----------------

test("captions are checked against each platform before anything uploads", () => {
  const long = "a".repeat(281);
  const post = { id: 1, caption: long, title: "", sourcePath: "", sha256: "", tiktok: null, createdAt: 0 };
  const a = { id: 1, ...account("x") };
  assert.match(x.validate(post, a)!, /280/);
  assert.equal(instagram.validate(post, a), null);
  assert.match(tiktokPublisher.validate(post, a)!, /privacy/);
  assert.match(
    tiktokPublisher.validate({ ...post, tiktok: { ...tiktokOpts, privacyLevel: "SELF_ONLY", brandContent: true } }, a)!,
    /branded/,
  );
  assert.match(instagram.validate({ ...post, caption: Array.from({ length: 31 }, (_, i) => `#t${i}`).join(" ") }, a)!, /30 hashtags/);
});

// ---------------- Fancy cover ----------------

const coverPath = join(dir, "cover.jpg");
writeFileSync(coverPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

const tiktokRoutes = () => route([
  ["POST https://open.tiktokapis.com/v2/post/publish/creator_info/query/", () => json({ data: creator, error: { code: "ok" } })],
  ["POST https://open.tiktokapis.com/v2/post/publish/video/init/", () => json({ data: { publish_id: "p1", upload_url: "https://upload.tiktok.test/u1" }, error: { code: "ok" } })],
  ["PUT https://upload.tiktok.test/u1", () => new Response(null, { status: 206 })],
  ["POST https://open.tiktokapis.com/v2/post/publish/status/fetch/", () =>
    json({ data: { status: "PUBLISH_COMPLETE", publicaly_available_post_id: [7123] }, error: { code: "ok" } })],
]);

async function tiktokCoverMs(post: Partial<Post>) {
  const m = mockFetch(tiktokRoutes());
  try {
    await tiktokPublisher.publish(ctx("tiktok", {}, { tiktok: tiktokOpts, ...post }).c);
    return JSON.parse(m.calls[1].body as string).post_info.video_cover_timestamp_ms;
  } finally {
    m.restore();
  }
}

test("TikTok uses the cover time", async () => {
  assert.equal(await tiktokCoverMs({ cover: { atMs: 2500, imagePath: coverPath } }), 2500);
  assert.equal(await tiktokCoverMs({}), 1000, "no cover: 1000 ms as before");
  assert.equal(await tiktokCoverMs({ cover: { atMs: 99_000, imagePath: coverPath } }), 11_999, "a cover time past the end is clamped into the video (12 s)");
});

async function instagramThumbOffset(post: Partial<Post>) {
  const m = mockFetch(route([
    ["POST https://graph.facebook.com/v24.0/instagram-1/media_publish", () => json({ id: "ig-media-1" })],
    ["POST https://graph.facebook.com/v24.0/instagram-1/media", () => json({ id: "c1", uri: "https://rupload.facebook.com/ig-api-upload/v24.0/c1" })],
    ["POST https://rupload.facebook.com/ig-api-upload/v24.0/c1", () => json({ success: true })],
    ["GET https://graph.facebook.com/v24.0/c1?", () => json({ status_code: "FINISHED" })],
    ["GET https://graph.facebook.com/v24.0/ig-media-1?fields=permalink", () => json({ permalink: "https://www.instagram.com/reel/ABC/" })],
  ]));
  try {
    await instagram.publish(ctx("instagram", {}, post).c);
    return new URLSearchParams(m.calls[0].body as string).get("thumb_offset");
  } finally {
    m.restore();
  }
}

test("Instagram sends thumb_offset", async () => {
  assert.equal(await instagramThumbOffset({ cover: { atMs: 2500, imagePath: coverPath } }), "2500");
  assert.equal(await instagramThumbOffset({}), null, "no cover: no thumb_offset");
  assert.equal(await instagramThumbOffset({ cover: { atMs: 99_000, imagePath: coverPath } }), "11999");
});

const ytSession = "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=abc";
const THUMB = "POST https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=vid1";
const ytRoutes = (thumb: () => Response) => route([
  ["POST https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable", () => new Response(null, { status: 200, headers: { location: ytSession } })],
  [`PUT ${ytSession}`, (_u, init) => {
    const end = Number(((init.headers as any)["content-range"] as string).match(/-(\d+)\//)![1]);
    return end === SIZE - 1 ? json({ id: "vid1" }) : new Response(null, { status: 308, headers: { range: `bytes=0-${end}` } });
  }],
  ["GET https://www.googleapis.com/youtube/v3/videos?part=status,processingDetails&id=vid1", () =>
    json({ items: [{ status: { uploadStatus: "processed", privacyStatus: "public" } }] })],
  [THUMB, thumb],
]);

test("YouTube sets the thumbnail and ignores a refusal", async () => {
  const cover = { atMs: 2500, imagePath: coverPath };

  const ok = mockFetch(ytRoutes(() => json({ items: [{}] })));
  try {
    const { c } = ctx("youtube", {}, { cover });
    const r = await youtube.publish(c);
    assert.equal(r.url, "https://www.youtube.com/shorts/vid1");
    assert.equal(r.note, undefined);
    const t = ok.calls.filter((k) => k.url.includes("thumbnails/set"));
    assert.equal(t.length, 1);
    assert.equal(t[0].headers["content-type"], "image/jpeg");
    assert.equal(t[0].headers.authorization, "Bearer access-1");
    assert.equal((t[0].body as Blob).size, 4);
    assert.equal(c.progress.thumbnailTried, true);
  } finally {
    ok.restore();
  }

  const refused = mockFetch(ytRoutes(() => json({ error: { code: 403, message: "forbidden" } }, 403)));
  try {
    const { c } = ctx("youtube", {}, { cover });
    const r = await youtube.publish(c);
    assert.equal(r.url, "https://www.youtube.com/shorts/vid1", "the publish still succeeds");
    assert.equal(r.note, "custom thumbnail not allowed on this channel");
  } finally {
    refused.restore();
  }

  const retry = mockFetch(ytRoutes(() => { throw new Error("must not be repeated"); }));
  try {
    const { c } = ctx("youtube", { videoId: "vid1", thumbnailTried: true }, { cover });
    const r = await youtube.publish(c);
    assert.equal(r.note, undefined);
    assert.equal(retry.calls.filter((k) => k.url.includes("thumbnails/set")).length, 0, "a retry never repeats it");
  } finally {
    retry.restore();
  }

  const none = mockFetch(ytRoutes(() => { throw new Error("no cover, no thumbnail call"); }));
  try {
    await youtube.publish(ctx("youtube").c);
    assert.equal(none.calls.filter((k) => k.url.includes("thumbnails/set")).length, 0);
  } finally {
    none.restore();
  }
});

// ---------------- photo posts ----------------

import { mock } from "node:test";
import type { PhotoPublishContext } from "../src/platforms/base.ts";
import { FatalError, RetryableError } from "../src/http.ts";
import { StillProcessing } from "../src/platforms/base.ts";

const photoSet = (n: number, coverIndex = 0) => ({ items: Array.from({ length: n }, (_, i) => ({ resourceId: i + 1, path: `p${i}.png`, sha256: `s${i}` })), coverIndex });

/** A photo-post context with a fake host that records uploads and removals. */
function photoCtx(platform: Platform, n: number, progress: Record<string, any> = {}, post: Partial<Post> = {}) {
  const puts: string[] = [];
  const removed: string[] = [];
  const photoPaths = Array.from({ length: n }, (_, i) => {
    const p = join(dir, `${platform}-photo-${i}.jpg`);
    writeFileSync(p, Buffer.from([0xff, 0xd8, 0xff, i]));
    return p;
  });
  const c: PhotoPublishContext = {
    account: { id: 1, ...account(platform) },
    post: { id: 1, caption: "Three good places", title: "", sourcePath: "p0.png", sha256: "set", tiktok: null, createdAt: 0, photos: photoSet(n), ...post },
    photos: photoPaths.map((path) => ({ path, size: 4 })),
    host: {
      async put(key: string) { puts.push(key); return `https://media.example.com/${key}`; },
      async remove(keys: string[]) { removed.push(...keys); },
    },
    progress,
    save: (p) => { if (p !== c.progress) c.progress = p; },
    log: () => {},
  };
  return { c, puts, removed };
}

const tiktokPhotoOpts = { ...tiktokOpts, autoAddMusic: true };
const ok = (data: unknown) => json({ data, error: { code: "ok" } });

test("TikTok photos: inits a PHOTO post from the hosted URLs, then cleans up", async () => {
  const m = mockFetch(route([
    ["POST https://open.tiktokapis.com/v2/post/publish/creator_info/query/", () => ok(creator)],
    ["POST https://open.tiktokapis.com/v2/post/publish/content/init/", () => ok({ publish_id: "pp1" })],
    ["POST https://open.tiktokapis.com/v2/post/publish/status/fetch/", () => ok({ status: "PUBLISH_COMPLETE", publicaly_available_post_id: [7123] })],
  ]));
  try {
    const { c, puts, removed } = photoCtx("tiktok", 3, {}, { tiktok: tiktokPhotoOpts, photos: photoSet(3, 2) });
    const r = await tiktokPublisher.publishPhotos!(c);
    assert.equal(r.url, "https://www.tiktok.com/@tiktokuser/photo/7123");
    const body = JSON.parse(m.calls.find((k) => k.url.endsWith("/content/init/"))!.body as string);
    assert.equal(body.post_mode, "DIRECT_POST");
    assert.equal(body.media_type, "PHOTO");
    assert.deepEqual(body.source_info, { source: "PULL_FROM_URL", photo_cover_index: 2, photo_images: puts.map((k) => `https://media.example.com/${k}`) });
    assert.equal(body.post_info.description, "Three good places");
    assert.equal(body.post_info.title, "Three good places");
    assert.equal(body.post_info.privacy_level, "PUBLIC_TO_EVERYONE");
    assert.equal(body.post_info.auto_add_music, true);
    assert.equal("disable_duet" in body.post_info, false);
    assert.equal("disable_stitch" in body.post_info, false);
    assert.deepEqual(removed, puts);
    assert.equal(puts.length, 3);
  } finally {
    m.restore();
  }
});

test("TikTok photos: a saved publishId only polls", async () => {
  const m = mockFetch(route([
    ["POST https://open.tiktokapis.com/v2/post/publish/status/fetch/", () => ok({ status: "PUBLISH_COMPLETE", publicaly_available_post_id: [55] })],
  ]));
  try {
    const keys = ["freeposter/abc/0.jpg"];
    const { c, puts, removed } = photoCtx("tiktok", 1, { photoBase: "freeposter/abc", photoKeys: keys, photoUrls: ["https://media.example.com/freeposter/abc/0.jpg"], publishId: "pp1" }, { tiktok: tiktokPhotoOpts });
    const r = await tiktokPublisher.publishPhotos!(c);
    assert.equal(r.url, "https://www.tiktok.com/@tiktokuser/photo/55");
    assert.equal(m.calls.length, 1, "no creator check, no init");
    assert.equal(puts.length, 0);
    assert.deepEqual(removed, keys);
  } finally {
    m.restore();
  }
});

test("TikTok photos: objects stay while TikTok is still downloading them", async () => {
  let t = 1_000_000;
  const clock = mock.method(Date, "now", () => (t += 200_000)); // every look is past the poll budget
  const m = mockFetch(route([
    ["POST https://open.tiktokapis.com/v2/post/publish/status/fetch/", () => ok({ status: "PROCESSING_DOWNLOAD" })],
  ]));
  try {
    const { c, removed } = photoCtx("tiktok", 1, { photoKeys: ["freeposter/abc/0.jpg"], photoUrls: ["u"], photoBase: "freeposter/abc", publishId: "pp1" }, { tiktok: tiktokPhotoOpts });
    await assert.rejects(tiktokPublisher.publishPhotos!(c), StillProcessing);
    assert.deepEqual(removed, []);
    assert.equal(c.progress.publishId, "pp1");
  } finally {
    m.restore();
    clock.mock.restore();
  }
});

test("TikTok photos: a failed post removes the objects", async () => {
  const m = mockFetch(route([
    ["POST https://open.tiktokapis.com/v2/post/publish/status/fetch/", () => ok({ status: "FAILED", fail_reason: "picture_size_check_failed" })],
  ]));
  try {
    const { c, removed } = photoCtx("tiktok", 1, { photoKeys: ["freeposter/abc/0.jpg"], photoUrls: ["u"], photoBase: "freeposter/abc", publishId: "pp1" }, { tiktok: tiktokPhotoOpts });
    await assert.rejects(tiktokPublisher.publishPhotos!(c), (e: Error) => e instanceof FatalError && /picture_size_check_failed/.test(e.message));
    assert.deepEqual(removed, ["freeposter/abc/0.jpg"]);
  } finally {
    m.restore();
  }
});

test("TikTok photos: an unverified domain is a clear error that isn't retried, and cleans up", async () => {
  const m = mockFetch(route([
    ["POST https://open.tiktokapis.com/v2/post/publish/creator_info/query/", () => ok(creator)],
    ["POST https://open.tiktokapis.com/v2/post/publish/content/init/", () => json({ data: {}, error: { code: "url_ownership_unverified", message: "url not verified" } })],
  ]));
  try {
    const { c, puts, removed } = photoCtx("tiktok", 2, {}, { tiktok: tiktokPhotoOpts });
    await assert.rejects(tiktokPublisher.publishPhotos!(c), (e: Error) => e instanceof FatalError && /URL properties/.test(e.message) && /media\.example\.com/.test(e.message));
    assert.deepEqual(removed, puts);
  } finally {
    m.restore();
  }
});

test("TikTok photos: validate checks the photo post's own limits", () => {
  const a = { id: 1, ...account("tiktok") };
  const base = { id: 1, caption: "ok", title: "", sourcePath: "p", sha256: "s", tiktok: tiktokPhotoOpts, createdAt: 0, photos: photoSet(2) };
  assert.equal(tiktokPublisher.validate(base, a), null);
  assert.match(tiktokPublisher.validate({ ...base, title: "t".repeat(91) }, a) ?? "", /title.*90/);
  assert.equal(tiktokPublisher.validate({ ...base, caption: "c".repeat(4000) }, a), null, "photo descriptions go up to 4000");
  assert.match(tiktokPublisher.validate({ ...base, caption: "c".repeat(4001) }, a) ?? "", /4000/);
  assert.match(tiktokPublisher.validate({ ...base, tiktok: null }, a) ?? "", /privacy/);
  assert.equal(tiktokPublisher.photoProfile, "tiktok");
});

const G = "https://graph.facebook.com/v24.0";
const formOf = (body: unknown) => Object.fromEntries(new URLSearchParams(String(body)));

/** Instagram's Graph API for photo posts: numbered child containers, a carousel container, publish, permalink. */
function instagramPhotoRoutes(o: { status?: string; recent?: unknown[] } = {}) {
  let child = 0;
  return route([
    [`POST ${G}/instagram-1/media_publish`, () => json({ id: "m1" })],
    [`POST ${G}/instagram-1/media`, (_u, init) => {
      const f = formOf(init.body);
      if (f.media_type === "CAROUSEL") return json({ id: "carousel1" });
      if (f.is_carousel_item) return json({ id: `child${++child}` });
      return json({ id: "single1" });
    }],
    [/^GET https:\/\/graph\.facebook\.com\/v24\.0\/instagram-1\/media\?/, () => json({ data: o.recent ?? [] })],
    [/^GET https:\/\/graph\.facebook\.com\/v24\.0\/(carousel1|single1)\?fields=status_code/, () => json({ status_code: o.status ?? "FINISHED" })],
    [`GET ${G}/m1?fields=permalink`, () => json({ permalink: "https://www.instagram.com/p/ABC/" })],
  ]);
}

test("Instagram photos: 3 children, one CAROUSEL container with them in order, publish, clean up", async () => {
  const m = mockFetch(instagramPhotoRoutes());
  try {
    const { c, puts, removed } = photoCtx("instagram", 3);
    const r = await instagram.publishPhotos!(c);
    assert.equal(r.url, "https://www.instagram.com/p/ABC/");
    const creates = m.calls.filter((k) => k.url === `${G}/instagram-1/media`).map((k) => formOf(k.body));
    assert.deepEqual(creates.slice(0, 3).map((f) => [f.image_url, f.is_carousel_item]), puts.map((k) => [`https://media.example.com/${k}`, "true"]));
    assert.equal(creates[3].media_type, "CAROUSEL");
    assert.equal(creates[3].children, "child1,child2,child3");
    assert.equal(creates[3].caption, "Three good places");
    assert.equal(formOf(m.calls.find((k) => k.url.endsWith("/media_publish"))!.body).creation_id, "carousel1");
    assert.deepEqual(removed, puts);
    assert.equal(instagram.photoProfile, "instagram");
  } finally {
    m.restore();
  }
});

test("Instagram photos: a single image posts without a carousel", async () => {
  const m = mockFetch(instagramPhotoRoutes());
  try {
    const { c } = photoCtx("instagram", 1);
    await instagram.publishPhotos!(c);
    const creates = m.calls.filter((k) => k.url === `${G}/instagram-1/media`).map((k) => formOf(k.body));
    assert.equal(creates.length, 1);
    assert.equal(creates[0].caption, "Three good places");
    assert.ok(creates[0].image_url && !creates[0].is_carousel_item && !creates[0].media_type);
    assert.equal(formOf(m.calls.find((k) => k.url.endsWith("/media_publish"))!.body).creation_id, "single1");
  } finally {
    m.restore();
  }
});

test("Instagram photos: resuming with 2 of 3 children creates only the third", async () => {
  const m = mockFetch(instagramPhotoRoutes());
  try {
    const urls = [0, 1, 2].map((i) => `https://media.example.com/freeposter/abc/${i}.jpg`);
    const { c, puts } = photoCtx("instagram", 3, { photoBase: "freeposter/abc", photoKeys: urls.map((u) => u.split(".com/")[1]), photoUrls: urls, childIds: ["childA", "childB"] });
    await instagram.publishPhotos!(c);
    const creates = m.calls.filter((k) => k.url === `${G}/instagram-1/media`).map((k) => formOf(k.body));
    assert.equal(puts.length, 0, "nothing uploaded again");
    assert.deepEqual(creates.map((f) => f.image_url ?? f.media_type), [urls[2], "CAROUSEL"]);
    assert.equal(creates[1].children, "childA,childB,child1");
  } finally {
    m.restore();
  }
});

test("Instagram photos: resuming after a lost publish answer finds the post instead of publishing again", async () => {
  const m = mockFetch(instagramPhotoRoutes({ status: "PUBLISHED", recent: [{ id: "m1", caption: "Three good places", timestamp: new Date().toISOString() }] }));
  try {
    const { c } = photoCtx("instagram", 2, { photoBase: "b", photoKeys: ["k0", "k1"], photoUrls: ["u0", "u1"], childIds: ["c1", "c2"], photoContainerId: "carousel1", publishRequested: true, publishRequestedAt: Date.now() - 1000 });
    const r = await instagram.publishPhotos!(c);
    assert.equal(r.url, "https://www.instagram.com/p/ABC/");
    assert.equal(m.calls.some((k) => k.url.endsWith("/media_publish")), false);
  } finally {
    m.restore();
  }
});

test("Instagram photos: an ERROR container fails and removes the objects", async () => {
  const m = mockFetch(instagramPhotoRoutes({ status: "ERROR" }));
  try {
    const { c, puts, removed } = photoCtx("instagram", 2);
    await assert.rejects(instagram.publishPhotos!(c), FatalError);
    assert.deepEqual(removed, puts);
  } finally {
    m.restore();
  }
});

function facebookPhotoRoutes(o: { feed?: unknown[]; feedStatus?: number } = {}) {
  let n = 0;
  return route([
    [`POST ${G}/facebook-1/photos`, (_u, init) => {
      const f = formOf(init.body);
      return f.published === "false" ? json({ id: `ph${++n}` }) : json({ id: "ph-single", post_id: "facebook-1_777" });
    }],
    [`POST ${G}/facebook-1/feed`, () => o.feedStatus ? json({ error: { code: 100, message: "bad attached_media" } }, o.feedStatus) : json({ id: "facebook-1_999" })],
    [/^GET https:\/\/graph\.facebook\.com\/v24\.0\/facebook-1\/feed\?/, () => json({ data: o.feed ?? [] })],
  ]);
}

test("Facebook photos: 3 unpublished photos, then one feed post with them in order", async () => {
  const m = mockFetch(facebookPhotoRoutes());
  try {
    const { c, puts, removed } = photoCtx("facebook", 3);
    const r = await facebook.publishPhotos!(c);
    assert.equal(r.url, "https://www.facebook.com/facebook-1_999");
    const photos = m.calls.filter((k) => k.url === `${G}/facebook-1/photos`).map((k) => formOf(k.body));
    assert.deepEqual(photos.map((f) => [f.url, f.published]), puts.map((k) => [`https://media.example.com/${k}`, "false"]));
    const feed = formOf(m.calls.find((k) => k.url === `${G}/facebook-1/feed`)!.body);
    assert.equal(feed.message, "Three good places");
    assert.deepEqual(JSON.parse(feed.attached_media), [{ media_fbid: "ph1" }, { media_fbid: "ph2" }, { media_fbid: "ph3" }]);
    assert.ok(feed.access_token);
    assert.deepEqual(removed, puts);
    assert.equal(facebook.photoProfile, "facebook");
  } finally {
    m.restore();
  }
});

test("Facebook photos: a single image posts as a published photo", async () => {
  const m = mockFetch(facebookPhotoRoutes());
  try {
    const { c } = photoCtx("facebook", 1);
    const r = await facebook.publishPhotos!(c);
    assert.equal(r.url, "https://www.facebook.com/facebook-1_777");
    const photos = m.calls.filter((k) => k.url === `${G}/facebook-1/photos`).map((k) => formOf(k.body));
    assert.equal(photos.length, 1);
    assert.equal(photos[0].published, "true");
    assert.equal(photos[0].message, "Three good places");
    assert.equal(m.calls.some((k) => k.url.endsWith("/feed")), false);
  } finally {
    m.restore();
  }
});

test("Facebook photos: resuming with 2 of 3 photo ids uploads only the third", async () => {
  const m = mockFetch(facebookPhotoRoutes());
  try {
    const urls = [0, 1, 2].map((i) => `https://media.example.com/freeposter/abc/${i}.jpg`);
    const { c } = photoCtx("facebook", 3, { photoBase: "freeposter/abc", photoKeys: ["a", "b", "c"], photoUrls: urls, photoIds: ["pA", "pB"] });
    await facebook.publishPhotos!(c);
    const photos = m.calls.filter((k) => k.url === `${G}/facebook-1/photos`).map((k) => formOf(k.body));
    assert.deepEqual(photos.map((f) => f.url), [urls[2]]);
    assert.deepEqual(JSON.parse(formOf(m.calls.find((k) => k.url.endsWith("/feed"))!.body).attached_media).map((x: any) => x.media_fbid), ["pA", "pB", "ph1"]);
  } finally {
    m.restore();
  }
});

test("Facebook photos: resuming after a lost feed answer finds the post instead of posting again", async () => {
  const m = mockFetch(facebookPhotoRoutes({ feed: [{ id: "facebook-1_555", message: "Three good places", created_time: new Date().toISOString().replace(/\.\d{3}Z$/, "+0000") }] }));
  try {
    const { c } = photoCtx("facebook", 2, { photoBase: "b", photoKeys: ["k0", "k1"], photoUrls: ["u0", "u1"], photoIds: ["p1", "p2"], feedRequested: true, feedRequestedAt: Date.now() - 1000 });
    const r = await facebook.publishPhotos!(c);
    assert.equal(r.url, "https://www.facebook.com/facebook-1_555");
    assert.equal(m.calls.some((k) => k.method === "POST"), false);
  } finally {
    m.restore();
  }
});

test("Facebook photos: an unconfirmed feed post waits, then fails without posting twice", async () => {
  const m = mockFetch(facebookPhotoRoutes());
  try {
    const recent = photoCtx("facebook", 2, { photoIds: ["p1", "p2"], feedRequested: true, feedRequestedAt: Date.now() - 60_000 });
    await assert.rejects(facebook.publishPhotos!(recent.c), StillProcessing);
    const old = photoCtx("facebook", 2, { photoIds: ["p1", "p2"], feedRequested: true, feedRequestedAt: Date.now() - 11 * 60_000 });
    await assert.rejects(facebook.publishPhotos!(old.c), (e: Error) => e instanceof FatalError && /check the Page/.test(e.message));
    assert.equal(m.calls.some((k) => k.method === "POST"), false);
  } finally {
    m.restore();
  }
});

test("Facebook photos: a refused feed post removes the objects", async () => {
  const m = mockFetch(facebookPhotoRoutes({ feedStatus: 400 }));
  try {
    const { c, puts, removed } = photoCtx("facebook", 2);
    await assert.rejects(facebook.publishPhotos!(c), FatalError);
    assert.deepEqual(removed, puts);
  } finally {
    m.restore();
  }
});

function xPhotoRoutes(o: { tweets?: (init: RequestInit) => Response; recent?: unknown[] } = {}) {
  let n = 0;
  return route([
    ["POST https://api.x.com/2/media/upload/initialize", () => json({ data: { id: `md${++n}` } })],
    [/^POST https:\/\/api\.x\.com\/2\/media\/upload\/md\d+\/append/, () => new Response(null, { status: 204 })],
    [/^POST https:\/\/api\.x\.com\/2\/media\/upload\/md\d+\/finalize/, () => json({ data: {} })],
    ["POST https://api.x.com/2/tweets", (_u, init) => o.tweets ? o.tweets(init) : json({ data: { id: "tw1" } })],
    [/^GET https:\/\/api\.x\.com\/2\/users\/x-1\/tweets/, () => json({ data: o.recent ?? [] })],
  ]);
}

test("X photos: uploads 4 images and posts one post with their ids in order, without R2", async () => {
  const m = mockFetch(xPhotoRoutes());
  try {
    const { c, puts } = photoCtx("x", 4);
    const r = await x.publishPhotos!(c);
    assert.equal(r.url, "https://x.com/xuser/status/tw1");
    const inits = m.calls.filter((k) => k.url.endsWith("/initialize")).map((k) => JSON.parse(k.body as string));
    assert.equal(inits.length, 4);
    assert.deepEqual(inits[0], { media_type: "image/jpeg", total_bytes: 4, media_category: "tweet_image" });
    const tweet = JSON.parse(m.calls.find((k) => k.url.endsWith("/tweets"))!.body as string);
    assert.deepEqual(tweet, { text: "Three good places", media: { media_ids: ["md1", "md2", "md3", "md4"] } });
    assert.equal(puts.length, 0, "X takes the bytes; nothing goes to R2");
    assert.equal(x.photoProfile, "x");
  } finally {
    m.restore();
  }
});

test("X photos: resuming with 2 of 3 media ids uploads only the third", async () => {
  const m = mockFetch(xPhotoRoutes());
  try {
    const { c } = photoCtx("x", 3, { mediaIds: ["mA", "mB"] });
    await x.publishPhotos!(c);
    assert.equal(m.calls.filter((k) => k.url.endsWith("/initialize")).length, 1);
    assert.deepEqual(JSON.parse(m.calls.find((k) => k.url.endsWith("/tweets"))!.body as string).media.media_ids, ["mA", "mB", "md1"]);
  } finally {
    m.restore();
  }
});

test("X photos: resuming after a lost post answer finds the post instead of posting again", async () => {
  const m = mockFetch(xPhotoRoutes({ recent: [{ id: "tw9", text: "Three good places https://t.co/abc" }] }));
  try {
    const { c } = photoCtx("x", 2, { mediaIds: ["m1", "m2"], tweetRequested: true, tweetRequestedAt: Date.now() - 1000 });
    const r = await x.publishPhotos!(c);
    assert.equal(r.url, "https://x.com/xuser/status/tw9");
    assert.equal(m.calls.some((k) => k.method === "POST"), false);
  } finally {
    m.restore();
  }
});

test("X photos: an expired media id starts the uploads over", async () => {
  const m = mockFetch(xPhotoRoutes({ tweets: () => json({ title: "Invalid Request", detail: "One or more parameters to your request was invalid.", errors: [{ message: "Your media IDs are invalid." }] }, 400) }));
  try {
    const { c } = photoCtx("x", 2, { mediaIds: ["old1", "old2"] });
    await assert.rejects(x.publishPhotos!(c), RetryableError);
    assert.equal(c.progress.mediaIds, undefined);
    assert.equal(c.progress.tweetRequested, undefined);
  } finally {
    m.restore();
  }
});
