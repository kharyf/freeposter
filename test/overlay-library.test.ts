import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { MAX_ASSET_BYTES, addAsset, assetPath, deleteAsset, listAssets, pngHasAlpha, webpHasAlpha } from "../src/edit/overlays/library.ts";
import { makeVideo, newStore, tmp } from "./helpers.ts";

const dir = tmp();
const rgba = readFileSync(makeVideo(dir, "rgba.png", ["-f", "lavfi", "-i", "color=red@0.5:s=333x777,format=rgba", "-frames:v", "1"]));
const rgb = readFileSync(makeVideo(dir, "rgb.png", ["-f", "lavfi", "-i", "color=blue:s=100x100", "-frames:v", "1"]));
const jpg = readFileSync(makeVideo(dir, "a.jpg", ["-f", "lavfi", "-i", "color=blue:s=100x100", "-frames:v", "1"]));
const wide = readFileSync(makeVideo(dir, "wide.png", ["-f", "lavfi", "-i", "color=blue:s=5000x10", "-frames:v", "1"]));
const webpA = readFileSync(makeVideo(dir, "a.webp", ["-f", "lavfi", "-i", "color=red@0.5:s=64x64,format=rgba", "-frames:v", "1"]));
const webpO = readFileSync(makeVideo(dir, "o.webp", ["-f", "lavfi", "-i", "color=red:s=64x64", "-frames:v", "1"]));

test("pngHasAlpha", () => {
  assert.equal(pngHasAlpha(rgba), true);
  assert.equal(pngHasAlpha(rgb), false);
});

test("webpHasAlpha", () => {
  assert.equal(webpHasAlpha(webpA), true);
  assert.equal(webpHasAlpha(webpO), false);
});

test("addAsset keeps a transparent png", async () => {
  const store = newStore();
  const a = await addAsset(store, "red", rgba);
  assert.ok(typeof a !== "string");
  assert.equal(a.type, "png");
  assert.equal(a.width, 333);
  assert.equal(a.height, 777);
  assert.equal(a.hasAlpha, true);
  assert.deepEqual(readFileSync(assetPath(a.sha256)!), rgba);
});

test("addAsset accepts opaque png with hasAlpha false", async () => {
  const a = await addAsset(newStore(), "blue", rgb);
  assert.ok(typeof a !== "string");
  assert.equal(a.hasAlpha, false);
});

test("addAsset accepts webp", async () => {
  const a = await addAsset(newStore(), "w", webpA);
  assert.ok(typeof a !== "string");
  assert.equal(a.type, "webp");
  assert.equal(a.hasAlpha, true);
});

test("addAsset rejects", async () => {
  const store = newStore();
  assert.match(String(await addAsset(store, "j", jpg)), /PNG or WebP/);
  assert.match(String(await addAsset(store, "e", Buffer.alloc(0))), /empty/);
  assert.match(String(await addAsset(store, "big", Buffer.alloc(MAX_ASSET_BYTES + 1))), /25 MB/);
  assert.match(String(await addAsset(store, "wide", wide)), /4096/);
  assert.equal(listAssets(store).length, 0);
});

test("same bytes twice is one asset", async () => {
  const store = newStore();
  await addAsset(store, "one", rgb);
  const b = await addAsset(store, "two", rgb);
  assert.ok(typeof b !== "string");
  assert.equal(listAssets(store).length, 1);
  assert.equal(listAssets(store)[0].name, "two");
});

test("deleteAsset hides but keeps the file", async () => {
  const store = newStore();
  const a = await addAsset(store, "x", rgb);
  assert.ok(typeof a !== "string");
  assert.equal(deleteAsset(store, a.sha256), true);
  assert.equal(listAssets(store).length, 0);
  assert.ok(existsSync(assetPath(a.sha256)!));
  const again = await addAsset(store, "back", rgb);
  assert.ok(typeof again !== "string");
  assert.equal(listAssets(store).length, 1);
  assert.equal(deleteAsset(store, "0".repeat(64)), false);
});

test("overlapping adds of different images keep both", async () => {
  const store = newStore();
  const [a, b] = await Promise.all([addAsset(store, "a", rgba), addAsset(store, "b", rgb)]);
  assert.ok(typeof a !== "string" && typeof b !== "string");
  assert.equal(listAssets(store).length, 2);
});

test("overlapping adds of the same image are one asset", async () => {
  const store = newStore();
  const [a, b] = await Promise.all([addAsset(store, "a", webpO), addAsset(store, "b", webpO)]);
  assert.ok(typeof a !== "string" && typeof b !== "string");
  assert.equal(listAssets(store).length, 1);
});

test("animated PNG and WebP are refused; a still WebP still works", async () => {
  const apng = readFileSync(makeVideo(dir, "anim.png", ["-f", "lavfi", "-i", "testsrc=s=64x64:d=0.5", "-plays", "0", "-f", "apng"]));
  const awebp = readFileSync(makeVideo(dir, "anim.webp", ["-f", "lavfi", "-i", "testsrc=s=64x64:d=0.5", "-loop", "0"]));
  const store = newStore();
  assert.equal(await addAsset(store, "a", apng), "animated images aren't supported; use a still PNG or WebP");
  assert.equal(await addAsset(store, "w", awebp), "animated images aren't supported; use a still PNG or WebP");
  assert.equal(listAssets(store).length, 0);
  assert.ok(typeof (await addAsset(store, "still", webpO)) !== "string");
});

test("a library image's name is capped at 200 characters", async () => {
  const a = await addAsset(newStore(), "  " + "n".repeat(500), rgb);
  assert.ok(typeof a !== "string");
  assert.equal(a.name.length, 200);
});
