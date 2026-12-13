import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import { parseRows, rowIssues as serverRowIssues, type Row } from "../src/campaigns/rows.ts";
import type { Vocabulary } from "../src/campaigns/spec.ts";

const g: any = { structuredClone };
vm.runInNewContext(readFileSync("public/campaign-rows.js", "utf8"), g);
const R = g.FreePosterRows;
/** Results come from another realm, so compare them as plain JSON. */
const j = (x: unknown) => JSON.parse(JSON.stringify(x));

const lemo = (key: string, name: string, category: string) => ({ key, name, description: `about ${name}`, category, needsImageGen: false });
const ctx = (over: any = {}) => ({
  styles: [{ id: "bold", name: "Bold" }, { id: "calm", name: "Calm" }],
  lemo: [lemo("lemo:ukiyo-e", "Ukiyo-e", "Painting"), lemo("lemo:impasto", "Impasto", "Painting"), lemo("lemo:teardown", "Teardown", "Explainer")],
  lemoInstalled: true,
  models: [
    { provider: "claude", label: "Claude", models: [{ id: "claude:claude-opus-5-5", name: "Opus 5.5" }, { id: "claude:claude-sonnet-5-5", name: "Sonnet 5.5" }] },
    { provider: "openrouter", label: "OpenRouter", models: [{ id: "openrouter:anthropic/claude-x", name: "Claude X" }] },
  ],
  defaultClaude: "claude:claude-opus-5-5",
  defaultStyle: "bold",
  ...over,
});
const row = (over: any = {}) => ({
  id: 1, quantity: 1, hook: { pick: "random" }, angle: { pick: "random" }, cta: { pick: "random" }, style: "bold", type: null, time: "09:00",
  days: ["Monday"], sec: 30, origin: "create", model: null, text: "", ...over,
});
const change = (r: any, f: string, v: any, c = ctx()) => j(R.applyChange(r, f, v, c));
const OPUS = "claude:claude-opus-5-5";

test("isLemo and isClaudeModel", () => {
  assert.equal(R.isLemo("lemo:x"), true);
  assert.equal(R.isLemo("bold"), false);
  assert.equal(R.isLemo(null), false);
  assert.equal(R.isClaudeModel(OPUS), true);
  assert.equal(R.isClaudeModel("openrouter:anthropic/claude-x"), false);
  assert.equal(R.isClaudeModel(null), false);
});

test("the Model column shows only when a row is Create or Agent", () => {
  assert.equal(R.showModelColumn([row({ origin: "drive" })]), false);
  assert.equal(R.showModelColumn([]), false);
  assert.equal(R.showModelColumn([row({ origin: "drive" }), row({ origin: "create" })]), true);
  assert.equal(R.showModelColumn([row({ origin: "agent" })]), true);
});

test("a Drive row offers only FreePoster edits", () => {
  const out = j(R.styleGroups(row({ origin: "drive" }), ctx()));
  assert.deepEqual(out, [{ label: "FreePoster edits", options: [{ value: "bold", label: "Bold" }, { value: "calm", label: "Calm" }] }]);
});

test("a Create row with Claude lists Lemo styles by category, sorted by name", () => {
  const out = j(R.styleGroups(row({ model: OPUS }), ctx()));
  assert.deepEqual(out.map((x: any) => x.label), ["FreePoster edits", "Lemo-Opuscar films (Claude): Explainer", "Lemo-Opuscar films (Claude): Painting"]);
  assert.deepEqual(out[2].options, [
    { value: "lemo:impasto", label: "Impasto", title: "about Impasto" },
    { value: "lemo:ukiyo-e", label: "Ukiyo-e", title: "about Ukiyo-e" },
  ]);
});

test("a Create row without a Claude model offers no Lemo styles at all (hidden, not greyed out)", () => {
  for (const model of ["openrouter:anthropic/claude-x", null]) {
    const out = j(R.styleGroups(row({ model }), ctx()));
    assert.deepEqual(out.map((x: any) => x.label), ["FreePoster edits"], String(model));
    assert.equal(out[0].options.some((o: any) => o.disabled), false);
  }
  const claude = j(R.styleGroups(row({ model: OPUS }), ctx()));
  assert.deepEqual(claude.map((x: any) => x.label), ["FreePoster edits", "Lemo-Opuscar films (Claude): Explainer", "Lemo-Opuscar films (Claude): Painting"]);
  assert.equal(claude.some((x: any) => x.options.some((o: any) => o.disabled)), false);
});

