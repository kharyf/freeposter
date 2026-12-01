import "./isolated-home.ts";
import assert from "node:assert/strict";
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { defaultSetId } from "../src/accounts.ts";
import { compileRows, parseRows } from "../src/campaigns/rows.ts";
import type { Script } from "../src/campaigns/script.ts";
import { DAYS, type CompiledCampaign, type MakeInstruction } from "../src/campaigns/spec.ts";
import { CampaignStore } from "../src/campaigns/store.ts";
import { CampaignWorker } from "../src/campaigns/worker.ts";
import type { Vocabulary } from "../src/campaigns/spec.ts";
import { publishers } from "../src/platforms/index.ts";
import { ProductionStore } from "../src/produce/store.ts";
import { ResourceStore } from "../src/resources/store.ts";
import { ReviewService } from "../src/review/service.ts";
import { account, makeVideo, newStore, tmp } from "./helpers.ts";

process.env.TZ = "America/New_York";
/** Tuesday 17 November 2026, 08:00 local */
const TUE = new Date(2026, 10, 17, 8).getTime();
const src = tmp();
const pngPath = makeVideo(src, "pic.png", ["-f", "lavfi", "-i", "testsrc2=size=640x800", "-frames:v", "1"]);

// ---- the table: a Slideshow row's length is a number of photos ----

const vocab = { styles: [{ id: "basic", token: "basic" }, { id: "slideshow", token: "slideshow", photos: true }], types: [], hooks: [], angles: [], ctas: [], looks: [] } as unknown as Vocabulary;
const row = (over: Record<string, unknown>) => ({
  id: 1, quantity: 1, hook: { pick: "random" }, angle: { pick: "random" }, cta: { pick: "random" }, style: "slideshow", model: null, videoModel: null,
  type: null, time: "18:00", days: ["tue"], sec: 1, origin: "create", text: "@front", ...over,
});

test("a Slideshow row's length is 1 to 35 photos; any other row's is 5 to 300 seconds", () => {
  assert.ok(parseRows([row({ sec: 1 })], vocab).ok, "one photo");
  assert.ok(parseRows([row({ sec: 35 })], vocab).ok, "35 photos");
  const tooMany = parseRows([row({ sec: 36 })], vocab);
  assert.ok(!tooMany.ok && /1 to 35/.test(tooMany.problems.join()), "36 photos is too many");
  const short = parseRows([row({ style: "basic", sec: 1 })], vocab);
  assert.ok(!short.ok && /seconds from 5 to 300/.test(short.problems.join()), "a video row still takes seconds");
  // A Drive row records its video's seconds whatever its style.
  assert.ok(!parseRows([row({ origin: "drive", text: "Clip", sec: 1 })], vocab).ok);
});

// ---- the worker: a Slideshow row posts its tagged images as a photo post ----

async function setup() {
  const store = newStore();
  store.upsertAccount(account("x"));
  store.upsertAccount(account("youtube"));
  const cs = new CampaignStore(store);
  cs.addEntry({ kind: "hook", name: "h", text: "Stop scrolling" });
  cs.addEntry({ kind: "angle", name: "a", text: "Your week is a mess" });
  cs.addEntry({ kind: "cta", name: "c", text: "Come in today" });
  const rs = new ResourceStore(store);
  const setId = defaultSetId(store);
  const image = async (tag: string) => {
    const copy = join(tmp(), `${tag}.png`);
    copyFileSync(pngPath, copy);
    const r = await rs.addFile(setId, copy, `${tag}.png`, { tag });
    if (typeof r === "string") throw new Error(r);
    return r;
  };
  const reviews = new ReviewService(store, { publishers, runner: { tick() {} }, dir: tmp() });
  const ps = new ProductionStore(store);
  const staged: unknown[] = [];
  const productions = {
    productions: ps,
    createStaged: async (spec: never) => { staged.push(spec); return ps.create(spec, []); },
    borrowGpu: async <T>(fn: () => Promise<T>) => ({ value: await fn() }),
  };
  const asked: { targetSec?: number; instructions?: string }[] = [];
  const script: Script = { lines: ["a"], shots: [{ prompt: "p", sec: 4 }], caption: "Our three best tables", title: "Tables", musicPrompt: "m" };
  const audio: string[] = [];
  const worker = new CampaignWorker({
    store, productions, reviews, ai: {} as never, now: () => TUE, random: () => 0.5,
    speech: async () => { audio.push("speech"); return pngPath; },
    music: async () => { audio.push("music"); return pngPath; },
    writeScript: async (_deps, _choice, targetSec, instructions) => { asked.push({ targetSec, instructions }); return script; },
    dir: tmp(),
  });
  const campaign = (ins: Partial<MakeInstruction>) => {
    const make: MakeInstruction = {
      kind: "make", count: 1, style: "slideshow", hook: { pick: "random" }, angle: { pick: "random" }, cta: { pick: "random" }, types: [],
      post: { at: "18:00" }, source: "row", ...ins,
    };
    const days = { ...Object.fromEntries(DAYS.map((d) => [d, []])), tue: [make] } as unknown as CompiledCampaign["days"];
    const id = cs.create({ name: "Photos", text: "", accountSetId: null, defaultPostTimes: ["18:00"] });
    cs.confirm(id, { version: 1, days, rules: [] });
    return id;
  };
  const tick = async () => { await worker.tick(); await worker.idle(); };
  const only = () => cs.tasksIn(["queued", "scripting", "rendering", "editing", "reviewing", "scheduled", "failed"])[0];
  return { store, cs, rs, image, reviews, staged, asked, audio, worker, campaign, tick, only };
}

