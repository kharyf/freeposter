// Photo Style jobs: one photo + a style's slides → 1080x1920 JPEG slides, with the WanGP edit kept and reused.
import assert from "node:assert/strict";
import { copyFileSync, existsSync, readdirSync, readFileSync, rmSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { dataDir } from "../src/config.ts";
import { addAsset, assetPath } from "../src/edit/overlays/library.ts";
import { Fatal } from "../src/produce/adapters/errors.ts";
import { coverImage } from "../src/photo-styles/images.ts";
import { PhotoStyleJobs, type JobDeps, type JobView, type MakeInput } from "../src/photo-styles/jobs.ts";
import { ResourceStore } from "../src/resources/store.ts";
import { cleanOldEdits } from "../src/photo-styles/wangp-edit.ts";
import { probe } from "../src/media.ts";
import { makeVideo, newStore, tmp } from "./helpers.ts";

const dir = tmp();
const greenPng = makeVideo(dir, "green.png", ["-f", "lavfi", "-i", "color=c=green:s=200x200", "-frames:v", "1"]);
const photoPng = makeVideo(dir, "photo.png", ["-f", "lavfi", "-i", "testsrc2=s=800x600", "-frames:v", "1"]);
const editsDir = () => join(dataDir, "photo-styles", "edits");
const keptEdits = () => { try { return readdirSync(editsDir()).filter((n) => n.endsWith(".png")); } catch { return []; } };

let n = 0;
async function setup(extra: Partial<JobDeps> = {}) {
  const store = newStore();
  const resources = new ResourceStore(store);
  const add = async (setId: number, tag: string, src = photoPng) => {
    const copy = join(dir, `copy-${++n}.png`);
    copyFileSync(src, copy);
    const r = await resources.addFile(setId, copy, `${tag}.png`, { tag });
    if (typeof r === "string") throw new Error(r);
    return r;
  };
  const libPng = async (color: string) => {
    const f = makeVideo(dir, `lib-${++n}.png`, ["-f", "lavfi", "-i", `color=c=${color}:s=100x100`, "-frames:v", "1"]);
    const a = await addAsset(store, color + n, readFileSync(f));
    if (typeof a === "string") throw new Error(a);
    return a.sha256;
  };
  const calls: { prompt: string; model: string | undefined }[] = [];
  const edit: JobDeps["edit"] = async (_base, prompt, out, o) => {
    calls.push({ prompt, model: o.model?.() });
    await coverImage(greenPng, out);
  };
  const jobs = new PhotoStyleJobs({ resources, gpu: (fn) => fn(), edit, model: () => "test-model", dir: join(tmp(), "jobs"), ...extra });
  return { store, resources, add, libPng, calls, jobs };
}

async function settle(jobs: PhotoStyleJobs, id: string): Promise<JobView> {
  for (let i = 0; i < 600; i++) {
    const v = jobs.get(id)!;
    if (["ready", "failed", "cancelled"].includes(v.state)) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("job never settled");
}
async function until(jobs: PhotoStyleJobs, id: string, state: string) {
  for (let i = 0; i < 600; i++) {
    if (jobs.get(id)!.state === state) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`never reached ${state}; at ${jobs.get(id)!.state}`);
}
const imgLayer = (asset: string) => ({ type: "image", asset, anchor: "top-left", x: 0, y: 0, safe: false, width: 100 });
const input = (photo: number, slides: unknown, o: Partial<MakeInput> = {}): MakeInput =>
  ({ setId: 1, photoResourceId: photo, styleName: "Bubble wrap", prompt: "wrap it in bubble wrap " + Math.random(), slides, ...o });

test("the bubble-wrap series makes two slides", async () => {
  const s = await setup();
  const photo = await s.add(1, "cake");
  const a = await s.libPng("red"), b = await s.libPng("blue");
  const v0 = s.jobs.make(input(photo.id, [
    { source: { kind: "edited" }, layers: [imgLayer(a)] },
    { source: { kind: "zoom", of: 0, percent: 50 }, layers: [imgLayer(b)] },
  ], { prompt: "wrap it" }));
  assert.equal(v0.slides, 2);
  const v = await settle(s.jobs, v0.id);
  assert.equal(v.state, "ready", v.error ?? "");
  assert.equal(v.progress, 1);
  for (const i of [0, 1]) {
    const p = s.jobs.slidePath(v.id, i)!;
    assert.ok(existsSync(p));
    const info = await probe(p);
    assert.deepEqual([info.width, info.height], [1080, 1920]);
  }
  assert.equal(s.jobs.slidePath(v.id, 2), null);
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0].prompt, "wrap it");
});