test("a saved Lemo style the row can no longer offer stays shown as its value, not greyed out", () => {
  const out = j(R.styleGroups(row({ origin: "drive", style: "lemo:ukiyo-e" }), ctx()));
  assert.deepEqual(out.at(-1).options.at(-1), { value: "lemo:ukiyo-e", label: "Ukiyo-e", selected: true });
});

test("the Agent origin is offered only while Claude is connected, or when the row already is one", () => {
  const values = (r: any, c: any) => j(R.originOptions(r, c)).map((o: any) => o.value);
  const noClaude = ctx({ models: ctx().models.filter((p: any) => p.provider !== "claude") });
  assert.deepEqual(values(row(), ctx()), ["create", "drive", "agent"]);
  assert.deepEqual(values(row(), noClaude), ["create", "drive"]);
  assert.deepEqual(values(row({ origin: "agent" }), noClaude), ["create", "drive", "agent"]);
  assert.equal(R.claudeConnected(ctx()), true);
  assert.equal(R.claudeConnected(noClaude), false);
});

test("Lemo styles without a category go in an unsuffixed group after the categorised ones", () => {
  const c = ctx({ lemo: [lemo("lemo:loose", "Loose", null as unknown as string), lemo("lemo:teardown", "Teardown", "Explainer")] });
  const on = j(R.styleGroups(row({ model: OPUS }), c));
  assert.deepEqual(on.map((x: any) => x.label), ["FreePoster edits", "Lemo-Opuscar films (Claude): Explainer", "Lemo-Opuscar films (Claude)"]);
  assert.deepEqual(on[2].options, [{ value: "lemo:loose", label: "Loose", title: "about Loose" }]);
});

test("an Agent row offers only Lemo styles and only Claude models", () => {
  const a = row({ origin: "agent", style: null, model: "openrouter:anthropic/claude-x" });
  const out = j(R.styleGroups(a, ctx()));
  assert.deepEqual(out.map((x: any) => x.label), ["Lemo-Opuscar films (Claude): Explainer", "Lemo-Opuscar films (Claude): Painting"]);
  assert.equal(out.some((x: any) => x.options.some((o: any) => o.disabled)), false);
  const m = j(R.modelOptions(row({ origin: "agent", model: null }), ctx()));
  assert.deepEqual(m[0].options, [{ value: "", label: "Choose a model" }]);
  assert.deepEqual(m.slice(1).map((x: any) => x.label), ["Claude"]);
});

test("a Create row's models: each connected provider, and a row that hasn't picked one says so", () => {
  const m = j(R.modelOptions(row(), ctx()));
  assert.deepEqual(m[0].options, [{ value: "", label: "Choose a model" }]);
  assert.deepEqual(m.slice(1).map((x: any) => x.label), ["Claude", "OpenRouter"]);
  assert.deepEqual(m[1].options[0], { value: OPUS, label: "Opus 5.5" });
});

test("with no model on offer at all, the only choice says so (the server lets such a row through)", () => {
  const m = j(R.modelOptions(row(), ctx({ models: [] })));
  assert.deepEqual(m, [{ label: "", options: [{ value: "", label: "No AI model available" }] }]);
  assert.deepEqual(j(R.rowIssues(row(), ctx({ models: [] }))), [], "no models to pick from: nothing to pick");
});

test("a model no longer available stays selected and is flagged", () => {
  const m = j(R.modelOptions(row({ model: "claude:gone" }), ctx()));
  const last = m[m.length - 1].options.at(-1);
  assert.equal(last.value, "claude:gone");
  assert.equal(last.label, "claude:gone (not available)");
  assert.deepEqual(j(R.rowIssues(row({ model: "claude:gone" }), ctx())), ["claude:gone isn't available; pick another model"]);
});

test("a style that is gone stays in the list, flagged", () => {
  const f = j(R.styleGroups(row({ style: "old" }), ctx())).flatMap((x: any) => x.options).at(-1);
  assert.equal(f.value, "old");
  assert.equal(f.label, "old (gone)");
  const l = j(R.styleGroups(row({ style: "lemo:nope", model: OPUS }), ctx())).flatMap((x: any) => x.options).at(-1);
  assert.equal(l.label, "lemo:nope (no longer in Lemo-Opuscar)");
});

