import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const html = readFileSync("public/index.html", "utf8").replaceAll("\r\n", "\n");

/** The campaign card's markup function, from its name to the next top-level function. */
const card = (() => {
  const start = html.indexOf("function cpCardHtml(");
  assert.ok(start >= 0, "cpCardHtml exists");
  return html.slice(start, html.indexOf("\nfunction ", start + 1));
})();

test("the campaign card has an Override Description checkbox to the right of Autorun", () => {
  assert.ok(card.includes("data-cp-od="), "the checkbox is on the card");
  assert.ok(card.includes("> Override Description</label>"), "labelled Override Description");
  assert.ok(card.includes('${c.overrideDescription ? "checked" : ""}'), "ticked only when the campaign has it on (off by default)");
  assert.ok(card.indexOf("data-cp-autorun=") < card.indexOf("data-cp-od="), "it comes after the Autorun switch");
  assert.ok(card.includes('class="cp-ar-switches"'), "both switches share one row");
});

test("ticking Override Description saves it through its route", () => {
  assert.ok(html.includes("t.dataset.cpOd"), "the change handler reads the checkbox");
  assert.ok(html.includes("`/api/campaigns/${id}/override-description`"), "and calls the route");
  assert.ok(html.includes(".cp-ar-switches"), "the row has its style");
});

/** The held-files list's markup function. */
const held = (() => {
  const start = html.indexOf("function cpHeldHtml(");
  assert.ok(start >= 0, "cpHeldHtml exists");
  return html.slice(start, html.indexOf("\nfunction ", start + 1));
})();

test("releasing a file from a campaign's folder says it is set aside, not posted by its filename", () => {
  assert.ok(held.includes("f.campaignFolder"), "the list knows which files came from a campaign's folder");
  assert.ok(held.includes('title="Set it aside: files from a campaign\'s folder never post by their filename"'), "its button says so");
  assert.ok(held.includes("data-cp-release-aside"), "and marks the button for the confirm text");
  assert.ok(html.includes("Set this Drive file aside?\\n\\nIt came from a campaign's folder, so it never posts by its filename: nothing is posted."), "the confirm says nothing is posted");
});

