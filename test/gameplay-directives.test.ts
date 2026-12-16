import "./isolated-home.ts";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { endCardFor, parseDirectives, pointersFor, resolveFootage } from "../src/edit/gameplay/directives.ts";
import { hashFile } from "../src/review/media.ts";
import { tmp, verticalSilent } from "./helpers.ts";

test("parseDirectives reads footage and voice lines and the quoted lines, and leaves the rest", () => {
  const d = parseDirectives(`Show the boss fight.
footage: C:\\Games\\Bumplz\\run1.mp4
  footage: "D:/clips"
voice: expr-voice-3-m
Say "Chain three bounces." then “Download it free today.”`);
  assert.deepEqual(d.footage, ["C:\\Games\\Bumplz\\run1.mp4", "D:/clips"]);
  assert.equal(d.voice, "expr-voice-3-m");
  assert.deepEqual(d.quoted, ["Chain three bounces.", "Download it free today."]);
  assert.equal(d.rest, `Show the boss fight.\nSay "Chain three bounces." then “Download it free today.”`);
});

test("parseDirectives with none gives empty lists and a null voice", () => {
  assert.deepEqual(parseDirectives("Just make it fun."), { footage: [], voice: null, cut: null, endCard: null, quoted: [], rest: "Just make it fun." });
});

test("the last voice line wins", () => {
  assert.equal(parseDirectives("voice: expr-voice-2-m\nvoice: expr-voice-4-f").voice, "expr-voice-4-f");
});

test("pointersFor prefers the row's, else the Autorun instructions'", () => {
  assert.deepEqual(pointersFor("footage: C:/a.mp4", "footage: C:/b.mp4"), ["C:/a.mp4"]);
  assert.deepEqual(pointersFor("no pointers here", "footage: C:/b.mp4"), ["C:/b.mp4"]);
  assert.deepEqual(pointersFor("", ""), []);
});

test("a folder means the videos in it and in every folder below it, not other files", async () => {
  const dir = tmp();
  const clip = verticalSilent(dir, 2);
  const folder = join(dir, "footage");
  mkdirSync(join(folder, "sub", "deeper"), { recursive: true });
  copyFileSync(clip, join(folder, "a.MP4"));
  copyFileSync(clip, join(folder, "sub", "b.mp4"));
  copyFileSync(clip, join(folder, "sub", "deeper", "c.mov"));
  writeFileSync(join(folder, "notes.txt"), "not a video");
  writeFileSync(join(folder, "sub", "notes.txt"), "not a video");
  const files = await resolveFootage([folder]);
  assert.ok(Array.isArray(files));
  assert.deepEqual(files.map((f) => f.path), [join(folder, "a.MP4"), join(folder, "sub", "b.mp4"), join(folder, "sub", "deeper", "c.mov")]);
  assert.equal(files[0].sha256, await hashFile(clip));
  assert.ok(files[0].durationSec > 1.5);
  assert.equal(files[0].width, 720);
  assert.equal(files[0].hasAudio, false);
});

test("resolveFootage says why it has nothing to use", async () => {
  const dir = tmp();
  assert.match(String(await resolveFootage([])), /no footage: add a line "footage: <path>"/);
  assert.equal(await resolveFootage([join(dir, "gone.mp4")]), `footage ${join(dir, "gone.mp4")} doesn't exist`);
  const empty = join(dir, "empty");
  mkdirSync(join(empty, "sub"), { recursive: true });
  writeFileSync(join(empty, "sub", "notes.txt"), "not a video");
  assert.equal(await resolveFootage([empty]), `${empty} holds no video files`);
  const fake = join(dir, "fake.mp4");
  writeFileSync(fake, "not really");
  assert.equal(await resolveFootage([fake]), `${fake} isn't a video ffmpeg can read`);
});

test("a file's hash is kept, so it isn't read again while it's unchanged", async () => {
  const dir = tmp();
  const clip = verticalSilent(dir, 2);
  let hashed = 0;
  const hash = async (p: string) => { hashed++; return hashFile(p); };
  await resolveFootage([clip], { hash });
  await resolveFootage([clip], { hash });
  assert.equal(hashed, 1);
});

test("a cut line is read lower-cased and left out of the rest", () => {
  const d = parseDirectives("footage: a\ncut: RAW\nmake it loud");
  assert.equal(d.cut, "raw");
  assert.equal(d.rest, "make it loud");
});

test("an end card line gives its image, name and lines, and isn't in the rest or spoken", () => {
  const d = parseDirectives("end card: C:/x/icon.png | Bumplz | Free on iOS | bumplz.com\nkeep it short");
  assert.deepEqual(d.endCard, { image: "C:/x/icon.png", title: "Bumplz", lines: ["Free on iOS", "bumplz.com"] });
  assert.equal(d.rest, "keep it short");
  assert.deepEqual(d.quoted, []);
});

test("an end card without a name, or with more than 3 lines, says what's wrong", () => {
  assert.equal(parseDirectives("end card: icon.png").endCard, "end card needs an image and a name: end card: <image> | <name> | <line>…");
  assert.equal(parseDirectives("end card: i.png | N | a | b | c | d").endCard, "end card has 4 lines of text; at most 3");
});

test("endCardFor prefers the row's card, else the Autorun instructions'", () => {
  assert.deepEqual(endCardFor("footage: x", "end card: i.png | N"), { image: "i.png", title: "N", lines: [] });
  assert.deepEqual(endCardFor("end card: r.png | R", "end card: i.png | N"), { image: "r.png", title: "R", lines: [] });
  assert.equal(endCardFor("footage: x", "nothing"), null);
});

test("a footage path with * means the videos it matches, sorted", async () => {
  const dir = tmp();
  const clip = verticalSilent(dir, 1);
  const root = join(dir, "takes").replace(/\\/g, "/");
  mkdirSync(join(root, "t1", "clips"), { recursive: true });
  mkdirSync(join(root, "t2", "clips"), { recursive: true });
  copyFileSync(clip, join(root, "t2", "clips", "r1_grants_battle.mp4"));
  copyFileSync(clip, join(root, "t1", "clips", "r0_grants_battle.mp4"));
  copyFileSync(clip, join(root, "t2", "clips", "r1_debrief.mp4"));
  writeFileSync(join(root, "t2", "clips", "notes.txt"), "not a video");
  const files = await resolveFootage([`${root}/*/clips/r*_grants_battle.mp4`]);
  assert.ok(Array.isArray(files));
  assert.deepEqual(files.map((f) => f.path), [join(root, "t1", "clips", "r0_grants_battle.mp4"), join(root, "t2", "clips", "r1_grants_battle.mp4")]);
  assert.equal(await resolveFootage([`${root}/*/nothing*.mp4`]), `${root}/*/nothing*.mp4 matches no video files`);
});
