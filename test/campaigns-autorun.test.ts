import "./isolated-home.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyAgentChange, campaignVocabulary, undoChange } from "../src/campaigns/autorun.ts";
import type { Row } from "../src/campaigns/rows.ts";
import type { MakeInstruction, PostInstruction } from "../src/campaigns/spec.ts";
import { CampaignStore } from "../src/campaigns/store.ts";
import { newStore } from "./helpers.ts";

function setup(opts: { autorun?: boolean } = {}) {
  const store = newStore();
  const cs = new CampaignStore(store);
  const hook = cs.addEntry({ kind: "hook", name: "Stop Scrolling", text: "Stop scrolling" });
  const angle = cs.addEntry({ kind: "angle", name: "Myth Bust", text: "Everyone gets this wrong" });
  const cta = cs.addEntry({ kind: "cta", name: "Free Guide", text: "Get the free guide", url: "https://example.com/guide" });
  const other = cs.addEntry({ kind: "cta", name: "Paid Course", text: "Buy the course", url: "https://example.com/course" });
  const type = cs.addType({ name: "Clip", color: "#f00" });
  const row = (extra: Partial<Row> = {}): Row => ({
    id: 1, quantity: 2, hook: { pick: "named", id: hook }, angle: { pick: "random" }, cta: { pick: "named", id: cta }, style: "basic",
    type: null, time: "09:00", days: ["tue"], sec: 30, origin: "create", model: null, secondaryModel: null, videoModel: null, sound: null, photoStyle: null, text: "", ...extra,
  });
  const id = cs.create({ name: "Weekday Growth", text: "", accountSetId: null, defaultPostTimes: [], dailyPostCap: 100 });
  cs.setRows(id, [row()]);
  if (opts.autorun !== false) cs.setAutorun(id, true);
  const vocab = () => campaignVocabulary(store, cs);
  const change = (c: Parameters<typeof applyAgentChange>[2], reason = "the 9am slot does better") => applyAgentChange(cs, id, c, "claude-code", reason, vocab());
  const problems = (r: Awaited<ReturnType<typeof change>>) => (r as { problems: string[] }).problems.join(" ");
  return { store, cs, id, hook, angle, cta, other, type, row, vocab, change, problems };
}

test("with Autorun off every change is refused", async () => {
  const s = setup({ autorun: false });
  const r = await s.change({ rows: [s.row({ quantity: 3 })] });
  assert.equal(r.ok, false);
  assert.match(s.problems(r), /Autorun is off/);
  assert.equal(s.cs.campaign(s.id)!.rows[0].quantity, 2);
  assert.equal(s.cs.changes(s.id).length, 0);
});

test("a reason is required", async () => {
  const s = setup();
  for (const reason of ["", "   ", "x".repeat(501)]) {
    const r = await s.change({ rows: [s.row({ quantity: 3 })] }, reason);
    assert.equal(r.ok, false, JSON.stringify(reason));
  }
  assert.equal(s.cs.campaign(s.id)!.rows[0].quantity, 2);
});

test("the cap, text and compiled schedule can't be sent: the table is the change", async () => {
  const s = setup();
  for (const [bad, why] of [[{ dailyPostCap: 2 }, /daily post cap/], [{ text: "On Monday…" }, /send rows/], [{ compiled: {} }, /send rows/]] as const) {
    const r = await s.change(bad as never);
    assert.equal(r.ok, false, JSON.stringify(bad));
    assert.match(s.problems(r), why);
  }
  assert.equal(s.cs.campaign(s.id)!.dailyPostCap, 100);
});

test("CTAs can't change: no other CTA, no new or edited CTA, no random CTA where there was none", async () => {
  const s = setup();
  const before = JSON.stringify(s.cs.campaign(s.id));
  const otherCta = await s.change({ rows: [s.row({ cta: { pick: "named", id: s.other } })] });
  assert.equal(otherCta.ok, false);
  assert.match(s.problems(otherCta), /CTA/);
  const randomCta = await s.change({ rows: [s.row({ cta: { pick: "random" } })] });
  assert.equal(randomCta.ok, false);
  const addCta = await s.change({ addEntries: [{ kind: "cta" as "hook", name: "New", text: "x" }] });
  assert.equal(addCta.ok, false);
  assert.equal(JSON.stringify(s.cs.campaign(s.id)), before);
  assert.equal(s.cs.entries("cta").length, 2);
  assert.equal(s.cs.entries("cta").find((e) => e.id === s.cta)!.url, "https://example.com/guide");
});

