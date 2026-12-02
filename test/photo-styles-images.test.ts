// Photo Styles image steps: cover-crop to 1080x1920, EXIF orientation, centred zoom, drawing a slide's layers.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parseLayers } from "../src/edit/overlays/layers.ts";
import { addAsset } from "../src/edit/overlays/library.ts";
import { coverImage, drawSlide, exifOrientation, zoomImage } from "../src/photo-styles/images.ts";
import { probe } from "../src/media.ts";
import { makeVideo, newStore, tmp } from "./helpers.ts";

const dir = tmp();
const still = (name: string, src: string, extra: string[] = []) =>
  makeVideo(dir, name, ["-f", "lavfi", "-i", src, ...extra, "-frames:v", "1"]);
const px = (file: string, x: number, y: number): number[] =>
  [...execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", file, "-vf", `crop=1:1:${x}:${y}`, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"])];
const near = (got: number[], want: number[]) => assert.ok(got.every((v, i) => Math.abs(v - want[i]) < 40), `${got} vs ${want}`);

/** Inserts an EXIF APP1 with only the Orientation tag right after the JPEG's SOI. */
function withOrientation(src: string, out: string, o: number): string {
  const tiff = Buffer.alloc(8 + 2 + 12 + 4);
  tiff.write("MM", 0); tiff.writeUInt16BE(42, 2); tiff.writeUInt32BE(8, 4);
  tiff.writeUInt16BE(1, 8); tiff.writeUInt16BE(0x0112, 10); tiff.writeUInt16BE(3, 12); tiff.writeUInt32BE(1, 14); tiff.writeUInt16BE(o, 18);
  const body = Buffer.concat([Buffer.from("Exif\0\0"), tiff]);
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1]), Buffer.from([(body.length + 2) >> 8, (body.length + 2) & 255]), body]);
  const j = readFileSync(src);
  writeFileSync(out, Buffer.concat([j.subarray(0, 2), app1, j.subarray(2)]));
  return out;
}

test("coverImage makes 1080x1920 from landscape, tiny and alpha PNG sources", async () => {
  const sources = [
    still("land.jpg", "testsrc2=s=1920x1080", ["-q:v", "2"]),
    still("tiny.png", "testsrc2=s=200x100"),
    still("alpha.png", "color=c=red@0.0:s=300x300,format=rgba"),
  ];
  for (const s of sources) {
    const out = join(dir, "cover-" + Math.random() + ".png");
    await coverImage(s, out);
    const p = await probe(out);
    assert.deepEqual([p.width, p.height], [1080, 1920]);
    if (s.endsWith("alpha.png")) assert.deepEqual(px(out, 540, 960), [0, 0, 0]);
  }
});

test("exifOrientation reads tag 0x0112", () => {
  const jpg = still("o.jpg", "color=c=red:s=64x64", ["-q:v", "2"]);
  assert.equal(exifOrientation(withOrientation(jpg, join(dir, "o6.jpg"), 6)), 6);
  assert.equal(exifOrientation(jpg), 1);
  assert.equal(exifOrientation(still("o.png", "color=c=red:s=64x64")), 1);
  assert.equal(exifOrientation(join(dir, "missing.jpg")), 1);
});

test("coverImage turns an orientation-6 JPEG upright", async () => {
  // Stored 400x200, red left / blue right; orientation 6 rotates it 90 degrees clockwise, so red ends up on top.
  const src = makeVideo(dir, "rb2.jpg", ["-f", "lavfi", "-i", "color=c=red:s=200x200", "-f", "lavfi", "-i", "color=c=blue:s=200x200", "-filter_complex", "hstack", "-q:v", "2", "-frames:v", "1"]);
  const out = join(dir, "rb-out.png");
  await coverImage(withOrientation(src, join(dir, "rb6.jpg"), 6), out);
  near(px(out, 540, 100), [255, 0, 0]);
  near(px(out, 540, 1820), [0, 0, 255]);
});

test("zoomImage 50% shows the centre", async () => {
  const src = makeVideo(dir, "cross.png", ["-f", "lavfi", "-i", "color=c=black:s=1080x1920", "-vf", "drawbox=x=539:y=0:w=2:h=1920:color=white:t=fill,drawbox=x=0:y=959:w=1080:h=2:color=white:t=fill", "-frames:v", "1"]);
  const out = join(dir, "zoom.png");
  await zoomImage(src, 50, out);
  const p = await probe(out);
  assert.deepEqual([p.width, p.height], [1080, 1920]);
  near(px(out, 540, 960), [255, 255, 255]);
  near(px(out, 10, 10), [0, 0, 0]);
});

test("drawSlide draws an image layer where placeBox puts it", async () => {
  const red = readFileSync(still("red.png", "color=c=red:s=100x100"));
  const a = await addAsset(newStore(), "red", red);
  if (typeof a === "string") throw new Error(a);
  const base = still("base.png", "color=c=black:s=1080x1920");
  const out = join(dir, "slide.jpg");
  const layers = parseLayers([{ type: "image", asset: a.sha256, anchor: "top-left", x: 0, y: 0, safe: false, width: 100 }]);
  await drawSlide(base, layers, out);
  assert.equal(readFileSync(out)[0], 0xff); assert.equal(readFileSync(out)[1], 0xd8);
  near(px(out, 50, 50), [255, 0, 0]);
  near(px(out, 900, 1800), [0, 0, 0]);
});
