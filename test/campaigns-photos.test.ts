import "./isolated-home.ts";
import assert from "node:assert/strict";
import { copyFileSync, readdirSync, readFileSync, rmSync } from "node:fs";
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
import { account, json, makeVideo, mockFetch, newStore, pluginDir, tmp } from "./helpers.ts";
import { PluginRegistry } from "../src/plugins/registry.ts";
import { ExternalStore } from "../src/resources/external.ts";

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

// ---- a Photo Style row: each post draws a new subject and runs the style on it ----

async function drawSetup(o: { draw?: (prompt: string, out: string) => Promise<{ seed: number }>; render?: (base: string, out: string) => Promise<string[]>; noStyle?: boolean } = {}) {
  const base = await setup();
  const { addPhotoStyle, deletePhotoStyle } = await import("../src/photo-styles/store.ts");
  const { config } = await import("../src/config.ts");
  const sounds = tmp();
  makeVideo(sounds, "pop.mp3", ["-f", "lavfi", "-i", "sine=frequency=330", "-t", "3"]);
  config.soundsDir = sounds;
  const style = addPhotoStyle(base.store, { name: "BubbleWrap", prompt: "Wrap it in bubble wrap", slides: [{ source: { kind: "edited" }, layers: [] }, { source: { kind: "zoom", of: 0, percent: 50 }, layers: [] }] });
  const drawn: { prompt: string; out: string; seed: number }[] = [];
  const rendered: { base: string; style: string; outDir: string }[] = [];
  const subjects: string[] = [];
  const recentSeen: string[][] = [];
  const told: (string | undefined)[] = [];
  let seed = 100;
  let n = 0;
  const worker = new CampaignWorker({
    store: base.store, productions: (base.worker as any).productions, reviews: base.reviews, ai: {} as never, now: () => TUE, random: () => 0.5,
    writeScript: async (_d, _c, _t, instructions, _m, opts) => {
      told.push(instructions);
      recentSeen.push(opts?.subject?.recent ?? []);
      const subject = `subject ${++n}`;
      subjects.push(subject);
      return { lines: ["a"], shots: [{ prompt: "p", sec: 4 }], caption: "Bubble wrapped", title: "Wrapped", musicPrompt: "m", subject };
    },
    drawImage: async (prompt, out) => {
      const r = o.draw ? await o.draw(prompt, out) : (copyFileSync(pngPath, out), { seed: seed++ });
      drawn.push({ prompt, out, seed: r.seed });
      return r;
    },
    photoStyles: {
      renderFile: async (b, st, ro) => {
        rendered.push({ base: b, style: st.name, outDir: ro.outDir });
        if (o.render) return o.render(b, ro.outDir);
        return [1, 2].map((i) => { const p = join(ro.outDir, `slide-${i}.jpg`); copyFileSync(pngPath, p); return p; });
      },
    },
    dir: tmp(),
  });
  if (o.noStyle) deletePhotoStyle(base.store, style.id);
  const tick = async () => { await worker.tick(); await worker.idle(); };
  return { ...base, worker, tick, style, drawn, rendered, subjects, recentSeen, told };
}

test("a Photo Style row draws a subject, styles it and posts it as a video", async () => {
  const s = await drawSetup();
  s.campaign({ photoStyle: s.style.id, sec: 7, sound: "pop", instructions: "A random dessert or flower. Never a person." });
  await s.tick();
  const t = s.only();
  assert.equal(t.state, "reviewing", t.error ?? "");
  assert.equal(s.drawn.length, 1);
  assert.match(s.drawn[0].prompt, /^subject 1, /);
  assert.match(s.drawn[0].prompt, /pure white background/);
  assert.equal(s.rendered[0].base, s.drawn[0].out, "the style runs on the drawn image");
  assert.equal(s.rendered[0].style, "BubbleWrap");
  const c = t.choices as any;
  assert.equal(c.subject, "subject 1");
  assert.equal(c.seed, 100);
  assert.equal(c.photos.items.length, 2);
  assert.deepEqual(s.audio, [], "no voiceover or music");
  await s.tick(); // the slideshow video is made and its review asked for
  await s.reviews.tick();
  const r = s.reviews.reviews.get(s.cs.task(t.id)!.reviewId!)!;
  assert.equal(r.state, "pending", r.error ?? "");
  assert.equal(r.subjectKind, "file", "posted as a video with the sound");
  const { probe } = await import("../src/media.ts");
  const p = await probe(r.masterPath!);
  assert.ok(Math.abs(p.durationSec - 7) < 0.3, `the video is ${p.durationSec}s, not the row's 7`);
});

