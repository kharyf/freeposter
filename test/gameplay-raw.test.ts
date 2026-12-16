import assert from "node:assert/strict";
import { test } from "node:test";
import type { FootageFile } from "../src/edit/gameplay/directives.ts";
import { pickRawFile, rawLength, rawSeed } from "../src/edit/gameplay/raw.ts";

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

test("rawSeed steps by one each calendar day, so a daily row plays every file in turn", () => {
  assert.equal(rawSeed("2026-12-17", 0) - rawSeed("2026-12-16", 0), 1);
  assert.equal(rawSeed("2026-12-16", 3) - rawSeed("2026-12-16", 0), 3);
  const files = Array.from({ length: 24 }, (_, i) => f(`clip${String(i).padStart(2, "0")}`));
  const seen = new Set(Array.from({ length: 24 }, (_, d) => pickRawFile(files, rawSeed(`2027-01-${String(d + 1).padStart(2, "0")}`, 4)).path));
  assert.equal(seen.size, 24);
});

test("pickRawFile skips the file it's told to avoid, when there's another", () => {
  assert.equal(pickRawFile([f("a"), f("b")], 0, "a").path, "b");
  assert.equal(pickRawFile([f("a"), f("b")], 1, "b").path, "a");
  assert.equal(pickRawFile([f("a")], 0, "a").path, "a");
});
