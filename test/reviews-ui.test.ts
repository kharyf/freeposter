import "./isolated-home.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const html = readFileSync("public/index.html", "utf8");

test("a review's reason panel stays hidden until Request changes or Reject is pressed (display:grid beats [hidden])", () => {
  // The panel's title, label and send button get their text only when it's opened; shown early they are blank.
  assert.match(html, /\.review \.why \{[^}]*display: grid/);
  assert.match(html, /\.review \.why\[hidden\] \{ display: none; \}/);
});
