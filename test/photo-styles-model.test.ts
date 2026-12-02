import "./isolated-home.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { parseSlides } from "../src/photo-styles/model.ts";
import { addPhotoStyle, deletePhotoStyle, getPhotoStyle, listPhotoStyles, updatePhotoStyle } from "../src/photo-styles/store.ts";
import { newStore } from "./helpers.ts";

const img = { type: "image", asset: "a".repeat(64) };
const no = { allowResource: true };

test("parseSlides rejects a zoom of itself or a later slide", () => {
  assert.throws(() => parseSlides([{ source: { kind: "zoom", of: 0, percent: 50 }, layers: [] }], no), /slide 1: a zoom must be of an earlier slide/);
});

test("parseSlides holds zoom percent to 10–100", () => {
  for (const percent of [5, 101]) {
    assert.throws(() => parseSlides([{ source: { kind: "original" }, layers: [] }, { source: { kind: "zoom", of: 0, percent }, layers: [] }], no), /percent must be 10 to 100/);
  }
});

test("parseSlides refuses resource sources in a saved style", () => {
  const raw = [{ source: { kind: "resource", resourceId: 3 }, layers: [] }];
  assert.throws(() => parseSlides(raw, { allowResource: false }), /slide 1: a style can't hold a specific image/);
  assert.equal(parseSlides(raw, no)[0].source.kind, "resource");
});

test("parseSlides forces photo timing", () => {
  const [s] = parseSlides([{ source: { kind: "edited" }, layers: [{ ...img, start: 3, end: 5, fadeSec: 1 }] }], no);
  assert.equal(s.layers[0].start, 0);
  assert.equal(s.layers[0].end, null);
  assert.equal(s.layers[0].fadeSec, 0);
});

test("parseSlides refuses 0 and 36 slides", () => {
  assert.throws(() => parseSlides([], no), /1 to 35 slides/);
  assert.throws(() => parseSlides(Array.from({ length: 36 }, () => ({ source: { kind: "original" }, layers: [] })), no), /1 to 35 slides/);
});

test("a prompt is required only with an edited slide", () => {
  const store = newStore();
  assert.throws(() => addPhotoStyle(store, { name: "A", prompt: "  ", slides: [{ source: { kind: "edited" }, layers: [] }] }), /needs a prompt/);
  const ok = addPhotoStyle(store, { name: "B", slides: [{ source: { kind: "original" }, layers: [] }, { source: { kind: "zoom", of: 0, percent: 50 }, layers: [] }] });
  assert.equal(ok.prompt, "");
});

test("names are unique among live styles, case-insensitive", () => {
  const store = newStore();
  const slides = [{ source: { kind: "original" }, layers: [] }];
  const a = addPhotoStyle(store, { name: "Bubble wrap", slides });
  assert.throws(() => addPhotoStyle(store, { name: "bubble WRAP", slides }), /already a Photo Style called/);
  assert.equal(deletePhotoStyle(store, a.id), true);
  assert.equal(deletePhotoStyle(store, a.id), false);
  addPhotoStyle(store, { name: "Bubble wrap", slides });
  assert.equal(getPhotoStyle(store, a.id)?.name, "Bubble wrap");
  assert.equal(listPhotoStyles(store).length, 1);
});

test("the bubble-wrap series round-trips", () => {
  const store = newStore();
  const s = addPhotoStyle(store, {
    name: "Bubble wrap", description: "pop", prompt: "wrap it in bubble wrap",
    slides: [{ source: { kind: "edited" }, layers: [img] }, { source: { kind: "zoom", of: 0, percent: 50 }, layers: [img] }],
  });
  assert.match(s.id, /^ps_[0-9a-f]{8}$/);
  assert.deepEqual(listPhotoStyles(store).map((x) => x.id), [s.id]);
  const u = updatePhotoStyle(store, s.id, { name: "Bubbles" });
  assert.equal(u.name, "Bubbles");
  assert.equal(u.slides.length, 2);
  assert.equal(getPhotoStyle(store, s.id)?.name, "Bubbles");
  assert.equal(deletePhotoStyle(store, s.id), true);
  assert.deepEqual(listPhotoStyles(store), []);
  assert.equal(getPhotoStyle(store, s.id)?.name, "Bubbles");
});
