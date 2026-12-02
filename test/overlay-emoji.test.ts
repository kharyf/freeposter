// Emoji images: codepoint names, and fetching a Noto Emoji PNG once then serving it from the cache.
import "./isolated-home.ts";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { dataDir } from "../src/config.ts";
import { emojiCodepoints, emojiPng, type Fetcher } from "../src/edit/overlays/emoji.ts";
import { makeVideo, tmp } from "./helpers.ts";

const png = () => readFileSync(makeVideo(tmp(), "e.png", ["-f", "lavfi", "-i", "color=red:s=64x64", "-frames:v", "1"]));
const asBody = (b: Buffer) => ({ ok: true, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer });

test("emojiCodepoints names the image file", () => {
  assert.equal(emojiCodepoints("🔥"), "1f525");
  assert.equal(emojiCodepoints("❤️"), "2764");
  assert.equal(emojiCodepoints("👨‍👩‍👧"), "1f468_200d_1f469_200d_1f467");
  assert.equal(emojiCodepoints("#️⃣"), "0023_20e3"); // keycap: padded to 4 digits
  assert.equal(emojiCodepoints("🇺🇸"), "1f1fa_1f1f8"); // flag
  assert.equal(emojiCodepoints("👍🏽"), "1f44d_1f3fd"); // skin tone
  assert.equal(emojiCodepoints("©️"), "00a9");
  assert.equal(emojiCodepoints("❤️‍🔥", true), "2764_fe0f_200d_1f525");
});

test("emojiPng fetches once then uses the cache", async () => {
  const bytes = png();
  const urls: string[] = [];
  const fetcher: Fetcher = async (url) => { urls.push(url); return asBody(bytes); };
  const a = await emojiPng("🔥", fetcher);
  const b = await emojiPng("🔥", fetcher);
  assert.ok(a && existsSync(a));
  assert.equal(a, b);
  assert.equal(urls.length, 1);
  assert.equal(urls[0], "https://cdn.jsdelivr.net/gh/googlefonts/noto-emoji@v2.047/png/512/emoji_u1f525.png");
  assert.deepEqual(readFileSync(a), bytes);
  assert.deepEqual(readdirSync(join(dataDir, "emoji")).filter((f) => f.endsWith(".part")), []);
});

test("emojiPng returns null on failure and writes nothing", async () => {
  assert.equal(await emojiPng("😀", async () => ({ ok: false, arrayBuffer: async () => new ArrayBuffer(0) })), null);
  assert.equal(await emojiPng("😀", async () => { throw new Error("offline"); }), null);
  assert.equal(await emojiPng("😀", async () => asBody(Buffer.from("<html>not a png</html>"))), null);
  assert.equal(existsSync(join(dataDir, "emoji", "1f600.png")), false);
});

test("emojiPng retries with the FE0F selector kept when the stripped name 404s", async () => {
  const bytes = png();
  const urls: string[] = [];
  const fetcher: Fetcher = async (url) => {
    urls.push(url);
    return url.includes("2764_fe0f_200d_1f525") ? asBody(bytes) : { ok: false, arrayBuffer: async () => new ArrayBuffer(0) };
  };
  const heartOnFire = "❤️‍🔥";
  const a = await emojiPng(heartOnFire, fetcher);
  const b = await emojiPng(heartOnFire, fetcher);
  assert.ok(a && existsSync(a));
  assert.equal(a, b);
  assert.deepEqual(urls, [
    "https://cdn.jsdelivr.net/gh/googlefonts/noto-emoji@v2.047/png/512/emoji_u2764_200d_1f525.png",
    "https://cdn.jsdelivr.net/gh/googlefonts/noto-emoji@v2.047/png/512/emoji_u2764_fe0f_200d_1f525.png",
  ]);
});
