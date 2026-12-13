// PhonePoster (the sibling CLI that posts by driving the apps on a USB-connected phone) as a posting backend:
// a campaign with Use PhonePoster on hands every post to `phoneposter post … --json` and reads its one-line answer.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.ts";
import type { Platform } from "./types.ts";

export type PhonePosterExec = (cmd: string, args: string[], opts: { cwd: string; timeoutMs: number }) =>
  Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>;

export interface PhonePosterRequest {
  videoPath: string;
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

export function phonePosterArgs(r: PhonePosterRequest, dir: string): string[] {
  return [
    join(dir, "src", "cli.ts"), "post", r.videoPath,
    "--platform", r.platform, "--account", r.account, "--caption", r.caption, "--visibility", r.visibility,
    ...(r.allowComments ? [] : ["--no-comments"]),
    "--ref", r.ref, "--json",
  ];
}

/** TikTok's privacy level (a post's TikTok options) as PhonePoster's visibility. */
export function visibilityOf(privacyLevel: string | undefined): PhonePosterRequest["visibility"] {
  switch (privacyLevel) {
    case "SELF_ONLY": return "private";
    case "MUTUAL_FOLLOW_FRIENDS":
    case "FOLLOWER_OF_CREATOR": return "friends";
    default: return "public";
  }
}

const result = (outcome: PhonePosterResult["outcome"], error: string): PhonePosterResult =>
  ({ outcome, jobId: null, url: null, urlError: null, error, retryable: false, blockingJobId: null });

/**
 * Runs PhonePoster for one post. Node runs its CLI with the arguments as an array (no shell, no .cmd), so a
 * caption reaches it exactly. No answer (a crash, a timeout) is "unknown": it may have tapped Post.
 */
export async function postViaPhonePoster(r: PhonePosterRequest, exec: PhonePosterExec = runNode, dir = config.phonePosterDir): Promise<PhonePosterResult> {
  if (!existsSync(join(dir, "src", "cli.ts"))) {
    return result("rejected", `PhonePoster isn't at ${dir}; set PHONEPOSTER_DIR to its folder`);
  }
  const out = await exec(nodeCommand(), phonePosterArgs(r, dir), { cwd: dir, timeoutMs: TIMEOUT_MS });
  const check = "Check the account on the phone, then run phoneposter status in the PhonePoster folder.";
  if (out.timedOut) return result("unknown", `PhonePoster didn't finish within ${TIMEOUT_MS / 60_000} minutes, so it may have posted. ${check}`);
  const line = out.stdout.trim().split(/\r?\n/).at(-1) ?? "";
  try {
    const parsed = JSON.parse(line) as PhonePosterResult;
    if (typeof parsed?.outcome === "string") return parsed;
  } catch {
    // falls through: no answer
  }
  const said = (out.stderr.trim() || out.stdout.trim()).split(/\r?\n/).slice(-3).join(" ").slice(0, 500);
  return result("unknown", `PhonePoster ended (exit ${out.code}) without saying what happened, so it may have posted. ${check}${said ? ` It said: ${said}` : ""}`);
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
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, opts.timeoutMs);
    child.on("error", (e) => { clearTimeout(timer); resolve({ code: null, stdout, stderr: stderr + e.message, timedOut }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr, timedOut }); });
  });
