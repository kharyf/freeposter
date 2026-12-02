import "./isolated-home.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { probe } from "../src/media.ts";
import { Fatal } from "../src/produce/adapters/errors.ts";
import { cleanOldEdits, editImage, editKey, keptEditPath } from "../src/photo-styles/wangp-edit.ts";
import { dataDir } from "../src/config.ts";
import { makeVideo, tmp } from "./helpers.ts";

/**
 * Stands in for WanGP: records the settings it was given (as JSON lines in `log`), then per `mode`:
 *   ok      the dry run passes and the run writes a 512x904 edit.png into --output-dir
 *   silent  both runs exit 0 and write nothing
 *   refuse  the dry run prints "bad settings" and exits 1
 */
function fakeWanGP(mode: "ok" | "silent" | "refuse") {
  const dir = tmp();
  const log = join(dir, "log.jsonl");
  const script = join(dir, "fake-wgp.mjs");
  writeFileSync(script, `
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
const [mode, log, ...args] = process.argv.slice(2);
const dry = args.includes("--dry-run");
appendFileSync(log, JSON.stringify({ dry, settings: JSON.parse(readFileSync(args[args.indexOf("--process") + 1], "utf8")) }) + "\\n");
if (mode === "refuse" && dry) { console.log("checking...\\nbad settings"); process.exit(1); }
if (mode === "ok" && !dry) {
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=512x904", "-frames:v", "1", join(args[args.indexOf("--output-dir") + 1], "edit.png")]);
}
console.log(dry ? "[DRY-RUN] Validation complete. 1/1 task(s) valid." : "done");
`);
  return {
    command: (args: string[]) => ({ bin: process.execPath, args: [script, mode, log, ...args] }),
    runs: () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [],
  };
}

const basePhoto = () => makeVideo(tmp(), "base.png", ["-f", "lavfi", "-i", "testsrc2=size=1080x1920", "-frames:v", "1"]);
const opts = (command: (args: string[]) => { bin: string; args: string[] }) =>
  ({ dir: () => tmp(), model: () => "qwen_image_edit_plus2_20B", command, signal: new AbortController().signal });

test("editImage passes the photo, prompt and model to WanGP", async () => {
  const base = basePhoto();
  const fake = fakeWanGP("ok");
  const out = join(tmp(), "edited.png");
  await editImage(base, "Wrap the subject of this image in bubble wrap", out, opts(fake.command));
  const runs = fake.runs();
  assert.deepEqual(runs.map((r) => r.dry), [true, false], "checked with --dry-run, then run");
  const s = runs[1].settings;
  assert.equal(s.model_type, "qwen_image_edit_plus2_20B");
  assert.equal(s.prompt, "Wrap the subject of this image in bubble wrap");
  assert.deepEqual(s.image_refs, [base]);
  assert.equal(s.video_prompt_type, "KI", "the photo is the main subject being edited");
  assert.equal(s.batch_size, 1);
  const [w, h] = String(s.resolution).split("x").map(Number);
  assert.equal(w * 16, h * 9, `resolution ${s.resolution} is 9:16`);
  const p = await probe(out);
  assert.equal(p.width, 1080);
  assert.equal(p.height, 1920);
});

test("editImage fails with WanGP's last lines when no image is written", async () => {
  await assert.rejects(editImage(basePhoto(), "x", join(tmp(), "e.png"), opts(fakeWanGP("silent").command)),
    (e: Error) => e instanceof Fatal && /WanGP finished but wrote no image/.test(e.message));
});

test("editImage fails when the dry run refuses", async () => {
  await assert.rejects(editImage(basePhoto(), "x", join(tmp(), "e.png"), opts(fakeWanGP("refuse").command)),
    (e: Error) => e instanceof Fatal && /refused the settings[\s\S]*bad settings/.test(e.message));
});

test("editImage without a model says to set one in Setup", async () => {
  const fake = fakeWanGP("ok");
  await assert.rejects(editImage(basePhoto(), "x", join(tmp(), "e.png"), { ...opts(fake.command), model: () => "" }),
    (e: Error) => e instanceof Fatal && /set a WanGP image-edit model in Setup/.test(e.message));
  assert.equal(fake.runs().length, 0, "WanGP never ran");
});

test("kept edits: keyed by the photo, prompt and model, under data/photo-styles/edits", () => {
  const k = editKey("abc", "Wrap it", "qwen_image_edit_plus2_20B");
  assert.match(k, /^[0-9a-f]{64}$/);
  assert.notEqual(k, editKey("abc", "Wrap it", "flux_dev_kontext"));
  assert.notEqual(k, editKey("abd", "Wrap it", "qwen_image_edit_plus2_20B"));
  assert.notEqual(k, editKey("abc", "Wrap it!", "qwen_image_edit_plus2_20B"));
  assert.equal(keptEditPath(k), join(dataDir, "photo-styles", "edits", `${k}.png`));
});

test("cleanOldEdits keeps recent edits", () => {
  const old = keptEditPath(editKey("old", "p", "m"));
  const recent = keptEditPath(editKey("new", "p", "m"));
  mkdirSync(join(dataDir, "photo-styles", "edits"), { recursive: true });
  writeFileSync(old, "x");
  writeFileSync(recent, "x");
  const now = Date.now();
  const monthAgo = (now - 31 * 24 * 3600_000) / 1000;
  utimesSync(old, monthAgo, monthAgo);
  cleanOldEdits(now);
  assert.equal(existsSync(old), false);
  assert.equal(existsSync(recent), true);
});

test("a work folder that can't be removed (EBUSY) doesn't fail an edit that succeeded", async () => {
  const out = join(tmp(), "edited.png");
  const tried: string[] = [];
  const busy = (p: string) => { tried.push(p); throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" }); };
  await editImage(basePhoto(), "x", out, { ...opts(fakeWanGP("ok").command), remove: busy });
  assert.equal(tried.length, 1, "it tried to remove the work folder");
  assert.equal((await probe(out)).width, 1080);
});

test("a work folder that can't be removed doesn't replace WanGP's own error", async () => {
  const busy = () => { throw new Error("EBUSY: resource busy or locked"); };
  await assert.rejects(editImage(basePhoto(), "x", join(tmp(), "e.png"), { ...opts(fakeWanGP("silent").command), remove: busy }),
    (e: Error) => e instanceof Fatal && /WanGP finished but wrote no image/.test(e.message));
});