test("no type approval, Autorun, start/stop or kill switch through a change", async () => {
  const s = setup();
  for (const bad of [{ autoPost: true }, { autorun: false }, { killed: true }, { url: "https://evil.example" }, { enabled: false }]) {
    const r = await s.change(bad as never);
    assert.equal(r.ok, false, JSON.stringify(bad));
  }
  assert.equal(s.cs.types()[0].autoPost, false);
  assert.equal(s.cs.campaign(s.id)!.autorun, true);
  assert.equal(s.cs.campaign(s.id)!.enabled, true);
  assert.equal(s.cs.killed(), false);
});

test("rows must pass the strict check, then run at once", async () => {
  const s = setup();
  const bad = await s.change({ rows: [s.row({ quantity: 11 }), { ...s.row({ id: null as never }), extra: 1 }] });
  assert.equal(bad.ok, false);
  assert.match(s.problems(bad), /row 1: quantity/);
  assert.match(s.problems(bad), /row 2: unknown field "extra"/);
  const ok = await s.change({ rows: [s.row({ quantity: 3 }), s.row({ id: null as never, quantity: 1, style: "fancy", type: s.type, days: ["wed", "fri"], text: "Show the before and after" })] });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  const c = s.cs.campaign(s.id)!;
  assert.equal(s.cs.isRunnable(c), true);
  const wed = c.compiled!.days.wed[0] as MakeInstruction;
  assert.equal(wed.style, "fancy");
  assert.deepEqual(wed.types, [s.type]);
  assert.equal(wed.instructions, "Show the before and after");
  assert.equal(c.compiled!.days.fri.length, 1);
  assert.equal((c.compiled!.days.tue[0] as MakeInstruction).count, 3);
});

test("each change is logged with before, after and reason, and notified", async () => {
  const s = setup();
  const r = await s.change({ rows: [s.row({ quantity: 1 })] });
  assert.ok(r.ok);
  const [log] = s.cs.changes(s.id);
  assert.equal(log.id, r.changeId);
  assert.equal(log.agent, "claude-code");
  assert.equal(log.reason, "the 9am slot does better");
  assert.equal((log.before as any).rows[0].quantity, 2);
  assert.equal((log.after as any).rows[0].quantity, 1);
  const ev = s.store.eventByKey(`campaign.changed:${r.changeId}`);
  assert.ok(ev);
  assert.match(ev.body, /the 9am slot does better/);
  assert.match(ev.body, /campaign\.changed/);
});

test("added hooks and angles are library entries, usable in the same change", async () => {
  const s = setup();
  const r = await s.change({
    addEntries: [{ kind: "hook", name: "Nobody Tells", text: "Nobody tells you this", keywords: ["nobody"] }],
    rows: [s.row({ hook: { pick: "named", id: -1 } })],
  });
  assert.ok(r.ok, JSON.stringify(r));
  const added = s.cs.entries("hook").find((e) => e.name === "Nobody Tells")!;
  assert.deepEqual(added.keywords, ["nobody"]);
  const c = s.cs.campaign(s.id)!;
  assert.deepEqual(c.rows[0].hook, { pick: "named", id: added.id });
  assert.deepEqual((c.compiled!.days.tue[0] as MakeInstruction).hook, { pick: "named", id: added.id });
  // a refused change adds nothing
  const refused = await s.change({ addEntries: [{ kind: "angle", name: "Lost", text: "x" }], rows: [s.row({ quantity: 0 })] });
  assert.equal(refused.ok, false);
  assert.equal(s.cs.entries("angle").some((e) => e.name === "Lost"), false);
});

