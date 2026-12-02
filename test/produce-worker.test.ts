import "./isolated-home.ts";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import { config } from "../src/config.ts";
import { Fatal, Retryable, type Adapters, type ShotAdapter } from "../src/produce/adapters/index.ts";
import type { ProductionSpec, WanShot } from "../src/produce/spec.ts";
import { ProductionWorker } from "../src/produce/worker.ts";
import { makeVideo, newStore, tmp } from "./helpers.ts";

let clip: string;
before(() => { clip = makeVideo(tmp(), "clip.mp4", ["-f", "lavfi", "-i", "testsrc2=size=720x1280:rate=24", "-t", "3", "-c:v", "libx264", "-pix_fmt", "yuv420p"]); });

type Behaviour = (shotId: string, signal: AbortSignal) => Promise<void> | void;

/** Adapters that copy a test clip, after doing whatever `behave` says; counts renders and concurrent GPU runs. */
function fakes(behave: Behaviour = () => {}) {
  const stats = { renders: [] as string[], gpuNow: 0, gpuMax: 0 };
  const make = (kind: any, lane: "gpu" | "cpu"): ShotAdapter<any> => ({
    kind, lane, version: 1,
    health: async () => ({ ok: true, detail: "fake" }),
    async render(shot, ctx) {
      stats.renders.push(shot.id);
      if (lane === "gpu") stats.gpuMax = Math.max(stats.gpuMax, ++stats.gpuNow);
      try {
        await behave(shot.id, ctx.signal);
        const out = join(ctx.dir, "shot.mp4");
        copyFileSync(clip, out);
        return { path: out, durationSec: Math.min(2, shot.duration_sec ?? 2) };
      } finally {
        if (lane === "gpu") stats.gpuNow--;
      }
    },
  });
  const adapters = { hyperframes: make("hyperframes", "cpu"), remotion: make("remotion", "cpu"), wan: make("wan", "gpu"), blender: make("blender", "gpu"), file: make("file", "cpu"), edit: make("edit", "cpu") } as Adapters;
  return { adapters, stats };
}

const html = `<html><body><div data-composition-id="main" data-width="1080" data-height="1920" data-duration="2"></div></body></html>`;
const rawSpec = (prompt = "a phone") => ({
  shots: [
    { id: "intro", kind: "hyperframes", duration_sec: 2, html },
    { id: "hero", kind: "wan", duration_sec: 2, prompt },
    { id: "logo", kind: "blender", duration_sec: 2, template: "logo-spin", params: { text: "Hi" } },
    { id: "take", kind: "file", path: clip },
  ],
});