test("an empty catalogue offers no Lemo options (the row's issues say why)", () => {
  assert.deepEqual(j(R.styleGroups(row({ origin: "agent", style: null }), ctx({ lemo: [], lemoInstalled: false }))), []);
  assert.deepEqual(j(R.styleGroups(row({ model: OPUS }), ctx({ lemo: [] }))).map((x: any) => x.label), ["FreePoster edits"]);
});

test("picking a Lemo style on a row with no model yet switches to the default Claude model and flashes it", () => {
  const r = change(row(), "style", "lemo:ukiyo-e");
  assert.equal(r.row.style, "lemo:ukiyo-e");
  assert.equal(r.row.model, OPUS);
  assert.equal(r.flash, "model");
});

test("picking a Lemo style keeps an explicit model; a FreePoster style changes nothing else", () => {
  const a = change(row({ model: "openrouter:anthropic/claude-x" }), "style", "lemo:ukiyo-e");
  assert.equal(a.row.model, "openrouter:anthropic/claude-x");
  assert.equal(a.flash, undefined);
  const b = change(row(), "style", "calm");
  assert.equal(b.row.model, null);
  assert.equal(b.flash, undefined);
});

test("switching to Agent with a non-Claude model switches to the default Claude model and flashes it", () => {
  const r = change(row({ model: "openrouter:anthropic/claude-x", style: "lemo:ukiyo-e" }), "origin", "agent");
  assert.equal(r.row.model, OPUS);
  assert.equal(r.flash, "model");
  const keep = change(row({ model: null }), "origin", "agent");
  assert.equal(keep.row.model, null);
  assert.equal(keep.flash, undefined);
  assert.equal(change(row({ model: "claude:claude-sonnet-5-5" }), "origin", "agent").row.model, "claude:claude-sonnet-5-5");
});

test("Create → Drive → Create keeps the model and the Lemo style", () => {
  const start = row({ style: "lemo:ukiyo-e", model: "claude:claude-sonnet-5-5" });
  const drive = change(start, "origin", "drive").row;
  assert.equal(drive.style, "lemo:ukiyo-e");
  assert.equal(drive.model, "claude:claude-sonnet-5-5");
  const back = change(drive, "origin", "create").row;
  assert.equal(back.style, "lemo:ukiyo-e");
  assert.equal(back.model, "claude:claude-sonnet-5-5");
});

test("switching the model away from Claude swaps a Lemo style for the default edit and flashes it; an empty value means null", () => {
  const r = change(row({ style: "lemo:ukiyo-e", model: OPUS }), "model", "openrouter:anthropic/claude-x");
  assert.equal(r.row.style, "bold");
  assert.equal(r.row.model, "openrouter:anthropic/claude-x");
  assert.equal(r.flash, "style");
  const ai = change(row({ style: "lemo:ukiyo-e", model: OPUS }), "model", "");
  assert.equal(ai.row.style, "bold");
  assert.equal(ai.row.model, null);
  const kept = change(row({ style: "lemo:ukiyo-e", model: OPUS }), "model", "claude:claude-sonnet-5-5");
  assert.equal(kept.row.style, "lemo:ukiyo-e");
  assert.equal(kept.flash, undefined);
  const plain = change(row({ style: "calm", model: OPUS }), "model", "openrouter:anthropic/claude-x");
  assert.equal(plain.row.style, "calm");
  assert.equal(plain.flash, undefined);
  assert.equal(change(row({ model: "claude:x" }), "model", "").row.model, null);
});

test("applyChange returns a new row", () => {
  const r = row();
  const out = R.applyChange(r, "sec", 45, ctx());
  assert.notEqual(out.row, r);
  assert.equal(r.sec, 30);
  assert.equal(out.row.sec, 45);
});

test("rowIssues: the existing checks", () => {
  assert.deepEqual(j(R.rowIssues(row({ model: OPUS }), ctx())), []);
  assert.deepEqual(j(R.rowIssues(row(), ctx())), ["no model picked"], "a row must name its model");
  assert.deepEqual(j(R.rowIssues(row({ days: [], sec: null }), ctx())), ["no days ticked", "no length", "no model picked"]);
  assert.deepEqual(j(R.rowIssues(row({ origin: "drive", text: " ", time: null, sec: null }), ctx())), ["no file name", "a Drive video needs a time"]);
});

