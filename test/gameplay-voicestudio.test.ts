import "./isolated-home.ts";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { cliError, kittenPresets, kittenReady, licenseProblem, speakLine, vsStatus, type RunCli } from "../src/edit/gameplay/voicestudio.ts";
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

const NOT_RUNNING = readFileSync(join(FIX, "status-not-running-exit3.json"), "utf8");
const RUNNING = readFileSync(join(FIX, "status.json"), "utf8");

/** A CLI that isn't running until `engines list` starts it; `status` then exits 3 like VoiceStudio 0.6.1 does. */
function coldRun(o: { startFails?: string; staysDown?: boolean } = {}) {
  const calls: { args: string[]; timeoutMs?: number }[] = [];
  let up = false;
  const run: RunCli = async (args, opts) => {
    calls.push({ args, timeoutMs: opts?.timeoutMs });
    if (args[0] === "status") {
      if (up) return RUNNING;
      throw cliError("Command failed: voicestudio.exe --json status", NOT_RUNNING, "");
    }
    if (args.join(" ") === "engines list") {
      if (o.startFails) throw cliError("Command failed", "", JSON.stringify({ error: { message: o.startFails } }));
      up = !o.staysDown;
      return "{}";
    }
    throw new Error(`unexpected ${args.join(" ")}`);
  };
  return { run, calls };
}

test("cliError takes VoiceStudio's message from stderr, then stdout, then Node, and keeps stdout", () => {
  const e1 = cliError("Command failed", "{}", JSON.stringify({ error: { message: "no such voice" } }));
  assert.equal(e1.message, "no such voice");
  const e2 = cliError("Command failed", NOT_RUNNING, "");
  assert.equal(e2.message, "VoiceStudio is not running.");
  assert.equal(e2.stdout, NOT_RUNNING);
  assert.equal(cliError("Command failed", "", "boom").message, "Command failed");
});

test("vsStatus reads an exit-3 status as not running, and doesn't start VoiceStudio unless asked", async () => {
  const { run, calls } = coldRun();
  const r = await vsStatus(run);
  assert.match((r as { problem: string }).problem, /VoiceStudio isn't running \(VoiceStudio is not running\.\)/);
  assert.deepEqual(calls.map((c) => c.args.join(" ")), ["status"]);
});

test("vsStatus with start starts VoiceStudio, waiting longer than a normal call, then gives its url", async () => {
  const { run, calls } = coldRun();
  assert.deepEqual(await vsStatus(run, { start: true }), { url: "http://127.0.0.1:3900" });
  assert.deepEqual(calls.map((c) => c.args.join(" ")), ["status", "engines list", "status"]);
  assert.ok((calls[1].timeoutMs ?? 0) >= 300_000);
});

test("vsStatus with start says why VoiceStudio couldn't be started", async () => {
  const r = await vsStatus(coldRun({ startFails: "the backend crashed" }).run, { start: true });
  assert.match((r as { problem: string }).problem, /VoiceStudio couldn't be started: the backend crashed/);
  const r2 = await vsStatus(coldRun({ staysDown: true }).run, { start: true });
  assert.match((r2 as { problem: string }).problem, /VoiceStudio isn't running after starting it/);
});

test("vsStatus reads a null status as not running rather than failing", async () => {
  const r = await vsStatus(async () => "null");
  assert.deepEqual(r, { problem: "VoiceStudio isn't running" });
});

test("vsStatus stops starting VoiceStudio when the edit is stopped", async () => {
  const stop = new AbortController();
  let startSignal: AbortSignal | undefined;
  const run: RunCli = async (args, o) => {
    if (args[0] === "status") throw cliError("Command failed", NOT_RUNNING, "");
    startSignal = o?.signal;
    stop.abort();
    throw new Error("The operation was aborted");
  };
  assert.deepEqual(await vsStatus(run, { start: true, signal: stop.signal }), { problem: "stopped" });
  assert.equal(startSignal, stop.signal);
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
    assert.equal(form.get("speed"), null, "KittenTTS's own pace unless asked");
  } finally { f.restore(); }
});

test("speakLine asks KittenTTS for a faster pace when given one", async () => {
  const f = mockFetch(() => new Response(Buffer.from("RIFF"), { status: 200, headers: { "x-audio-duration": "0.9" } }));
  try {
    await speakLine("http://127.0.0.1:3900", "Play free today.", "expr-voice-2-f", join(tmp(), "line.wav"), { speed: 1.5 });
    assert.equal((f.calls[0].body as FormData).get("speed"), "1.5");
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