test("the drawing is saved before the style runs, and a restart styles it without drawing again", async () => {
  let savedDuringStyle: unknown;
  let s!: Awaited<ReturnType<typeof drawSetup>>;
  s = await drawSetup({
    render: async (_b, out) => {
      savedDuringStyle ??= (s.only().choices as any).drawn;
      return [1, 2].map((i) => { const p = join(out, `slide-${i}.jpg`); copyFileSync(pngPath, p); return p; });
    },
  });
  s.campaign({ photoStyle: s.style.id, sec: 7, instructions: "flowers" });
  await s.tick();
  const t = s.only();
  assert.equal(t.state, "reviewing", t.error ?? "");
  assert.deepEqual(savedDuringStyle, { path: s.drawn[0].out, seed: 100, subject: "subject 1" });
  // What a restart in the middle of styling leaves: still rendering, no photos yet.
  s.cs.updateTask(t.id, { state: "rendering", choices: { ...(t.choices as any), photos: undefined } });
  await s.tick();
  const again = s.cs.task(t.id)!;
  assert.equal(again.state, "reviewing", again.error ?? "");
  assert.equal(s.drawn.length, 1, "not drawn again");
  assert.equal(s.rendered.length, 2);
  assert.equal(s.rendered[1].base, s.drawn[0].out, "styled from the saved drawing");
  assert.equal((again.choices as any).seed, 100);
});

test("a saved drawing whose file is gone is drawn again", async () => {
  const s = await drawSetup();
  s.campaign({ photoStyle: s.style.id, sec: 7, instructions: "flowers" });
  await s.tick();
  const t = s.only();
  rmSync(s.drawn[0].out);
  s.cs.updateTask(t.id, { state: "rendering", choices: { ...(t.choices as any), photos: undefined } });
  await s.tick();
  assert.equal(s.cs.task(t.id)!.state, "reviewing", s.cs.task(t.id)!.error ?? "");
  assert.equal(s.drawn.length, 2);
  assert.notEqual(s.rendered[1].base, s.drawn[0].out);
});

/** A campaign with one Photo Style instruction per post time, all on Tuesday, in the order given. */
function photoStyleCampaign(s: Awaited<ReturnType<typeof drawSetup>>, times: string[]) {
  const makes = times.map((at): MakeInstruction => ({
    kind: "make", count: 1, style: "slideshow", hook: { pick: "random" }, angle: { pick: "random" }, cta: { pick: "random" }, types: [],
    post: { at }, source: "row", photoStyle: s.style.id, sec: 7, instructions: "flowers",
  }));
  const days = { ...Object.fromEntries(DAYS.map((d) => [d, []])), tue: makes } as unknown as CompiledCampaign["days"];
  const id = s.cs.create({ name: "Lane", text: "", accountSetId: null, defaultPostTimes: ["18:00"] });
  s.cs.confirm(id, { version: 1, days, rules: [] });
  return id;
}
const taskOf = (path: string) => Number(/task-(\d+)/.exec(path)![1]);
const later = () => new Promise((r) => setTimeout(r, 5));

test("Photo Style posts draw and style one at a time, earliest slot first", async () => {
  const events: string[] = [];
  const s = await drawSetup({
    draw: async (_p, out) => { events.push(`draw:${taskOf(out)}`); await later(); copyFileSync(pngPath, out); return { seed: 1 }; },
    render: async (b, out) => {
      events.push(`render:${taskOf(b)}`);
      await later();
      return [1, 2].map((i) => { const p = join(out, `slide-${i}.jpg`); copyFileSync(pngPath, p); return p; });
    },
  });
  const id = photoStyleCampaign(s, ["18:00", "09:30"]);
  await s.tick();
  const tasks = s.cs.tasksOn(id, "2026-11-17");
  const evening = tasks.find((t) => (t.choices as any).postTime === "18:00")!;
  const morning = tasks.find((t) => (t.choices as any).postTime === "09:30")!;
  assert.ok(evening.id < morning.id, "the later slot's task was made first");
  assert.deepEqual(events, [`draw:${morning.id}`, `render:${morning.id}`, `draw:${evening.id}`, `render:${evening.id}`]);
  assert.ok(tasks.every((t) => s.cs.task(t.id)!.state === "reviewing"));
});