test("a second make reuses the kept edit; Edit again runs WanGP again", async () => {
  const s = await setup();
  const photo = await s.add(1, "cake");
  const slides = [{ source: { kind: "edited" }, layers: [] }];
  const first = await settle(s.jobs, s.jobs.make(input(photo.id, slides, { prompt: "reuse me" })).id);
  assert.equal(first.state, "ready", first.error ?? "");
  assert.equal(first.editReused, false);
  const second = await settle(s.jobs, s.jobs.make(input(photo.id, slides, { prompt: "reuse me" })).id);
  assert.equal(second.state, "ready");
  assert.equal(second.editReused, true);
  assert.equal(s.calls.length, 1);
  const again = await settle(s.jobs, s.jobs.make(input(photo.id, slides, { prompt: "reuse me", editAgain: true })).id);
  assert.equal(again.state, "ready");
  assert.equal(again.editReused, false);
  assert.equal(s.calls.length, 2);
});

test("reusing a kept edit refreshes its age, so a series used every day isn't edited again after 30 days", async () => {
  const s = await setup();
  const photo = await s.add(1, "cake");
  const slides = [{ source: { kind: "edited" }, layers: [] }];
  const before = new Set(keptEdits());
  const first = await settle(s.jobs, s.jobs.make(input(photo.id, slides, { prompt: "kept for a month" })).id);
  assert.equal(first.state, "ready", first.error ?? "");
  const made = keptEdits().filter((n) => !before.has(n));
  assert.equal(made.length, 1);
  const kept = join(editsDir(), made[0]);
  const daysAgo = (d: number) => (Date.now() - d * 24 * 3600_000) / 1000;
  utimesSync(kept, daysAgo(29), daysAgo(29));
  const second = await settle(s.jobs, s.jobs.make(input(photo.id, slides, { prompt: "kept for a month" })).id);
  assert.equal(second.editReused, true);
  assert.ok(Date.now() - statSync(kept).mtimeMs < 3600_000, "used just now");
  cleanOldEdits(Date.now() + 2 * 24 * 3600_000);
  assert.ok(existsSync(kept), "29 days old plus 2 days, but used 2 days ago: kept");
});

test("no WanGP run when no slide is edited", async () => {
  const s = await setup({ model: () => "" });
  const photo = await s.add(1, "cake");
  const v = await settle(s.jobs, s.jobs.make(input(photo.id, [
    { source: { kind: "original" }, layers: [] },
    { source: { kind: "zoom", of: 0, percent: 30 }, layers: [] },
  ], { prompt: "" })).id);
  assert.equal(v.state, "ready", v.error ?? "");
  assert.equal(s.calls.length, 0);
});

test("an edited slide without a model fails before starting", async () => {
  const s = await setup({ model: () => "" });
  const photo = await s.add(1, "cake");
  assert.throws(() => s.jobs.make(input(photo.id, [{ source: { kind: "edited" }, layers: [] }])), /set a WanGP image-edit model in Setup/);
  assert.throws(() => s.jobs.make(input(photo.id, [{ source: { kind: "edited" } }], { prompt: "  " })), /prompt/);
  assert.equal(s.calls.length, 0);
});

