import "./isolated-home.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { findPhonePoster, phonePosterArgs, postViaPhonePoster, type PhonePosterExec, type PhonePosterRequest } from "../src/phoneposter.ts";
import { tmp } from "./helpers.ts";

/** A PhonePoster folder with its CLI in place (never run: the exec is faked). */
function ppDir(): string {
  const dir = tmp();
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "cli.ts"), "");
  return dir;
}

const req = (over: Partial<PhonePosterRequest> = {}): PhonePosterRequest => ({
  files: ["C:/renders/v.mp4"], platform: "tiktok", account: "@me", caption: "hi", visibility: "public", allowComments: true, ref: "freeposter-job-9", ...over,
});

const answering = (stdout: string, more: Partial<Awaited<ReturnType<PhonePosterExec>>> = {}) => {
  const calls: { cmd: string; args: string[] }[] = [];
  const exec: PhonePosterExec = async (cmd, args) => {
    calls.push({ cmd, args });
    return { code: 0, stdout, stderr: "", timedOut: false, ...more };
  };
  return { exec, calls };
};

const POSTED = JSON.stringify({ outcome: "posted", jobId: "1a2b", url: "https://vm.tiktok.com/x/", urlError: null, error: null, retryable: false, blockingJobId: null, runDir: "runs/1a2b/1" });

test("the caption reaches PhonePoster unchanged, through node with no shell", async () => {
  const caption = 'He said "hi" & 50%\nnext 🔥 ^%PATH%';
  const { exec, calls } = answering(POSTED);
  await postViaPhonePoster(req({ caption }), exec, ppDir());
  assert.equal(calls[0].cmd, process.execPath);
  assert.ok(calls[0].args.includes(`--caption=${caption}`));
});

test("a caption that starts with a dash is sent as one --caption=… argument", () => {
  const args = phonePosterArgs(req({ caption: "- tip 1" }), "C:/pp");
  assert.ok(args.includes("--caption=- tip 1"));
  assert.ok(!args.includes("--caption"));
});

test("the arguments carry the video, platform, account, visibility, ref, --no-comments and --json", () => {
  const args = phonePosterArgs(req({ allowComments: false, visibility: "private", platform: "instagram" }), "C:/pp");
  assert.equal(args[0], join("C:/pp", "src", "cli.ts"));
  assert.deepEqual(args.slice(1, 3), ["post", "C:/renders/v.mp4"]);
  const value = (flag: string) => args.find((a) => a.startsWith(`${flag}=`))?.slice(flag.length + 1);
  assert.equal(value("--platform"), "instagram");
  assert.equal(value("--account"), "@me");
  assert.equal(value("--visibility"), "private");
  assert.equal(value("--ref"), "freeposter-job-9");
  assert.ok(args.includes("--no-comments"));
  assert.ok(args.includes("--json"));
  assert.ok(!phonePosterArgs(req(), "C:/pp").includes("--no-comments"));
});

test("phonePosterArgs passes every file and a sound in its option", () => {
  const files = ["C:/r/a-tiktok.jpg", "C:/r/b-tiktok.jpg"];
  const args = phonePosterArgs(req({ files, sound: "-Mackenzie (sped up)" }), "C:/pp");
  assert.deepEqual(args.slice(1, 4), ["post", ...files]);
  assert.equal(args.at(-3), "--sound=-Mackenzie (sped up)");
  assert.ok(args.at(-2)!.startsWith("--ref="));
  assert.equal(args.at(-1), "--json");
  assert.ok(!phonePosterArgs(req({ files }), "C:/pp").some((a) => a.startsWith("--sound")));
});

test("PhonePoster's JSON result is returned as it is", async () => {
  const { exec } = answering(POSTED + "\n");
  assert.deepEqual(await postViaPhonePoster(req(), exec, ppDir()), JSON.parse(POSTED));
});

test("no JSON on stdout is a retryable failure: asking again with the same ref is answered from PhonePoster's ledger", async () => {
  const { exec } = answering("boom", { code: 1, stderr: "Error: kaput" });
  const r = await postViaPhonePoster(req(), exec, ppDir());
  assert.equal(r.outcome, "failed");
  assert.equal(r.retryable, true);
  assert.match(r.error!, /kaput/);
});

test("a timeout is a retryable failure too", async () => {
  const { exec } = answering("", { code: null, timedOut: true });
  const r = await postViaPhonePoster(req(), exec, ppDir());
  assert.equal(r.outcome, "failed");
  assert.equal(r.retryable, true);
  assert.match(r.error!, /minutes/);
});

test("a missing PhonePoster folder is rejected without running anything", async () => {
  const { exec, calls } = answering(POSTED);
  const r = await postViaPhonePoster(req(), exec, join(tmp(), "nowhere"));
  assert.equal(r.outcome, "rejected");
  assert.match(r.error!, /PHONEPOSTER_DIR/);
  assert.equal(calls.length, 0);
});

test("findPhonePoster picks the first folder with PhonePoster's CLI, so the installed app finds C:\\src\\PhonePoster", () => {
  const installedSibling = join(tmp(), "resources", "PhonePoster");
  const checkout = ppDir();
  assert.equal(findPhonePoster([installedSibling, "", checkout]), checkout);
  assert.equal(findPhonePoster([installedSibling]), "");
});

test("with no folder found, the rejection says where it looked", async () => {
  const { exec, calls } = answering(POSTED);
  const r = await postViaPhonePoster(req(), exec, "");
  assert.equal(r.outcome, "rejected");
  assert.match(r.error!, /PhonePoster wasn't found/);
  assert.match(r.error!, /PHONEPOSTER_DIR/);
  assert.equal(calls.length, 0);
});
