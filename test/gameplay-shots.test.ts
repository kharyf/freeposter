import assert from "node:assert/strict";
import { test } from "node:test";
import type { FootageIndex, Moment } from "../src/edit/gameplay/footage-index.ts";
import { MAX_SHOT, planShots, type TimedLine } from "../src/edit/gameplay/shots.ts";

/** One 30 s file cut into 3 s moments m-0 … m-9; tags and intensity per moment can be set. */
function footage(over: Record<number, Partial<Moment>> = {}): FootageIndex {
  const moments: Moment[] = Array.from({ length: 10 }, (_, n) => ({
    id: `m-${n}`, file: "f1", start: n * 3, end: n * 3 + 3, what: `m${n}`, tags: ["run"], intensity: 2, usable: true, focusX: 0.5, wide: false, ...over[n],
  }));
  return { version: 1, sha256: "f1", durationSec: 30, moments, complete: true };
}
const line = (moment: string, start: number, end: number, text = "words"): TimedLine => ({ line: { text, moment }, start, end });
const near = (a: number, b: number) => Math.abs(a - b) < 0.001;

function tiles(shots: ReturnType<typeof planShots>, end: number) {
  assert.ok(near(shots[0].outStart, 0));
  assert.ok(near(shots[shots.length - 1].outEnd, end));
  for (let i = 1; i < shots.length; i++) assert.ok(near(shots[i].outStart, shots[i - 1].outEnd), `shot ${i} starts where ${i - 1} ends`);
  for (const s of shots) assert.ok(near(s.srcEnd - s.srcStart, s.outEnd - s.outStart), "a shot plays its source at normal speed");
}

test("a short line is one shot from its own moment", () => {
  const shots = planShots([line("m-4", 0, 2)], [footage()], []);
  assert.equal(shots.length, 1);
  assert.deepEqual([shots[0].file, shots[0].srcStart, shots[0].srcEnd], ["f1", 12, 14]);
  tiles(shots, 2);
});

test("a long line is cut into shots of at most 3 s, starting on its own moment", () => {
  const shots = planShots([line("m-4", 0, 7)], [footage()], []);
  assert.equal(shots.length, 3);
  assert.ok(shots.every((s) => s.outEnd - s.outStart <= MAX_SHOT + 1e-9));
  assert.equal(shots[0].srcStart, 12);
  tiles(shots, 7);
});

test("later shots in a line prefer moments sharing its moment's tags, most intense first", () => {
  const idx = footage({ 4: { tags: ["boss"] }, 7: { tags: ["boss"], intensity: 5 }, 2: { tags: ["boss"], intensity: 3 } });
  const shots = planShots([line("m-4", 0, 6)], [idx], []);
  assert.deepEqual(shots.map((s) => s.srcStart), [12, 21]);
});

test("no moment is used twice while unused ones remain", () => {
  const lines = [line("m-0", 0, 3), line("m-1", 3, 6), line("m-0", 6, 9)];
  const shots = planShots(lines, [footage()], []);
  const starts = shots.map((s) => s.srcStart);
  assert.equal(new Set(starts).size, starts.length);
});

test("a moment too short for its piece runs on into the usable footage after it", () => {
  const idx = footage();
  idx.moments[4] = { ...idx.moments[4], end: 13.5 }; // a 1.5 s moment
  idx.moments[5] = { ...idx.moments[5], start: 13.5 };
  const shots = planShots([line("m-4", 0, 2.5)], [idx], []);
  assert.equal(shots.length, 1);
  assert.deepEqual([shots[0].srcStart, shots[0].srcEnd], [12, 14.5]);
});

test("a cut moves later to a word within 0.25 s while the shot before stays in its own moment", () => {
  const shots = planShots([line("m-0", 0, 2.7), line("m-5", 2.7, 6)], [footage()], [0, 1.2, 2.9, 4.4]);
  assert.ok(near(shots[0].outEnd, 2.9));
  assert.ok(near(shots[0].srcEnd, 2.9));
  assert.ok(near(shots[1].outStart, 2.9));
  assert.ok(near(shots[1].srcStart, 15), "the next shot still starts on its own moment");
  tiles(shots, 6);
});

test("a cut moves earlier to a word without showing the scene before the next shot", () => {
  const shots = planShots([line("m-0", 0, 2.9), line("m-5", 2.9, 5.5)], [footage()], [0, 1.2, 2.75, 4.4]);
  assert.equal(shots.length, 2);
  assert.ok(near(shots[0].outEnd, 2.75));
  assert.ok(near(shots[1].srcStart, 15), "it doesn't reach back into m-4's footage");
  assert.ok(near(shots[1].srcEnd, 17.75), "it plays on longer in its own moment instead");
  tiles(shots, 5.5);
});

test("a cut isn't moved when that would carry a shot over its moment's end into the next scene", () => {
  const shots = planShots([line("m-0", 0, 2.9), line("m-5", 2.9, 6)], [footage()], [0, 1.2, 3.05, 4.4]);
  assert.ok(near(shots[0].outEnd, 2.9), "m-0 ends at 3 s: 3.05 would show m-1");
  tiles(shots, 6);
});

test("shots carry the moment's crop: focusX and wide", () => {
  const shots = planShots([line("m-3", 0, 2)], [footage({ 3: { focusX: 0.2, wide: true } })], []);
  assert.equal(shots[0].focusX, 0.2);
  assert.equal(shots[0].wide, true);
});
