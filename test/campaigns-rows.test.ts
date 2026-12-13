import "./isolated-home.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { compileRows, isClaudeModel, isLemo, migrateRow, parseRows, rowIssues, type Row } from "../src/campaigns/rows.ts";
import type { Vocabulary } from "../src/campaigns/spec.ts";

const vocab: Vocabulary = {
  styles: [{ id: "Fancy", token: "fancy" }], types: [], hooks: [], angles: [], ctas: [], looks: [{ key: "lemo:ukiyo-e" }],
} as Vocabulary;
const pick = { pick: "random" };
const agent = (over: Record<string, unknown> = {}) => ({
  id: 1, quantity: 1, hook: pick, angle: pick, cta: pick, style: "lemo:ukiyo-e", model: null, type: null, time: "18:00", days: ["tue"], sec: 30,
  origin: "agent", text: "make it moody", ...over,
});
const create = (over: Record<string, unknown> = {}) => agent({ origin: "create", style: "Fancy", text: "", ...over });
const drive = (over: Record<string, unknown> = {}) => agent({ origin: "drive", style: "Fancy", text: "Clip", ...over });
const rows = (raw: unknown[], v = vocab) => {
  const r = parseRows(raw, v);
  assert.ok(r.ok, r.ok ? "" : r.problems.join("; "));
  return r.ok ? r.value : [];
};
/** The row's issues with this vocabulary, after checking it is left out of the schedule because of them. */
const issues = (raw: Record<string, unknown>, v: Vocabulary = vocab): string[] => {
  const [r] = rows([raw], { ...vocab, ...v });
  const out = rowIssues(r, v);
  if (out.length) assert.deepEqual(compileRows([r], v).days.tue, [], "left out of the schedule");
  return out;
};

test("isLemo and isClaudeModel", () => {
  assert.equal(isLemo("lemo:ukiyo-e"), true);
  assert.equal(isLemo("Fancy"), false);
  assert.equal(isLemo(null), false);
  assert.equal(isClaudeModel("claude:claude-opus-5-5"), true);
  assert.equal(isClaudeModel("openrouter:anthropic/claude-opus"), false);
  assert.equal(isClaudeModel(null), false);
});

test("an agent row compiles to a make instruction with its look", () => {
  const c = compileRows(rows([agent()]), vocab);
  const ins = c.days.tue[0] as any;
  assert.equal(ins.kind, "make");
  assert.equal(ins.look, "lemo:ukiyo-e");
  assert.equal(ins.style, null);
  assert.deepEqual(ins.post, { at: "18:00" });
  assert.equal(ins.instructions, "make it moody");
});

test("an Agent row compiles with no scripted flag", () => {
  const ins = compileRows(rows([agent()]), vocab).days.tue[0] as any;
  assert.equal("scripted" in ins, false);
  assert.equal("model" in ins, false, "a null model compiles with no model");
  const withModel = compileRows(rows([agent({ model: "claude:claude-sonnet-5-5" })]), vocab).days.tue[0] as any;
  assert.equal(withModel.model, "claude:claude-sonnet-5-5");
  assert.equal("scripted" in withModel, false);
});

test("an old agent row with a look parses with the look as its style, and warns", () => {
  const old: Record<string, unknown> = agent({ style: null, look: "lemo:ukiyo-e" });
  delete old.model;
  const r = parseRows([old], vocab);
  assert.ok(r.ok, r.ok ? "" : r.problems.join("; "));
  if (!r.ok) return;
  assert.equal(r.value[0].style, "lemo:ukiyo-e");
  assert.equal(r.value[0].model, null);
  assert.equal("look" in r.value[0], false);
  assert.deepEqual(r.warnings, ['row 1: "look" is now part of "style"; send the Lemo style as style']);
  assert.deepEqual(parseRows([agent()], vocab), { ok: true, value: rows([agent()]), warnings: [] });
});

