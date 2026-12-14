// VoiceStudio, for Pure Gameplay's voice. Speech is always KittenTTS (Apache-2.0): never VoiceStudio's active engine,
// whose default (OmniVoice) is licensed for non-commercial use only. The CLI answers questions (is it running, which
// presets, which license); `status` only reports, but a command that needs the backend starts it in the background.
// The local HTTP API speaks, because `speak` only takes saved voices and KittenTTS's voices are its built-in presets.
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Store } from "../../db.ts";

/** Runs the VoiceStudio CLI with --json: stdout on success, a CliError with VoiceStudio's own message on failure. */
export type RunCli = (args: string[], o?: { timeoutMs?: number; signal?: AbortSignal }) => Promise<string>;

export const KITTEN_ENGINE = "kittentts";
export const KITTEN_MODEL = "KittenML/kitten-tts-mini-0.8";
const CLI_PATH_PREF = "gameplay.cliPath";
const CLI_TIMEOUT_MS = 120_000;
/** A cold start loads VoiceStudio's models: 139 s on an RTX 3060 Ti, longer than any ordinary call. */
const START_TIMEOUT_MS = 300_000;

/** A failed CLI call. stdout is kept: `status` answers "not running" there, with exit code 3. */
export class CliError extends Error {
  readonly stdout: string;
  constructor(message: string, stdout: string) { super(message); this.stdout = stdout; }
}

/** The CliError for a failed call: VoiceStudio's message from stderr's JSON, else stdout's, else Node's. */
export function cliError(nodeMessage: string, stdout: string, stderr: string): CliError {
  const json = (s: string) => { try { return JSON.parse(s); } catch { return undefined; } };
  const fromErr = json(stderr)?.error?.message;
  const fromOut = json(stdout)?.message;
  const message = typeof fromErr === "string" ? fromErr : typeof fromOut === "string" ? fromOut : nodeMessage;
  return new CliError(message, stdout);
}

/** Where the CLI is: the path set in Setup, else where VoiceStudio's installer puts it. */
export function cliPath(store: Store): string {
  const set = store.pref<string>(CLI_PATH_PREF)?.trim();
  if (set) return set;
  return join(process.env.LOCALAPPDATA ?? "", "Programs", "VoiceStudio", "resources", "cli", "voicestudio.exe");
}

export function runCli(path: string): RunCli {
  return (args, o = {}) => new Promise((resolve, reject) => {
    const timeout = o.timeoutMs ?? CLI_TIMEOUT_MS;
    execFile(path, ["--json", ...args], { timeout, signal: o.signal, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      reject(cliError(err.message, stdout, stderr));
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

interface Status { running?: boolean; url?: string | null; message?: string }

/** `status` as VoiceStudio answers it: on stdout, also when it exits non-zero to say it isn't running. */
async function readStatus(run: RunCli, signal?: AbortSignal): Promise<Status> {
  const asStatus = (v: unknown): Status => (v && typeof v === "object" ? v : {});
  try {
    return asStatus(JSON.parse(await run(["status"], { signal })));
  } catch (err) {
    if (err instanceof CliError) {
      try {
        const s = JSON.parse(err.stdout);
        if (s && typeof s.running === "boolean") return s;
      } catch {}
    }
    throw err;
  }
}

const urlOf = (s: Status) => (s.running && typeof s.url === "string" && s.url ? s.url.replace(/\/+$/, "") : null);
const said = (s: Status) => (s.message ? ` (${s.message})` : "");

/**
 * VoiceStudio's address, or why there is none. With start, a VoiceStudio that isn't running is started first, which
 * takes minutes from cold; without it, this only reports. When signal fires, the problem is "stopped".
 */
export async function vsStatus(
  run: RunCli, o: { start?: boolean; signal?: AbortSignal } = {},
): Promise<{ url: string } | { problem: string }> {
  let s: Status;
  try {
    s = await readStatus(run, o.signal);
  } catch (err) {
    if (o.signal?.aborted) return { problem: "stopped" };
    return { problem: `VoiceStudio can't be reached: ${(err as Error).message}` };
  }
  const url = urlOf(s);
  if (url) return { url };
  if (!o.start) return { problem: `VoiceStudio isn't running${said(s)}` };
  try {
    await run(["engines", "list"], { timeoutMs: START_TIMEOUT_MS, signal: o.signal });
    s = await readStatus(run, o.signal);
  } catch (err) {
    if (o.signal?.aborted) return { problem: "stopped" };
    return { problem: `VoiceStudio couldn't be started: ${(err as Error).message}` };
  }
  const started = urlOf(s);
  return started ? { url: started } : { problem: `VoiceStudio isn't running after starting it${said(s)}` };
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

/**
 * One line spoken by KittenTTS in a preset voice, saved as a WAV. `speed` is KittenTTS's own pace (1.5 says it in
 * two thirds the time): the model speaks faster, so the voice and its pitch stay the same.
 */
export async function speakLine(
  url: string, text: string, voice: string, outPath: string,
  o: { signal?: AbortSignal; timeoutMs?: number; speed?: number } = {},
): Promise<{ path: string; durationSec: number }> {
  const timeoutMs = o.timeoutMs ?? CLI_TIMEOUT_MS;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = o.signal ? AbortSignal.any([o.signal, timeout]) : timeout;
  const form = new FormData();
  form.set("text", text);
  form.set("engine", KITTEN_ENGINE);
  form.set("preset_voice", voice);
  if (o.speed !== undefined) form.set("speed", String(o.speed));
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