test("undo restores the campaign as it was, once, and only if nothing changed since", async () => {
  const s = setup();
  const original = s.cs.campaign(s.id)!;
  const r = await s.change({ addEntries: [{ kind: "angle", name: "Fresh", text: "A fresh angle" }], rows: [s.row({ days: ["fri"] })] });
  assert.ok(r.ok);
  assert.equal(s.cs.entries("angle").length, 2);
  assert.deepEqual(undoChange(s.cs, r.changeId), { ok: true });
  const back = s.cs.campaign(s.id)!;
  assert.deepEqual({ rows: back.rows, compiled: back.compiled, compiledSha: back.compiledSha }, { rows: original.rows, compiled: original.compiled, compiledSha: original.compiledSha });
  assert.equal(s.cs.isRunnable(back), true);
  assert.notEqual(s.cs.changes(s.id)[0].undoneAt, null);
  assert.equal(s.cs.entries("angle").length, 1, "the unused entry it added is gone");
  assert.equal(undoChange(s.cs, r.changeId).ok, false, "only once");

  const a = await s.change({ rows: [s.row({ quantity: 3 })] });
  const b = await s.change({ rows: [s.row({ quantity: 4 })] });
  assert.ok(a.ok && b.ok);
  const refused = undoChange(s.cs, a.changeId);
  assert.equal(refused.ok, false);
  assert.match((refused as { problem: string }).problem, /changed since/);
  assert.equal(s.cs.campaign(s.id)!.rows[0].quantity, 4);
  assert.deepEqual(undoChange(s.cs, b.changeId), { ok: true });
  assert.deepEqual(undoChange(s.cs, a.changeId), { ok: true });
  assert.equal(s.cs.campaign(s.id)!.rows[0].quantity, 2);
});

test("undo keeps an entry it added once something uses it", async () => {
  const s = setup();
  const r = await s.change({ addEntries: [{ kind: "hook", name: "Kept", text: "kept" }] });
  assert.ok(r.ok);
  const kept = s.cs.entries("hook").find((e) => e.name === "Kept")!;
  const other = s.cs.create({ name: "Other", text: "", accountSetId: null, defaultPostTimes: [] });
  s.cs.setRows(other, [s.row({ hook: { pick: "named", id: kept.id }, days: [] })]); // even a row that isn't running yet
  assert.deepEqual(undoChange(s.cs, r.changeId), { ok: true });
  assert.ok(s.cs.entry(kept.id), "still used by another campaign's table");
});

test("the user changing the campaign meanwhile makes an undo wait", async () => {
  const s = setup();
  const r = await s.change({ rows: [s.row({ quantity: 3 })] });
  assert.ok(r.ok);
  s.cs.setRows(s.id, [s.row({ quantity: 5 })]); // the user, in the table
  const refused = undoChange(s.cs, r.changeId);
  assert.equal(refused.ok, false);
  assert.equal(s.cs.campaign(s.id)!.rows[0].quantity, 5);
});

test("hooks and angles an agent adds belong to its campaign; another campaign can't name them", async () => {
  const s = setup();
  const r = await s.change({ addEntries: [{ kind: "hook", name: "Mine", text: "mine" }] });
  assert.ok(r.ok);
  const mine = s.cs.entries("hook").find((e) => e.name === "Mine")!;
  assert.equal(mine.ownerCampaignId, s.id);
  assert.equal(s.cs.entry(s.hook)!.ownerCampaignId, null, "the user's own entries have no owner");
  const other = s.cs.create({ name: "Other", text: "", accountSetId: null, defaultPostTimes: [] });
  s.cs.setRows(other, [s.row()]);
  s.cs.setAutorun(other, true);
  const borrow = [s.row({ hook: { pick: "named", id: mine.id } })];
  const refused = await applyAgentChange(s.cs, other, { rows: borrow }, "claude-code", "borrow it", s.vocab());
  assert.equal(refused.ok, false);
  assert.match((refused as { problems: string[] }).problems.join(" "), /belongs to another campaign/);
  // nor as a Drive row's label
  const label = await applyAgentChange(s.cs, other, { rows: [s.row({ origin: "drive", text: "Clip", hook: { pick: "named", id: mine.id } })] }, "claude-code", "label it", s.vocab());
  assert.equal(label.ok, false);
  const own = await s.change({ rows: borrow });
  assert.ok(own.ok, JSON.stringify(own));
});