test("migrateRow is idempotent and drops look", () => {
  const old = { ...agent({ style: "basic", look: "lemo:ukiyo-e" }) } as Record<string, unknown>;
  delete old.model;
  const once = migrateRow(old);
  assert.equal(once.style, "lemo:ukiyo-e");
  assert.equal(once.model, null);
  assert.equal("look" in once, false);
  assert.deepEqual(migrateRow(once), once);
  const plain = migrateRow({ ...create(), look: null, model: "claude:claude-opus-5-5" });
  assert.equal(plain.style, "Fancy");
  assert.equal(plain.model, "claude:claude-opus-5-5");
  assert.equal("look" in plain, false);
});

test("a Create row with a Lemo style compiles to a scripted make with the look and model", () => {
  const ins = compileRows(rows([create({ style: "lemo:ukiyo-e", model: "claude:claude-sonnet-5-5" })]), vocab).days.tue[0] as any;
  assert.equal(ins.kind, "make");
  assert.deepEqual({ style: ins.style, look: ins.look, scripted: ins.scripted, model: ins.model }, { style: null, look: "lemo:ukiyo-e", scripted: true, model: "claude:claude-sonnet-5-5" });
});

test("a Create row with a FreePoster style and a model compiles with the model", () => {
  const ins = compileRows(rows([create({ model: "chatgpt:default" })]), vocab).days.tue[0] as any;
  assert.equal(ins.style, "Fancy");
  assert.equal(ins.model, "chatgpt:default");
  assert.equal("look" in ins, false);
  assert.equal("scripted" in ins, false);
  const none = compileRows(rows([create()]), vocab).days.tue[0] as any;
  assert.equal("model" in none, false);
});

test("a model of an unknown provider is refused", () => {
  for (const model of ["acme:x", "claude", "claude:", "Claude:x", "claude:has space", 7]) {
    const r = parseRows([create({ model })], vocab);
    assert.equal(r.ok, false, String(model));
    assert.ok(!r.ok && r.problems.some((p) => /model/.test(p)), String(model));
  }
  assert.ok(parseRows([create({ model: "openrouter:anthropic/claude-opus" })], vocab).ok);
});

test("issue: an Agent row with no style", () => {
  assert.deepEqual(issues(agent({ style: null })), ["no editing style"]);
});

test("issue: an Agent row needs a Lemo style", () => {
  assert.deepEqual(issues(agent({ style: "Fancy" })), ["an Agent row needs a Lemo style or Pure Gameplay"]);
});

test("issue: an Agent row needs a Claude or Gemini model", () => {
  assert.deepEqual(issues(agent({ model: "openrouter:anthropic/claude-opus" })), ["an Agent row needs a Claude or Gemini model"]);
  assert.deepEqual(issues(agent({ model: "claude:claude-opus-5-5" })), []);
  assert.deepEqual(issues(agent({ model: "google:default" })), [], "Gemini through the Antigravity CLI makes it too");
  assert.deepEqual(issues(agent({ model: "openrouter:google/gemini-x" })), ["an Agent row needs a Claude or Gemini model"]);
});

test("a Create row with a Lemo style runs on a Gemini model", () => {
  assert.deepEqual(issues(create({ style: "lemo:ukiyo-e", model: "google:default" })), []);
});

test("issue: Lemo styles need a Claude or Gemini model", () => {
  assert.deepEqual(issues(create({ style: "lemo:ukiyo-e" })), ["Lemo styles need a Claude or Gemini model"]);
  assert.deepEqual(issues(create({ style: "lemo:ukiyo-e", model: "chatgpt:default" })), ["Lemo styles need a Claude or Gemini model"]);
});

test("issue: Drive videos can't use a Lemo style", () => {
  assert.deepEqual(issues(drive({ style: "lemo:ukiyo-e" })), ["Drive videos can't use a Lemo style"]);
});

test("issue: Lemo-Opuscar isn't installed on this computer", () => {
  assert.deepEqual(issues(agent(), { ...vocab, looks: [] }), ["Lemo-Opuscar isn't installed on this computer"]);
});

test("issue: a Lemo style no longer in Lemo-Opuscar", () => {
  const [gone] = rows([agent({ style: "lemo:old" })]);
  assert.deepEqual(rowIssues(gone, vocab), ["lemo:old is no longer in Lemo-Opuscar"]);
  assert.deepEqual(rowIssues(gone), [], "without a vocabulary the catalogue isn't checked");
  assert.deepEqual(compileRows([gone], vocab).days.tue, []);
});