test("rowIssues: the Lemo and model rules, with the server's texts", () => {
  const c = ctx();
  assert.deepEqual(j(R.rowIssues(row({ style: "lemo:ukiyo-e" }), c)), ["Lemo styles need a Claude or Gemini model", "no model picked"]);
  assert.deepEqual(j(R.rowIssues(row({ style: "lemo:ukiyo-e", model: OPUS }), c)), []);
  assert.deepEqual(j(R.rowIssues(row({ origin: "drive", text: "f", style: "lemo:ukiyo-e" }), c)), ["Drive videos can't use a Lemo style"]);
  assert.deepEqual(j(R.rowIssues(row({ origin: "agent", style: null }), c)), ["no editing style", "no model picked"]);
  assert.deepEqual(j(R.rowIssues(row({ origin: "agent", style: "bold" }), c)), ["an Agent row needs a Lemo style or Pure Gameplay", "no model picked"]);
  assert.deepEqual(j(R.rowIssues(row({ origin: "agent", style: "lemo:ukiyo-e", model: "openrouter:anthropic/claude-x" }), c)), ["an Agent row needs a Claude or Gemini model"]);
  assert.deepEqual(j(R.rowIssues(row({ origin: "agent", style: "lemo:ukiyo-e", model: OPUS }), c)), []);
});

test("rowIssues: a Lemo style that left the catalogue, or no catalogue", () => {
  assert.deepEqual(j(R.rowIssues(row({ style: "lemo:nope", model: OPUS }), ctx())), ["lemo:nope is no longer in Lemo-Opuscar"]);
  assert.deepEqual(j(R.rowIssues(row({ style: "lemo:ukiyo-e", model: OPUS }), ctx({ lemo: [], lemoInstalled: false }))), ["Lemo-Opuscar isn't installed on this computer"]);
});

test("rowIssues: a Drive row's model is not checked", () => {
  assert.deepEqual(j(R.rowIssues(row({ origin: "drive", text: "f", model: "claude:gone" }), ctx())), []);
});

test("rowIssues: an empty catalogue is worded by whether Lemo-Opuscar is installed", () => {
  const r = row({ style: "lemo:ukiyo-e", model: OPUS });
  assert.deepEqual(j(R.rowIssues(r, ctx({ lemo: [], lemoInstalled: false }))), ["Lemo-Opuscar isn't installed on this computer"]);
  assert.deepEqual(j(R.rowIssues(r, ctx({ lemo: [], lemoInstalled: true }))), ["No Lemo styles found"]);
});

test("rowIssues: a catalogue filled by sync_looks runs Lemo rows even when the library isn't on this computer", () => {
  assert.deepEqual(j(R.rowIssues(row({ style: "lemo:ukiyo-e", model: OPUS }), ctx({ lemoInstalled: false }))), []);
  assert.deepEqual(j(R.rowIssues(row({ origin: "agent", style: "lemo:ukiyo-e" }), ctx({ lemoInstalled: false }))), ["no model picked"]);
});

test("switching an Agent row with a Lemo style and the default model to Create picks the default Claude model", () => {
  const r = change(row({ origin: "agent", style: "lemo:ukiyo-e", model: null }), "origin", "create");
  assert.equal(r.row.origin, "create");
  assert.equal(r.row.model, OPUS);
  assert.equal(r.flash, "model");
  assert.deepEqual(j(R.rowIssues(r.row, ctx())), []);
  const plain = change(row({ origin: "agent", style: "bold", model: null }), "origin", "create");
  assert.equal(plain.row.model, null, "a FreePoster style leaves the model to be picked");
  assert.equal(plain.flash, undefined);
  const chosen = change(row({ origin: "agent", style: "lemo:ukiyo-e", model: "claude:claude-sonnet-5-5" }), "origin", "create");
  assert.equal(chosen.row.model, "claude:claude-sonnet-5-5", "a chosen model is kept");
  assert.equal(chosen.flash, undefined);
  // The add-row path makes its new Create row through the same change (copying the last row's Lemo style, no model).
  assert.equal(change(row({ style: "lemo:ukiyo-e", model: null }), "origin", "create").row.model, OPUS);
});

