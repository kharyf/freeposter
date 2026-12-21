import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const html = readFileSync("public/index.html", "utf8");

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

test("the campaign card has a platform check toggle per platform, between Use PhonePoster and Phone sound", () => {
  const pp = card.indexOf("data-cp-pp=");
  const plat = card.indexOf("data-cp-ppp=");
  const sound = card.indexOf("data-cp-ps=");
  assert.ok(pp >= 0 && plat > pp && sound > plat, "Use PhonePoster, then the platform toggles, then Phone sound");
  assert.ok(card.includes("CP_PP_PLATFORMS.map("), "one toggle for each platform");
  assert.ok(card.includes("${icon(p)}"), "each shows the platform's icon");
  assert.ok(card.includes("(c.phonePlatforms || []).includes(p)"), "ticked for the platforms the campaign hands to the phone");
  assert.ok(card.includes("(c.phonePlatformsSupported || []).includes(p)"), "and enabled only where PhonePoster can post");
  assert.match(html, /const CP_PP_PLATFORMS = \["tiktok", "instagram", "facebook", "x", "youtube"\];/);
});

test("ticking a platform saves the campaign's ticked platforms through their route", () => {
  assert.ok(html.includes("t.dataset.cpPpp"), "the change handler reads the toggles");
  assert.ok(html.includes("`/api/campaigns/${id}/phone-platforms`"), "and calls the route");
  assert.ok(html.includes('input[data-cp-ppp="${id}"]:checked'), "sending every ticked toggle of that campaign");
  assert.ok(html.includes(".cp-pp-platforms"), "the toggles have their style");
});