/** A top-level function of the page, runnable here: its source with the globals it reads. */
function pageFn(name: string, globals: Record<string, unknown>): (...args: any[]) => string {
  const start = html.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} exists`);
  const source = html.slice(start, html.indexOf("\n}\n", start) + 2);
  return new Function(...Object.keys(globals), `${source}; return ${name};`)(...Object.values(globals));
}
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
const NAMES = { tiktok: "TikTok", instagram: "Instagram", facebook: "Facebook", x: "X", youtube: "YouTube" };
const PHONE = { id: "phoneposter", name: "PhonePoster", platforms: { tiktok: { photos: true, sound: true, maxHashtags: 5 }, instagram: { photos: false, sound: false, maxHashtags: null } } };
const plugins = (list: unknown[], campaign: Record<string, unknown>) =>
  pageFn("cpPluginsHtml", { cp: { plugins: list }, esc, icon: (p: string) => `<svg ${p}>`, CP_PP_PLATFORMS: Object.keys(NAMES), CP_PP_NAMES: NAMES })(
    { id: 7, pluginId: "", pluginPlatforms: ["tiktok"], pluginSound: "", ...campaign });

test("the campaign card offers each plugin added in Setup, and nothing when there is none", () => {
  assert.ok(card.includes("cpPluginsHtml(c)"));
  assert.equal(plugins([], {}), "");
  const out = plugins([PHONE, { id: "other", name: "Other <b>", platforms: { x: { photos: false, sound: false, maxHashtags: null } } }], { pluginId: "phoneposter" });
  assert.match(out, /data-cp-pl="7" value="phoneposter" checked> Use PhonePoster/);
  assert.match(out, /data-cp-pl="7" value="other" > Use Other &#60;b&#62;/);
  assert.equal(out.match(/data-cp-ps=/g)?.length, 1, "a Phone sound only for the plugin that can add one");
});

test("a plugin's platforms can be ticked only where it can post, and once the campaign uses it", () => {
  const box = (out: string, p: string) => out.match(new RegExp(`<input type="checkbox" data-cp-ppp="7" value="${p}"[^>]*>`))![0];
  const on = plugins([PHONE], { pluginId: "phoneposter" });
  assert.match(box(on, "tiktok"), /checked/);
  assert.doesNotMatch(box(on, "tiktok"), /disabled/);
  assert.doesNotMatch(box(on, "instagram"), /checked|disabled/);
  assert.match(box(on, "facebook"), /disabled/);
  assert.match(box(plugins([PHONE], {}), "tiktok"), /disabled/);
});

test("a campaign whose plugin is off or removed says its posts will fail, and lets the user stop using it", () => {
  const out = plugins([], { pluginId: "phoneposter", pluginName: "PhonePoster" });
  assert.match(out, /> Use PhonePoster</);
  assert.match(out, /data-cp-pl="7" value="phoneposter" checked/);
  assert.match(out, /its posts fail until/);
  assert.match(out, /data-setup="plugins"/);
});

test("the card saves the plugin, its platforms and its sound through their routes", () => {
  for (const route of ["plugin", "plugin-platforms", "plugin-sound"]) assert.ok(html.includes("`/api/campaigns/${id}/" + route + "`"), route);
  assert.doesNotMatch(html, /PhonePoster/, "the page knows plugins, not PhonePoster");
});

const listed = (over: Record<string, unknown> = {}) => ({ id: "phoneposter", name: "PhonePoster", dir: "C:\\src\\PhonePoster", enabled: true, problem: null, version: "0.1.0", description: "Posts <i>.", platforms: PHONE.platforms, usedBy: ["Warmup"], ...over });
const row = (p: unknown, checks: unknown = {}) => pageFn("pluginRowHtml", { esc, icon: (x: string) => `<svg ${x}>`, pluginChecks: checks, CP_PP_NAMES: NAMES })(p);

test("Setup has a Plugins section that lists each plugin with its switch, check and remove", () => {
  assert.ok(html.includes('{ id: "plugins", title: "Plugins" }'));
  const out = row(listed());
  assert.match(out, /PhonePoster/);
  assert.match(out, /Posts &#60;i&#62;\./, "a plugin's own text is never markup");
  assert.match(out, /Used by Warmup/);
  assert.match(out, /data-plugin-on="phoneposter" checked/);
  assert.match(out, /data-plugin-check="phoneposter"/);
  assert.match(out, /data-plugin-remove="phoneposter"/);
});

test("a plugin's check shows each finding; a broken plugin shows its problem and can't be checked", () => {
  const out = row(listed(), { phoneposter: { ok: false, checks: [{ level: "fail", text: "No phone connected <over> USB" }, { level: "ok", text: "ffprobe" }] } });
  assert.match(out, /check-bad">✗ No phone connected &#60;over&#62; USB/);
  assert.match(out, /check-ok">✓<\/span> ffprobe/);
  const broken = row(listed({ problem: "There's no freeposter-plugin.json" }));
  assert.match(broken, /no freeposter-plugin\.json/);
  assert.doesNotMatch(broken, /data-plugin-check/);
});

test("the campaign card has a Delete button, which asks before calling its route", () => {
  assert.ok(card.includes('data-cp-delete="${c.id}"'));
  assert.ok(card.includes(">Delete</button>"));
  assert.ok(card.indexOf("data-cp-run=") < card.indexOf("data-cp-delete="), "it comes after Stop / Start");
  const handler = html.slice(html.indexOf('closest("[data-cp-delete]")'));
  const asks = handler.indexOf("confirm("), calls = handler.indexOf('cpCall("DELETE", `/api/campaigns/${id}`)');
  assert.ok(asks > 0 && calls > asks, "it asks first");
});