test("parity: the server's and the browser's rowIssues agree", () => {
  // lemoInstalled false: the browser words an empty catalogue as the server does (it refines it only when installed).
  const c = ctx({ lemoInstalled: false, photoStyles: [{ id: "ps_bubble", name: "BubbleWrap" }] });
  const vocab = (over: Partial<Vocabulary> = {}): Vocabulary => ({
    styles: c.styles.map((s: any) => ({ id: s.id, token: s.id })), types: [], hooks: [], angles: [], ctas: [],
    looks: c.lemo.map((l: any) => ({ key: l.key })), models: c.models.flatMap((p: any) => p.models.map((m: any) => m.id)),
    photoStyles: [{ id: "ps_bubble", name: "BubbleWrap" }], ...over,
  });
  const cases: [string, any, any?][] = [
    ["runnable Create", row()],
    ["runnable Create with Lemo", row({ style: "lemo:ukiyo-e", model: OPUS })],
    ["runnable Agent", row({ origin: "agent", style: "lemo:impasto", model: null })],
    ["runnable Drive", row({ origin: "drive", text: "clip", model: "claude:gone" })],
    ["no days, no length", row({ days: [], sec: null })],
    ["Drive with nothing", row({ origin: "drive", text: " ", time: null, sec: null })],
    ["Lemo styles need a Claude or Gemini model", row({ style: "lemo:ukiyo-e" })],
    ["Lemo with a non-Claude model", row({ style: "lemo:ukiyo-e", model: "openrouter:anthropic/claude-x" })],
    ["an Agent row needs a Lemo style or Pure Gameplay", row({ origin: "agent", style: "bold" })],
    ["an Agent row needs a Claude or Gemini model", row({ origin: "agent", style: "lemo:ukiyo-e", model: "openrouter:anthropic/claude-x" })],
    ["Drive videos can't use a Lemo style", row({ origin: "drive", text: "f", style: "lemo:ukiyo-e" })],
    ["model isn't available", row({ model: "claude:gone" })],
    ["no editing style", row({ origin: "agent", style: null })],
    ["no longer in Lemo-Opuscar", row({ style: "lemo:nope", model: OPUS })],
    ["not installed", row({ origin: "agent", style: "lemo:ukiyo-e" }), { lemo: [] }],
    ["everything at once", row({ origin: "agent", style: "bold", model: "claude:gone", days: [], sec: null })],
    ["Agent with a gone Lemo style and gone model", row({ origin: "agent", style: "lemo:nope", model: "claude:gone", days: [] })],
    ["a film secondary that isn't Claude or Gemini", row({ origin: "agent", style: "lemo:ukiyo-e", model: OPUS, secondaryModel: "openrouter:anthropic/claude-x" })],
    ["a secondary model that isn't available", row({ model: OPUS, secondaryModel: "claude:gone" })],
    ["a runnable secondary", row({ model: OPUS, secondaryModel: "openrouter:anthropic/claude-x" })],
    ["a runnable Photo Style row", row({ model: OPUS, style: "calm", photoStyle: "ps_bubble", sec: 7 })],
    ["a deleted Photo Style", row({ model: OPUS, style: "calm", photoStyle: "ps_gone", sec: 7 })],
  ];
  const seen = new Set<string>();
  for (const [name, r, over] of cases) {
    const bc = over ? ctx({ lemoInstalled: false, photoStyles: c.photoStyles, ...over }) : c;
    const v = vocab(over?.lemo ? { looks: over.lemo } : {});
    const server = serverRowIssues(r as Row, v);
    assert.deepEqual(j(R.rowIssues(r, bc)), server, name);
    server.forEach((x) => seen.add(x));
  }
  for (const text of ["Lemo styles need a Claude or Gemini model", "an Agent row needs a Lemo style or Pure Gameplay", "an Agent row needs a Claude or Gemini model",
    "Drive videos can't use a Lemo style", "claude:gone isn't available; pick another model", "no editing style",
    "lemo:nope is no longer in Lemo-Opuscar", "Lemo-Opuscar isn't installed on this computer", "the secondary model must be a Claude or Gemini model",
    "claude:gone isn't available; pick another secondary model", "its Photo Style was deleted; pick another"]) assert.ok(seen.has(text), `a case gives "${text}"`);
});

test("sameRows: the window's table matches the saved one by content, whatever its key order", () => {
  const a = [row({ id: 1 }), row({ id: 2, time: "18:00" })];
  const reordered = a.map((r: any) => Object.fromEntries(Object.entries(r).reverse()));
  assert.equal(R.sameRows(a, reordered), true);
  assert.equal(R.sameRows(a, structuredClone(a)), true);
  assert.equal(R.sameRows(a, [a[0], row({ id: 2, time: "18:01" })]), false, "a changed time");
  assert.equal(R.sameRows(a, [a[1], a[0]]), false, "rows moved");
  assert.equal(R.sameRows(a, [a[0]]), false, "a row removed");
  assert.equal(R.sameRows([row({ days: ["mon", "tue"] })], [row({ days: ["tue", "mon"] })]), false, "days are kept in week order, so order counts");
  assert.equal(R.sameRows([row({ hook: { pick: "named", id: 3 } })], [row({ hook: { id: 3, pick: "named" } })]), true);
});

