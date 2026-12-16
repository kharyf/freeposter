import "./isolated-home.ts";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { resolveFootage, type FootageFile } from "../src/edit/gameplay/directives.ts";
import { buildGameplayGraph, cardsAss, END_CARD_SEC, endCardAss, renderGameplay, shotInputs } from "../src/edit/gameplay/render.ts";
import type { Shot } from "../src/edit/gameplay/shots.ts";
import { probe } from "../src/media.ts";
import { buildAss } from "../src/edit/captions.ts";
import { execFileSync, spawnSync } from "node:child_process";
import { makeVideo, tmp, verticalSilent } from "./helpers.ts";

/** The colour at (x, y) of the frame at t, read from a 2x2 block (yuv420p can't be cropped to one pixel). */
function pixelAt(video: string, t: number, x: number, y: number): [number, number, number] {
  const out = execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-ss", String(t), "-i", video, "-frames:v", "1", "-vf", `crop=2:2:${x}:${y}`, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
  return [out[0], out[1], out[2]];
}

async function file(path: string): Promise<FootageFile> {
  const f = await resolveFootage([path]);
  assert.ok(Array.isArray(f));
  return f[0];
}
const shot = (f: FootageFile, outStart: number, outEnd: number, o: Partial<Shot> = {}): Shot =>
  ({ file: f.sha256, srcStart: 0.5, srcEnd: 0.5 + outEnd - outStart, outStart, outEnd, focusX: 0.5, wide: false, ...o });

test("cardsAss puts each card in the upper third for its time", () => {
  const ass = cardsAss([{ text: "Free to play", start: 1, end: 2.5 }]);
  assert.match(ass, /PlayResX: 1080/);
  assert.match(ass, /Dialogue: 1,0:00:01\.00,0:00:02\.50,Card,.*\\pos\(540,422\)/);
  assert.match(ass, /FREE TO PLAY/);
});

test("renderGameplay cuts landscape and portrait footage into a 1080x1920 video the voice's length", async () => {
  const dir = tmp();
  // A landscape clip with a red band down its left edge, and sound; a silent portrait clip.
  const wide = await file(makeVideo(dir, "wide.mp4", [
    "-f", "lavfi", "-i", "color=c=blue:s=1920x1080:r=30,drawbox=x=0:y=0:w=300:h=1080:color=red:t=fill",
    "-f", "lavfi", "-i", "sine=frequency=330:sample_rate=44100", "-t", "3", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
  ]));
  const tall = await file(verticalSilent(dir, 3));
  const voice = makeVideo(dir, "voice.wav", ["-f", "lavfi", "-i", "sine=frequency=880:sample_rate=24000", "-t", "3", "-ac", "1"]);
  const out = join(dir, "out.mp4");
  const r = await renderGameplay({
    shots: [shot(wide, 0, 1.5, { focusX: 0 }), shot(tall, 1.5, 3)],
    files: { [wide.sha256]: wide, [tall.sha256]: tall },
    voicePath: voice, captionsAss: null, cardsAss: null, outPath: out,
  });
  const p = await probe(out);
  assert.equal(p.width, 1080);
  assert.equal(p.height, 1920);
  assert.equal(Math.round(p.fps), 30);
  assert.ok(p.hasAudio);
  assert.ok(Math.abs(p.durationSec - 3) <= 0.1, `about 3 s, got ${p.durationSec}`);
  assert.ok(Math.abs(r.durationSec - 3) <= 0.1);
  const [red, green, blue] = pixelAt(out, 0.5, 100, 960);
  assert.ok(red > 180 && green < 80 && blue < 80, `the left edge is the red band with focusX 0, got ${[red, green, blue]}`);
});

test("a wide moment is letterboxed over a blurred copy of itself", async () => {
  const dir = tmp();
  const wide = await file(makeVideo(dir, "wide.mp4", ["-f", "lavfi", "-i", "color=c=red:s=1920x1080:r=30", "-t", "2", "-c:v", "libx264", "-pix_fmt", "yuv420p"]));
  const voice = makeVideo(dir, "voice.wav", ["-f", "lavfi", "-i", "sine=frequency=880:sample_rate=24000", "-t", "1.5", "-ac", "1"]);
  const out = join(dir, "out.mp4");
  await renderGameplay({ shots: [shot(wide, 0, 1.5, { wide: true, srcStart: 0.2, srcEnd: 1.7 })], files: { [wide.sha256]: wide }, voicePath: voice, captionsAss: null, cardsAss: null, outPath: out });
  const p = await probe(out);
  assert.equal(p.width, 1080);
  assert.equal(p.height, 1920);
});