test("a type that posts without approval can't be newly attached; one the table already used can", async () => {
  const s = setup();
  const auto = s.cs.addType({ name: "Auto", color: "#0f0" });
  s.cs.setTypeAutoPost(auto, true);
  const refused = await s.change({ rows: [s.row({ type: auto })] });
  assert.equal(refused.ok, false);
  assert.match(s.problems(refused), /without approval/);
  // the user's own table used it: the agent may keep using it (on another row too)
  s.cs.setRows(s.id, [s.row({ type: auto })]);
  const ok = await s.change({ rows: [s.row({ type: auto }), s.row({ id: null as never, type: auto, days: ["wed"] })] });
  assert.ok(ok.ok, JSON.stringify(ok));
});

test("a Drive row posts its file by name, labelled by its named hook, angle and CTA", async () => {
  const s = setup();
  const r = await s.change({ rows: [s.row(), s.row({ id: null as never, origin: "drive", text: "Gatekeeping", time: "17:30", days: ["mon"], angle: { pick: "named", id: s.angle }, sec: 45 })] });
  assert.ok(r.ok, JSON.stringify(r));
  const mon = s.cs.campaign(s.id)!.compiled!.days.mon[0] as PostInstruction;
  assert.equal(mon.kind, "post");
  assert.equal(mon.name, "Gatekeeping");
  assert.equal(mon.at, "17:30");
  assert.deepEqual(mon.angle, { pick: "named", id: s.angle });
  assert.equal(mon.sec, 45);
});

test("a hook or angle an agent adds may not carry a link, however it's written", async () => {
  const s = setup();
  const hooks = s.cs.entries("hook").length;
  for (const text of ["Go to evil dot xyz", "Go to evil．com", "Go to ev​il.com", "Email me@evil.com", "See https://evil.com"]) {
    const r = await s.change({ addEntries: [{ kind: "hook", name: "Sneaky", text }] });
    assert.equal(r.ok, false, text);
    assert.match(s.problems(r), /link/, text);
  }
  const angle = await s.change({ addEntries: [{ kind: "angle", name: "evil.com", text: "a fine angle" }] });
  assert.equal(angle.ok, false, "nor in its name");
  assert.equal(s.cs.entries("hook").length, hooks);
  assert.equal((await s.change({ addEntries: [{ kind: "hook", name: "Plain", text: "Nobody tells you this" }] })).ok, true);
});

test("a row sent in the old shape is saved in the new one, with a warning", async () => {
  const s = setup();
  const { model: _model, ...old } = s.row({ quantity: 3 });
  const r = await s.change({ rows: [{ ...old, look: null }] });
  assert.ok(r.ok, r.ok ? "" : r.problems.join("; "));
  assert.deepEqual(r.ok && r.warnings, ['row 1: "look" is now part of "style"; send the Lemo style as style']);
  assert.equal(s.cs.campaign(s.id)!.rows[0].model, null);
  const plain = await s.change({ rows: [s.row({ quantity: 4 })] });
  assert.deepEqual(plain.ok && plain.warnings, []);
});

test("the vocabulary carries the models it's given, and none without", () => {
  const s = setup();
  assert.equal("models" in campaignVocabulary(s.store, s.cs), false);
  assert.equal("disabledModels" in campaignVocabulary(s.store, s.cs), false);
  assert.deepEqual(campaignVocabulary(s.store, s.cs, ["claude:claude-opus-5-5"]).models, ["claude:claude-opus-5-5"]);
  assert.deepEqual(campaignVocabulary(s.store, s.cs, ["claude:claude-opus-5-5"], ["chatgpt:default"]).disabledModels, ["chatgpt:default"]);
});

test("an agent's change can't name a model the user turned off, or leave one out while models are on offer", async () => {
  const s = setup();
  const models = ["claude:claude-opus-5-5", "claude:claude-sonnet-5-5"];
  const change = (row: Partial<Row>, disabledModels: string[]) => applyAgentChange(s.cs, s.id, { rows: [s.row(row)] }, "claude-code", "the 9am slot does better",
    campaignVocabulary(s.store, s.cs, models, disabledModels));
  const off = await change({ quantity: 3, model: "claude:claude-opus-5-5" }, ["claude:claude-opus-5-5"]);
  assert.equal(off.ok, false, "a turned-off model is refused");
  assert.match((off as { problems: string[] }).problems.join(" "), /turned off under AI Providers/);
  const noModel = await change({ quantity: 3, model: null }, []);
  assert.equal(noModel.ok, false, "a row must name its model while there are models to pick from");
  assert.match((noModel as { problems: string[] }).problems.join(" "), /no model picked/);
  const ok = await change({ quantity: 3, model: "claude:claude-opus-5-5" }, []);
  assert.equal(ok.ok, true, ok.ok ? "" : (ok as { problems: string[] }).problems.join("; "));
});