test("hexId shows 7 hex digits, and 'new' for an unsaved row", () => {
  assert.equal(R.hexId(1), "0000001"); assert.equal(R.hexId(171), "00000ab"); assert.equal(R.hexId(-2), "new"); assert.equal(R.hexId(0), "new");
});

test("saveProblems names each row missing a time or a day, as the server does", () => {
  const vocab: Vocabulary = { styles: [{ id: "bold", token: "bold" }], types: [], hooks: [], angles: [], ctas: [], looks: [], models: [] };
  const mon = ["mon"]; // the server takes the short day names
  const rows = [row({ id: 12, time: null, days: mon }), row({ id: 13, days: [] }), row({ id: 14, days: mon }), row({ id: -1, time: null, days: [] }), row({ id: -5, days: [] })];
  const expected = ["row 000000c: needs a post time", "row 000000d: needs at least one day", "row 4: needs a post time", "row 4: needs at least one day", "row 5: needs at least one day"];
  assert.deepEqual(j(R.saveProblems(rows)), expected);
  const server = parseRows(rows as any, vocab);
  assert.equal(server.ok, false);
  assert.deepEqual(server.ok ? [] : server.problems, expected);
  assert.deepEqual(j(R.saveProblems([row(), row({ id: 0, days: [] })])), ["row 2: needs at least one day"]);
});

test("newRow: a whole Create row with a stand-in id, which the server accepts once it has a time and a day", () => {
  const vocab: Vocabulary = { styles: [{ id: "bold", token: "bold" }], types: [], hooks: [], angles: [], ctas: [], looks: [], models: [] };
  const saved = row({ id: 5, days: ["mon"] });
  const fresh = j(R.newRow([saved], saved, "calm"));
  const ok = parseRows([{ ...saved, id: null }], vocab);
  assert.equal(ok.ok, true);
  assert.deepEqual(Object.keys(fresh).sort(), Object.keys(ok.ok ? ok.value[0] : {}).sort(), "every Row field");
  assert.equal(fresh.quantity, 1); assert.deepEqual(fresh.hook, { pick: "random" }); assert.deepEqual(fresh.cta, { pick: "random" });
  assert.equal(fresh.style, "bold"); assert.equal(j(R.newRow([], undefined, "calm")).style, "calm");
  assert.equal(j(R.newRow([], undefined, "calm")).model, null);
  // ids: negative, and unique among the table's rows through adds and deletions
  const rows: any[] = [saved];
  for (let i = 0; i < 3; i++) rows.push(j(R.newRow(rows, rows[rows.length - 1], "calm")));
  rows.splice(2, 1);
  rows.push(j(R.newRow(rows, undefined, "calm")));
  const ids = rows.map((r) => r.id);
  assert.equal(new Set(ids).size, ids.length); assert.ok(ids.slice(1).every((i: number) => i < 0));
  const withTime = { ...fresh, id: -1, style: "bold", time: "09:00", days: ["mon"] };
  assert.equal(parseRows([withTime], vocab).ok, true);
});

test("newRow: a last row with no style (null) falls back to the default style", () => {
  assert.equal(j(R.newRow([], row({ style: null }), "calm")).style, "calm");
  assert.equal(j(R.newRow([], row({ style: "bold" }), "calm")).style, "bold");
});

test("newRow: a stand-in id is never handed out twice, even after its row was deleted mid-save", () => {
  const a = j(R.newRow([], undefined, "calm", 0));
  assert.equal(a.id, -1);
  const b = j(R.newRow([], undefined, "calm", a.id));
  assert.equal(b.id, -2);
  assert.equal(j(R.newRow([row({ id: -7 })], undefined, "calm", -3)).id, -8);
});

test("reviveGone: a positive id the campaign no longer has becomes a fresh stand-in; others are kept", () => {
  const rows = [row({ id: 5 }), row({ id: 6 }), row({ id: -1 })];
  const out = j(R.reviveGone(rows, [row({ id: 5 })], -1));
  assert.deepEqual(out.rows.map((r: any) => r.id), [5, -2, -1]);
  assert.equal(out.lowest, -2);
  assert.deepEqual(j(R.reviveGone(rows, rows.slice(0, 2), 0)).rows.map((r: any) => r.id), [5, 6, -1]);
});

