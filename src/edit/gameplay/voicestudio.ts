// VoiceStudio, for Pure Gameplay's voice. Speech is always KittenTTS (Apache-2.0): never VoiceStudio's active engine,
// whose default (OmniVoice) is licensed for non-commercial use only. The CLI answers questions (is it running, which
// presets, which license) and starts the app when it isn't running; the local HTTP API speaks, because `speak` only
// takes saved voices and KittenTTS's voices are its built-in presets.
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Store } from "../../db.ts";

/** Runs the VoiceStudio CLI with --json: stdout on success, VoiceStudio's own error message on failure. */
export type RunCli = (args: string[]) => Promise<string>;

export const KITTEN_ENGINE = "kittentts";
export const KITTEN_MODEL = "KittenML/kitten-tts-mini-0.8";
const CLI_PATH_PREF = "gameplay.cliPath";
const CLI_TIMEOUT_MS = 120_000;

/** Where the CLI is: the path set in Setup, else where VoiceStudio's installer puts it. */
export function cliPath(store: Store): string {
  const set = store.pref<string>(CLI_PATH_PREF)?.trim();
  if (set) return set;
  return join(process.env.LOCALAPPDATA ?? "", "Programs", "VoiceStudio", "resources", "cli", "voicestudio.exe");
}

export function runCli(path: string): RunCli {
  return (args) => new Promise((resolve, reject) => {
    execFile(path, ["--json", ...args], { timeout: CLI_TIMEOUT_MS, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      let message = err.message;
      try { message = JSON.parse(stderr).error?.message ?? message; } catch {}
      reject(new Error(message));
    });
  });
}

export interface LicenseInfo { license: string; license_category: string; commercial_inference: string; commercial_outputs: string }

const forbids = (v: string | undefined) => v === "restricted" || (v ?? "").startsWith("noncommercial");

/**
 * Why a model can't voice videos that are posted commercially, or null when it can: its category must be
 * "commercial" and neither finer field restricted or non-commercial. "unknown" there is allowed, as VoiceStudio leaves
 * almost every model's finer fields unknown.
 */
export function licenseProblem(info: LicenseInfo): string | null {
  if (info.license_category === "commercial" && !forbids(info.commercial_inference) && !forbids(info.commercial_outputs)) return null;
  return `its license (${info.license}) isn't cleared for commercial use: category ${info.license_category}, commercial use ${info.commercial_inference}, outputs ${info.commercial_outputs}`;
}

const parse = async (run: RunCli, args: string[]) => JSON.parse(await run(args));

/** VoiceStudio's address (asking starts it when it isn't running), or why it can't be reached. */
export async function vsStatus(run: RunCli): Promise<{ url: string } | { problem: string }> {
  try {
    const s = await parse(run, ["status"]);
    if (s?.running && typeof s.url === "string" && s.url) return { url: s.url.replace(/\/+$/, "") };
    return { problem: `VoiceStudio isn't running${s?.message ? ` (${s.message})` : ""}` };
  } catch (err) {
    return { problem: `VoiceStudio can't be reached: ${(err as Error).message}` };
  }
}

/** KittenTTS's built-in voices, as VoiceStudio lists them. */
export async function kittenPresets(run: RunCli): Promise<string[]> {
  const e = await parse(run, ["engines", "list"]);
  const kitten = (e?.tts?.backends ?? []).find((b: { id: string }) => b.id === KITTEN_ENGINE);
  if (!kitten) throw new Error("VoiceStudio has no KittenTTS engine");
  return Array.isArray(kitten.preset_voices) ? kitten.preset_voices : [];
}

/** Whether KittenTTS's model is installed and cleared for commercial use; the reason when not. */
export async function kittenReady(run: RunCli): Promise<{ ok: true; license: string } | { ok: false; problem: string }> {
  let models: { repo_id: string; installed?: boolean; license_info?: LicenseInfo }[];
  try {
    const m = await parse(run, ["models", "list"]);
    models = Array.isArray(m) ? m : m?.models ?? [];
  } catch (err) {
    return { ok: false, problem: `VoiceStudio can't list its models: ${(err as Error).message}` };
  }
  const kitten = models.find((m) => m.repo_id === KITTEN_MODEL);
  if (!kitten || !kitten.installed) return { ok: false, problem: "the KittenTTS model isn't installed in VoiceStudio (Setup → Pure Gameplay)" };
  if (!kitten.license_info) return { ok: false, problem: "VoiceStudio gives no license for the KittenTTS model" };
  const problem = licenseProblem(kitten.license_info);
  if (problem) return { ok: false, problem: `the KittenTTS model can't be used: ${problem}` };
  return { ok: true, license: kitten.license_info.license };
}

/** One line spoken by KittenTTS in a preset voice, saved as a WAV. */
export async function speakLine(
  url: string, text: string, voice: string, outPath: string,
  o: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<{ path: string; durationSec: number }> {
  const timeoutMs = o.timeoutMs ?? CLI_TIMEOUT_MS;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = o.signal ? AbortSignal.any([o.signal, timeout]) : timeout;
  const form = new FormData();
  form.set("text", text);
  form.set("engine", KITTEN_ENGINE);
  form.set("preset_voice", voice);
  let res: Response;
  let body: ArrayBuffer;
  try {
    res = await fetch(`${url}/generate`, { method: "POST", body: form, signal });
    body = await res.arrayBuffer();
  } catch (err) {
    if (o.signal?.aborted) throw new Error("stopped");
    if (timeout.aborted) throw new Error(`VoiceStudio didn't answer within ${Math.round(timeoutMs / 1000)} s at ${url}`);
    throw new Error(`VoiceStudio isn't answering at ${url}: ${(err as Error).message}`);
  }
  if (res.status === 422) throw new Error(`${voice} isn't a KittenTTS voice`);
  if (!res.ok) throw new Error(`VoiceStudio couldn't speak the line (HTTP ${res.status}): ${Buffer.from(body).toString("utf8").slice(0, 300)}`);
  writeFileSync(outPath, Buffer.from(body));
  const durationSec = Number(res.headers.get("x-audio-duration"));
  if (!Number.isFinite(durationSec) || durationSec <= 0) throw new Error("VoiceStudio didn't say how long the line is");
  return { path: outPath, durationSec };
}
