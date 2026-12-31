import "./isolated-home.ts";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readManifest } from "../src/plugins/manifest.ts";
import { PluginRegistry } from "../src/plugins/registry.ts";
import { checkPlugin, pluginArgs, postViaPlugin, type PluginExec, type PostRequest } from "../src/plugins/run.ts";
import { newStore, pluginDir, tmp } from "./helpers.ts";

const req = (over: Partial<PostRequest> = {}): PostRequest => ({
  files: ["C:/renders/v.mp4"], platform: "tiktok", account: "@me", caption: "hi", visibility: "public", allowComments: true, ref: "freeposter-job-9", ...over,
});

const answering = (stdout: string, more: Partial<Awaited<ReturnType<PluginExec>>> = {}) => {
  const calls: { cmd: string; args: string[]; cwd: string }[] = [];
  const exec: PluginExec = async (cmd, args, opts) => {
    calls.push({ cmd, args, cwd: opts.cwd });
    return { code: 0, stdout, stderr: "", timedOut: false, ...more };
  };
  return { exec, calls };
};

/** A registered plugin, as the runner gets it. */
const plugin = (over: Record<string, unknown> = {}) => {
  const r = new PluginRegistry(newStore());
  return r.add(pluginDir(over));
};

const POSTED = JSON.stringify({ outcome: "posted", jobId: "1a2b", url: "https://vm.tiktok.com/x/", urlError: null, error: null, retryable: false, blockingJobId: null, runDir: "runs/1a2b/1" });

// ---- the manifest ----

test("a manifest is read with what the plugin posts where; platforms FreePoster doesn't know are left out", () => {
  const m = readManifest(pluginDir({ posting: { platforms: { tiktok: { photos: true, sound: true, maxHashtags: 5 }, instagram: {}, myspace: {} } } }));
  assert.equal(m.id, "test-poster");
  assert.equal(m.name, "Test Poster");
  assert.deepEqual(m.posting, { platforms: { tiktok: { photos: true, sound: true, maxHashtags: 5 }, instagram: { photos: false, sound: false, maxHashtags: null } } });
});