const GEMINI = "google:default";
const google = { provider: "google", label: "Google AI (Gemini)", models: [{ id: GEMINI, name: "Google AI (Gemini) default" }] };
const geminiOnly = (over: any = {}) => ctx({ models: [google], defaultFilm: GEMINI, ...over });

test("isFilmModel: Claude and Google AI models, never OpenRouter's", () => {
  assert.equal(R.isFilmModel(OPUS), true);
  assert.equal(R.isFilmModel(GEMINI), true);
  assert.equal(R.isFilmModel("openrouter:google/gemini-x"), false);
  assert.equal(R.isFilmModel(null), false);
});

test("with only Google AI connected, Agent rows are offered, with Gemini's models and Lemo styles", () => {
  const c = geminiOnly();
  assert.equal(R.filmAgentConnected(c), true);
  assert.equal(R.claudeConnected(c), false);
  assert.ok(j(R.originOptions(row(), c)).some((o: any) => o.value === "agent"));
  const m = j(R.modelOptions(row({ origin: "agent", model: null }), c));
  assert.deepEqual(m[0].options, [{ value: "", label: "Choose a model" }]);
  assert.deepEqual(m.slice(1).map((x: any) => x.label), ["Google AI (Gemini)"]);
  const styles = j(R.styleGroups(row({ origin: "agent", style: null, model: GEMINI }), c));
  assert.deepEqual(styles.map((x: any) => x.label), ["Lemo-Opuscar films (Gemini): Explainer", "Lemo-Opuscar films (Gemini): Painting"]);
  assert.deepEqual(j(R.rowIssues(row({ origin: "agent", style: "lemo:ukiyo-e", model: GEMINI }), c)), []);
  assert.deepEqual(j(R.rowIssues(row({ style: "lemo:ukiyo-e", model: GEMINI }), c)), []);
});

test("picking a Lemo style on a row with no model yet switches to Gemini when only Google AI is connected", () => {
  assert.deepEqual(change(row(), "style", "lemo:ukiyo-e", geminiOnly()), { row: row({ style: "lemo:ukiyo-e", model: GEMINI }), flash: "model" });
  // Without defaultFilm (an older server), it falls back to the default Claude model.
  assert.deepEqual(change(row(), "style", "lemo:ukiyo-e"), { row: row({ style: "lemo:ukiyo-e", model: OPUS }), flash: "model" });
});

test("an Agent row keeps a Gemini model; switching to Agent from OpenRouter takes the default film model", () => {
  assert.deepEqual(change(row({ model: GEMINI, style: "lemo:ukiyo-e" }), "origin", "agent", geminiOnly()), { row: row({ origin: "agent", model: GEMINI, style: "lemo:ukiyo-e" }) });
  assert.deepEqual(change(row({ model: "openrouter:anthropic/claude-x" }), "origin", "agent", geminiOnly()), { row: row({ origin: "agent", model: GEMINI }), flash: "model" });
});

test("the Secondary Model dropdown: None first, the primary left out, film models only on a film row, a gone one flagged", () => {
  assert.deepEqual(j(R.secondaryModelOptions(row({ origin: "drive" }), ctx())), []);
  const create = j(R.secondaryModelOptions(row({ model: OPUS }), ctx()));
  assert.deepEqual(create[0], { label: "", options: [{ value: "", label: "None" }] });
  const ids = (gs: any[]) => gs.flatMap((g) => g.options.map((o: any) => o.value));
  assert.deepEqual(ids(create), ["", "claude:claude-sonnet-5-5", "openrouter:anthropic/claude-x"], "the primary isn't offered again");
  assert.deepEqual(ids(j(R.secondaryModelOptions(row({ origin: "agent", style: "lemo:ukiyo-e", model: OPUS }), ctx()))), ["", "claude:claude-sonnet-5-5"]);
  assert.deepEqual(ids(j(R.secondaryModelOptions(row({ style: "lemo:ukiyo-e", model: OPUS }), ctx()))), ["", "claude:claude-sonnet-5-5"], "a Lemo Create row is a film");
  const gone = j(R.secondaryModelOptions(row({ model: OPUS, secondaryModel: "claude:gone" }), ctx()));
  assert.deepEqual(gone[gone.length - 1].options.at(-1), { value: "claude:gone", label: "claude:gone (not available)", selected: true });
});

