// The layer renderer: the ASS it writes for text, which layers it keeps, and (with real ffmpeg) that transparent
// PNGs blend instead of drawing a box, that text uses the shipped fonts, and that emoji draw the fetched picture.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { Fetcher } from "../src/edit/overlays/emoji.ts";
import { parseLayers } from "../src/edit/overlays/layers.ts";
import { addAsset, assetPath } from "../src/edit/overlays/library.ts";
import { buildLayerAss, layerInputArgs, layersGraph, renderPreviewFrame, resolveLayers } from "../src/edit/overlays/render.ts";
import { DEFAULT_EDIT, type EditSettings } from "../src/edit/settings.ts";
import { makeVideo, newStore, pixelAt, tmp } from "./helpers.ts";

const dir = tmp();
const black = makeVideo(dir, "black.mp4", ["-f", "lavfi", "-i", "color=black:s=1080x1920:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p"]);
const png = (name: string, src: string) => readFileSync(makeVideo(dir, name, ["-f", "lavfi", "-i", src, "-frames:v", "1"]));

async function asset(name: string, src: string): Promise<string> {
  const a = await addAsset(newStore(), name, png(name, src));
  if (typeof a === "string") throw new Error(a);
  return a.sha256;
}

const withLayers = (layers: unknown[], overlayText?: Record<string, string>): EditSettings =>
  ({ ...DEFAULT_EDIT, layers: parseLayers(layers), ...(overlayText ? { overlayText } : {}) });

async function frame(s: EditSettings, background: string | null = black, t = 1): Promise<{ file: string; notes: string[] }> {
  const file = join(tmp(), "frame.png");
  const { notes } = await renderPreviewFrame(s, background, t, file);
  return { file, notes };
}

/** A w x h block of a still as rgb24 bytes. */
const region = (file: string, x: number, y: number, w: number, h: number) =>
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", file, "-vf", `crop=${w}:${h}:${x}:${y}`, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);

test("buildLayerAss escapes and breaks lines", () => {
  const [l] = parseLayers([{ type: "text", text: "a{b}\\c\nd", font: "Anton", anchor: "bottom", safe: false, fadeSec: 0.5 }]);
  const ass = buildLayerAss([l as any], 4);
  assert.ok(ass.includes("a｛b｝＼c\\Nd"), ass);
  assert.match(ass, /^Style: L0,Anton,/m);
  assert.ok(ass.includes("\\an2\\pos(540,"), ass);
  assert.ok(ass.includes("\\fad(500,500)"), ass);
  assert.match(ass, /^Dialogue: 0,0:00:00\.00,0:00:04\.00,L0,/m);
});

test("buildLayerAss draws a box from the box colour", () => {
  const [l] = parseLayers([{ type: "text", text: "hi", box: "#11223380", opacity: 1 }]);
  const style = buildLayerAss([l as any], 4).split("\n").find((x) => x.startsWith("Style: L0"))!;
  const f = style.split(",");
  assert.equal(f[3], "&H00FFFFFF"); // primary: white, opaque
  assert.equal(f[5], "&H7F332211"); // outline: the box colour, about half see-through
  assert.equal(f[15], "3"); // BorderStyle 3: an opaque box
});

test("buildLayerAss names Montserrat the way libass knows it", () => {
  // The shipped file's legacy family is "Montserrat ExtraBold"; libass ignores the typographic "Montserrat".
  const [l] = parseLayers([{ type: "text", text: "hi" }]);
  assert.match(buildLayerAss([l as any], 4), /^Style: L0,Montserrat ExtraBold,/m);
  const [a] = parseLayers([{ type: "text", text: "hi", font: "Anton" }]);
  assert.match(buildLayerAss([a as any], 4), /^Style: L0,Anton,/m);
});

test("layersGraph keeps pictures RGBA and fades them by alpha", async () => {
  const sha = await asset("g.png", "color=red:s=20x20");
  const { steps } = await resolveLayers(withLayers([
    { type: "text", text: "t" },
    { type: "image", asset: sha, start: 1, end: 3, fadeSec: 0.5, opacity: 0.8, anchor: "top-left", safe: false, x: 10, y: 20 },
  ]), 4);
  const parts: string[] = [];
  const out = layersGraph(parts, "[v]", steps, { firstInput: 2, videoSec: 4, assFiles: ["C:\\x\\a.ass"] });
  assert.equal(out, "[ov1]");
  assert.match(parts[0], /^\[v\]ass=filename='C\\:\/x\/a\.ass':fontsdir='.*'\[ov0\]$/);
  assert.equal(parts[1], "[2:v]format=rgba,scale=20:20,colorchannelmixer=aa=0.8,fade=t=in:st=1:d=0.5:alpha=1,fade=t=out:st=2.5:d=0.5:alpha=1[im1]");
  assert.equal(parts[2], "[ov0][im1]overlay=x=10:y=20:enable='between(t,1,3)':format=auto:eof_action=pass[ov1]");
  assert.deepEqual(layerInputArgs(steps, 4), ["-loop", "1", "-framerate", "30", "-t", "4", "-i", (steps[1] as any).path]);
});