test("a failed Photo Style post frees the lane for the next", async () => {
  let first = true;
  const s = await drawSetup({
    render: async (_b, out) => {
      if (first) { first = false; throw new Error("WanGP fell over"); }
      return [1, 2].map((i) => { const p = join(out, `slide-${i}.jpg`); copyFileSync(pngPath, p); return p; });
    },
  });
  const id = photoStyleCampaign(s, ["09:30", "18:00"]);
  await s.tick();
  const states = s.cs.tasksOn(id, "2026-11-17").map((t) => [(t.choices as any).postTime, t.state, t.error]);
  assert.deepEqual(states.map((x) => x.slice(0, 2)).sort(), [["09:30", "failed"], ["18:00", "reviewing"]]);
});

test("the writer is shown the campaign's recent subjects", async () => {
  const s = await drawSetup();
  const id = s.campaign({ photoStyle: s.style.id, sec: 7, sound: "pop", instructions: "flowers" });
  s.cs.addTask({ campaignId: id, date: "2026-11-10", dayIndex: 2, instructionIndex: 0, copy: 0, kind: "make", choices: { subject: "red roses" } } as never);
  await s.tick();
  assert.deepEqual(s.recentSeen[0], ["red roses"]);
});

test("fails when its Photo Style was deleted", async () => {
  const s = await drawSetup({ noStyle: true });
  s.campaign({ photoStyle: s.style.id, sec: 7, sound: "pop", instructions: "flowers" });
  await s.tick();
  const t = s.only();
  assert.equal(t.state, "failed");
  assert.match(t.error!, /Photo Style was deleted/);
  assert.equal(s.drawn.length, 0);
});

test("fails when no text-to-image model is set, saying so", async () => {
  const { Fatal } = await import("../src/produce/adapters/errors.ts");
  const s = await drawSetup({ draw: async () => { throw new Fatal("set a WanGP text-to-image model in Setup"); } });
  s.campaign({ photoStyle: s.style.id, sec: 7, sound: "pop", instructions: "flowers" });
  await s.tick();
  const t = s.only();
  assert.equal(t.state, "failed");
  assert.match(t.error!, /set a WanGP text-to-image model in Setup/);
});

test("a draw failure fails the task and never uses tagged images", async () => {
  const s = await drawSetup({ render: async () => { throw new Error("WanGP fell over"); } });
  await s.image("front");
  s.campaign({ photoStyle: s.style.id, sec: 7, sound: "pop", instructions: "flowers @front" });
  await s.tick();
  const t = s.only();
  assert.equal(t.state, "failed");
  assert.match(t.error!, /WanGP fell over/);
  assert.equal((t.choices as any).photos, undefined, "no tagged image stands in");
});

test("redo makes a new subject and new images", async () => {
  const s = await drawSetup();
  s.campaign({ photoStyle: s.style.id, sec: 7, sound: "pop", instructions: "flowers" });
  await s.tick();
  await s.tick();
  await s.reviews.tick();
  const t = s.only();
  const out = await s.reviews.redo(s.cs.task(t.id)!.reviewId!, { via: "window", reason: null, note: "try another" });
  assert.ok(out.ok, out.message);
  await s.tick(); // the redo is seen: back to the start
  await s.tick(); // a new script, subject and drawing
  const again = s.cs.task(t.id)!;
  assert.equal(again.state, "reviewing", again.error ?? "");
  assert.deepEqual(s.subjects, ["subject 1", "subject 2"]);
  assert.equal(s.drawn.length, 2);
  assert.notEqual(s.drawn[0].seed, s.drawn[1].seed);
  assert.equal(s.rendered.length, 2);
  assert.notEqual(s.rendered[0].outDir, s.rendered[1].outDir, "the first attempt's files aren't reused");
  assert.equal((again.choices as any).subject, "subject 2");
});

