import "./isolated-home.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { config } from "../src/config.ts";
import { allowedVoices, leastRecentVoice, pickVoice, setAllowedVoices } from "../src/edit/gameplay/voices.ts";
import type { RunCli } from "../src/edit/gameplay/voicestudio.ts";
import { publishers } from "../src/platforms/index.ts";
import { Runner } from "../src/runner.ts";
import { buildServer } from "../src/server.ts";
import { newStore } from "./helpers.ts";

const PRESETS = ["expr-voice-2-m", "expr-voice-2-f", "expr-voice-3-m", "expr-voice-3-f"];
const OWN = { host: `localhost:${config.port}` };
const FIX = join(import.meta.dirname, "fixtures", "voicestudio");
const run: RunCli = async (args) => {
  const file = { status: "status.json", engines: "engines.json", models: "models.json" }[args[0] as "status"];
  return readFileSync(join(FIX, file), "utf8");
};

test("allowedVoices defaults to KittenTTS's default voice", () => {
  assert.deepEqual(allowedVoices(newStore()), { voices: ["expr-voice-2-f"], defaultVoice: "expr-voice-2-f" });
});

test("setAllowedVoices saves a list whose default is on it", () => {
  const store = newStore();
  assert.equal(setAllowedVoices(store, PRESETS, { voices: ["expr-voice-3-m", "expr-voice-2-f"], defaultVoice: "expr-voice-3-m" }), null);
  assert.deepEqual(allowedVoices(store), { voices: ["expr-voice-3-m", "expr-voice-2-f"], defaultVoice: "expr-voice-3-m" });
});

test("setAllowedVoices refuses an empty list, a voice KittenTTS lacks, and a default not on the list", () => {
  const store = newStore();
  assert.match(setAllowedVoices(store, PRESETS, { voices: [], defaultVoice: "expr-voice-2-f" })!, /at least one/);
  assert.match(setAllowedVoices(store, PRESETS, { voices: ["Tyrell"], defaultVoice: "Tyrell" })!, /Tyrell isn't a KittenTTS voice/);
  assert.match(setAllowedVoices(store, PRESETS, { voices: ["expr-voice-2-f"], defaultVoice: "expr-voice-3-m" })!, /default/);
  assert.deepEqual(allowedVoices(store).voices, ["expr-voice-2-f"]); // nothing saved
});

test("pickVoice gives the default when none is asked for, and an allowed one when asked", () => {
  const store = newStore();
  setAllowedVoices(store, PRESETS, { voices: ["expr-voice-2-f", "expr-voice-3-m"], defaultVoice: "expr-voice-2-f" });
  assert.equal(pickVoice(store, null), "expr-voice-2-f");
  assert.equal(pickVoice(store, "expr-voice-3-m"), "expr-voice-3-m");
});

test("leastRecentVoice puts a never-used voice first, in the allowed list's order", () => {
  assert.equal(leastRecentVoice(["a", "b", "c"], []), "a");
  assert.equal(leastRecentVoice(["a", "b", "c"], ["a"]), "b");
  assert.equal(leastRecentVoice(["a", "b", "c"], ["b", "a"]), "c");
});

test("leastRecentVoice picks the voice whose latest use is oldest once all were used", () => {
  assert.equal(leastRecentVoice(["a", "b", "c"], ["c", "b", "a"]), "a");
  assert.equal(leastRecentVoice(["a", "b", "c"], ["a", "c", "a", "b", "c"]), "b");
  assert.equal(leastRecentVoice(["a"], ["a", "a"]), "a");
});

test("leastRecentVoice ignores voices in the history that are no longer allowed", () => {
  assert.equal(leastRecentVoice(["a", "b"], ["gone", "a"]), "b");
});

test("pickVoice rotates when none is asked for and a history is given; an asked voice still wins", () => {
  const store = newStore();
  setAllowedVoices(store, PRESETS, { voices: ["expr-voice-2-f", "expr-voice-3-m"], defaultVoice: "expr-voice-2-f" });
  assert.equal(pickVoice(store, null, ["expr-voice-2-f"]), "expr-voice-3-m");
  assert.equal(pickVoice(store, "expr-voice-2-f", ["expr-voice-2-f"]), "expr-voice-2-f");
  assert.throws(() => pickVoice(store, "Tyrell", []), /voice Tyrell isn't one/);
});

test("pickVoice refuses a voice that isn't allowed, naming the allowed ones", () => {
  const store = newStore();
  assert.throws(() => pickVoice(store, "Tyrell"), /voice Tyrell isn't one Pure Gameplay may use; allowed: expr-voice-2-f/);
});

const server = (store = newStore(), speak?: (url: string, text: string, voice: string, out: string) => Promise<{ path: string; durationSec: number }>) =>
  buildServer(store, new Runner(store, publishers), publishers, { voiceStudio: { run, ...(speak ? { speak } : {}) } });

test("GET /api/gameplay/voice shows VoiceStudio, KittenTTS's readiness, its presets and the chosen voices", async () => {
  const res = await server().inject({ method: "GET", url: "/api/gameplay/voice", headers: OWN });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.deepEqual(body.status, { url: "http://127.0.0.1:3900" });
  assert.deepEqual(body.ready, { ok: true, license: "apache-2.0" });
  assert.equal(body.presets.length, 8);
  assert.deepEqual(body.voices, ["expr-voice-2-f"]);
  assert.equal(body.defaultVoice, "expr-voice-2-f");
});

test("PUT /api/gameplay/voice saves the voices and refuses another site", async () => {
  const store = newStore();
  const app = server(store);
  const body = { voices: ["expr-voice-5-m"], defaultVoice: "expr-voice-5-m" };
  assert.equal((await app.inject({ method: "PUT", url: "/api/gameplay/voice", headers: { ...OWN, origin: "https://evil.example" }, payload: body })).statusCode, 403);
  const ok = await app.inject({ method: "PUT", url: "/api/gameplay/voice", headers: OWN, payload: body });
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(allowedVoices(store), { voices: ["expr-voice-5-m"], defaultVoice: "expr-voice-5-m" });
  const bad = await app.inject({ method: "PUT", url: "/api/gameplay/voice", headers: OWN, payload: { voices: ["FH"], defaultVoice: "FH" } });
  assert.equal(bad.statusCode, 400);
});

test("POST /api/gameplay/voice/preview speaks the sample line in that voice", async () => {
  let asked: string[] = [];
  const speak = async (url: string, text: string, voice: string, out: string) => {
    asked = [url, text, voice];
    (await import("node:fs")).writeFileSync(out, Buffer.from("RIFFfake"));
    return { path: out, durationSec: 1 };
  };
  const res = await server(newStore(), speak).inject({ method: "POST", url: "/api/gameplay/voice/preview", headers: OWN, payload: { voice: "expr-voice-3-f" } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["content-type"], "audio/wav");
  assert.deepEqual(asked, ["http://127.0.0.1:3900", "Tap to play. Download it free today.", "expr-voice-3-f"]);
});
