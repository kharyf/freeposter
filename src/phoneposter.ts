// PhonePoster (the sibling CLI that posts by driving the apps on a USB-connected phone) as a posting backend:
// a campaign with Use PhonePoster on hands its posts to the platforms it ticks to `phoneposter post … --json` and reads its
// one-line answer.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { codeDir, config } from "./config.ts";
import type { Platform } from "./types.ts";

/** The platforms PhonePoster can post to (a campaign ticks which of them go through the phone). */
export const PHONE_PLATFORMS: readonly Platform[] = ["tiktok", "instagram"];

/** How many hashtags TikTok's caption field keeps (seen on the phone, TikTok 48.2.4): it drops the ones typed after. */
export const TIKTOK_MAX_HASHTAGS = 5;

/**
 * The caption with only its first `max` hashtags: each later one goes, with the space before it. A # inside a word or a
 * link isn't a hashtag; hashtags written together (#a#b) are separate ones.
 */
export function limitHashtags(caption: string, max: number): string {
  let seen = 0;
  return caption.replace(/(\s*)(?<![\p{L}\p{N}\p{M}_&/])((?:#[\p{L}\p{N}\p{M}_]+)+)/gu, (_all, space: string, run: string) => {
    const kept = run.match(/#[^#]+/g)!.filter(() => ++seen <= max).join("");
    return kept ? space + kept : "";
  });
}

export type PhonePosterExec = (cmd: string, args: string[], opts: { cwd: string; timeoutMs: number }) =>
  Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>;

export interface PhonePosterRequest {
  /** one video, or the prepared images of a photo post in order */
  files: string[];
  /** the title of a favorited TikTok sound to add */
  sound?: string;
  platform: Platform;
  /** the account's handle, "@name" */
  account: string;
  caption: string;
  visibility: "public" | "friends" | "private";
  allowComments: boolean;
  /** FreePoster's key for this post: PhonePoster never posts the same ref twice */
  ref: string;
}

/** PhonePoster's answer (its `post --json` result). */
export interface PhonePosterResult {
  outcome: "posted" | "dry_run_ok" | "unknown" | "failed" | "rejected" | "unsupported" | "paused";
  jobId: string | null;
  url: string | null;
  urlError: string | null;
  error: string | null;
  retryable: boolean;
  blockingJobId: string | null;
}

/** A post with a reel to upload can take a while on the phone; past this its result is unknown. */
const TIMEOUT_MS = 20 * 60_000;

/** Each value rides in its option (`--caption=- tip 1`), so one that starts with a dash is never read as an option. */
export function phonePosterArgs(r: PhonePosterRequest, dir: string): string[] {
  return [
    join(dir, "src", "cli.ts"), "post", ...r.files,
    `--platform=${r.platform}`, `--account=${r.account}`, `--caption=${r.caption}`, `--visibility=${r.visibility}`,
    ...(r.allowComments ? [] : ["--no-comments"]),
    ...(r.sound ? [`--sound=${r.sound}`] : []),
    `--ref=${r.ref}`, "--json",
  ];
}

/**
 * Where PhonePoster usually is: the checkout beside this one (the dev app), then C:\src and the home folder. The
 * installed app's code sits in its resources folder, so "beside this one" is never right there.
 */
const PLACES = () => [resolve(codeDir, "..", "PhonePoster"), "C:\\src\\PhonePoster", join(process.env.USERPROFILE ?? "", "PhonePoster")];

/** The first of these folders with PhonePoster's CLI in it; "" if none. */
export function findPhonePoster(candidates = PLACES()): string {
  return candidates.find((dir) => dir && existsSync(join(dir, "src", "cli.ts"))) ?? "";
}

/** PHONEPOSTER_DIR when it is set, else looked for. */
export const phonePosterDir = () => config.phonePosterDir || findPhonePoster();

const result = (outcome: PhonePosterResult["outcome"], error: string): PhonePosterResult =>
  ({ outcome, jobId: null, url: null, urlError: null, error, retryable: false, blockingJobId: null });

/**
 * Runs PhonePoster for one post. Node runs its CLI with the arguments as an array (no shell, no .cmd), so a
 * caption reaches it exactly. No answer (a crash, or still running after TIMEOUT_MS, when it is left to finish) is a
 * retryable failure: asking again with the same ref is answered from PhonePoster's own ledger (posted, or unknown if
 * Post was tapped) or waits for the phone, so it can never post twice.
 */
export async function postViaPhonePoster(r: PhonePosterRequest, exec: PhonePosterExec = runNode, dir = phonePosterDir()): Promise<PhonePosterResult> {
  if (!dir) {
    return result("rejected", `PhonePoster wasn't found (looked in ${PLACES().filter(Boolean).join(", ")}); set PHONEPOSTER_DIR to its folder`);
  }
  if (!existsSync(join(dir, "src", "cli.ts"))) {
    return result("rejected", `PhonePoster isn't at ${dir}; set PHONEPOSTER_DIR to its folder`);
  }
  const out = await exec(nodeCommand(), phonePosterArgs(r, dir), { cwd: dir, timeoutMs: TIMEOUT_MS });
  const again = (error: string): PhonePosterResult => ({ ...result("failed", `${error}; FreePoster will ask it again`), retryable: true });
  if (out.timedOut) return again(`PhonePoster is still working after ${TIMEOUT_MS / 60_000} minutes`);
  const line = out.stdout.trim().split(/\r?\n/).at(-1) ?? "";
  try {
    const parsed = JSON.parse(line) as PhonePosterResult;
    if (typeof parsed?.outcome === "string") return parsed;
  } catch {
    // falls through: no answer
  }
  const said = (out.stderr.trim() || out.stdout.trim()).split(/\r?\n/).slice(-3).join(" ").slice(0, 500);
  return again(`PhonePoster ended (exit ${out.code}) without saying what happened${said ? ` (it said: ${said})` : ""}`);
}

/** Node itself; inside the desktop app (Electron) the node on PATH. */
const nodeCommand = () => (process.versions.electron ? "node" : process.execPath);

const runNode: PhonePosterExec = (cmd, args, opts) =>
  new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, shell: false, windowsHide: true });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    // Never killed: it may be tapping Post. It's left to finish, and its ledger answers the next ask.
    const timer = setTimeout(() => { timedOut = true; resolve({ code: null, stdout, stderr, timedOut }); }, opts.timeoutMs);
    child.on("error", (e) => { clearTimeout(timer); resolve({ code: null, stdout, stderr: stderr + e.message, timedOut }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr, timedOut }); });
  });