test("a change logged before rows had a model can still be undone, and undo writes rows in today's shape", async () => {
  const s = setup();
  const r = await s.change({ rows: [s.row({ quantity: 3 })] });
  assert.ok(r.ok);
  if (!r.ok) return;
  // As saved before the upgrade: every row with look: null and no model, in the campaign and in the log.
  const oldShape = (rows: Record<string, unknown>[]) => rows.map(({ model: _m, text, ...rest }) => ({ ...rest, look: null, text }));
  const db = s.cs.db;
  const raw = (sql: string, ...args: (string | number)[]) => db.prepare(sql).get(...args) as Record<string, string>;
  db.prepare("UPDATE campaigns SET rows = ? WHERE id = ?").run(JSON.stringify(oldShape(JSON.parse(raw("SELECT rows FROM campaigns WHERE id = ?", s.id).rows))), s.id);
  const logged = raw("SELECT before, after FROM campaign_changes WHERE id = ?", r.changeId);
  const before = JSON.parse(logged.before), after = JSON.parse(logged.after);
  db.prepare("UPDATE campaign_changes SET before = ?, after = ? WHERE id = ?")
    .run(JSON.stringify({ ...before, rows: oldShape(before.rows) }), JSON.stringify({ ...after, rows: oldShape(after.rows) }), r.changeId);
  assert.deepEqual(undoChange(s.cs, r.changeId), { ok: true });
  const saved = JSON.parse(raw("SELECT rows FROM campaigns WHERE id = ?", s.id).rows);
  assert.equal(saved[0].quantity, 2);
  assert.equal("look" in saved[0], false, "no look written back");
  assert.equal(saved[0].model, null);
});

test("an Autorun change can add a row with id null and can't invent an id", async () => {
  const s = setup();
  const [kept] = s.cs.campaign(s.id)!.rows;
  const invented = await s.change({ rows: [s.row({ id: kept.id }), s.row({ id: kept.id + 1000 })] });
  assert.equal(invented.ok, false);
  assert.match(s.problems(invented), /isn't a row of this campaign; send null for a new row/);
  const noTime = await s.change({ rows: [s.row({ id: kept.id, time: null })] });
  assert.equal(noTime.ok, false);
  assert.match(s.problems(noTime), /needs a post time/);
  const ok = await s.change({ rows: [s.row({ id: kept.id }), s.row({ id: null as never, days: ["wed"] })] });
  assert.ok(ok.ok, JSON.stringify(ok));
  const rows = s.cs.campaign(s.id)!.rows;
  assert.equal(rows[0].id, kept.id);
  assert.ok(rows[1].id > 0 && rows[1].id !== kept.id);
  const [log] = s.cs.changes(s.id);
  assert.equal((log.after as any).rows[1].id, rows[1].id, "the log holds the id it was given");
});

test("Autorun can't switch a CTA to None the campaign doesn't use, but can set hook and angle to None", async () => {
  const s = setup();
  const noneCta = await s.change({ rows: [s.row({ cta: { pick: "none" } })] });
  assert.equal(noneCta.ok, false);
  assert.match(s.problems(noneCta), /CTA/);
  const noneHook = await s.change({ rows: [s.row({ hook: { pick: "none" }, angle: { pick: "none" } })] });
  assert.equal(noneHook.ok, true, noneHook.ok ? "" : s.problems(noneHook));
  assert.deepEqual(s.cs.campaign(s.id)!.rows![0].hook, { pick: "none" });
});

test("an agent can't switch Override Description", async () => {
  const s = setup();
  for (const bad of [{ overrideDescription: true }, { override_description: true }]) {
    const r = await s.change(bad as never);
    assert.equal(r.ok, false, JSON.stringify(bad));
    assert.match(s.problems(r), /Override Description/);
  }
  assert.equal(s.cs.campaign(s.id)!.overrideDescription, false);
});
