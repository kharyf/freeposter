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
