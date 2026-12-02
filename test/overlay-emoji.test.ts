// Emoji images: codepoint names, and fetching a Noto Emoji PNG once then serving it from the cache.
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
  assert.equal(urls[0], "https://raw.githubusercontent.com/googlefonts/noto-emoji/v2.047/png/512/emoji_u1f525.png");
  assert.deepEqual(readFileSync(a), bytes);
  assert.deepEqual(readdirSync(join(dataDir, "emoji")).filter((f) => f.endsWith(".part")), []);
});

test("emojiPng returns null on failure and writes nothing", async () => {
  assert.equal(await emojiPng("😀", async () => ({ ok: false, arrayBuffer: async () => new ArrayBuffer(0) })), null);
  assert.equal(await emojiPng("😀", async () => { throw new Error("offline"); }), null);
  assert.equal(await emojiPng("😀", async () => asBody(Buffer.from("<html>not a png</html>"))), null);
  assert.equal(existsSync(join(dataDir, "emoji", "1f600.png")), false);
});