test("a slide from another account set or a deleted photo is refused", async () => {
  const s = await setup();
  const photo = await s.add(1, "cake");
  const other = await s.add(2, "elsewhere");
  assert.throws(() => s.jobs.make(input(photo.id, [
    { source: { kind: "original" }, layers: [] },
    { source: { kind: "resource", resourceId: other.id }, layers: [] },
  ])), /slide 2: that image isn't in this account set/);
  assert.throws(() => s.jobs.make(input(other.id, [{ source: { kind: "original" }, layers: [] }])), /account set/);
  assert.throws(() => s.jobs.make(input(photo.id, [{ source: { kind: "zoom", of: 3, percent: 50 } }])), /slide 1:/);
  s.resources.remove(photo.id);
  assert.throws(() => s.jobs.make(input(photo.id, [{ source: { kind: "original" }, layers: [] }])), /the photo was deleted/);
  assert.throws(() => s.jobs.make(input(9999, [{ source: { kind: "original" }, layers: [] }])), /the photo was deleted/);
});

test("WanGP failure fails the job and keeps nothing", async () => {
  const before = keptEdits().length;
  const s = await setup({ edit: async () => { throw new Fatal("x: WanGP failed:\nboom"); } });
  const photo = await s.add(1, "cake");
  const v = await settle(s.jobs, s.jobs.make(input(photo.id, [{ source: { kind: "edited" }, layers: [] }])).id);
  assert.equal(v.state, "failed");
  assert.match(v.error!, /boom/);
  assert.equal(keptEdits().length, before);
  assert.equal(s.jobs.slidePath(v.id, 0), null);
});

test("cancel while waiting and while editing", async () => {
  const before = keptEdits().length;
  const waiting = await setup({
    gpu: (_fn, o) => new Promise((_r, reject) => {
      o.onWaiting?.(true);
      o.signal.addEventListener("abort", () => { o.onWaiting?.(false); reject(Object.assign(new Error("aborted"), { name: "AbortError" })); });
    }),
  });
  const p1 = await waiting.add(1, "cake");
  const j1 = waiting.jobs.make(input(p1.id, [{ source: { kind: "edited" }, layers: [] }]));
  await until(waiting.jobs, j1.id, "waiting-gpu");
  assert.equal(waiting.jobs.cancel(j1.id), true);
  assert.equal((await settle(waiting.jobs, j1.id)).state, "cancelled");
  assert.equal(waiting.calls.length, 0);

  let started = false;
  const editing = await setup({
    edit: async (_b, _p, out, o) => {
      await coverImage(greenPng, out); // a half-done result that must not be kept
      started = true;
      await new Promise((_r, reject) => o.signal.addEventListener("abort", () => reject(new Fatal("image edit: cancelled"))));
    },
  });
  const p2 = await editing.add(1, "cake");
  const j2 = editing.jobs.make(input(p2.id, [{ source: { kind: "edited" }, layers: [] }]));
  for (let i = 0; i < 600 && !started; i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(started);
  assert.equal(editing.jobs.cancel(j2.id), true);
  const v2 = await settle(editing.jobs, j2.id);
  assert.equal(v2.state, "cancelled");
  assert.equal(keptEdits().length, before);
  assert.equal(editing.jobs.cancel(j2.id), false);
});

test("a deleted library image is skipped with a note", async () => {
  const s = await setup();
  const photo = await s.add(1, "cake");
  const gone = await s.libPng("yellow");
  rmSync(assetPath(gone)!);
  const v = await settle(s.jobs, s.jobs.make(input(photo.id, [{ source: { kind: "original" }, layers: [imgLayer(gone)] }])).id);
  assert.equal(v.state, "ready", v.error ?? "");
  assert.equal(v.notes.length, 1);
  assert.match(v.notes[0], /^slide 1: /);
  assert.match(v.notes[0], /layer 1/);
});

test("Use these adds the slides as image resources in order", async () => {
  const s = await setup();
  const photo = await s.add(1, "cake");
  const other = await s.add(1, "plate");
  const v = await settle(s.jobs, s.jobs.make(input(photo.id, [
    { source: { kind: "original" }, layers: [] },
    { source: { kind: "resource", resourceId: other.id }, layers: [] },
  ])).id);
  assert.equal(v.state, "ready", v.error ?? "");
  const used = await s.jobs.use(v.id);
  assert.deepEqual(used.map((r) => r.name), ["Bubble wrap – cake – 1", "Bubble wrap – cake – 2"]);
  assert.ok(used.every((r) => r.kind === "image" && r.setId === 1));
  assert.ok(existsSync(s.jobs.slidePath(v.id, 0)!), "the job keeps its slides");
  await assert.rejects(s.jobs.use("nope"), /no such|ready/);
});

test("using a job twice adds its slides once and returns the same resources", async () => {
  const s = await setup();
  const photo = await s.add(1, "cake");
  const v = await settle(s.jobs, s.jobs.make(input(photo.id, [{ source: { kind: "original" }, layers: [] }, { source: { kind: "original" }, layers: [] }])).id);
  assert.equal(v.state, "ready", v.error ?? "");
  const [a, b] = await Promise.all([s.jobs.use(v.id), s.jobs.use(v.id)]);
  const c = await s.jobs.use(v.id);
  assert.deepEqual(b.map((r) => r.id), a.map((r) => r.id));
  assert.deepEqual(c.map((r) => r.id), a.map((r) => r.id));
  assert.equal(s.resources.list(1).filter((r) => r.name.startsWith("Bubble wrap – cake –")).length, 2);
});

test("a ready job keeps each slide's image from before its overlays", async () => {
  const s = await setup();
  const photo = await s.add(1, "cake");
  const red = await s.libPng("red");
  const v = await settle(s.jobs, s.jobs.make(input(photo.id, [
    { source: { kind: "edited" }, layers: [imgLayer(red)] },
    { source: { kind: "original" }, layers: [] },
    { source: { kind: "zoom", of: 0, percent: 50 }, layers: [] },
  ])).id);
  assert.equal(v.state, "ready", v.error ?? "");
  for (const i of [0, 1, 2]) {
    const p = s.jobs.prePath(v.id, i)!;
    assert.ok(p && existsSync(p), "slide " + i);
    const info = await probe(p);
    assert.deepEqual([info.width, info.height], [1080, 1920]);
  }
  assert.equal(s.jobs.prePath(v.id, 3), null);
  assert.equal(s.jobs.prePath(v.id, -1), null);
  assert.equal(s.jobs.prePath("nope", 0), null);
});

test("state goes waiting-gpu → editing → drawing → ready", async () => {
  const gate = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };
  const g1 = gate(), g2 = gate(), g3 = gate();
  const s = await setup({
    gpu: async (fn, o) => { o.onWaiting?.(true); await g1.p; o.onWaiting?.(false); return fn(); },
    edit: async (_b, _p, out) => { await g2.p; await coverImage(greenPng, out); },
    // an emoji layer makes drawing ask the fetcher, which holds it in "drawing"
    fetcher: async () => { await g3.p; return { ok: false, arrayBuffer: async () => new ArrayBuffer(0) }; },
  });
  const photo = await s.add(1, "cake");
  const j = s.jobs.make(input(photo.id, [{ source: { kind: "edited" }, layers: [{ type: "emoji", emoji: "🫧", anchor: "center", x: 0, y: 0, size: 200 }] }]));
  await until(s.jobs, j.id, "waiting-gpu");
  g1.open();
  await until(s.jobs, j.id, "editing");
  g2.open();
  await until(s.jobs, j.id, "drawing");
  g3.open();
  assert.equal((await settle(s.jobs, j.id)).state, "ready");
});

test("settled jobs are dropped after 24 hours", async () => {
  let now = Date.now();
  const s = await setup({ now: () => now });
  const photo = await s.add(1, "cake");
  const v = await settle(s.jobs, s.jobs.make(input(photo.id, [{ source: { kind: "original" }, layers: [] }])).id);
  const slide = s.jobs.slidePath(v.id, 0)!;
  now += 23 * 3600_000;
  assert.ok(s.jobs.get(v.id));
  now += 2 * 3600_000;
  assert.equal(s.jobs.get(v.id), undefined);
  assert.equal(existsSync(slide), false);
});

test("a folder that can't be removed never stops a job settling or escapes", async () => {
  let now = Date.now();
  const tried: string[] = [];
  const escaped: unknown[] = [];
  const onEscape = (e: unknown) => escaped.push(e);
  process.on("unhandledRejection", onEscape);
  process.on("uncaughtException", onEscape);
  try {
    // the constructor's wipe of the jobs folder fails too, and must not throw
    const s = await setup({
      now: () => now,
      remove: (p) => { tried.push(p); throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" }); },
      edit: async () => { throw new Fatal("x: WanGP failed:\nboom"); },
    });
    assert.equal(tried.length, 1);
    const photo = await s.add(1, "cake");
    const failed = await settle(s.jobs, s.jobs.make(input(photo.id, [{ source: { kind: "edited" }, layers: [] }])).id);
    assert.equal(failed.state, "failed");
    assert.match(failed.error!, /boom/);
    assert.equal(tried.length, 2, "the failed job's folder was tried");
    const ready = await settle(s.jobs, s.jobs.make(input(photo.id, [{ source: { kind: "original" }, layers: [] }])).id);
    assert.equal(ready.state, "ready", ready.error ?? "");
    // both jobs settled (settledAt set), so 24 h later get drops them without throwing
    now += 25 * 3600_000;
    assert.equal(s.jobs.get(ready.id), undefined);
    assert.equal(s.jobs.get(failed.id), undefined);
    assert.equal(tried.length, 4);
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(escaped, []);
  } finally {
    process.off("unhandledRejection", onEscape);
    process.off("uncaughtException", onEscape);
  }
});

const bubble = (prompt = "wrap it in bubble wrap " + Math.random()) => ({
  name: "BubbleWrap", prompt, slides: [{ source: { kind: "edited" }, layers: [] }, { source: { kind: "zoom", of: 0, percent: 50 }, layers: [] }],
});

test("renderFile returns one path per slide in order, in the caller's folder", async () => {
  const s = await setup();
  const out = tmp();
  const paths = await s.jobs.renderFile(photoPng, bubble(), { signal: new AbortController().signal, outDir: out });
  assert.deepEqual(paths, [join(out, "slide-1.jpg"), join(out, "slide-2.jpg")]);
  for (const p of paths) {
    const info = await probe(p);
    assert.deepEqual([info.width, info.height], [1080, 1920]);
  }
  assert.equal(s.calls.length, 1);
});

test("renderFile always edits again and keeps no edit", async () => {
  const s = await setup();
  const style = bubble();
  const before = keptEdits().length;
  await s.jobs.renderFile(photoPng, style, { signal: new AbortController().signal, outDir: tmp() });
  await s.jobs.renderFile(photoPng, style, { signal: new AbortController().signal, outDir: tmp() });
  assert.equal(s.calls.length, 2, "the same photo and prompt is edited twice");
  assert.equal(keptEdits().length, before, "nothing kept for reuse");
});

test("renderFile rejects with the edit's error", async () => {
  const s = await setup({ edit: async () => { throw new Fatal("WanGP fell over"); } });
  await assert.rejects(s.jobs.renderFile(photoPng, bubble(), { signal: new AbortController().signal, outDir: tmp() }), /WanGP fell over/);
});

test("renderFile honours abort", async () => {
  const s = await setup();
  const c = new AbortController();
  c.abort();
  await assert.rejects(s.jobs.renderFile(photoPng, bubble(), { signal: c.signal, outDir: tmp() }), (e: Error) => e.name === "AbortError");
});

test("renderFile refuses a style with a fixed image slide", async () => {
  const s = await setup();
  const style = { ...bubble(), slides: [{ source: { kind: "resource", resourceId: 1 }, layers: [] }] };
  await assert.rejects(s.jobs.renderFile(photoPng, style as never, { signal: new AbortController().signal, outDir: tmp() }), /can't hold a specific image/);
});

test("a prompt's tagged image goes to WanGP as image 2, and a tagged text resource is pasted in", async () => {
  const got: { prompt: string; refs: string[] }[] = [];
  const s = await setup({ edit: async (_base, prompt, out, o) => { got.push({ prompt, refs: (o as { refs?: string[] }).refs ?? [] }); await coverImage(greenPng, out); } });
  const photo = await s.add(1, "cake");
  const texture = await s.add(1, "texture");
  s.resources.addText(1, "Style", "shiny", "style");
  const made = s.jobs.make(input(photo.id, [{ source: { kind: "edited" }, layers: [] }], { prompt: "wrap it in @texture, @style" }));
  const v = await settle(s.jobs, made.id);
  assert.equal(v.state, "ready", v.error ?? "");
  assert.equal(got[0].prompt, "wrap it in image 2, shiny");
  assert.deepEqual(got[0].refs, [texture.path]);
});