test("issue: a model that isn't available", () => {
  const v = { ...vocab, models: ["claude:claude-opus-5-5"] };
  assert.deepEqual(issues(create({ model: "chatgpt:default" }), v), ["chatgpt:default isn't available; pick another model"]);
  assert.deepEqual(issues(agent({ model: "claude:claude-sonnet-5-5" }), v), ["claude:claude-sonnet-5-5 isn't available; pick another model"]);
  assert.deepEqual(issues(create({ model: "claude:claude-opus-5-5" }), v), []);
  // With models to pick from, a row with none is refused on save and shown as not running yet.
  const noModel = parseRows([create({ model: null })], { ...vocab, ...v });
  assert.equal(noModel.ok, false, "no model isn't a choice while there are models");
  assert.ok(!noModel.ok && noModel.problems.some((p) => p.includes("no model picked")), noModel.ok ? "" : noModel.problems.join("; "));
  assert.deepEqual(issues(create({ model: null }), { ...vocab, models: [] }), [], "with nothing on offer a model-less row is fine");
  assert.deepEqual(issues(create({ model: "chatgpt:default" })), [], "without models the availability isn't checked");
});

test("issue: a model the user turned off under AI Providers is refused on save", () => {
  const on = ["claude:claude-opus-5-5", "claude:claude-sonnet-5-5"];
  const off = { ...vocab, models: on, disabledModels: ["claude:claude-sonnet-5-5"] };
  const r = parseRows([create({ model: "claude:claude-sonnet-5-5" })], off);
  assert.equal(r.ok, false, "a turned-off model can't be saved");
  assert.ok(!r.ok && r.problems.some((p) => p.includes("turned off under AI Providers")), r.ok ? "" : r.problems.join("; "));
  // The model still runs when it's on, and turning one off never blocks a Drive row (it has no model).
  assert.equal(parseRows([create({ model: "claude:claude-sonnet-5-5" })], { ...vocab, models: on }).ok, true);
  assert.equal(parseRows([drive({ model: null })], off).ok, true, "a Drive row makes nothing, so its model isn't asked for");
  // Disconnecting a provider doesn't block saving: the model just isn't in `models` any more, and rowIssues says so.
  assert.deepEqual(issues(create({ model: "claude:claude-sonnet-5-5" }), { ...vocab, models: on.slice(0, 1) }),
    ["claude:claude-sonnet-5-5 isn't available; pick another model"]);
});

test("rowIssues for agent rows", () => {
  assert.ok(rowIssues(rows([agent({ sec: null })])[0]).includes("no length"));
});

test("style null is only for agent rows", () => {
  const r = parseRows([create({ style: null })], vocab);
  assert.equal(r.ok, false);
  assert.ok(!r.ok && r.problems.some((p) => /style must be one of/.test(p)));
  const bad = parseRows([agent({ style: "nope" })], vocab);
  assert.equal(bad.ok, false);
});

test("rows saved before looks and models existed still parse", () => {
  const old: Record<string, unknown> = create();
  delete old.model;
  const [r] = rows([old]);
  assert.equal(r.model, null);
  assert.equal((r as Row & { look?: unknown }).look, undefined);
});

test("a style with a colon that isn't a Lemo style is refused like any unknown style", () => {
  for (const style of ["lemo-opuscar:impasto", "looks:impasto"]) {
    const r = parseRows([create({ style, model: "claude:claude-opus-5-5" })], vocab);
    assert.equal(r.ok, false, style);
    if (!r.ok) assert.deepEqual(r.problems, ['row 1: style must be one of the editing styles (Fancy) or a Lemo style like "lemo:ukiyo-e"']);
  }
  assert.equal(parseRows([create({ style: "lemo:impasto", model: "claude:claude-opus-5-5" })], vocab).ok, true);
});

test("parseRows refuses a row with no time or no days, naming it by its id", () => {
  const r = parseRows([create({ id: 12, time: null }), create({ id: 13, days: [] })], vocab);
  assert.equal(r.ok, false);
  assert.deepEqual(!r.ok && r.problems, ["row 000000c: needs a post time", "row 000000d: needs at least one day"]);
  const n = parseRows([create({ id: null, time: null })], vocab);
  assert.deepEqual(!n.ok && n.problems, ["row 1: needs a post time"]);
});

