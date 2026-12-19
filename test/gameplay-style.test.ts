import "./isolated-home.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import { rowIssues, usesVideoModel, type Row } from "../src/campaigns/rows.ts";
import { parseDriveName } from "../src/drive/filename.ts";
import { createEditFor } from "../src/edit/create.ts";
import { isPureGameplay, parseEditSettings, PURE_GAMEPLAY_ID } from "../src/edit/settings.ts";
import { allStyles, CAMPAIGN_ONLY_PROBLEM, campaignOnly, setDefaultStyle, styleById, styleToken, thumbnail } from "../src/edit/styles.ts";
import { ResourceStore } from "../src/resources/store.ts";
import { newStore } from "./helpers.ts";

const g: any = { structuredClone };
vm.runInNewContext(readFileSync("public/campaign-rows.js", "utf8"), g);
const page = g.FreePosterRows;
const j = (x: unknown) => JSON.parse(JSON.stringify(x));

const OPUS = "claude:claude-opus-5-5";
const row = (over: Partial<Row> = {}): Row => ({
  id: 1, quantity: 1, hook: { pick: "random" }, angle: { pick: "random" }, cta: { pick: "random" }, style: PURE_GAMEPLAY_ID,
  model: OPUS, secondaryModel: null, videoModel: null, sound: null, photoStyle: null, type: null, time: "09:00", days: ["mon"],
  sec: 20, origin: "create", text: "", ...over,
});
const pageCtx = { styles: [{ id: "basic", name: "Basic" }, { id: PURE_GAMEPLAY_ID, name: "Pure Gameplay" }], lemo: [], lemoInstalled: true, models: [{ provider: "claude", label: "Claude", models: [{ id: OPUS, name: "Opus 5.5" }] }], photoStyles: [] };

test("Pure Gameplay is a built-in style with its own look", () => {
  const s = styleById(newStore(), PURE_GAMEPLAY_ID)!;
  assert.equal(s.name, "Pure Gameplay");
  assert.equal(s.builtIn, true);
  assert.equal(styleToken(s), "PureGameplay");
  assert.equal(s.settings.look, "pure-gameplay");
  assert.equal(s.settings.captions, true);
  assert.equal(isPureGameplay(s.settings), true);
  assert.equal(campaignOnly(s), true);
  assert.equal(campaignOnly(styleById(newStore(), "basic")!), false);
  assert.ok(allStyles(newStore()).some((x) => x.id === PURE_GAMEPLAY_ID));
});

test("the look parses", () => {
  assert.equal(parseEditSettings({ look: "pure-gameplay" }).look, "pure-gameplay");
});

test("Pure Gameplay can't be the default style, which Drive files take", () => {
  const store = newStore();
  assert.equal(setDefaultStyle(store, PURE_GAMEPLAY_ID), false);
});

test("a Drive file can't ask for Pure Gameplay", () => {
  const styles = allStyles(newStore()).map((s) => ({ id: s.id, token: styleToken(s), ...(campaignOnly(s) ? { campaignOnly: true as const } : {}) }));
  const r = parseDriveName("Clip_PureGameplay.mp4", Date.now(), { styles, sets: [] });
  assert.deepEqual(r, { ok: false, reason: CAMPAIGN_ONLY_PROBLEM });
});

test("an edit outside a campaign row can't use Pure Gameplay", async () => {
  const store = newStore();
  const r = await createEditFor(store, new ResourceStore(store), { source: { path: "C:/x.mp4", sha256: "ab" }, settings: parseEditSettings({ look: "pure-gameplay" }), setId: 1, refs: [] });
  assert.equal(r, CAMPAIGN_ONLY_PROBLEM);
});

test("a Pure Gameplay row never uses a WanGP video model", () => {
  assert.equal(usesVideoModel(row()), false);
  assert.equal(usesVideoModel(row({ style: "basic" })), true);
  assert.equal(page.usesVideoModel(row()), false);
});

test("rows: Create and Agent rows may use Pure Gameplay, Drive rows may not", () => {
  assert.deepEqual(rowIssues(row()), []);
  assert.deepEqual(rowIssues(row({ origin: "agent" })), []);
  assert.ok(rowIssues(row({ origin: "drive", text: "Clip", model: null, sec: null })).includes(CAMPAIGN_ONLY_PROBLEM));
  assert.ok(rowIssues(row({ origin: "agent", style: "basic" })).includes("an Agent row needs a Lemo style or Pure Gameplay"));
});

test("the page's row rules match the server's", () => {
  assert.deepEqual(j(page.rowIssues(row(), pageCtx)), []);
  assert.deepEqual(j(page.rowIssues(row({ origin: "agent" }), pageCtx)), []);
  assert.ok(j(page.rowIssues(row({ origin: "drive", text: "Clip", model: null, sec: null }), pageCtx)).includes(CAMPAIGN_ONLY_PROBLEM));
  assert.ok(j(page.rowIssues(row({ origin: "agent", style: "basic" }), pageCtx)).includes("an Agent row needs a Lemo style or Pure Gameplay"));
});

test("the page offers Pure Gameplay on Create and Agent rows, never on Drive rows", () => {
  const ids = (r: Row) => j(page.styleGroups(r, pageCtx)).flatMap((grp: any) => grp.options.map((o: any) => o.value));
  assert.ok(ids(row()).includes(PURE_GAMEPLAY_ID));
  assert.ok(ids(row({ origin: "agent" })).includes(PURE_GAMEPLAY_ID));
  assert.ok(!ids(row({ origin: "agent" })).includes("basic"));
  assert.ok(!ids(row({ origin: "drive", style: "basic" })).includes(PURE_GAMEPLAY_ID));
});

test("its thumbnail is drawn", () => {
  const t = thumbnail(styleById(newStore(), PURE_GAMEPLAY_ID)!);
  assert.equal(t.type, "image/svg+xml");
  assert.match(String(t.body), /<svg/);
});

test("agents are told how to use Pure Gameplay", async () => {
  const { GUIDES } = await import("../src/api/guides.ts");
  assert.match(GUIDES.campaigns, /Pure Gameplay/);
  assert.match(GUIDES.campaigns, /footage: <path>/);
  assert.match(GUIDES.campaigns, /voice: <preset>/);
  assert.match(GUIDES.campaigns, /word for word/);
  assert.match(GUIDES.rules, /Pure Gameplay is only made from a campaign row/);
});