test("a slideshow video's redo is FreePoster's to make: no agent is asked for it", async () => {
  const s = await drawSetup();
  s.campaign({ photoStyle: s.style.id, sec: 7, sound: "pop", instructions: "flowers" });
  await s.tick();
  await s.tick();
  await s.reviews.tick();
  const reviewId = s.cs.task(s.only().id)!.reviewId!;
  assert.equal(s.reviews.reviews.get(reviewId)!.subjectKind, "file", "a slideshow is reviewed as a video file");
  const out = await s.reviews.redo(reviewId, { via: "window", reason: null, note: "try another" });
  assert.ok(out.ok, out.message);
  const ev = JSON.parse(s.store.eventByKey(`review.redo:${reviewId}`)!.body);
  assert.equal(ev.handled_by, "freeposter");
  assert.match(ev.summary, /FreePoster is redoing it itself/);
  assert.deepEqual(s.reviews.agentTodo().map((r) => r.id), [], "it never shows as waiting for an agent");
});

test("a Slideshow row with a sound posts a video, and its caption is written for one", async () => {
  const s = await drawSetup();
  s.campaign({ photoStyle: s.style.id, sec: 7, sound: "pop", instructions: "A random dessert or flower" });
  await s.tick();
  assert.doesNotMatch(s.told[0]!, /This is a photo carousel post/);
  assert.match(s.told[0]!, /short video of still images set to music/);
  assert.match(s.told[0]!, /A random dessert or flower/);
});

// ---- a campaign's Phone sound: its Slideshow rows post as photos carrying it ----

async function phoneSetup(o: { plugin: string } = { plugin: "test-poster" }) {
  const s = await drawSetup();
  s.store.upsertAccount(account("tiktok"));
  const id = s.campaign({ photoStyle: s.style.id, sec: 7, sound: "pop", instructions: "flowers" });
  new PluginRegistry(s.store).add(pluginDir());
  s.cs.setPluginSound(id, "Mackenzie");
  s.cs.setPlugin(id, o.plugin);
  return { ...s, id };
}

test("a phone sound replaces the row's sound: the slideshow posts as photos carrying it", async () => {
  const s = await phoneSetup();
  await s.tick();
  const t = s.only();
  assert.equal(t.state, "reviewing", t.error ?? "");
  assert.match(s.told[0]!, /This is a photo carousel post/);
  assert.doesNotMatch(s.told[0]!, /short video of still images set to music/);
  await s.tick(); // the review is asked for
  await s.reviews.tick();
  const r = s.reviews.reviews.get(s.cs.task(t.id)!.reviewId!)!;
  assert.equal(r.state, "pending", r.error ?? "");
  assert.equal(r.subjectKind, "photos");
  assert.equal(r.draft.tiktok!.phoneSound, "Mackenzie");
  assert.equal(r.draft.sound, undefined);
  assert.equal(r.draft.viaPlugin, true, "no R2 photo hosting is needed: the phone posts local files");
  assert.ok(r.draft.accountIds.some((id) => s.store.account(id)!.platform === "tiktok"));
  assert.deepEqual(readdirSync(join((s.worker as any).dir, `task-${t.id}`)).filter((f) => f.endsWith(".mp4")), [], "no slideshow video was made");
});

test("a phone sound needs a plugin", async () => {
  const s = await phoneSetup({ plugin: "" });
  await s.tick();
  await s.tick();
  const t = s.only();
  assert.equal(t.state, "failed");
  assert.match(t.error!, /Phone sound \(Mackenzie\) is added by a plugin: choose one for the campaign, or clear the Phone sound/);
});

test("a phone sound needs TikTok ticked for the plugin", async () => {
  const s = await phoneSetup();
  s.cs.setPluginPlatforms(s.id, ["instagram"]);
  await s.tick();
  await s.tick();
  const t = s.only();
  assert.equal(t.state, "failed");
  assert.match(t.error!, /Phone sound \(Mackenzie\) is added on TikTok: tick TikTok beside Use Test Poster, or clear the Phone sound/);
});

test("photos skip R2 hosting only when every platform that pulls them by URL goes through the phone", async () => {
  const s = await phoneSetup();
  s.store.upsertAccount(account("instagram"));
  await s.tick();
  await s.tick();
  await s.reviews.tick();
  const t = s.only();
  assert.match(t.error ?? s.reviews.reviews.get(s.cs.task(t.id)!.reviewId!)?.error ?? "", /photo hosting \(R2\)/, "Instagram still pulls the photos from R2");
});

