import "./isolated-home.ts";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { kittenPresets, kittenReady, licenseProblem, speakLine, vsStatus, type RunCli } from "../src/edit/gameplay/voicestudio.ts";
import { mockFetch, tmp } from "./helpers.ts";

const FIX = join(import.meta.dirname, "fixtures", "voicestudio");
const FILES: Record<string, string> = { "status": "status.json", "engines list": "engines.json", "models list": "models.json" };

/** A CLI runner that answers from recorded fixtures, keyed by the command's first one or two words. */
function fixtureRun(overrides: Record<string, string> = {}): RunCli {
  const files = { ...FILES, ...overrides };
  return async (args) => {
    const key = [args.slice(0, 2).join(" "), args[0]].find((k) => files[k]);
    if (!key) throw new Error(`no fixture for ${args.join(" ")}`);
    return readFileSync(join(FIX, files[key]), "utf8");
  };
}

const lic = (license_category: string, commercial_inference = "unknown", commercial_outputs = "unknown") =>
  ({ license: "the-license", license_category, commercial_inference, commercial_outputs });

test("licenseProblem allows a commercial model whose finer fields are unknown", () => {
  assert.equal(licenseProblem(lic("commercial")), null);
});

test("licenseProblem refuses noncommercial, restricted, noncommercial terms and an unknown category", () => {
  assert.match(licenseProblem({ ...lic("noncommercial", "restricted"), license: "CC-BY-NC" })!, /CC-BY-NC/);
  assert.ok(licenseProblem(lic("commercial", "noncommercial_current_upstream_terms")));
  assert.ok(licenseProblem(lic("commercial", "unknown", "restricted")));
  assert.ok(licenseProblem(lic("unknown")));
});

test("kittenPresets reads KittenTTS's presets from the engine list", async () => {
  const presets = await kittenPresets(fixtureRun());
  assert.equal(presets[0], "expr-voice-2-m");
  assert.ok(presets.includes("expr-voice-2-f"));
  assert.equal(presets.length, 8);
});

test("kittenReady passes the installed Apache-2.0 KittenTTS model", async () => {
  assert.deepEqual(await kittenReady(fixtureRun()), { ok: true, license: "apache-2.0" });
});

test("kittenReady fails when the KittenTTS model isn't installed", async () => {
  const r = await kittenReady(fixtureRun({ "models list": "models-kitten-missing.json" }));
  assert.equal(r.ok, false);
  assert.match((r as { problem: string }).problem, /KittenTTS model isn't installed/);
});

test("vsStatus gives VoiceStudio's url", async () => {
  assert.deepEqual(await vsStatus(fixtureRun()), { url: "http://127.0.0.1:3900" });
});

test("vsStatus names VoiceStudio when it isn't running", async () => {
  const r = await vsStatus(fixtureRun({ status: "status-stopped.json" }));
  assert.match((r as { problem: string }).problem, /VoiceStudio/);
});

test("vsStatus names VoiceStudio when its CLI can't run", async () => {
  const r = await vsStatus(async () => { throw new Error("spawn voicestudio.exe ENOENT"); });
  assert.match((r as { problem: string }).problem, /VoiceStudio.*ENOENT/);
});

test("speakLine posts the text, kittentts and the preset, and saves the WAV", async () => {
  const wav = Buffer.from("RIFF----WAVEfmt fake");
  const f = mockFetch(() => new Response(wav, { status: 200, headers: { "content-type": "audio/wav", "x-audio-duration": "1.4" } }));
  try {
    const out = join(tmp(), "line.wav");
    const r = await speakLine("http://127.0.0.1:3900", "Play free today.", "expr-voice-2-f", out);
    assert.deepEqual(r, { path: out, durationSec: 1.4 });
    assert.ok(existsSync(out));
    assert.deepEqual(readFileSync(out), wav);
    assert.equal(f.calls[0].url, "http://127.0.0.1:3900/generate");
    assert.equal(f.calls[0].method, "POST");
    const form = f.calls[0].body as FormData;
    assert.equal(form.get("text"), "Play free today.");
    assert.equal(form.get("engine"), "kittentts");
    assert.equal(form.get("preset_voice"), "expr-voice-2-f");
  } finally { f.restore(); }
});

test("speakLine names the preset when VoiceStudio refuses it", async () => {
  const f = mockFetch(() => new Response(JSON.stringify({ detail: "unknown preset" }), { status: 422 }));
  try {
    await assert.rejects(speakLine("http://127.0.0.1:3900", "Hi.", "expr-voice-9-x", join(tmp(), "a.wav")), /expr-voice-9-x isn't a KittenTTS voice/);
  } finally { f.restore(); }
});

test("speakLine names VoiceStudio when it doesn't answer", async () => {
  const f = mockFetch(() => { throw new TypeError("fetch failed: ECONNREFUSED"); });
  try {
    await assert.rejects(speakLine("http://127.0.0.1:3900", "Hi.", "expr-voice-2-f", join(tmp(), "a.wav")), /VoiceStudio isn't answering at http:\/\/127\.0\.0\.1:3900/);
  } finally { f.restore(); }
});

/** A VoiceStudio that takes the request and never answers (until the request is aborted). */
const stalled = () => mockFetch((_url, init) => new Promise<Response>((_res, rej) => {
  init.signal?.addEventListener("abort", () => rej(init.signal!.reason), { once: true });
}));

test("speakLine gives up on a VoiceStudio that stops answering, naming it", async () => {
  const f = stalled();
  try {
    await assert.rejects(speakLine("http://127.0.0.1:3900", "Hi.", "expr-voice-2-f", join(tmp(), "a.wav"), { timeoutMs: 50 }), /VoiceStudio didn't answer within/);
  } finally { f.restore(); }
});

test("speakLine stops when FreePoster stops", async () => {
  const f = stalled();
  const stop = new AbortController();
  try {
    const p = speakLine("http://127.0.0.1:3900", "Hi.", "expr-voice-2-f", join(tmp(), "a.wav"), { signal: stop.signal });
    stop.abort();
    await assert.rejects(p, /stopped/);
  } finally { f.restore(); }
});
