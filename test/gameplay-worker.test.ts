import "./isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { isManifestSource } from "../src/edit/create.ts";
import { resolveFootage } from "../src/edit/gameplay/directives.ts";
import { indexFootage } from "../src/edit/gameplay/footage-index.ts";
import { readGameplayManifest, writeGameplayManifest, type GameplayManifest } from "../src/edit/gameplay/manifest.ts";
import type { RunCli } from "../src/edit/gameplay/voicestudio.ts";
import { PURE_GAMEPLAY_ID } from "../src/edit/settings.ts";
import { styleById } from "../src/edit/styles.ts";
import { EditWorker } from "../src/edit/worker.ts";
import { probe } from "../src/media.ts";
import { hashFile } from "../src/review/media.ts";
import { newStore, tmp, verticalSilent } from "./helpers.ts";

const FIX = join(import.meta.dirname, "fixtures", "voicestudio");
const fixtureRun = (models = "models.json"): RunCli => async (args) =>
  readFileSync(join(FIX, ({ status: "status.json", engines: "engines.json", models } as Record<string, string>)[args[0]]), "utf8");

/** A stand-in for KittenTTS: a sine tone as long as the text takes to read at 15 characters a second. */
function fakeSpeak() {
  const said: string[] = [];
  const speeds: (number | undefined)[] = [];
  const speak = async (_url: string, text: string, _voice: string, out: string, o: { speed?: number } = {}) => {
    said.push(text);
    speeds.push(o.speed);
    const sec = Math.max(0.6, text.length / 15);
    execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `sine=frequency=500:sample_rate=24000`, "-t", sec.toFixed(2), "-ac", "1", out]);
    return { path: out, durationSec: sec };
  };
  return { speak, said, speeds };
}

async function setup() {
  const store = newStore();
  const dir = tmp();
  const clipPath = verticalSilent(dir, 9);
  const files = await resolveFootage([clipPath]);
  assert.ok(Array.isArray(files));
  const index = await indexFootage(files[0], {
    sceneCuts: async () => [3, 6],
    ask: async <T>() => ({ moments: [0, 1, 2].map((index) => ({ index, what: "a jump", tags: ["jump"], intensity: 3, usable: true, focusX: 0.5, wide: false })) }) as T,
  });
  const ids = index.moments.map((m) => m.id);
  const manifest: GameplayManifest = {
    kind: "pure-gameplay", footage: files, voice: "expr-voice-2-f",
    script: { lines: [{ text: "Watch this jump.", moment: ids[0] }, { text: "Download it free today.", moment: ids[1], emphasis: "Free" }], caption: "c", title: "t" },
  };
  const source = writeGameplayManifest(manifest);
  const edit = store.createEdit(source.path, source.sha256, styleById(store, PURE_GAMEPLAY_ID)!.settings);
  return { store, edit, clipPath, manifest, source };
}

const words = [{ text: "Watch", start: 0.1, end: 0.4 }, { text: "this", start: 0.45, end: 0.7 }, { text: "jump", start: 0.75, end: 1 }];
const worker = (store: ReturnType<typeof newStore>, gameplay: object) =>
  new EditWorker(store, { dir: tmp(), findLyrics: async () => [], transcribe: async () => ({ words, language: null }), gameplay });

test("the manifest reads back as written, and counts as a manifest source (not a video to probe)", async () => {
  const { manifest, source } = await setup();
  assert.deepEqual(readGameplayManifest(source.path), manifest);
  assert.equal(isManifestSource(source.path), true);
});

test("a Pure Gameplay edit speaks each line, times it, cuts the footage and is ready", async () => {
  const { store, edit } = await setup();
  const voice = fakeSpeak();
  await worker(store, { run: fixtureRun(), speak: voice.speak }).tick();
  const done = store.edit(edit.id)!;
  assert.equal(done.state, "ready", done.error ?? "");
  assert.deepEqual(voice.said, ["Watch this jump.", "Download it free today."]);
  assert.deepEqual(voice.speeds, [1.5, 1.5], "every line at 150% pace");
  const p = await probe(done.outputPath!);
  assert.equal(p.width, 1080);
  assert.equal(p.height, 1920);
  const expected = 16 / 15 + 0.15 + 23 / 15;
  assert.ok(Math.abs(p.durationSec - expected) < 0.2, `about ${expected.toFixed(2)} s, got ${p.durationSec}`);
});