test("a bad manifest is refused with what is wrong", () => {
  const refused = (over: Record<string, unknown>, why: RegExp) => assert.throws(() => readManifest(pluginDir(over)), why);
  refused({ manifest: 2 }, /made for a different FreePoster/);
  refused({ id: "Not An Id" }, /"id"/);
  refused({ name: "" }, /"name"/);
  refused({ entry: "../outside.ts" }, /"entry"/);
  refused({ entry: "C:/elsewhere/cli.ts" }, /"entry"/);
  refused({ entry: "run.exe" }, /"entry"/);
  refused({ entry: "gone.ts" }, /gone\.ts isn't there/);
  refused({ posting: undefined }, /"posting"/);
  refused({ posting: { platforms: { myspace: {} } } }, /"posting"/);
  refused({ posting: { platforms: { tiktok: { maxHashtags: -1 } } } }, /maxHashtags/);
  const dir = tmp();
  assert.throws(() => readManifest(dir), /no freeposter-plugin\.json/);
  writeFileSync(join(dir, "freeposter-plugin.json"), "{ nope");
  assert.throws(() => readManifest(dir), /isn't valid JSON/);
});

// ---- the registry ----

test("a plugin is added turned on, turned off and on, and removed; the list survives a restart", () => {
  const store = newStore();
  const r = new PluginRegistry(store);
  assert.deepEqual(r.list(), []);
  const dir = pluginDir();
  r.add(`  "${dir}"  `); // a path pasted from Explorer's Copy as path
  const again = new PluginRegistry(store);
  assert.deepEqual(again.list().map((p) => [p.id, p.name, p.dir, p.enabled, p.problem]), [["test-poster", "Test Poster", dir, true, null]]);
  assert.equal(again.usable("test-poster")?.name, "Test Poster");
  again.setEnabled("test-poster", false);
  assert.equal(again.usable("test-poster"), null);
  assert.equal(again.list()[0].enabled, false);
  again.setEnabled("test-poster", true);
  assert.ok(again.usable("test-poster"));
  again.remove("test-poster");
  assert.deepEqual(r.list(), []);
});

test("the same plugin isn't added twice, and a folder must be a full path", () => {
  const r = new PluginRegistry(newStore());
  r.add(pluginDir());
  assert.throws(() => r.add(pluginDir()), /already added/);
  assert.throws(() => r.add("PhonePoster"), /full path/);
  assert.throws(() => r.add(""), /full path/);
  assert.equal(r.list().length, 1);
});

test("a plugin whose folder went away stays listed with the problem, and isn't usable", () => {
  const r = new PluginRegistry(newStore());
  const dir = pluginDir();
  r.add(dir);
  rmSync(dir, { recursive: true });
  assert.equal(r.usable("test-poster"), null);
  assert.equal(r.list()[0].name, "Test Poster");
  assert.match(r.list()[0].problem!, /no freeposter-plugin\.json/);
});

test("a folder that now holds another plugin isn't run as the one that was added", () => {
  const r = new PluginRegistry(newStore());
  const dir = pluginDir();
  r.add(dir);
  writeFileSync(join(dir, "freeposter-plugin.json"), JSON.stringify({ manifest: 1, id: "other", name: "Other", version: "1", entry: "cli.ts", posting: { platforms: { tiktok: {} } } }));
  assert.equal(r.usable("test-poster"), null);
  assert.match(r.list()[0].problem!, /holds another plugin \(other\)/);
});

// ---- posting ----

test("the caption reaches the plugin unchanged, through node with no shell, from its own folder", async () => {
  const caption = 'He said "hi" & 50%\nnext 🔥 ^%PATH%';
  const { exec, calls } = answering(POSTED);
  const p = plugin();
  await postViaPlugin(p, req({ caption }), exec);
  assert.equal(calls[0].cmd, process.execPath);
  assert.equal(calls[0].cwd, p.dir);
  assert.ok(calls[0].args.includes(`--caption=${caption}`));
});

test("a caption that starts with a dash is sent as one --caption=… argument", () => {
  const args = pluginArgs("C:/pp/src/cli.ts", req({ caption: "- tip 1" }));
  assert.ok(args.includes("--caption=- tip 1"));
  assert.ok(!args.includes("--caption"));
});

test("the arguments carry the files, platform, account, visibility, sound, ref, --no-comments and --json", () => {
  const files = ["C:/r/a.jpg", "C:/r/b.jpg"];
  const args = pluginArgs("C:/pp/src/cli.ts", req({ files, allowComments: false, visibility: "private", platform: "instagram", sound: "-Mackenzie (sped up)" }));
  assert.deepEqual(args, ["C:/pp/src/cli.ts", "post", ...files, "--platform=instagram", "--account=@me", "--caption=hi", "--visibility=private", "--no-comments", "--sound=-Mackenzie (sped up)", "--ref=freeposter-job-9", "--json"]);
  const plain = pluginArgs("C:/pp/src/cli.ts", req());
  assert.ok(!plain.some((a) => a.startsWith("--sound") || a === "--no-comments"));
});

test("the plugin's JSON result is returned as it is", async () => {
  const { exec } = answering(POSTED + "\n");
  assert.deepEqual(await postViaPlugin(plugin(), req(), exec), JSON.parse(POSTED));
});

test("no JSON, or a timeout, is a retryable failure: asking again with the same ref can't post twice", async () => {
  const crashed = await postViaPlugin(plugin(), req(), answering("boom", { code: 1, stderr: "Error: kaput" }).exec);
  assert.deepEqual([crashed.outcome, crashed.retryable], ["failed", true]);
  assert.match(crashed.error!, /Test Poster ended .*kaput/);
  const slow = await postViaPlugin(plugin(), req(), answering("", { code: null, timedOut: true }).exec);
  assert.deepEqual([slow.outcome, slow.retryable], ["failed", true]);
  assert.match(slow.error!, /Test Poster is still working after 20 minutes/);
});

// ---- the check ----

test("a check returns the plugin's own findings", async () => {
  const said = { ok: false, checks: [{ level: "fail", text: "No phone connected over USB" }, { level: "ok", text: "ffprobe" }] };
  const { exec, calls } = answering(JSON.stringify(said), { code: 1 });
  assert.deepEqual(await checkPlugin(plugin(), exec), said);
  assert.deepEqual(calls[0].args.slice(1), ["check", "--json"]);
});

test("a check that gives no answer is a failed check, never an ok one", async () => {
  for (const [stdout, more] of [["", { code: 1, stderr: "kaput" }], ["", { code: null, timedOut: true }], ['{"ok":true}', {}], ['{"ok":true,"checks":[{"level":"fail","text":"x"}]}', {}]] as const) {
    const r = await checkPlugin(plugin(), answering(stdout, more).exec);
    assert.equal(r.ok, false, stdout);
    assert.ok(r.checks.some((c) => c.level === "fail"));
  }
});

test("a real plugin program is run and answers", async () => {
  const dir = pluginDir();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "cli.ts"), `const [verb] = process.argv.slice(2);
if (verb === "check") console.log(JSON.stringify({ ok: true, checks: [{ level: "ok", text: "ready" }] }));
else console.log(JSON.stringify({ outcome: "posted", jobId: "j", url: null, urlError: process.argv.find((a) => a.startsWith("--caption=")), error: null, retryable: false, blockingJobId: null }));`);
  const p = new PluginRegistry(newStore()).add(dir);
  assert.deepEqual(await checkPlugin(p), { ok: true, checks: [{ level: "ok", text: "ready" }] });
  assert.equal((await postViaPlugin(p, req({ caption: 'a "b" %c%' }))).urlError, '--caption=a "b" %c%');
});
