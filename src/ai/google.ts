// Google AI (Antigravity CLI): listing the models available to the signed-in Google account/subscription (`agy models`).
import { lastWords, planEnv, runProgram, type ProgramRun } from "./cli.ts";

export interface GoogleModel {
  /** Antigravity's model id, as `--model` takes it */
  id: string;
  /** Human-readable label shown in AI Providers and Campaigns */
  name: string;
}

export const GOOGLE_DROP_ENV = ["GEMINI_API_KEY", "GOOGLE_API_KEY"];
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const LIST_TIMEOUT_MS = 30_000;

/** Parses `agy models` stdout (`<id>\t<name>` per line), dropping blank/malformed lines and duplicates. */
export function parseGoogleModels(stdout: string): GoogleModel[] {
  const seen = new Set<string>();
  const out: GoogleModel[] = [];
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    const tab = line.indexOf("\t");
    if (tab < 1) continue;
    const id = line.slice(0, tab).trim();
    const name = line.slice(tab + 1).trim();
    if (!name || !MODEL_ID.test(id) || id === "default" || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name });
  }
  return out;
}

/** Runs `agy models` on the user's signed-in Google plan and returns every model it offers. */
export async function listGoogleModels(path: string, run: ProgramRun = runProgram): Promise<GoogleModel[]> {
  if (!path) throw new Error("Antigravity CLI isn't installed");
  const { code, stdout, stderr } = await run(path, ["models"], "", { env: planEnv(GOOGLE_DROP_ENV), timeoutMs: LIST_TIMEOUT_MS });
  if (code) {
    const said = lastWords(stdout, stderr);
    throw new Error(`Antigravity CLI couldn't list models (exit ${code})${said ? `: ${said}` : ""}`);
  }
  return parseGoogleModels(stdout);
}