test("a redo of a phone-sound slideshow keeps the sound", async () => {
  const s = await phoneSetup();
  await s.tick();
  await s.tick();
  await s.reviews.tick();
  const t = s.only();
  const out = await s.reviews.redo(s.cs.task(t.id)!.reviewId!, { via: "window", reason: null, note: "try another" });
  assert.ok(out.ok, out.message);
  await s.tick(); // the redo is seen
  await s.tick(); // a new subject and drawing
  await s.tick(); // its review
  await s.reviews.tick();
  const again = s.cs.task(t.id)!;
  assert.equal(again.state, "reviewing", again.error ?? "");
  const r = s.reviews.reviews.get(again.reviewId!)!;
  assert.equal(r.subjectKind, "photos");
  assert.equal(r.draft.tiktok!.phoneSound, "Mackenzie");
});

test("a plugin's photo review can be approved with no R2 photo hosting", async () => {
  const s = await phoneSetup();
  await s.tick();
  await s.tick();
  await s.reviews.tick();
  const { config } = await import("../src/config.ts");
  assert.equal(config.r2.bucket, "", "R2 is not configured");
  const t = s.only();
  const reviewId = s.cs.task(t.id)!.reviewId!;
  const out = await s.reviews.approve(reviewId, { via: "window" });
  assert.ok(out.ok, out.message);
  await s.tick();
  assert.equal(s.cs.task(t.id)!.state, "scheduled", s.cs.task(t.id)!.error ?? "");
});

// A photo draft that doesn't go through a plugin still needs R2: see test/photo-posts.test.ts ("checkDraft needs R2 for TikTok, Instagram and Facebook but not for X").

const pngBody = () => { const b = readFileSync(pngPath); return new Response(new Uint8Array(b), { status: 200, headers: { "content-length": String(b.length) } }); };

test("a Slideshow row picks from internal images and an external Drive folder's images, in tagged order", async () => {
  const s = await setup();
  const beach = await s.image("beach");
  s.store.saveDriveTokens({ accessToken: "tok", refreshToken: "r", expiresAt: Date.now() + 3_600_000 }, "me@example.com");
  new ExternalStore(s.store).add({ type: "folder", slug: "trip", link: "https://drive.google.com/drive/folders/1AbCdEfGhIjK" });
  const m = mockFetch((url) => {
    if (url.includes("/files?")) return json({ files: ["1", "2", "3"].map((n) => ({ id: `tripfile00${n}`, name: `${n}.png`, mimeType: "image/png", size: "100", md5Checksum: `m${n}` })) });
    return pngBody();
  });
  try {
    s.campaign({ sec: 2, instructions: "@beach @trip" });
    await s.tick();
    const t = s.only();
    assert.equal(t.state, "reviewing", t.error ?? "");
    const items = (t.choices as any).photos.items as { resourceId: number; path: string }[];
    assert.equal(items.length, 2);
    assert.equal(items[0].resourceId, beach.id, "tagged order: the internal image first");
    assert.equal(items[1].resourceId, 0, "an external image has no resource id");
    assert.match(items[1].path, /external/);
  } finally { m.restore(); }
});

test("a Slideshow row tagging an external Video fails, naming it", async () => {
  const s = await setup();
  new ExternalStore(s.store).add({ type: "video", slug: "clip", link: "https://example.com/clip.mp4" });
  s.campaign({ sec: 1, instructions: "@clip" });
  await s.tick();
  const t = s.only();
  assert.equal(t.state, "failed");
  assert.match(t.error!, /@clip is a video: a Slideshow row posts images only/);
  assert.deepEqual(s.asked, [], "no caption is written for a row that can't post");
});

test("a Slideshow row with no tags posts the Autorun instructions' images", async () => {
  const s = await setup();
  const beach = await s.image("beach");
  const id = s.campaign({ sec: 1, instructions: "nice photos please" });
  s.cs.setAutorunInstructions(id, "use @beach");
  await s.tick();
  const t = s.only();
  assert.equal(t.state, "reviewing", t.error ?? "");
  assert.deepEqual((t.choices as any).photos.items.map((i: { resourceId: number }) => i.resourceId), [beach.id]);
});