test("parseRows takes null or negative ids as new rows and refuses unknown positive ids", () => {
  const ok = parseRows([create({ id: null }), create({ id: -5 }), create({ id: 3 })], vocab, new Set([3]));
  assert.ok(ok.ok);
  assert.deepEqual(ok.ok && ok.value.map((r) => r.id), [-1, -5, 3]);
  const bad = parseRows([create({ id: 9 })], vocab, new Set([3]));
  assert.equal(bad.ok, false);
  assert.match(!bad.ok ? bad.problems[0] : "", /id 0000009 isn't a row of this campaign; send null for a new row/);
  const dup = parseRows([create({ id: -2 }), create({ id: -2 })], vocab);
  assert.equal(dup.ok, false);
});

test("parseRows names ids in hex, as the ID column shows them", () => {
  const bad = parseRows([create({ id: 26 })], vocab, new Set([3]));
  assert.match(!bad.ok ? bad.problems[0] : "", /id 000001a isn't a row of this campaign/);
  const dup = parseRows([create({ id: 26 }), create({ id: 26 })], vocab, new Set([26]));
  assert.match(!dup.ok ? dup.problems.join(";") : "", /id 000001a is used twice/);
});

test("secondary model: parsed, defaulted to null, and compiled into the make instruction", () => {
  const [r] = rows([create({ model: "chatgpt:default", secondaryModel: "claude:claude-opus-5-5" })]);
  assert.equal(r.secondaryModel, "claude:claude-opus-5-5");
  const ins = compileRows([r], vocab).days.tue[0] as any;
  assert.equal(ins.secondaryModel, "claude:claude-opus-5-5");
  const [old] = rows([create({ model: "chatgpt:default" })]);
  assert.equal(old.secondaryModel, null, "a row saved before secondary models has none");
  assert.equal("secondaryModel" in (compileRows([old], vocab).days.tue[0] as any), false);
  assert.equal(migrateRow({ origin: "create" }).secondaryModel, null);
});

test("secondary model: refused when it isn't a model id, is a WanGP model, is turned off, or repeats the primary", () => {
  const bad = (over: Record<string, unknown>, v: Vocabulary = vocab) => {
    const r = parseRows([create({ model: "chatgpt:default", ...over })], v);
    assert.equal(r.ok, false, JSON.stringify(over));
    return r.ok ? "" : r.problems.join("; ");
  };
  assert.match(bad({ secondaryModel: "acme:x" }), /secondaryModel must be a model id/);
  assert.match(bad({ secondaryModel: "wangp:t2v_2_2" }), /secondaryModel is the AI that writes the video/);
  assert.match(bad({ secondaryModel: "claude:claude-sonnet-5-5" }, { ...vocab, disabledModels: ["claude:claude-sonnet-5-5"] }), /turned off under AI Providers/);
  assert.match(bad({ secondaryModel: "chatgpt:default" }), /secondary model is the same as the primary/);
  assert.ok(parseRows([drive({ secondaryModel: null })], vocab).ok, "a Drive row has none");
});

test("issue: a film row's secondary model must be Claude or Gemini, and one not on offer isn't available", () => {
  assert.deepEqual(issues(agent({ model: "claude:claude-opus-5-5", secondaryModel: "chatgpt:default" })), ["the secondary model must be a Claude or Gemini model"]);
  assert.deepEqual(issues(create({ style: "lemo:ukiyo-e", model: "claude:claude-opus-5-5", secondaryModel: "chatgpt:default" })), ["the secondary model must be a Claude or Gemini model"]);
  assert.deepEqual(issues(agent({ model: "claude:claude-opus-5-5", secondaryModel: "google:default" })), []);
  assert.deepEqual(issues(create({ model: "claude:claude-opus-5-5", secondaryModel: "chatgpt:default" })), [], "a FreePoster-style Create row's script can be written by any model");
  const v = { ...vocab, models: ["claude:claude-opus-5-5"] };
  assert.deepEqual(issues(create({ model: "claude:claude-opus-5-5", secondaryModel: "chatgpt:default" }), v), ["chatgpt:default isn't available; pick another secondary model"]);
});

test("accepts {pick:\"none\"} for hook, angle and cta", () => {
  const none = { pick: "none" };
  const [r] = rows([create({ hook: none, angle: none, cta: none })]);
  assert.deepEqual([r.hook, r.angle, r.cta], [none, none, none]);
  const [ins] = compileRows([r], vocab).days.tue;
  assert.ok(ins.kind === "make");
  assert.deepEqual([ins.hook, ins.angle, ins.cta], [none, none, none]);
});

test("none with extra keys is refused", () => {
  const r = parseRows([create({ hook: { pick: "none", id: 3 } })], vocab);
  assert.equal(r.ok, false);
  assert.ok(!r.ok && r.problems.some((p) => p.includes('hook: only "pick" is allowed with none')), JSON.stringify(r));
});

const photoVocab = { ...vocab, styles: [...vocab.styles, { id: "slideshow", token: "Slideshow", photos: true }], photoStyles: [{ id: "ps_bubble", name: "BubbleWrap" }] } as Vocabulary;
const slide = (over: Record<string, unknown> = {}) => create({ style: "slideshow", photoStyle: "ps_bubble", sec: 7, text: "A random dessert or flower", ...over });

test("photoStyle is accepted on a Create Slideshow row and compiled into the instruction", () => {
  const [r] = rows([slide()], photoVocab);
  assert.equal(r.photoStyle, "ps_bubble");
  const [ins] = compileRows([r], photoVocab).days.tue;
  assert.ok(ins.kind === "make");
  assert.equal(ins.photoStyle, "ps_bubble");
  assert.equal(ins.sec, 7);
});

test("photoStyle is refused on a non-Slideshow, Lemo, Drive or Agent row", () => {
  for (const bad of [create({ photoStyle: "ps_bubble" }), create({ style: "lemo:ukiyo-e", photoStyle: "ps_bubble" }), drive({ style: "slideshow", photoStyle: "ps_bubble" }), agent({ photoStyle: "ps_bubble" })]) {
    const r = parseRows([bad], photoVocab);
    assert.equal(r.ok, false, JSON.stringify(bad));
    assert.ok(!r.ok && r.problems.some((p) => p.includes("photoStyle only goes on a Create row with a Slideshow style")), JSON.stringify(r));
  }
});

test("an unknown photoStyle is refused", () => {
  const r = parseRows([slide({ photoStyle: "ps_x" })], photoVocab);
  assert.ok(!r.ok && r.problems.some((p) => p.includes("no Photo Style with id ps_x")), JSON.stringify(r));
});

test("rowIssues reports a row whose Photo Style was deleted, and it leaves the schedule", () => {
  const [r] = rows([slide()], photoVocab);
  const gone = { ...photoVocab, photoStyles: [] };
  assert.deepEqual(rowIssues(r, gone), ["its Photo Style was deleted; pick another"]);
  assert.deepEqual(compileRows([r], gone).days.tue, []);
});

test("a Photo Style row's sec is seconds (5-300)", () => {
  assert.equal(rows([slide({ sec: 7 })], photoVocab)[0].sec, 7);
  assert.equal(rows([slide({ sec: 120 })], photoVocab)[0].sec, 120);
  const r = parseRows([slide({ sec: 4 })], photoVocab);
  assert.ok(!r.ok && r.problems.some((p) => p.includes("seconds from 5 to 300")), JSON.stringify(r));
});

test("a Slideshow row without a Photo Style still counts photos", () => {
  const r = parseRows([slide({ photoStyle: null, sec: 36 })], photoVocab);
  assert.ok(!r.ok && r.problems.some((p) => p.includes("number of photos from 1 to 35")), JSON.stringify(r));
  assert.equal(rows([slide({ photoStyle: null, sec: 3 })], photoVocab)[0].photoStyle, null);
});

test("an old row without photoStyle migrates to null", () => {
  assert.equal(migrateRow({ ...create() }).photoStyle, null);
  assert.equal(rows([create()])[0].photoStyle, null);
});