test("footage changed after the video was planned fails the edit", async () => {
  const { store, edit, clipPath } = await setup();
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=720x1280:rate=24", "-t", "9", "-c:v", "libx264", "-pix_fmt", "yuv420p", clipPath]);
  await worker(store, { run: fixtureRun(), speak: fakeSpeak().speak }).tick();
  const failed = store.edit(edit.id)!;
  assert.equal(failed.state, "failed");
  assert.equal(failed.error, `footage ${clipPath} changed since the video was planned`);
});

test("KittenTTS not ready fails the edit before anything is spoken", async () => {
  const { store, edit } = await setup();
  const voice = fakeSpeak();
  await worker(store, { run: fixtureRun("models-kitten-missing.json"), speak: voice.speak }).tick();
  const failed = store.edit(edit.id)!;
  assert.equal(failed.state, "failed");
  assert.match(failed.error ?? "", /KittenTTS model isn't installed/);
  assert.deepEqual(voice.said, []);
});

test("VoiceStudio not answering fails the edit with its reason", async () => {
  const { store, edit } = await setup();
  const speak = async () => { throw new Error("VoiceStudio isn't answering at http://127.0.0.1:3900: fetch failed"); };
  await worker(store, { run: fixtureRun(), speak }).tick();
  const failed = store.edit(edit.id)!;
  assert.equal(failed.state, "failed");
  assert.match(failed.error ?? "", /VoiceStudio isn't answering/);
});

test("a manifest from before raw cuts and end cards reads as narrated with no card", async () => {
  const { source } = await setup();
  const m = readGameplayManifest(source.path);
  assert.equal(m.cut ?? "narrated", "narrated");
  assert.equal(m.endCard ?? null, null);
});

test("a raw manifest round-trips with no lines; one naming footage it doesn't carry is incomplete", async () => {
  const { manifest } = await setup();
  const raw: GameplayManifest = { ...manifest, cut: "raw", raw: { file: manifest.footage[0].sha256, end: 5 }, script: { lines: [], caption: "c https://x.com", title: "t" } };
  assert.deepEqual(readGameplayManifest(writeGameplayManifest(raw).path), raw);
  const stray = writeGameplayManifest({ ...raw, raw: { file: "f".repeat(64), end: 5 } });
  assert.throws(() => readGameplayManifest(stray.path), /the Pure Gameplay manifest is incomplete/);
  const noEnd = writeGameplayManifest({ ...raw, raw: { file: manifest.footage[0].sha256, end: 0 } });
  assert.throws(() => readGameplayManifest(noEnd.path), /the Pure Gameplay manifest is incomplete/);
});

test("a narrated manifest with no lines is incomplete", async () => {
  const { manifest } = await setup();
  const empty = writeGameplayManifest({ ...manifest, script: { lines: [], caption: "c", title: "t" } });
  assert.throws(() => readGameplayManifest(empty.path), /the Pure Gameplay manifest is incomplete/);
});

test("a different end card image makes a different manifest", async () => {
  const { manifest } = await setup();
  const card = { image: "C:/i.png", title: "N", lines: ["Free"] };
  const a = writeGameplayManifest({ ...manifest, endCard: { ...card, imageSha256: "a".repeat(64) } });
  const b = writeGameplayManifest({ ...manifest, endCard: { ...card, imageSha256: "b".repeat(64) } });
  assert.notEqual(a.sha256, b.sha256);
  assert.deepEqual(readGameplayManifest(a.path).endCard, { ...card, imageSha256: "a".repeat(64) });
});

/** A red PNG for an end card, and its sha256. */
async function cardImage() {
  const path = join(tmp(), "icon.png");
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=64x64", "-frames:v", "1", path]);
  return { image: path, title: "Game", lines: ["Free on iOS"], imageSha256: await hashFile(path) };
}
const refuse = (what: string) => async () => { throw new Error(`${what} was called`); };
/** Ticks until `id` has run: setup() queues an edit of its own first. */
async function runEdit(w: EditWorker, store: ReturnType<typeof newStore>, id: number) {
  for (let i = 0; i < 3 && ["queued", "editing", "transcribing"].includes(store.edit(id)!.state); i++) await w.tick();
  return store.edit(id)!;
}

test("a raw edit plays one footage file with no voice and no transcript, then its card", async () => {
  const { store, manifest } = await setup();
  const endCard = await cardImage();
  const raw: GameplayManifest = { ...manifest, cut: "raw", raw: { file: manifest.footage[0].sha256, end: 5 }, script: { lines: [], caption: "c", title: "t" }, endCard };
  const source = writeGameplayManifest(raw);
  const edit = store.createEdit(source.path, source.sha256, styleById(store, PURE_GAMEPLAY_ID)!.settings);
  const w = new EditWorker(store, { dir: tmp(), findLyrics: async () => [], transcribe: refuse("transcribe"), gameplay: { run: refuse("VoiceStudio"), speak: refuse("speak") } });
  const done = await runEdit(w, store, edit.id);
  assert.equal(done.state, "ready", done.error ?? "");
  const p = await probe(done.outputPath!);
  assert.ok(Math.abs(p.durationSec - 7.5) < 0.1, `5 s of footage and a 2.5 s card, got ${p.durationSec}`);
  assert.deepEqual(JSON.parse(readFileSync(done.transcriptPath!, "utf8")).words, []);
});

test("a raw edit without a card is just the footage", async () => {
  const { store, manifest } = await setup();
  const source = writeGameplayManifest({ ...manifest, cut: "raw", raw: { file: manifest.footage[0].sha256, end: 4 }, script: { lines: [], caption: "c", title: "t" } });
  const edit = store.createEdit(source.path, source.sha256, styleById(store, PURE_GAMEPLAY_ID)!.settings);
  const done = await runEdit(new EditWorker(store, { dir: tmp(), findLyrics: async () => [], transcribe: refuse("transcribe"), gameplay: { run: refuse("VoiceStudio"), speak: refuse("speak") } }), store, edit.id);
  assert.equal(done.state, "ready", done.error ?? "");
  assert.ok(Math.abs((await probe(done.outputPath!)).durationSec - 4) < 0.1);
});

test("a narrated edit with a card runs the voice's length plus the card", async () => {
  const { store, manifest } = await setup();
  const source = writeGameplayManifest({ ...manifest, endCard: await cardImage() });
  const edit = store.createEdit(source.path, source.sha256, styleById(store, PURE_GAMEPLAY_ID)!.settings);
  const done = await runEdit(worker(store, { run: fixtureRun(), speak: fakeSpeak().speak }), store, edit.id);
  assert.equal(done.state, "ready", done.error ?? "");
  const expected = 16 / 15 + 0.15 + 23 / 15 + 2.5;
  assert.ok(Math.abs((await probe(done.outputPath!)).durationSec - expected) < 0.2, `about ${expected.toFixed(2)} s`);
});

test("an end card image replaced after planning fails the edit", async () => {
  const { store, manifest } = await setup();
  const endCard = await cardImage();
  const source = writeGameplayManifest({ ...manifest, endCard });
  const edit = store.createEdit(source.path, source.sha256, styleById(store, PURE_GAMEPLAY_ID)!.settings);
  const other = join(tmp(), "other.png");
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=blue:s=64x64", "-frames:v", "1", other]);
  copyFileSync(other, endCard.image);
  const failed = await runEdit(worker(store, { run: fixtureRun(), speak: fakeSpeak().speak }), store, edit.id);
  assert.equal(failed.state, "failed");
  assert.equal(failed.error, `end card image ${endCard.image} changed since the video was planned`);
});
