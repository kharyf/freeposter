import "./isolated-home.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PHOTO_LIMITS } from "../src/photos.ts";
import { publishers } from "../src/platforms/index.ts";
import { Runner } from "../src/runner.ts";
import { buildServer } from "../src/server.ts";
import { newStore, tmp } from "./helpers.ts";

const html = readFileSync("public/index.html", "utf8");

test("New Post has a Video | Photos choice and a photo picker", () => {
  assert.match(html, /name="postKind" value="video" checked/);
  assert.match(html, /name="postKind" value="photos"/);
  for (const id of ["photoBox", "photoSet", "photoPicker", "photoCount", "photoNote"]) assert.ok(html.includes(`id="${id}"`), id);
  assert.ok(html.includes("data-photo-order"));
  assert.ok(html.includes('name="photoCover"'));
  assert.ok(html.includes("/api/photo-posts"));
});

test("photo mode's TikTok box offers recommended music", () => {
  assert.ok(html.includes('id="ttMusic"'));
  assert.ok(html.includes("Add recommended music"));
  assert.ok(html.includes("autoAddMusic"));
});

test("photo mode says what's missing in plain words", () => {
  assert.ok(html.includes("Set up photo hosting in Setup → Photo hosting (R2) to post photos to TikTok, Instagram or Facebook."));
  assert.ok(html.includes("No images in this account set yet. Add some in the Resources tab."));
  assert.ok(html.includes("Describe the photos (required for photo posts)"));
  assert.ok(html.includes("(photo posts not available)"));
  assert.ok(html.includes(" of ${cap}"), "the counter reads N of <cap>");
});

test("the page's photo caps match the server's", () => {
  const m = html.match(/const PHOTO_CAPS = (\{[^}]*\});/);
  assert.ok(m, "PHOTO_CAPS is defined in the page");
  const caps = new Function(`return ${m[1]}`)();
  assert.deepEqual(caps, Object.fromEntries(Object.entries(PHOTO_LIMITS).map(([k, v]) => [k, v.maxImages])));
});

test("GET /api/status says whether photo hosting is set up", async () => {
  const store = newStore();
  const app = buildServer(store, new Runner(store, publishers, tmp()), publishers);
  const s = (await app.inject("/api/status")).json();
  assert.equal(s.r2Configured, false);
});
