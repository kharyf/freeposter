import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { PHOTO_LIMITS, photoSetSha, preparePhoto, type PhotoProfile, type PhotoRef } from "../src/photos.ts";
import { tmp } from "./helpers.ts";

const dir = tmp();
const out = () => tmp();

/** A still image made by ffmpeg from a lavfi source. */
function still(name: string, source: string): PhotoRef {
  const path = join(dir, name);
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", source, "-frames:v", "1", path]);
  return { resourceId: 1, path, sha256: name.replace(/\W/g, "") };
}

function size(path: string): { width: number; height: number } {
  const s = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-print_format", "json", "-show_streams", path], { encoding: "utf8" })).streams[0];
  return { width: s.width, height: s.height };
}

const bigPng = still("big.png", "testsrc2=size=4000x6000");
const tallRed = still("tallred.png", "color=c=red:size=1080x1920");
const banded = still("banded.png", "color=c=red:size=1080x1920,drawbox=x=0:y=0:w=1080:h=192:color=blue:t=fill");
const wide = still("wide.png", "testsrc2=size=1920x1080");
const small = still("small.png", "testsrc2=size=600x800");
const noisy = still("noisy.png", "nullsrc=size=4000x6000,geq=lum='random(1)*255':cb=128:cr=128");

for (const profile of ["tiktok", "instagram", "facebook", "x"] as PhotoProfile[]) {
  test(`${profile} turns a PNG into a JPEG`, async () => {
    const r = await preparePhoto(bigPng, profile, out());
    assert.deepEqual([...readFileSync(r.path).subarray(0, 3)], [0xff, 0xd8, 0xff]);
    assert.equal(r.size, statSync(r.path).size);
  });

  test(`${profile} output stays under its byte limit for a noisy 4000x6000 image`, async () => {
    const r = await preparePhoto(noisy, profile, out());
    assert.ok(r.size <= PHOTO_LIMITS[profile].maxBytes, `${r.size} > ${PHOTO_LIMITS[profile].maxBytes}`);
  });
}

test("tiktok fits 4000x6000 inside 1080x1920 keeping its shape", async () => {
  const { width, height } = size((await preparePhoto(bigPng, "tiktok", out())).path);
  assert.ok(width <= 1080 && height <= 1920, `${width}x${height}`);
  assert.ok(Math.abs(width / height - 2 / 3) < 0.01, `${width}x${height}`);
});

test("instagram makes tall and wide images exactly 1080x1350", async () => {
  assert.deepEqual(size((await preparePhoto(tallRed, "instagram", out())).path), { width: 1080, height: 1350 });
  assert.deepEqual(size((await preparePhoto(wide, "instagram", out())).path), { width: 1080, height: 1350 });
});

test("instagram keeps the whole image visible (fitted on a blurred fill, not cropped)", async () => {
  // A 9:16 image with a blue band across its top tenth. Cropping it to 4:5 would cut the band off; fitting keeps it.
  const r = await preparePhoto(banded, "instagram", out());
  const pixel = (x: number, y: number) => [...execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", r.path, "-vf", `format=rgb24,crop=1:1:${x}:${y}`, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"])];
  const [tr, , tb] = pixel(540, 20);
  assert.ok(tb > 150 && tr < 100, `top of the centre column should be the blue band, got ${pixel(540, 20)}`);
  const [br, , bb] = pixel(540, 1330);
  assert.ok(br > 150 && bb < 100, `bottom of the centre column should be red, got ${pixel(540, 1330)}`);
});

test("x and facebook fit 4000x6000 inside 2048x2048", async () => {
  for (const p of ["x", "facebook"] as PhotoProfile[]) {
    const { width, height } = size((await preparePhoto(bigPng, p, out())).path);
    assert.ok(width <= 2048 && height <= 2048, `${p}: ${width}x${height}`);
    assert.ok(Math.abs(width / height - 2 / 3) < 0.01, `${p}: ${width}x${height}`);
  }
});

test("fit profiles never upscale a 600x800 image", async () => {
  for (const p of ["tiktok", "facebook", "x"] as PhotoProfile[]) {
    assert.deepEqual(size((await preparePhoto(small, p, out())).path), { width: 600, height: 800 }, p);
  }
});

test("a prepared photo is reused", async () => {
  const d = out();
  const a = await preparePhoto(small, "x", d);
  const before = statSync(a.path).mtimeMs;
  const b = await preparePhoto(small, "x", d);
  assert.equal(b.path, a.path);
  assert.equal(statSync(b.path).mtimeMs, before);
  assert.match(a.path, /small(png)?-x\.jpg$/);
});

test("photoSetSha changes when the order or the cover changes", () => {
  const a = { resourceId: 1, path: "a", sha256: "aa" };
  const b = { resourceId: 2, path: "b", sha256: "bb" };
  const base = photoSetSha({ items: [a, b], coverIndex: 0 });
  assert.equal(base, photoSetSha({ items: [a, b], coverIndex: 0 }));
  assert.notEqual(base, photoSetSha({ items: [b, a], coverIndex: 0 }));
  assert.notEqual(base, photoSetSha({ items: [a, b], coverIndex: 1 }));
  assert.match(base, /^[0-9a-f]{64}$/);
});

test("the limits are the platforms' documented ones", () => {
  assert.deepEqual(Object.fromEntries(Object.entries(PHOTO_LIMITS).map(([k, v]) => [k, v.maxImages])), { tiktok: 35, instagram: 10, facebook: 10, x: 4 });
  const MB = 1024 * 1024;
  assert.deepEqual(Object.fromEntries(Object.entries(PHOTO_LIMITS).map(([k, v]) => [k, v.maxBytes])), { tiktok: 20 * MB, instagram: 8 * MB, facebook: 4 * MB, x: 5 * MB });
});
