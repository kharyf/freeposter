import "./isolated-home.ts";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { Question } from "../src/ai/providers.ts";
import { dataDir } from "../src/config.ts";
import { resolveFootage, type FootageFile } from "../src/edit/gameplay/directives.ts";
import { detectSceneCuts, FOOTAGE_INDEX_VERSION, indexFootage, splitMoments, usableMoments } from "../src/edit/gameplay/footage-index.ts";
import { landscape60, makeVideo, tmp } from "./helpers.ts";

const near = (a: number, b: number) => Math.abs(a - b) < 0.001;

test("splitMoments with no cuts splits evenly into pieces of at most 6 s", () => {
  const m = splitMoments([], 14);
  assert.equal(m.length, 3);
  assert.ok(m.every((x) => near(x.end - x.start, 14 / 3)));
});

test("splitMoments merges short pieces forward, splits long ones, and tiles the clip", () => {
  const m = splitMoments([0.5, 7, 7.8], 9);
  assert.deepEqual(m.map((x) => [+x.start.toFixed(3), +x.end.toFixed(3)]), [[0, 3.5], [3.5, 7], [7, 9]]);
  assert.ok(m.every((x) => x.end - x.start >= 1.5 && x.end - x.start <= 6));
  assert.ok(near(m[0].start, 0) && near(m[m.length - 1].end, 9));
  for (let i = 1; i < m.length; i++) assert.ok(near(m[i].start, m[i - 1].end));
});

test("a last piece too short merges back into the one before it", () => {
  const m = splitMoments([4], 5);
  assert.deepEqual(m.map((x) => [x.start, x.end]), [[0, 5]]);
});

/** A stand-in vision model: describes every moment it's shown, counting the questions and images. */
function fakeVision(o: { failOnCall?: number; usable?: boolean } = {}) {
  const seen = { calls: 0, images: [] as number[], indexes: [] as number[][] };
  const ask = async <T>(q: Question): Promise<T> => {
    seen.calls++;
    if (o.failOnCall === seen.calls) throw new Error("the model is busy");
    const indexes = [...q.prompt.matchAll(/^Moment (\d+):/gm)].map((m) => Number(m[1]));
    seen.indexes.push(indexes);
    seen.images.push(q.images?.length ?? 0);
    return { moments: indexes.map((index) => ({ index, what: `a jump ${"x".repeat(200)}`, tags: ["jump", "Combo "], intensity: 9, usable: o.usable ?? true, focusX: 1.7, wide: false })) } as T;
  };
  return { ask, seen };
}

async function clip(seconds: number): Promise<FootageFile> {
  const files = await resolveFootage([landscape60(tmp(), seconds)]);
  assert.ok(Array.isArray(files));
  return files[0];
}

test("indexFootage describes every moment in batches of 8, 3 frames each, and saves the index", async () => {
  const f = await clip(20);
  const cuts = Array.from({ length: 9 }, (_, i) => (i + 1) * 2); // 10 moments of 2 s
  const v = fakeVision();
  const index = await indexFootage(f, { ask: v.ask, sceneCuts: async () => cuts });
  assert.equal(index.moments.length, 10);
  assert.equal(v.seen.calls, 2);
  assert.deepEqual(v.seen.images, [24, 6]);
  assert.equal(index.complete, true);
  assert.equal(index.version, FOOTAGE_INDEX_VERSION);
  const m = index.moments[0];
  assert.equal(m.id, `${f.sha256.slice(0, 8)}-0`);
  assert.equal(m.file, f.sha256);
  assert.equal(m.what.length, 140, "what is cut to 140 characters");
  assert.equal(m.intensity, 5, "intensity is clamped to 1..5");
  assert.equal(m.focusX, 1, "focusX is clamped to 0..1");
  assert.deepEqual(m.tags, ["jump", "combo"]);
  const saved = join(dataDir, "footage", `${f.sha256}.json`);
  assert.ok(existsSync(saved));
  assert.equal(JSON.parse(readFileSync(saved, "utf8")).complete, true);
  const again = fakeVision();
  await indexFootage(f, { ask: again.ask, sceneCuts: async () => cuts });
  assert.equal(again.seen.calls, 0, "an indexed file isn't described again");
});

test("an interrupted index keeps what was described and asks only for the rest next time", async () => {
  const f = await clip(21); // not 20 s: that clip (and its index) belongs to the test above
  const cuts = Array.from({ length: 9 }, (_, i) => (i + 1) * 2);
  await assert.rejects(indexFootage(f, { ask: fakeVision({ failOnCall: 2 }).ask, sceneCuts: async () => cuts }), /busy/);
  const partial = JSON.parse(readFileSync(join(dataDir, "footage", `${f.sha256}.json`), "utf8"));
  assert.equal(partial.complete, false);
  assert.equal(partial.moments.length, 8);
  const v = fakeVision();
  const index = await indexFootage(f, { ask: v.ask, sceneCuts: async () => cuts });
  assert.equal(v.seen.calls, 1);
  assert.deepEqual(v.seen.indexes, [[8, 9]]);
  assert.equal(index.moments.length, 10);
  assert.equal(index.complete, true);
});

test("footage of only menus and loading screens has no usable moments", async () => {
  const f = await clip(6);
  const index = await indexFootage(f, { ask: fakeVision({ usable: false }).ask, sceneCuts: async () => [] });
  assert.deepEqual(usableMoments([index]), []);
});

test("detectSceneCuts reads ffmpeg's scene changes", async () => {
  const dir = tmp();
  const a = makeVideo(dir, "red.mp4", ["-f", "lavfi", "-i", "color=c=red:s=320x240:r=24", "-t", "2", "-c:v", "libx264", "-pix_fmt", "yuv420p"]);
  const b = makeVideo(dir, "blue.mp4", ["-f", "lavfi", "-i", "color=c=blue:s=320x240:r=24", "-t", "2", "-c:v", "libx264", "-pix_fmt", "yuv420p"]);
  const joined = makeVideo(dir, "joined.mp4", ["-i", a, "-i", b, "-filter_complex", "[0:v][1:v]concat=n=2:v=1[v]", "-map", "[v]", "-c:v", "libx264", "-pix_fmt", "yuv420p"]);
  const cuts = await detectSceneCuts(joined);
  assert.equal(cuts.length, 1);
  assert.ok(Math.abs(cuts[0] - 2) < 0.1, `a cut near 2 s, got ${cuts[0]}`);
});