test("align sets the column of the \\an code, the anchor its row", () => {
  const ass = (anchor: string, align: string) => buildLayerAss(parseLayers([{ type: "text", text: "hi", anchor, align }]) as any, 4);
  assert.ok(ass("bottom", "left").includes("{\\an1\\pos(540,"));
  assert.ok(ass("top", "left").includes("{\\an7\\pos(540,"));
  assert.ok(ass("center", "right").includes("{\\an6\\pos(540,960)"));
  assert.ok(ass("top-right", "center").includes("{\\an8\\pos("));
});

test("a fade longer than the layer is shortened to fit", async () => {
  const sha = await asset("f.png", "color=red:s=20x20");
  const s = withLayers([
    { type: "text", text: "quick", start: 0, end: 1, fadeSec: 2 },
    { type: "image", asset: sha, start: 0, end: 1, fadeSec: 2 },
  ]);
  const { steps } = await resolveLayers(s, 4);
  assert.ok(steps[0].kind === "ass" && steps[0].ass.includes("\\fad(500,500)"));
  const parts: string[] = [];
  layersGraph(parts, "[v]", steps, { firstInput: 1, videoSec: 4, assFiles: ["a.ass"] });
  assert.ok(parts[1].includes("fade=t=in:st=0:d=0.5:alpha=1,fade=t=out:st=0.5:d=0.5:alpha=1"), parts[1]);
  // ffmpeg used to reject the negative out-fade start, failing the render.
  const { file } = await frame(s, black, 0.5);
  assert.ok(pixelAt(file, 0, 540, 960).length === 3);
});

test("a very tall image is capped at twice the frame height", async () => {
  const sha = await asset("sliver.png", "color=red:s=8x4096");
  const { steps } = await resolveLayers(withLayers([{ type: "image", asset: sha, width: 1080 }]), 4);
  assert.ok(steps[0].kind === "image");
  assert.equal(steps[0].h, 3840);
  assert.equal(steps[0].w, 6); // 1080 * 3840 / 552960 = 7.5, down to even
});

test("a preview past the end of the video shows its last frame", async () => {
  const red = await asset("late.png", "color=red:s=100x100");
  const { file } = await frame(withLayers([{ type: "image", asset: red, fit: "frame" }]), black, 10);
  const [r] = pixelAt(file, 0, 5, 5);
  assert.ok(r > 200);
});

test("resolveLayers skips late layers and missing placeholders", async () => {
  const s = withLayers([{ type: "text", text: "late", start: 5 }, { type: "text", text: "{cta}" }]);
  const { steps, notes } = await resolveLayers(s, 4);
  assert.equal(steps.length, 0);
  assert.ok(notes.includes("overlay text cta was not given, so its layer was left out"), notes.join("|"));
});

test("resolveLayers leaves out filled text that is too long or holds an emoji", async () => {
  const s = withLayers([{ type: "text", text: "{a}!" }, { type: "text", text: "{b}" }, { type: "text", text: "ok {c}" }],
    { a: "x".repeat(200), b: "hot 🔥", c: "fine" });
  const { steps, notes } = await resolveLayers(s, 4);
  assert.deepEqual(notes, ["overlay text for layer 1 is too long", "overlay text for layer 2 contains an emoji"]);
  assert.equal(steps.length, 1);
  assert.ok(steps[0].kind === "ass" && steps[0].ass.includes("ok fine"));
});

test("resolveLayers groups text runs and clamps the end", async () => {
  const sha = await asset("dot.png", "color=red:s=10x10");
  const s = withLayers([
    { type: "text", text: "one" }, { type: "text", text: "two" },
    { type: "image", asset: sha, end: 9 }, { type: "text", text: "three" },
  ]);
  const { steps } = await resolveLayers(s, 4);
  assert.deepEqual(steps.map((x) => x.kind), ["ass", "image", "ass"]);
  assert.ok(steps[1].kind === "image" && steps[1].layer.end === 4);
});

test("resolveLayers rounds odd images to even", async () => {
  const sha = await asset("odd.png", "color=red@0.5:s=333x777,format=rgba");
  const { steps } = await resolveLayers(withLayers([{ type: "image", asset: sha, width: 333 }]), 4);
  assert.equal(steps.length, 1);
  const st = steps[0];
  assert.ok(st.kind === "image");
  assert.equal(st.w, 332);
  assert.equal(st.h % 2, 0);
  assert.ok(Math.abs(st.h - 777) <= 3);
});