test("portrait footage is zoomed out: shown whole in a centred window over a blurred copy", async () => {
  const dir = tmp();
  // A tall phone recording (narrower than 9:16) with a red band along its top edge, which filling the frame crops off.
  const tall = await file(makeVideo(dir, "tall.mp4", [
    "-f", "lavfi", "-i", "color=c=blue:s=900x1800:r=30,drawbox=x=0:y=0:w=900:h=100:color=red:t=fill", "-t", "2", "-c:v", "libx264", "-pix_fmt", "yuv420p",
  ]));
  const voice = makeVideo(dir, "voice.wav", ["-f", "lavfi", "-i", "sine=frequency=880:sample_rate=24000", "-t", "1.5", "-ac", "1"]);
  const out = join(dir, "out.mp4");
  await renderGameplay({ shots: [shot(tall, 0, 1.5, { srcStart: 0.2, srcEnd: 1.7 })], files: { [tall.sha256]: tall }, voicePath: voice, captionsAss: null, cardsAss: null, outPath: out });
  // The window is 1700 high, centred: its top is at y=110, and the band fills its first ~94 rows.
  const [r1, g1, b1] = pixelAt(out, 0.5, 540, 150);
  assert.ok(r1 > 180 && g1 < 80 && b1 < 80, `the footage's top band shows, got ${[r1, g1, b1]}`);
  const [r2, , b2] = pixelAt(out, 0.5, 540, 30);
  assert.ok(b2 > r2, `above the window is the blurred copy, not the band, got ${[r2, b2]}`);
});

test("captions and cards burn in", async () => {
  const dir = tmp();
  const tall = await file(verticalSilent(dir, 3));
  const voice = makeVideo(dir, "voice.wav", ["-f", "lavfi", "-i", "sine=frequency=880:sample_rate=24000", "-t", "2", "-ac", "1"]);
  const cards = join(dir, "cards.ass");
  writeFileSync(cards, cardsAss([{ text: "Free to play", start: 0, end: 2 }]));
  const captions = join(dir, "captions.ass");
  writeFileSync(captions, buildAss([{ text: "Tap", start: 0, end: 0.5 }, { text: "to", start: 0.5, end: 0.8 }, { text: "play", start: 0.8, end: 1.5 }]));
  const plain = join(dir, "plain.mp4"), drawn = join(dir, "drawn.mp4");
  const base = { shots: [shot(tall, 0, 2)], files: { [tall.sha256]: tall }, voicePath: voice };
  await renderGameplay({ ...base, captionsAss: null, cardsAss: null, outPath: plain });
  await renderGameplay({ ...base, captionsAss: captions, cardsAss: cards, outPath: drawn });
  const differs = (y: number) => pixelAt(plain, 1, 540, y).some((c, i) => Math.abs(c - pixelAt(drawn, 1, 540, y)[i]) > 40);
  assert.ok([400, 410, 422, 434, 444].some(differs), "the card is drawn in the upper third");
});

test("each shot is read from its own seeked input, so out-of-order shots don't hold decoded frames", () => {
  const f: FootageFile = { path: "C:/g/run.mp4", sha256: "s1", durationSec: 120, width: 1080, height: 1920, hasAudio: true };
  const args = shotInputs([shot(f, 0, 2, { srcStart: 90, srcEnd: 92 }), shot(f, 2, 4, { srcStart: 10, srcEnd: 12 })], { s1: f });
  assert.deepEqual(args, ["-ss", "90", "-t", "2", "-i", "C:/g/run.mp4", "-ss", "10", "-t", "2", "-i", "C:/g/run.mp4"]);
});

test("out-of-order shots show the right part of the footage", async () => {
  const dir = tmp();
  // 0-2 s red, 2-4 s blue
  const a = makeVideo(dir, "red.mp4", ["-f", "lavfi", "-i", "color=c=red:s=720x1280:r=30", "-t", "2", "-c:v", "libx264", "-pix_fmt", "yuv420p"]);
  const b = makeVideo(dir, "blue.mp4", ["-f", "lavfi", "-i", "color=c=blue:s=720x1280:r=30", "-t", "2", "-c:v", "libx264", "-pix_fmt", "yuv420p"]);
  const f = await file(makeVideo(dir, "both.mp4", ["-i", a, "-i", b, "-filter_complex", "[0:v][1:v]concat=n=2:v=1[v]", "-map", "[v]", "-c:v", "libx264", "-pix_fmt", "yuv420p"]));
  const voice = makeVideo(dir, "voice.wav", ["-f", "lavfi", "-i", "sine=frequency=880:sample_rate=24000", "-t", "3", "-ac", "1"]);
  const out = join(dir, "out.mp4");
  await renderGameplay({ shots: [shot(f, 0, 1.5, { srcStart: 2.2, srcEnd: 3.7 }), shot(f, 1.5, 3, { srcStart: 0.2, srcEnd: 1.7 })], files: { [f.sha256]: f }, voicePath: voice, captionsAss: null, cardsAss: null, outPath: out });
  const [r1, , b1] = pixelAt(out, 0.7, 540, 960);
  const [r2, , b2] = pixelAt(out, 2.2, 540, 960);
  assert.ok(b1 > 180 && r1 < 80, `blue first, got ${[r1, b1]}`);
  assert.ok(r2 > 180 && b2 < 80, `red second, got ${[r2, b2]}`);
});

