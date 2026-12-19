import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const html = readFileSync("public/index.html", "utf8");

test("Setup's Google Drive folder step is now External Resources", () => {
  assert.ok(html.includes('{ id: "drive", title: "External Resources" }'));
  assert.ok(!html.includes('title: "Google Drive folder"'));
});

test("the External Resources table has Type, Slug and Link, with the four types", () => {
  for (const h of ["<th>Type</th>", "<th>Slug</th>", "<th>Link</th>"]) assert.ok(html.includes(h), h);
  for (const [v, label] of [["image", "Image"], ["video", "Video"], ["audio", "Audio"], ["folder", "Folder"]]) {
    assert.ok(html.includes(`["${v}", "${label}"]`), label);
  }
  assert.ok(html.includes("/api/external-resources"));
  assert.ok(html.includes('maxlength="28"'));
  assert.ok(html.includes('placeholder="https://..."'));
  assert.ok(html.includes('aria-label="Delete row"'));
  assert.ok(html.includes('aria-label="Add row"'));
});

test("the old single folder link field is gone", () => {
  assert.ok(!html.includes('id="driveFolder"'));
  assert.ok(!html.includes('id="driveSave"'));
});

test("slugs are cleaned as you type: lowercase letters and digits only", () => {
  assert.ok(html.includes('.toLowerCase().replace(/[^a-z0-9]/g, "")'));
});

test("a Drive link without a Google sign-in says to connect", () => {
  assert.ok(html.includes("Connect Google Drive to use this link"));
});

test("Drive folder rows have a Watch checkbox, and From Drive shows each video's folder", () => {
  assert.ok(html.includes("data-ext-watch"));
  assert.ok(html.includes("data-drive-folder"));
});
