import "./isolated-home.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import test from "node:test";
import { audioMixGraph } from "../src/edit/extras.ts";
import { probe } from "../src/media.ts";
import { photoSlideshow, slideshowSeconds } from "../src/sounds.ts";
import { makeVideo, tmp } from "./helpers.ts";

test("slideshowSeconds: photos alone set the length", () => {
  assert.deepEqual(slideshowSeconds(2), [3, 3]);
  assert.deepEqual(slideshowSeconds(1), [5]);
});

test("slideshowSeconds: a short sound longer than the photos stretches them to its whole length", () => {
  const s = slideshowSeconds(2, 7.919);
  assert.equal(s.length, 2);
  assert.ok(Math.abs(s[0] - s[1]) < 1e-9);
  const total = s.reduce((a, b) => a + b, 0);
  assert.ok(total >= 7.919 && total < 7.919 + 1 / 30 + 1e-9, `total ${total}`);
});

test("slideshowSeconds: a long track doesn't stretch the photos (it's cut and faded instead)", () => {
  assert.deepEqual(slideshowSeconds(2, 108.6), [3, 3]);
  assert.deepEqual(slideshowSeconds(2, 2), [3, 3]);
});

test("audioMixGraph fades the music out unless told not to", () => {
  assert.match(audioMixGraph({ speechIn: null, musicIn: "[1:a]", sec: 5 }), /afade=t=out/);
  assert.doesNotMatch(audioMixGraph({ speechIn: null, musicIn: "[1:a]", sec: 5, fadeOut: false }), /afade/);
});

/** The audio's loudness (RMS dB) over `sec` seconds of a file from `fromSec`. */
function rms(path: string, fromSec: number, sec: number): number {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-nostats", "-ss", fromSec.toFixed(3), "-t", sec.toFixed(3), "-i", path, "-vn", "-af", "astats=measure_overall=RMS_level:measure_perchannel=none", "-f", "null", "-"], { encoding: "utf8" });
  const m = /RMS level dB:\s*(-?[\d.]+|-inf)/.exec(r.stderr);
  assert.ok(m, r.stderr);
  return m[1] === "-inf" ? -Infinity : Number(m[1]);
}

test("photoSlideshow plays a short sound to its end, unfaded", async () => {
  const dir = tmp();
  const photo = (c: string) => makeVideo(dir, `${c}.png`, ["-f", "lavfi", "-i", `color=${c}:s=540x960`, "-frames:v", "1"]);
  const images = [await photo("red"), await photo("blue")];
  const sound = await makeVideo(dir, "pop.mp3", ["-f", "lavfi", "-i", "sine=frequency=330", "-t", "7.9"]);
  const out = await photoSlideshow(images, sound, join(dir, "show.mp4"));
  const p = await probe(out);
  assert.ok(p.durationSec >= 7.85, `slideshow is ${p.durationSec}s, shorter than its 7.9s sound`);
  // The sound's last half second is as loud as its start: nothing faded it out.
  const start = rms(out, 1, 0.5), end = rms(out, 7.3, 0.5);
  assert.ok(end > start - 1, `the sound's ending was faded or cut (${end.toFixed(1)} dB at the end vs ${start.toFixed(1)} dB)`);
});

test("slideshowSeconds: a set length wins over the photos and the sound", () => {
  assert.deepEqual(slideshowSeconds(2, 30, 7), [3.5, 3.5]);
  assert.deepEqual(slideshowSeconds(2, 2, 7), [3.5, 3.5]);
  assert.deepEqual(slideshowSeconds(1, 7.9, 7), [7]);
});

test("photoSlideshow with a set length is that long, whatever the sound", async () => {
  const dir = tmp();
  const photo = (c: string) => makeVideo(dir, `${c}.png`, ["-f", "lavfi", "-i", `color=${c}:s=540x960`, "-frames:v", "1"]);
  const images = [await photo("red"), await photo("blue")];
  for (const len of [3, 20]) {
    const sound = await makeVideo(dir, `s${len}.mp3`, ["-f", "lavfi", "-i", "sine=frequency=330", "-t", String(len)]);
    const out = await photoSlideshow(images, sound, join(dir, `show${len}.mp4`), undefined, 7);
    const p = await probe(out);
    assert.ok(Math.abs(p.durationSec - 7) < 0.15, `with a ${len}s sound the video is ${p.durationSec}s, not 7`);
  }
});
