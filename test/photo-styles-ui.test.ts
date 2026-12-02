import "./isolated-home.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const editor = readFileSync("public/overlay-editor.js", "utf8");

test("overlay editor has a photo mode that hides timing and exact preview", () => {
  assert.ok(editor.includes('opts.mode === "photo"'));
  assert.ok(editor.includes("function openOverlayEditor(style, onSaved, opts)"));
  // timing fields are only offered outside photo mode
  assert.match(editor, /photo \? "" : num\("Start \(s\)"/);
  assert.match(editor, /photo \? "" : num\("End \(s\)"/);
  assert.match(editor, /photo \? "" : num\("Fade \(s\)"/);
  assert.ok(editor.includes("data-oe-exact"));
  assert.ok(/\[data-oe-exact\]/.test(editor));
});

test("photo mode saves through opts.save with start 0, end null, fade 0", () => {
  assert.ok(editor.includes("opts.save("));
  assert.ok(editor.includes("l.start = 0; l.end = null; l.fadeSec = 0"));
  // the video style PUT is still there for the default path
  assert.ok(editor.includes('"/api/styles/" + encodeURIComponent(style.id) + "/layers"'));
});

test("photo mode draws opts.background behind the layers and takes opts.title", () => {
  assert.ok(editor.includes("opts.background"));
  assert.ok(editor.includes("opts.title"));
});
