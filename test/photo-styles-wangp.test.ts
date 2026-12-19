import "./isolated-home.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { probe } from "../src/media.ts";
import { Fatal } from "../src/produce/adapters/errors.ts";
import { cleanOldEdits, editImage, editKey, keptEditPath } from "../src/photo-styles/wangp-edit.ts";
import { dataDir } from "../src/config.ts";
import { modelTakesReferences } from "../src/photo-styles/model.ts";
import { makeVideo, tmp } from "./helpers.ts";

/**
 * Stands in for WanGP: records the settings it was given (as JSON lines in `log`), then per `mode`:
 *   ok      the dry run passes and the run writes a 512x904 <output_filename>.png into --output-dir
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
const settings = JSON.parse(readFileSync(args[args.indexOf("--process") + 1], "utf8"));
appendFileSync(log, JSON.stringify({ dry, settings }) + "\\n");
if (mode === "refuse" && dry) { console.log("checking...\\nbad settings"); process.exit(1); }
if (mode === "ok" && !dry) {
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=512x904", "-frames:v", "1", join(args[args.indexOf("--output-dir") + 1], (settings.output_filename || "edit") + ".png")]);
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

test("drawImage sends the prompt, image_mode 1, the seed and 720x1280, with no image_refs", async () => {
  const { drawImage } = await import("../src/photo-styles/wangp-draw.ts");
  const fake = fakeWanGP("ok");
  const out = join(tmp(), "draw.png");
  const { seed } = await drawImage("a slice of pistachio cake on pure white", out, { dir: () => tmp(), model: () => "flux_krea", command: fake.command, signal: new AbortController().signal, seed: 4242 });
  assert.equal(seed, 4242);
  const s = fake.runs()[1].settings;
  assert.equal(s.model_type, "flux_krea");
  assert.equal(s.prompt, "a slice of pistachio cake on pure white");
  assert.equal(s.image_mode, 1);
  assert.equal(s.seed, 4242);
  assert.equal(s.resolution, "720x1280");
  assert.equal(s.image_refs, undefined);
  const p = await probe(out);
  assert.deepEqual([p.width, p.height], [1080, 1920]);
});

test("drawImage uses a fresh random seed each call when none is given", async () => {
  const { drawImage } = await import("../src/photo-styles/wangp-draw.ts");
  const fake = fakeWanGP("ok");
  const o = { dir: () => tmp(), model: () => "flux_krea", command: fake.command, signal: new AbortController().signal };
  const a = await drawImage("roses", join(tmp(), "a.png"), o);
  const b = await drawImage("roses", join(tmp(), "b.png"), o);
  assert.notEqual(a.seed, b.seed);
  const runs = fake.runs().filter((r) => !r.dry);
  assert.deepEqual(runs.map((r) => r.settings.seed), [a.seed, b.seed]);
  for (const sd of [a.seed, b.seed]) assert.ok(Number.isInteger(sd) && sd >= 1 && sd < 2 ** 31, String(sd));
});

test("drawImage with no text-to-image model fails saying so", async () => {
  const { drawImage } = await import("../src/photo-styles/wangp-draw.ts");
  await assert.rejects(drawImage("roses", join(tmp(), "x.png"), { dir: () => tmp(), model: () => "", signal: new AbortController().signal }),
    (e: Error) => e instanceof Fatal && /set a WanGP text-to-image model in Setup/.test(e.message));
});

test("wangpImageModel falls back to flux_krea only when WanGP has it", async () => {
  const { wangpImageModel, DEFAULT_IMAGE_MODEL } = await import("../src/produce/tools.ts");
  const { config } = await import("../src/config.ts");
  assert.equal(DEFAULT_IMAGE_MODEL, "flux_krea");
  const wan = tmp();
  const before = config.produce.wangpDir;
  try {
    config.produce.wangpDir = wan;
    writeFileSync(join(wan, "wgp.py"), "");
    assert.equal(wangpImageModel(), "");
    mkdirSync(join(wan, "defaults"), { recursive: true });
    writeFileSync(join(wan, "defaults", "flux_krea.json"), "{}");
    assert.equal(wangpImageModel(), "flux_krea");
  } finally { config.produce.wangpDir = before; }
});

test("editImage sends tagged reference images after the photo", async () => {
  const base = basePhoto();
  const ref = basePhoto();
  const fake = fakeWanGP("ok");
  await editImage(base, "wrap it in image 2", join(tmp(), "e.png"), { ...opts(fake.command), refs: [ref] });
  assert.deepEqual(fake.runs()[1].settings.image_refs, [base, ref]);
});

test("a kept edit's key changes with its reference images", () => {
  assert.equal(editKey("a", "p", "m"), editKey("a", "p", "m", []), "no references: the key it always had");
  assert.notEqual(editKey("a", "p", "m", ["r1"]), editKey("a", "p", "m"));
  assert.notEqual(editKey("a", "p", "m", ["r1"]), editKey("a", "p", "m", ["r2"]));
});

test("modelTakesReferences: the Qwen image-edit models and Flux Kontext do", () => {
  assert.equal(modelTakesReferences("qwen_image_edit_plus2_20B"), true);
  assert.equal(modelTakesReferences("flux_dev_kontext"), true);
  assert.equal(modelTakesReferences("flux_krea"), false);
});