test("a Slideshow row posts the images its instructions tag, as a photo post, with no video made", async () => {
  const s = await setup();
  const front = await s.image("front");
  const menu = await s.image("menu");
  s.campaign({ sec: 2, instructions: "Show off @front and @menu" });
  await s.tick();
  const t = s.only();
  assert.equal(t.state, "reviewing", t.error ?? "");
  // No voiceover, music, production or edit: only the caption was written, told it's for photos, with no seconds.
  assert.deepEqual(s.audio, []);
  assert.deepEqual(s.staged, []);
  assert.equal(t.editId, null);
  assert.equal(s.asked[0].targetSec, undefined);
  assert.match(s.asked[0].instructions!, /photo carousel/);
  assert.doesNotMatch(s.asked[0].instructions!, /@front/);
  assert.deepEqual((t.choices as any).photos.items.map((i: { resourceId: number }) => i.resourceId), [front.id, menu.id]);

  await s.tick(); // the review is asked for
  await s.reviews.tick();
  const r = s.reviews.reviews.get(s.cs.task(t.id)!.reviewId!)!;
  assert.equal(r.state, "pending", r.error ?? "");
  assert.equal(r.subjectKind, "photos");
  // YouTube can't take photos: only the X account is asked.
  assert.deepEqual(r.draft.accountIds.map((id) => s.store.account(id)!.platform), ["x"]);
  const out = await s.reviews.approve(r.id, { via: "window" });
  assert.ok(out.ok, out.message);
  await s.tick();
  const placed = s.cs.task(t.id)!;
  assert.equal(placed.state, "scheduled", placed.error ?? "");
  const post = s.store.post(placed.postId!)!;
  assert.deepEqual(post.photos!.items.map((i) => i.resourceId), [front.id, menu.id]);
  assert.equal(post.caption, "Our three best tables");
});

test("a Slideshow row of length 1 posts one of its tagged images", async () => {
  const s = await setup();
  await s.image("a");
  await s.image("b");
  await s.image("c");
  s.campaign({ sec: 1, instructions: "@a @b @c" });
  await s.tick();
  const t = s.only();
  assert.equal(t.state, "reviewing", t.error ?? "");
  assert.equal((t.choices as any).photos.items.length, 1);
});

test("a Slideshow row with no tagged image fails, saying to tag one", async () => {
  const s = await setup();
  s.campaign({ sec: 1, instructions: "nice photos please" });
  await s.tick();
  const t = s.only();
  assert.equal(t.state, "failed");
  assert.match(t.error!, /@tag/);
  assert.deepEqual(s.asked, [], "no caption is written for a row that can't post");
});

test("a Slideshow row's tag that isn't an image fails, naming it", async () => {
  const s = await setup();
  const note = s.rs.addText(defaultSetId(s.store), "Note", "hello", "note");
  assert.notEqual(typeof note, "string", typeof note === "string" ? note : "");
  s.campaign({ sec: 1, instructions: "@note" });
  await s.tick();
  const t = s.only();
  assert.equal(t.state, "failed");
  assert.match(t.error!, /@note is text: a Slideshow row posts images only/);
  assert.deepEqual(s.asked, [], "no caption is written for a row that can't post");
});

test("a Slideshow table row compiles with its count and instructions", () => {
  const r = parseRows([row({ sec: 3, text: "@front @menu @bar" })], vocab);
  assert.ok(r.ok);
  const ins = compileRows(r.ok ? r.value : [], vocab).days.tue[0] as MakeInstruction;
  assert.equal(ins.sec, 3);
  assert.equal(ins.instructions, "@front @menu @bar");
});
