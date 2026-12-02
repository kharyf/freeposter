import "./isolated-home.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { SAFE_AREA } from "../src/edit/captions.ts";
import { anchorPoint, fillLayers, parseLayers, parseOverlayText, placeBox, placeholders, type Layer } from "../src/edit/overlays/layers.ts";
import { DEFAULT_EDIT, editKey, parseEditSettings } from "../src/edit/settings.ts";

const left = Math.ceil(1080 * SAFE_AREA.left);
const right = 1080 - Math.ceil(1080 * SAFE_AREA.right);
const top = Math.ceil(1920 * SAFE_AREA.top);
const bottom = 1920 - Math.ceil(1920 * SAFE_AREA.bottom);

test("parseLayers fills defaults", () => {
  assert.deepEqual(parseLayers([{ type: "text", text: "Hi" }])[0], {
    type: "text", text: "Hi", start: 0, end: null, anchor: "center", x: 0, y: 0, opacity: 1, fadeSec: 0, safe: true,
    font: "Montserrat", size: 96, color: "#FFFFFF", outlineColor: "#000000", outline: 6, shadow: 0, box: null, bold: true, italic: false, align: "center",
  });
  const align = (raw: Record<string, unknown>) => { const l = parseLayers([{ type: "text", text: "Hi", ...raw }])[0]; return l.type === "text" && l.align; };
  assert.equal(align({ anchor: "top-left" }), "left");
  assert.equal(align({ anchor: "left" }), "left");
  assert.equal(align({ anchor: "bottom-right" }), "right");
  assert.equal(align({ anchor: "top" }), "center");
  assert.equal(align({ anchor: "top-left", align: "right" }), "right"); // an explicit align wins
  const e = parseLayers([{ type: "emoji", emoji: "🔥" }])[0];
  assert.equal(e.type === "emoji" && e.size, 160);
  const i = parseLayers([{ type: "image", asset: "a".repeat(64) }])[0];
  assert.ok(i.type === "image" && i.width === null && i.fit === "free");
});

test("parseLayers rejects bad input", () => {
  const bad: [unknown, RegExp][] = [
    [Array.from({ length: 21 }, () => ({ type: "text", text: "a" })), /at most 20/],
    [[{ type: "text", text: "🔥 hot" }], /emoji layer/],
    [[{ type: "emoji", emoji: "🔥🔥" }], /single emoji/],
    [[{ type: "image", asset: "nope" }], /asset/],
    [[{ type: "text", text: "a", start: 5, end: 2 }], /end/],
    [[{ type: "video" }], /type/],
    [[{ type: "text", text: "a", wat: 1 }], /wat/],
    [[{ type: "text", text: "a", color: "red" }], /color/],
    [[{ type: "text", text: "a", size: 5 }], /size/],
  ];
  for (const [raw, re] of bad) assert.throws(() => parseLayers(raw), re);
});

test("text may hold ©, ® and ™ but not emoji", () => {
  const [l] = parseLayers([{ type: "text", text: "Brand™ ©2026 ®" }]);
  assert.ok(l.type === "text" && l.text === "Brand™ ©2026 ®");
  assert.throws(() => parseLayers([{ type: "text", text: "Brand™ 🔥" }]), /emoji layer/);
  assert.throws(() => parseLayers([{ type: "text", text: "🔥" }]), /emoji layer/);
});

test("placeholders and fillLayers", () => {
  assert.deepEqual(placeholders("{hook} - {cta}"), ["hook", "cta"]);
  const layers = parseLayers([{ type: "text", text: "{hook}" }, { type: "text", text: "{cta}" }]);
  const out = fillLayers(layers, { hook: "Big" });
  assert.equal(out.layers.length, 1);
  assert.equal(out.layers[0].type === "text" && out.layers[0].text, "Big");
  assert.deepEqual(out.skipped, ["cta"]);
});

test("placeBox keeps safe boxes inside SAFE_AREA", () => {
  assert.deepEqual(placeBox({ anchor: "bottom-right", x: 0, y: 0, safe: true }, 200, 100), { x: right - 200, y: bottom - 100 });
  assert.deepEqual(placeBox({ anchor: "bottom-right", x: 0, y: 0, safe: false }, 200, 100), { x: 880, y: 1820 });
  assert.equal(placeBox({ anchor: "center", x: 0, y: 0, safe: true }, 2000, 100).x, Math.round((left + right) / 2 - 1000));
});

test("anchorPoint", () => {
  assert.deepEqual(anchorPoint({ anchor: "top", x: 0, y: 0, safe: true }), { x: 540, y: top, an: 8 });
  assert.deepEqual(anchorPoint({ anchor: "top", x: 0, y: 0, safe: false }), { x: 540, y: 0, an: 8 });
});

test("editKey ignores missing layers", () => {
  const base = editKey("sha", DEFAULT_EDIT);
  assert.equal(base, "sha-f9bba6b9f9ebd006");
  assert.equal(editKey("sha", { ...DEFAULT_EDIT, layers: [], overlayText: {} }), base);
  const layers = parseLayers([{ type: "text", text: "Hi" }]);
  const withLayers = editKey("sha", { ...DEFAULT_EDIT, layers });
  assert.notEqual(withLayers, base);
  assert.notEqual(editKey("sha", { ...DEFAULT_EDIT, layers, overlayText: { a: "b" } }), withLayers);
});

test("parseEditSettings accepts layers and overlayText", () => {
  const s = parseEditSettings({ layers: [{ type: "text", text: "{hook}" }], overlayText: { hook: "Big" } });
  assert.equal(s.layers?.length, 1);
  assert.deepEqual(s.overlayText, { hook: "Big" });
  const cleared = parseEditSettings({ layers: [], overlayText: {} }, s);
  assert.equal("layers" in cleared, false);
  assert.equal("overlayText" in cleared, false);
  assert.throws(() => parseOverlayText({ "Bad Key": "x" }), /lower-case/);
  assert.throws(() => parseEditSettings({ layers: "x" }), /layers/);
});

test("fillLayers keeps non-text layers", () => {
  const layers: Layer[] = parseLayers([{ type: "emoji", emoji: "🔥" }]);
  assert.equal(fillLayers(layers, {}).layers.length, 1);
});

test("a font name with a control character is refused", () => {
  assert.throws(() => parseLayers([{ type: "text", text: "Hi", font: "Anton\nStyle: x" }]), /control characters/);
  assert.throws(() => parseLayers([{ type: "text", text: "Hi", font: "A\u007fB" }]), /control characters/);
});

test("the editor's copy of SAFE_AREA matches captions.ts", () => {
  const src = readFileSync(new URL("../public/overlay-editor.js", import.meta.url), "utf8");
  const m = /var SAFE_AREA = \{([^}]*)\}/.exec(src);
  assert.ok(m, "SAFE_AREA not found in overlay-editor.js");
  const copy = Object.fromEntries([...m[1].matchAll(/(\w+)\s*:\s*([\d.]+)/g)].map((x) => [x[1], Number(x[2])]));
  assert.deepEqual(copy, { ...SAFE_AREA });
});
