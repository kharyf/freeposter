import "./isolated-home.ts";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { json, makeVideo, mockFetch, newStore, sha256, tmp } from "./helpers.ts";
import { ExternalStore, type ExternalType } from "../src/resources/external.ts";
import { fetchExternal } from "../src/resources/external-fetch.ts";

let png: Buffer, png2: Buffer, mp3: Buffer, pngPath: string;
before(() => {
  const dir = tmp();
  pngPath = makeVideo(dir, "a.png", ["-f", "lavfi", "-i", "color=red:s=64x64", "-frames:v", "1"]);
  png = readFileSync(pngPath);
  png2 = readFileSync(makeVideo(dir, "b.png", ["-f", "lavfi", "-i", "color=blue:s=64x64", "-frames:v", "1"]));
  mp3 = readFileSync(makeVideo(dir, "s.mp3", ["-f", "lavfi", "-i", "sine=frequency=440", "-t", "1"]));
});

let restore: (() => void) | undefined;
after(() => restore?.());

const bytes = (b: Buffer, headers: Record<string, string> = {}, status = 200) =>
  new Response(status === 304 ? null : new Uint8Array(b), { status, headers: { "content-length": String(b.length), ...headers } });

function row(type: ExternalType, slug: string, link: string) {
  const store = newStore();
  const ext = new ExternalStore(store);
  const r = ext.add({ type, slug, link });
  assert.equal(typeof r, "object", String(r));
  return { store, row: r as Exclude<typeof r, string> };
}

const noDrive = { token: async () => null };
const drive = { token: async () => "tok" };

test("a direct image link becomes one fixed copy, and an unchanged link isn't downloaded again", async () => {
  const { store, row: r } = row("image", "pic", "https://example.com/a.png");
  const m = mockFetch((_url, init) => {
    const h = (init.headers ?? {}) as Record<string, string>;
    return h["if-none-match"] === '"v1"' ? bytes(Buffer.alloc(0), { etag: '"v1"' }, 304) : bytes(png, { etag: '"v1"', "content-type": "image/png" });
  });
  restore = m.restore;
  const first = await fetchExternal(store, r, noDrive);
  assert.ok(Array.isArray(first), String(first));
  assert.equal(first.length, 1);
  assert.equal(first[0].kind, "image");
  assert.equal(first[0].slug, "pic");
  assert.equal(first[0].sha256, sha256(pngPath));
  assert.ok(existsSync(first[0].path));
  const second = await fetchExternal(store, r, noDrive);
  assert.ok(Array.isArray(second));
  assert.equal(second[0].sha256, first[0].sha256);
  assert.equal(m.calls.length, 2);
  assert.equal((m.calls[1].headers as Record<string, string>)["if-none-match"], '"v1"', "the second ask is conditional, so no body is downloaded");
  m.restore();
});

test("an Image row whose link is a song fails with the slug and both kinds", async () => {
  const { store, row: r } = row("image", "pic", "https://example.com/a.png");
  const m = mockFetch(() => bytes(mp3, { "content-type": "audio/mpeg" }));
  restore = m.restore;
  assert.equal(await fetchExternal(store, r, noDrive), "@pic is Image but its link is audio");
  m.restore();
});

test("a Drive folder gives its images, video and audio in name order; other files are left out", async () => {
  const { store, row: r } = row("folder", "trip", "https://drive.google.com/drive/folders/1AbCdEfGhIjK");
  const m = mockFetch((url) => {
    if (url.includes("/files?")) {
      return json({ files: [
        { id: "fileB000000", name: "b.png", mimeType: "image/png", size: String(png2.length), md5Checksum: "m2" },
        { id: "fileA000000", name: "a.png", mimeType: "image/png", size: String(png.length), md5Checksum: "m1" },
        { id: "fileP000000", name: "notes.pdf", mimeType: "application/pdf", size: "10", md5Checksum: "m3" },
      ] });
    }
    if (url.includes("fileA000000")) return bytes(png);
    if (url.includes("fileB000000")) return bytes(png2);
    return new Response("no", { status: 404 });
  });
  restore = m.restore;
  const files = await fetchExternal(store, r, drive);
  assert.ok(Array.isArray(files), String(files));
  assert.deepEqual(files.map((f) => f.name), ["a.png", "b.png"]);
  assert.ok(!m.calls.some((c) => c.url.includes("fileP000000")));
  const again = await fetchExternal(store, r, drive);
  assert.ok(Array.isArray(again));
  assert.equal(m.calls.filter((c) => c.url.includes("alt=media")).length, 2, "unchanged Drive files (same md5) aren't downloaded twice");
  m.restore();
});

test("a Drive link while Drive is signed out says to connect it", async () => {
  const { store, row: r } = row("image", "pic", "https://drive.google.com/file/d/1AbCdEfGhIjK/view");
  const m = mockFetch(() => { throw new Error("no network in tests"); });
  restore = m.restore;
  assert.equal(await fetchExternal(store, r, noDrive), "@pic is a Google Drive link: connect Google Drive in Setup");
  assert.equal(m.calls.length, 0);
  m.restore();
});

test("a link that answers 404 says so", async () => {
  const { store, row: r } = row("image", "pic", "https://example.com/gone.png");
  const m = mockFetch(() => new Response("missing", { status: 404 }));
  restore = m.restore;
  assert.equal(await fetchExternal(store, r, noDrive), "@pic: the link answered 404");
  m.restore();
});

test("a file over the size limit is refused before its body is read", async () => {
  const { store, row: r } = row("image", "pic", "https://example.com/huge.png");
  let read = false;
  const m = mockFetch(() => new Response(new ReadableStream({ pull(c) { read = true; c.enqueue(new Uint8Array([1, 2, 3])); c.close(); } }, { highWaterMark: 0 }), { status: 200, headers: { "content-length": String(26 * 1024 * 1024) } }));
  restore = m.restore;
  assert.equal(await fetchExternal(store, r, noDrive), "@pic: the file is larger than 25 MB");
  assert.equal(read, false);
  m.restore();
});