test("applyChange: an empty secondary is null; picking the secondary as primary clears it; a film row drops a non-film secondary", () => {
  assert.equal(change(row({ model: OPUS, secondaryModel: "claude:claude-sonnet-5-5" }), "secondaryModel", "").row.secondaryModel, null);
  const same = change(row({ model: OPUS, secondaryModel: "claude:claude-sonnet-5-5" }), "model", "claude:claude-sonnet-5-5");
  assert.equal(same.row.secondaryModel, null);
  assert.equal(same.flash, "secondaryModel");
  const film = change(row({ model: OPUS, secondaryModel: "openrouter:anthropic/claude-x" }), "origin", "agent");
  assert.equal(film.row.secondaryModel, null, "an Agent row's fallback must be a film agent");
  const lemoStyle = change(row({ model: OPUS, secondaryModel: "openrouter:anthropic/claude-x" }), "style", "lemo:ukiyo-e");
  assert.equal(lemoStyle.row.secondaryModel, null);
  assert.equal(change(row({ model: OPUS, secondaryModel: "claude:claude-sonnet-5-5" }), "origin", "agent").row.secondaryModel, "claude:claude-sonnet-5-5");
});

test("newRow copies the last row's secondary model", () => {
  assert.equal(j(R.newRow([], row({ secondaryModel: OPUS }), "calm")).secondaryModel, OPUS);
  assert.equal(j(R.newRow([], undefined, "calm")).secondaryModel, null);
});

const slideCtx = (over: any = {}) => ctx({ styles: [{ id: "bold", name: "Bold" }, { id: "slideshow", name: "Slideshow", photos: true }], photoStyles: [{ id: "ps_bubble", name: "BubbleWrap" }], ...over });

test("a Photo Style row is not a photo-count row: its length is seconds", () => {
  const c = slideCtx();
  assert.equal(R.isPhotoRow(row({ style: "slideshow" }), c), true);
  assert.equal(R.isPhotoRow(row({ style: "slideshow", photoStyle: "ps_bubble" }), c), false);
});

test("photoStyleOptions: tagged images first, then each Photo Style; a gone one stays, flagged; none on a non-Slideshow row", () => {
  const c = slideCtx();
  assert.deepEqual(j(R.photoStyleOptions(row({ style: "slideshow", photoStyle: null }), c)), [
    { value: "", label: "Tagged images", selected: true }, { value: "ps_bubble", label: "BubbleWrap", selected: false }]);
  assert.deepEqual(j(R.photoStyleOptions(row({ style: "slideshow", photoStyle: "ps_gone" }), c)).at(-1), { value: "ps_gone", label: "ps_gone (deleted)", selected: true });
  assert.deepEqual(j(R.photoStyleOptions(row({ style: "bold" }), c)), []);
});

test("the Photo Style column shows only when a row is a Create Slideshow row", () => {
  const c = slideCtx();
  assert.equal(R.showPhotoStyleColumn([row({ style: "bold" })], c), false);
  assert.equal(R.showPhotoStyleColumn([row({ style: "bold" }), row({ style: "slideshow" })], c), true);
  assert.equal(R.showPhotoStyleColumn([row({ origin: "drive", style: "slideshow" })], c), false);
});

test("picking a Photo Style makes the length seconds; clearing it makes it photos again; an empty value means null", () => {
  const c = slideCtx();
  const on = R.applyChange(row({ style: "slideshow", sec: 3, photoStyle: null }), "photoStyle", "ps_bubble", c);
  assert.equal(on.row.photoStyle, "ps_bubble");
  assert.equal(on.row.sec, 30);
  assert.equal(on.flash, "sec");
  const off = R.applyChange(on.row, "photoStyle", "", c);
  assert.equal(off.row.photoStyle, null);
  assert.equal(off.row.sec, 1);
});

test("switching a Photo Style row to a non-Slideshow style drops its Photo Style", () => {
  const c = slideCtx();
  const out = R.applyChange(row({ style: "slideshow", photoStyle: "ps_bubble", sec: 7 }), "style", "bold", c);
  assert.equal(out.row.photoStyle, null);
  assert.equal(out.row.sec, 7, "seconds stay seconds");
});

test("a new row keeps the last row's Photo Style", () => {
  assert.equal(R.newRow([], row({ style: "slideshow", photoStyle: "ps_bubble" }), "bold").photoStyle, "ps_bubble");
  assert.equal(R.newRow([], null, "bold").photoStyle, null);
});