test("a narrated render with no end card builds the same graph as before end cards", () => {
  const a: FootageFile = { path: "C:/g/wide.mp4", sha256: "a1", durationSec: 60, width: 1920, height: 1080, hasAudio: true };
  const b: FootageFile = { path: "C:/g/tall.mp4", sha256: "b2", durationSec: 60, width: 1080, height: 1920, hasAudio: false };
  const g = buildGameplayGraph({
    shots: [{ file: "a1", srcStart: 4, srcEnd: 6, outStart: 0, outEnd: 2, focusX: 0.3, wide: false }, { file: "b2", srcStart: 1, srcEnd: 2.5, outStart: 2, outEnd: 3.5, focusX: 0.5, wide: false }],
    files: { a1: a, b2: b }, voicePath: "C:/v/voice.wav", captionsAss: "C:/c/captions.ass", cardsAss: null,
  });
  assert.deepEqual(g, JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "gameplay-graph-narrated.json"), "utf8")));
});

test("endCardAss shows the name and each line for the card's time, above the platform buttons, escaped", () => {
  assert.equal(END_CARD_SEC, 2.5);
  const ass = endCardAss({ title: "A{b}", lines: ["Free on iOS", "x.com"] }, 10, 12.5);
  const dialogues = ass.split("\n").filter((l) => l.startsWith("Dialogue:"));
  assert.equal(dialogues.length, 3);
  for (const d of dialogues) assert.match(d, /0:00:10\.00,0:00:12\.50/);
  assert.match(ass, /A｛b｝/);
  assert.match(ass, /Free on iOS/);
  const ys = [...ass.matchAll(/\\pos\(\d+,(\d+)\)/g)].map((m) => Number(m[1]));
  assert.equal(ys.length, 3);
  for (const y of ys) assert.ok(y < 1536, `y ${y} is above the bottom fifth`);
});

test("an end card holds the last frame, blurred, with the image and text, after the shots", async () => {
  const dir = tmp();
  const tall = await file(verticalSilent(dir, 5));
  const voice = makeVideo(dir, "voice.wav", ["-f", "lavfi", "-i", "sine=frequency=880:sample_rate=24000", "-t", "4", "-ac", "1"]);
  const icon = makeVideo(dir, "icon.png", ["-f", "lavfi", "-i", "color=c=red:s=64x64", "-frames:v", "1"]);
  const ass = join(dir, "end.ass");
  writeFileSync(ass, endCardAss({ title: "Game", lines: ["Free on iOS"] }, 4, 4 + END_CARD_SEC));
  const out = join(dir, "out.mp4");
  const r = await renderGameplay({
    shots: [shot(tall, 0, 4)], files: { [tall.sha256]: tall }, voicePath: voice, captionsAss: null, cardsAss: null,
    endCard: { imagePath: icon, assPath: ass, sec: END_CARD_SEC }, outPath: out,
  });
  const p = await probe(out);
  assert.ok(Math.abs(p.durationSec - 6.5) <= 0.05, `6.5 s, got ${p.durationSec}`);
  assert.ok(Math.abs(r.durationSec - 6.5) <= 0.05);
  const [r1, g1, b1] = pixelAt(out, 5.5, 540, 634);
  assert.ok(r1 > 180 && g1 < 80 && b1 < 80, `the image is on the card, got ${[r1, g1, b1]}`);
  const [r2, g2, b2] = pixelAt(out, 2, 540, 634);
  assert.ok(!(r2 > 180 && g2 < 80 && b2 < 80), `no image before the card, got ${[r2, g2, b2]}`);
});

test("with no voice the game sound plays at full level, and fill shows portrait footage edge to edge", async () => {
  const dir = tmp();
  const game = await file(makeVideo(dir, "game.mp4", [
    "-f", "lavfi", "-i", "color=c=blue:s=1080x1920:r=30,drawbox=x=0:y=0:w=200:h=200:color=red:t=fill",
    "-f", "lavfi", "-i", "sine=frequency=1000:sample_rate=48000", "-t", "3", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
  ]));
  const out = join(dir, "out.mp4");
  await renderGameplay({ shots: [shot(game, 0, 2)], files: { [game.sha256]: game }, voicePath: null, fill: true, captionsAss: null, cardsAss: null, outPath: out });
  const [r, g, b] = pixelAt(out, 1, 20, 20);
  assert.ok(r > 180 && g < 80 && b < 80, `the footage's top-left corner fills the frame's, got ${[r, g, b]}`);
  const detect = spawnSync("ffmpeg", ["-hide_banner", "-nostats", "-i", out, "-af", "volumedetect", "-f", "null", "-"], { encoding: "utf8" });
  const mean = Number(/mean_volume: (-?[\d.]+) dB/.exec(detect.stderr)?.[1]);
  assert.ok(mean > -30, `the game's own sound is loud, got mean ${mean} dB`);
});
