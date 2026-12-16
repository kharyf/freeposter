import assert from "node:assert/strict";
import { test } from "node:test";
import type { FootageFile } from "../src/edit/gameplay/directives.ts";
import { pickRawFile, rawLength } from "../src/edit/gameplay/raw.ts";

const f = (path: string, durationSec = 20): FootageFile => ({ path, sha256: path, durationSec, width: 1080, height: 1920, hasAudio: true });

test("pickRawFile takes the files in path order, at the seed's place", () => {
  assert.equal(pickRawFile([f("b"), f("a"), f("c")], 4).path, "b");
  assert.equal(pickRawFile([f("b"), f("a"), f("c")], 0).path, "a");
});

test("rawLength is the file's length or the row's less the card, whichever is shorter", () => {
  assert.equal(rawLength(f("a", 19.3), 30, true), 19.3);
  assert.equal(rawLength(f("a", 40), 30, true), 27.5);
  assert.equal(rawLength(f("a", 40), 30, false), 30);
  assert.equal(rawLength(f("a", 12.34567), 30, false), 12.346);
});
