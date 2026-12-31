// Runs a plugin: Node runs its entry as a separate program, and its answer is one line of JSON on stdout (docs/plugins.md).
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import type { Platform } from "../types.ts";
import type { Plugin } from "./registry.ts";

export type PluginExec = (cmd: string, args: string[], opts: { cwd: string; timeoutMs: number }) =>
  Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>;

export interface PostRequest {
  /** one video, or the prepared images of a photo post in order */
  files: string[];
  /** the title of a sound in the account's own favorites, to add */
  sound?: string;
  platform: Platform;
  /** the account's handle, "@name" */
  account: string;
  caption: string;
  visibility: "public" | "friends" | "private";
  allowComments: boolean;
  /** FreePoster's key for this post: a plugin never posts the same ref twice */
  ref: string;
}

/** A plugin's answer to `post --json`. */
export interface PostResult {
  outcome: "posted" | "dry_run_ok" | "unknown" | "failed" | "rejected" | "unsupported" | "paused";
  jobId: string | null;
  url: string | null;
  urlError: string | null;
  error: string | null;
  retryable: boolean;
  blockingJobId: string | null;
}

export interface CheckResult {
  ok: boolean;
  checks: { level: "ok" | "warn" | "fail"; text: string }[];
}

/** A post with a video to upload can take a while; past this its result is unknown. */
const POST_TIMEOUT_MS = 20 * 60_000;
const CHECK_TIMEOUT_MS = 60_000;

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

/** Each value rides in its option (`--caption=- tip 1`), so one that starts with a dash is never read as an option. */
export function pluginArgs(entry: string, r: PostRequest): string[] {
  return [
    entry, "post", ...r.files,
    `--platform=${r.platform}`, `--account=${r.account}`, `--caption=${r.caption}`, `--visibility=${r.visibility}`,
    ...(r.allowComments ? [] : ["--no-comments"]),
    ...(r.sound ? [`--sound=${r.sound}`] : []),
    `--ref=${r.ref}`, "--json",
  ];
}

const entryOf = (p: Plugin) => resolve(p.dir, p.entry);

/** The JSON object on the last line of a plugin's stdout, or undefined. */
function lastJson(stdout: string): any {
  try { return JSON.parse(stdout.trim().split(/\r?\n/).at(-1) ?? ""); } catch { return undefined; }
}

/** The end of what a plugin that gave no answer said, for the error. */
const said = (out: { stdout: string; stderr: string }) => {
  const text = (out.stderr.trim() || out.stdout.trim()).split(/\r?\n/).slice(-3).join(" ").slice(0, 500);
  return text ? ` (it said: ${text})` : "";
};

/**
 * Has a plugin make one post. The arguments go to Node as an array (no shell), so a caption reaches it exactly. No
 * answer (a crash, or still running after POST_TIMEOUT_MS, when it is left to finish) is a retryable failure: asking
 * again with the same ref is answered from the plugin's own records or tries only a post that was never sent, so it
 * can't post twice.
 */
export async function postViaPlugin(p: Plugin, r: PostRequest, exec: PluginExec = runNode): Promise<PostResult> {
  const out = await exec(nodeCommand(), pluginArgs(entryOf(p), r), { cwd: p.dir, timeoutMs: POST_TIMEOUT_MS });
  const again = (error: string): PostResult =>
    ({ outcome: "failed", jobId: null, url: null, urlError: null, error: `${error}; FreePoster will ask it again`, retryable: true, blockingJobId: null });
  if (out.timedOut) return again(`${p.name} is still working after ${POST_TIMEOUT_MS / 60_000} minutes`);
  const parsed = lastJson(out.stdout);
  if (typeof parsed?.outcome === "string") return parsed as PostResult;
  return again(`${p.name} ended (exit ${out.code}) without saying what happened${said(out)}`);
}

/** Asks a plugin whether it could post right now. No proper answer is a failed check. */
export async function checkPlugin(p: Plugin, exec: PluginExec = runNode): Promise<CheckResult> {
  const out = await exec(nodeCommand(), [entryOf(p), "check", "--json"], { cwd: p.dir, timeoutMs: CHECK_TIMEOUT_MS });
  const failed = (text: string): CheckResult => ({ ok: false, checks: [{ level: "fail", text }] });
  if (out.timedOut) return failed(`${p.name} didn't answer within ${CHECK_TIMEOUT_MS / 1000} seconds`);
  const parsed = lastJson(out.stdout);
  if (!Array.isArray(parsed?.checks)) return failed(`${p.name} ended (exit ${out.code}) without a check result${said(out)}`);
  const checks = parsed.checks.map((c: any) => ({ level: c?.level === "ok" || c?.level === "warn" ? c.level : "fail", text: String(c?.text ?? "") }));
  return { ok: parsed.ok === true && checks.every((c: { level: string }) => c.level !== "fail"), checks };
}

/** Node itself; inside the desktop app (Electron) the node on PATH. */
const nodeCommand = () => (process.versions.electron ? "node" : process.execPath);

const runNode: PluginExec = (cmd, args, opts) =>
  new Promise((done) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, shell: false, windowsHide: true });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    // Never killed: it may be pressing Post. It's left to finish, and its records answer the next ask.
    const timer = setTimeout(() => { timedOut = true; done({ code: null, stdout, stderr, timedOut }); }, opts.timeoutMs);
    child.on("error", (e) => { clearTimeout(timer); done({ code: null, stdout, stderr: stderr + e.message, timedOut }); });
    child.on("close", (code) => { clearTimeout(timer); done({ code, stdout, stderr, timedOut }); });
  });