test("resolveLayers notes a missing image and an emoji it can't download", async () => {
  const fetcher: Fetcher = async () => ({ ok: false, arrayBuffer: async () => new ArrayBuffer(0) });
  const s = withLayers([{ type: "image", asset: "ab".repeat(32) }, { type: "emoji", emoji: "🦖" }]);
  const { steps, notes } = await resolveLayers(s, 4, { fetcher });
  assert.equal(steps.length, 0);
  assert.deepEqual(notes, ["overlay image abababab is missing", "emoji 🦖 couldn't be downloaded"]);
});

test("a half-transparent PNG blends instead of boxing", async () => {
  const half = await asset("half.png", "color=white@0.5:s=400x400,format=rgba");
  let { file } = await frame(withLayers([{ type: "image", asset: half, safe: false }]));
  const p = pixelAt(file, 0, 540, 960);
  for (const c of p) assert.ok(c >= 110 && c <= 145, `expected grey, got ${p}`);
  assert.ok(pixelAt(file, 0, 100, 100).every((c) => c < 10), "outside the image stays black");

  // Opaque white whose left half is fully see-through.
  const leftClear = await asset("left.png", "color=white:s=400x400,format=rgba,geq=r='255':g='255':b='255':a='if(lt(X,W/2),0,255)'");
  ({ file } = await frame(withLayers([{ type: "image", asset: leftClear, safe: false }])));
  const clear = pixelAt(file, 0, 400, 960);
  assert.ok(clear.every((c) => c < 10), `clear half should show black, got ${clear}`);
  const solid = pixelAt(file, 0, 680, 960);
  assert.ok(solid.every((c) => c > 240), `solid half should be white, got ${solid}`);
});

test("fit frame covers the frame", async () => {
  const red = await asset("red.png", "color=red:s=100x100");
  const { file } = await frame(withLayers([{ type: "image", asset: red, fit: "frame" }]));
  const [r, g, b] = pixelAt(file, 0, 5, 5);
  assert.ok(r > 200 && g < 60 && b < 60, `expected red, got ${[r, g, b]}`);
});

test("text renders in a shipped font", async () => {
  const text = (font: string) => withLayers([{ type: "text", text: "HELLO", size: 200, color: "#FFFFFF", font }]);
  const { file } = await frame(text("Montserrat"));
  const strip = region(file, 440, 940, 200, 40);
  assert.ok(strip.some((v, i) => i % 3 === 0 && v > 200), "some white text near the centre");
  // libass falls back to a system font for a name it can't find: the shipped Montserrat must look different.
  const { file: other } = await frame(text("No Such Font Anywhere"));
  assert.notDeepEqual(region(file, 40, 800, 1000, 320), region(other, 40, 800, 1000, 320));
});

test("emoji uses the fetched png", async () => {
  const red = png("emoji.png", "color=red:s=72x72");
  const fetcher: Fetcher = async () => ({ ok: true, arrayBuffer: async () => red.buffer.slice(red.byteOffset, red.byteOffset + red.byteLength) as ArrayBuffer });
  const s = withLayers([{ type: "emoji", emoji: "🦄", size: 160 }]);
  const { steps } = await resolveLayers(s, 2, { fetcher }); // fills the cache, so the render below finds it
  assert.equal(steps.length, 1);
  const { file } = await frame(s);
  const [r, g, b] = pixelAt(file, 0, 540, 960);
  assert.ok(r > 200 && g < 60 && b < 60, `expected red, got ${[r, g, b]}`);
});

test("the checkerboard background is grey", async () => {
  const { file } = await frame(withLayers([{ type: "text", text: "x", anchor: "top" }]), null, 0);
  const a = pixelAt(file, 0, 10, 10);
  const b = pixelAt(file, 0, 70, 10);
  assert.ok(Math.abs(a[0] - a[1]) < 6 && Math.abs(a[0] - a[2]) < 6 && a[0] > 40, `grey, got ${a}`);
  assert.notDeepEqual(a, b, "two squares differ");
});

test("buildLayerAss turns a lone carriage return into a line break too", () => {
  const [l] = parseLayers([{ type: "text", text: "a\rb\r\nc\nd", font: "Anton", safe: false }]);
  const ass = buildLayerAss([l as any], 4);
  assert.ok(ass.includes("a\\Nb\\Nc\\Nd"), ass);
  assert.ok(!ass.includes("\r"), "no raw CR may reach the ASS file");
});

test("resolveLayers leaves out an animated image that is already stored, with a note", async () => {
  const sha = await asset("anim-base.png", "color=red:s=64x64");
  const apng = readFileSync(makeVideo(dir, "stored.png", ["-f", "lavfi", "-i", "testsrc=s=64x64:d=0.5", "-plays", "0", "-f", "apng"]));
  // Put the animation where the stored still was, as a file placed outside the upload check would be.
  writeFileSync(assetPath(sha)!, apng);
  const { steps, notes } = await resolveLayers(withLayers([{ type: "image", asset: sha }]), 4);
  assert.equal(steps.length, 0);
  assert.match(notes[0], /is animated/);
});