/** Ticks until the production settles (or the deadline passes). */
async function settle(w: ProductionWorker, id: number, ms = 60_000) {
  const end = Date.now() + ms;
  for (;;) {
    await w.tick();
    const p = w.productions.get(id)!;
    if (["ready", "failed", "cancelled"].includes(p.state) && !w.busy()) return p;
    if (Date.now() > end) throw new Error(`still ${p.state}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

test("one shot of each kind renders, assembles and reports ready", async () => {
  const saved = config.produce.webhookUrl;
  config.produce.webhookUrl = "http://localhost:8644/webhooks/freeposter";
  try {
    const store = newStore();
    const { adapters } = fakes();
    const w = new ProductionWorker(store, { adapters, dir: tmp() });
    const p = await w.create(rawSpec());
    const done = await settle(w, p.id);
    assert.equal(done.state, "ready", done.error ?? "");
    assert.ok(existsSync(done.outputPath!) && existsSync(done.previewPath!) && existsSync(done.thumbPath!));
    assert.ok(Math.abs(done.durationSec! - 8) < 0.2, `got ${done.durationSec}`);
    const event = store.outbox().find((e) => e.event === "production.ready")!;
    assert.match(JSON.parse(event.body).preview_url, new RegExp(`/api/productions/${p.id}/preview.mp4$`));
  } finally {
    config.produce.webhookUrl = saved;
  }
});

test("inputs are copied into the production, so later changes to the original don't matter", async () => {
  const w = new ProductionWorker(newStore(), { adapters: fakes().adapters, dir: tmp() });
  const p = await w.create(rawSpec());
  const take = p.spec.shots.find((s) => s.id === "take")!;
  assert.ok(take.kind === "file" && take.path !== clip && existsSync(take.path));
});

test("hyperframes and remotion assets are copied in under their own names, which the shot refers to", async () => {
  const w = new ProductionWorker(newStore(), { adapters: fakes().adapters, dir: tmp() });
  const logo = join(tmp(), "logo.png");
  writeFileSync(logo, "png");
  const p = await w.create({ shots: [
    { id: "card", kind: "remotion", duration_sec: 2, tsx: "export default () => null;", assets: [logo] },
    { id: "intro", kind: "hyperframes", duration_sec: 2, html, assets: [logo] },
  ] });
  for (const shot of p.spec.shots) {
    assert.ok(shot.kind === "remotion" || shot.kind === "hyperframes");
    assert.equal(shot.assets[0].name, "logo.png", shot.kind);
    assert.notEqual(shot.assets[0].path, logo, "copied in by content");
    assert.ok(existsSync(shot.assets[0].path));
  }
  // Revising re-reads the stored spec: the names survive it.
  await w.revise(p.id, { ...p.spec, title: "again" });
  const revised = w.productions.get(p.id)!.spec.shots;
  assert.deepEqual(revised.map((s) => (s.kind === "remotion" || s.kind === "hyperframes") && s.assets[0].name), ["logo.png", "logo.png"]);
});

test("a second production reuses cached renders", async () => {
  const store = newStore();
  const { adapters, stats } = fakes();
  const w = new ProductionWorker(store, { adapters, dir: tmp() });
  await settle(w, (await w.create(rawSpec())).id);
  const before = stats.renders.length;
  assert.equal((await settle(w, (await w.create(rawSpec())).id)).state, "ready");
  assert.equal(stats.renders.length, before, "nothing rendered twice");
});

test("the GPU lane never runs two shots at once", async () => {
  const { adapters, stats } = fakes(() => new Promise((r) => setTimeout(r, 100)));
  const w = new ProductionWorker(newStore(), { adapters, dir: tmp() });
  const raw = rawSpec();
  raw.shots.push({ id: "hero2", kind: "wan", duration_sec: 2, prompt: "another" } as any);
  await settle(w, (await w.create(raw)).id);
  assert.equal(stats.gpuMax, 1);
});

test("a retryable failure is retried, then gives up after three tries", async () => {
  let tries = 0;
  const { adapters } = fakes((id) => { if (id === "hero") { tries++; throw new Retryable("out of memory"); } });
  const w = new ProductionWorker(newStore(), { adapters, dir: tmp(), retryDelayMs: () => 0 });
  const done = await settle(w, (await w.create(rawSpec())).id);
  assert.equal(tries, 3);
  assert.equal(done.state, "failed");
  assert.match(done.error!, /hero: out of memory/);
});

test("a fatal failure fails the production at once, naming the shot", async () => {
  let tries = 0;
  const { adapters } = fakes((id) => { if (id === "intro") { tries++; throw new Fatal("missing_timeline_registry"); } });
  const w = new ProductionWorker(newStore(), { adapters, dir: tmp() });
  const done = await settle(w, (await w.create(rawSpec())).id);
  assert.equal(tries, 1);
  assert.equal(done.state, "failed");
  assert.match(done.error!, /intro: missing_timeline_registry/);
});

test("revise re-renders only the changed shot", async () => {
  const { adapters, stats } = fakes();
  const w = new ProductionWorker(newStore(), { adapters, dir: tmp() });
  const p = await w.create(rawSpec());
  await settle(w, p.id);
  stats.renders.length = 0;
  const r = await w.revise(p.id, rawSpec("a different phone"));
  assert.deepEqual(r.changed, ["hero"]);
  const done = await settle(w, p.id);
  assert.equal(done.state, "ready");
  assert.equal(done.revision, 2);
  assert.deepEqual(stats.renders, ["hero"]);
});

test("a result for a stale revision is ignored", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { adapters } = fakes((id) => (id === "hero" ? gate : undefined));
  const w = new ProductionWorker(newStore(), { adapters, dir: tmp() });
  const p = await w.create(rawSpec());
  await w.tick(); // hero starts and waits
  await w.revise(p.id, rawSpec("revised"));
  release();
  const done = await settle(w, p.id);
  assert.equal(done.revision, 2);
  assert.equal(done.state, "ready");
  const hero = w.productions.shots(p.id).find((s) => s.shotId === "hero")!;
  assert.equal(hero.revision, 2);
});

test("cancel stops the running tool", async () => {
  let aborted = false;
  const { adapters } = fakes((id, signal) => id === "hero" ? new Promise((_, fail) => signal.addEventListener("abort", () => { aborted = true; fail(new Error("cancelled")); })) : undefined);
  const w = new ProductionWorker(newStore(), { adapters, dir: tmp() });
  const p = await w.create(rawSpec());
  await w.tick();
  assert.equal(w.cancel(p.id), true);
  const done = await settle(w, p.id);
  assert.equal(done.state, "cancelled");
  assert.ok(aborted);
});

test("a restart picks up where it left off", async () => {
  const store = newStore();
  const dir = tmp();
  const first = new ProductionWorker(store, { adapters: fakes().adapters, dir });
  const p = await first.create(rawSpec());
  first.productions.claimShot("gpu"); // pretend this one was running when the app quit
  const second = new ProductionWorker(store, { adapters: fakes().adapters, dir });
  assert.equal((await settle(second, p.id)).state, "ready");
});

test("a revise that changes no shots still re-assembles", async () => {
  const { adapters, stats } = fakes();
  const w = new ProductionWorker(newStore(), { adapters, dir: tmp() });
  const p = await w.create(rawSpec());
  await settle(w, p.id);
  stats.renders.length = 0;
  const raw: any = rawSpec();
  raw.transitions = { default: { type: "crossfade", sec: 0.3 } };
  assert.deepEqual((await w.revise(p.id, raw)).changed, []);
  const done = await settle(w, p.id, 15_000);
  assert.equal(done.state, "ready");
  assert.equal(done.revision, 2);
  assert.deepEqual(stats.renders, []);
});

test("a presenter shot's voiceover and the music are copied by content: a new voiceover at the same path renders again", async () => {
  const w = new ProductionWorker(newStore(), { adapters: fakes().adapters, dir: tmp() });
  const d = tmp();
  const vo = join(d, "speech.wav"); // generateSpeech always writes <outDir>/speech.wav
  const music = join(d, "music.wav");
  const spec = (): ProductionSpec => ({
    version: 1, title: "", transitions: { default: { type: "cut", sec: 0 } }, sfx: [], captions: { source: "none" }, post: null,
    shots: [{ id: "host", kind: "wan", duration_sec: 2, prompt: "a host talking", negative_prompt: "", image: null, seed: 1, model: "infinitetalk", audio_guide: vo }],
    audio: { voiceover: vo, music },
  });
  writeFileSync(vo, "first take");
  writeFileSync(music, "track");
  const first = await w.stage(spec());
  writeFileSync(vo, "second take");
  const second = await w.stage(spec());
  assert.notEqual(first.plan[0].inputKey, second.plan[0].inputKey, "an old lip-sync must not be reused for a new voiceover");
  const shot = second.spec.shots[0] as WanShot;
  assert.notEqual(shot.audio_guide, vo, "the shot renders from the copied file, not the path generateSpeech overwrites");
  assert.equal(readFileSync(shot.audio_guide!, "utf8"), "second take");
  assert.notEqual(second.spec.audio.music, music);
  assert.equal(readFileSync(second.spec.audio.music!, "utf8"), "track");
});

test("while the GPU lane is lent (campaign speech or music), no GPU shot starts", async () => {
  const { adapters, stats } = fakes();
  const w = new ProductionWorker(newStore(), { adapters, dir: tmp() });
  let release!: () => void;
  const lent = w.borrowGpu(() => new Promise<string>((r) => { release = () => r("voiceover.wav"); }));
  assert.equal(await w.borrowGpu(async () => "second"), null, "one borrower at a time");
  const p = await w.create(rawSpec());
  for (let i = 0; i < 5; i++) { await w.tick(); await new Promise((r) => setTimeout(r, 20)); }
  assert.ok(!stats.renders.includes("hero") && !stats.renders.includes("logo"), `GPU shots ran while lent: ${stats.renders.join(",")}`);
  assert.ok(stats.renders.includes("intro"), "the CPU lane carries on");
  release();
  assert.deepEqual(await lent, { value: "voiceover.wav" });
  assert.equal((await settle(w, p.id)).state, "ready");
  assert.ok(stats.renders.includes("hero") && stats.renders.includes("logo"));
});

test("borrowGpu returns null while a GPU shot is running", async () => {
  let finish!: () => void;
  const gate = new Promise<void>((r) => { finish = r; });
  const { adapters } = fakes((id) => (id === "hero" ? gate : undefined));
  const w = new ProductionWorker(newStore(), { adapters, dir: tmp() });
  const p = await w.create({ shots: [{ id: "hero", kind: "wan", duration_sec: 2, prompt: "a phone" }] });
  await w.tick();
  assert.ok([...w.running.values()].some((r) => r.lane === "gpu"));
  let ran = false;
  assert.equal(await w.borrowGpu(async () => { ran = true; }), null);
  assert.equal(ran, false);
  finish();
  await settle(w, p.id);
  assert.deepEqual(await w.borrowGpu(async () => 1), { value: 1 });
});

/** rawSpec plus two more wan shots (distinct prompts, so nothing comes from the cache): three wan shots, one blender. */
const gpuHeavySpec = () => {
  const raw = rawSpec();
  raw.shots.push({ id: "hero2", kind: "wan", duration_sec: 2, prompt: "another" } as any, { id: "hero3", kind: "wan", duration_sec: 2, prompt: "a third" } as any);
  return raw;
};
const gpuIds = new Set(["hero", "hero2", "hero3", "logo"]);

/** Ticks until a GPU shot is running. */
async function gpuShotRunning(w: ProductionWorker) {
  for (let i = 0; i < 200 && ![...w.running.values()].some((r) => r.lane === "gpu"); i++) { await w.tick(); await new Promise((r) => setTimeout(r, 5)); }
  assert.ok([...w.running.values()].some((r) => r.lane === "gpu"), "a GPU shot is running");
}

test("a waiting GPU borrower goes before queued GPU shots", async () => {
  const { adapters, stats } = fakes((id) => (gpuIds.has(id) ? new Promise((r) => setTimeout(r, 200)) : undefined));
  const w = new ProductionWorker(newStore(), { adapters, dir: tmp() });
  const p = await w.create(gpuHeavySpec());
  await gpuShotRunning(w);
  let gpuRendersStarted = -1;
  const value = await w.waitForGpu(async () => { gpuRendersStarted = stats.renders.filter((id) => gpuIds.has(id)).length; return "edited"; }, { signal: new AbortController().signal });
  assert.equal(value, "edited");
  assert.equal(gpuRendersStarted, 1, "only the shot already running went first");
  assert.equal((await settle(w, p.id)).state, "ready");
  assert.equal(stats.gpuMax, 1);
});

test("waitForGpu never interrupts a running shot", async () => {
  const { adapters, stats } = fakes((id) => (gpuIds.has(id) ? new Promise((r) => setTimeout(r, 100)) : undefined));
  const w = new ProductionWorker(newStore(), { adapters, dir: tmp() });
  const p = await w.create(gpuHeavySpec());
  await gpuShotRunning(w);
  let gpuNow = -1;
  await w.waitForGpu(async () => { gpuNow = stats.gpuNow; }, { signal: new AbortController().signal });
  assert.equal(gpuNow, 0);
  assert.equal((await settle(w, p.id)).state, "ready");
});

test("borrowGpu yields to a waiter: null while one is queued", async () => {
  let finish!: () => void;
  const gate = new Promise<void>((r) => { finish = r; });
  const { adapters } = fakes((id) => (id === "hero" ? gate : undefined));
  const w = new ProductionWorker(newStore(), { adapters, dir: tmp() });
  const p = await w.create({ shots: [{ id: "hero", kind: "wan", duration_sec: 2, prompt: "a phone" }] });
  await gpuShotRunning(w);
  const controller = new AbortController();
  const waiting = w.waitForGpu(async () => {}, { signal: controller.signal });
  waiting.catch(() => {});
  assert.equal(w.gpuWaiters.length, 1);
  let ran = false;
  assert.equal(await w.borrowGpu(async () => { ran = true; }), null);
  assert.equal(ran, false);
  controller.abort();
  await assert.rejects(waiting);
  finish();
  await settle(w, p.id);
});

test("cancelling a waiter frees the lane", async () => {
  const { adapters, stats } = fakes((id) => (gpuIds.has(id) ? new Promise((r) => setTimeout(r, 100)) : undefined));
  const w = new ProductionWorker(newStore(), { adapters, dir: tmp() });
  const p = await w.create(gpuHeavySpec());
  await gpuShotRunning(w);
  const controller = new AbortController();
  let ran = false;
  const waits: boolean[] = [];
  const waiting = w.waitForGpu(async () => { ran = true; }, { signal: controller.signal, onWaiting: (b) => waits.push(b) });
  controller.abort();
  await assert.rejects(waiting, (err: Error) => err.name === "AbortError");
  assert.equal(w.gpuWaiters.length, 0, "left the queue");
  assert.equal((await settle(w, p.id)).state, "ready");
  assert.equal(ran, false, "fn never ran");
  assert.ok(["hero", "hero2", "hero3", "logo"].every((id) => stats.renders.includes(id)), stats.renders.join(","));
  assert.deepEqual(waits, [true, false]);
});

test("waitForGpu with an already aborted signal rejects without running", async () => {
  const w = new ProductionWorker(newStore(), { adapters: fakes().adapters, dir: tmp() });
  const controller = new AbortController();
  controller.abort();
  let ran = false;
  await assert.rejects(w.waitForGpu(async () => { ran = true; }, { signal: controller.signal }), (err: Error) => err.name === "AbortError");
  assert.equal(ran, false);
});

test("waitForGpu runs at once on an idle lane, and onWaiting reports only a real wait", async () => {
  const w = new ProductionWorker(newStore(), { adapters: fakes().adapters, dir: tmp() });
  const idle: boolean[] = [];
  assert.equal(await w.waitForGpu(async () => 7, { signal: new AbortController().signal, onWaiting: (b) => idle.push(b) }), 7);
  assert.deepEqual(idle, [], "no wait, no onWaiting");

  let finish!: () => void;
  const gate = new Promise<void>((r) => { finish = r; });
  const { adapters } = fakes((id) => (id === "hero" ? gate : undefined));
  const busy = new ProductionWorker(newStore(), { adapters, dir: tmp() });
  const p = await busy.create({ shots: [{ id: "hero", kind: "wan", duration_sec: 2, prompt: "a phone" }] });
  await gpuShotRunning(busy);
  const waits: boolean[] = [];
  let waitsWhenRun: boolean[] = [];
  const waiting = busy.waitForGpu(async () => { waitsWhenRun = [...waits]; }, { signal: new AbortController().signal, onWaiting: (b) => waits.push(b) });
  assert.deepEqual(waits, [true]);
  finish();
  await waiting;
  assert.deepEqual(waitsWhenRun, [true, false], "onWaiting(false) before fn runs");
  assert.deepEqual(waits, [true, false]);
  await settle(busy, p.id);
});

test("a waiter whose fn throws still frees the lane and shots resume", async () => {
  const { adapters, stats } = fakes((id) => (gpuIds.has(id) ? new Promise((r) => setTimeout(r, 50)) : undefined));
  const w = new ProductionWorker(newStore(), { adapters, dir: tmp() });
  const p = await w.create(gpuHeavySpec());
  await gpuShotRunning(w);
  await assert.rejects(w.waitForGpu(async () => { throw new Error("edit failed"); }, { signal: new AbortController().signal }), /edit failed/);
  assert.equal(w.gpuLent, false);
  assert.equal((await settle(w, p.id)).state, "ready");
  assert.ok(["hero", "hero2", "hero3", "logo"].every((id) => stats.renders.includes(id)));
  assert.deepEqual(await w.borrowGpu(async () => 1), { value: 1 });
});

test("createStaged takes a spec FreePoster built (internal fields too), copies its files and queues it", async () => {
  const store = newStore();
  const w = new ProductionWorker(store, { adapters: fakes().adapters, dir: tmp() });
  const d = tmp();
  const vo = join(d, "speech.wav");
  const music = join(d, "music.wav");
  writeFileSync(vo, "voice");
  writeFileSync(music, "track");
  const spec: ProductionSpec = {
    version: 1, title: "Plan", transitions: { default: { type: "cut", sec: 0 } }, sfx: [], captions: { source: "voiceover" }, post: null,
    shots: [{ id: "shot-1", kind: "wan", duration_sec: 2, prompt: "a calendar", negative_prompt: "", image: null, seed: 1000, model: "infinitetalk", audio_guide: vo }],
    audio: { voiceover: vo, music },
  };
  assert.throws(() => w.check(spec), "parseSpec refuses the internal fields");
  const p = await w.createStaged(spec);
  const saved = w.productions.get(p.id)!;
  assert.ok(["queued", "rendering"].includes(saved.state), saved.state);
  assert.equal(w.productions.shots(p.id).length, 1);
  assert.notEqual(saved.spec.audio.music, music);
  assert.equal(readFileSync(saved.spec.audio.music!, "utf8"), "track");
  assert.equal(readFileSync((saved.spec.shots[0] as WanShot).audio_guide!, "utf8"), "voice");
  w.stop();
});

test("a campaign's production.ready says FreePoster sends it for review itself", async () => {
  const store = newStore();
  const w = new ProductionWorker(store, { adapters: fakes().adapters, dir: tmp() });
  const p = await w.create(rawSpec());
  const { CampaignStore } = await import("../src/campaigns/store.ts");
  const task = new CampaignStore(store).addTask({ campaignId: 1, date: "2026-11-17", dayIndex: 2, instructionIndex: 0, kind: "make", productionId: p.id });
  await settle(w, p.id);
  const body = JSON.parse(store.outbox().find((e) => e.event === "production.ready")!.body);
  assert.equal(body.campaign_task_id, task);
  assert.match(body.summary, /FreePoster sends it for review itself; don't call request_review/);
});
