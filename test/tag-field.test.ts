import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const g: any = {};
vm.runInNewContext(readFileSync("public/tag-field.js", "utf8"), g);
const T = g.FreePosterTags;
const j = (x: unknown) => JSON.parse(JSON.stringify(x));

test("tokens: known tags, ^@ mentions and unknown tags; an email isn't one", () => {
  const text = "use @logo and ^@nike, me@x.com @nope";
  const got = j(T.tokens(text, ["logo"])).map((t: any) => [text.slice(t.start, t.end), t.type]);
  assert.deepEqual(got, [["@logo", "tag"], ["^@nike", "mention"], ["@nope", "unknown"]]);
});

test("query: the partial tag at the caret, or null", () => {
  assert.equal(T.query("hi @lo", 6), "lo");
  assert.equal(T.query("hi @", 4), "");
  assert.equal(T.query("me@x", 4), null);
  assert.equal(T.query("hi @lo there", 12), null);
});

test("insert: replaces the partial tag and puts the caret after it", () => {
  assert.deepEqual(j(T.insert("hi @lo", 6, "logo")), { text: "hi @logo ", caret: 9 });
  assert.deepEqual(j(T.insert("hi @lo more", 6, "logo")), { text: "hi @logo more", caret: 8 });
});

test("the colours: the accent for tags, teal for ^@ mentions, light and dark", () => {
  const html = readFileSync("public/index.html", "utf8");
  assert.match(html, /--tag: var\(--accent\)/);
  assert.match(html, /--mention: #0f7f8c/);
  assert.match(html, /--mention: #4fc3cf/);
  assert.ok(html.includes('<script src="/tag-field.js"></script>'));
});

test("every free-text field has the picker, and captions only their ^@ colour", () => {
  const html = readFileSync("public/index.html", "utf8");
  const ps = readFileSync("public/photo-styles.js", "utf8");
  const oe = readFileSync("public/overlay-editor.js", "utf8");
  const picker = [
    [html, 'id="editInstructions"'], [html, 'id="styleDesc"'], [html, 'id="${p}text"'], [html, 'id="cpArText${c.id}"'], [html, 'class="cp-rtext"'],
    [html, "why-note"], [ps, 'id="psDesc"'], [ps, 'id="psPrompt"'], [ps, 'id="psPostPrompt"'], [oe, 'data-oe-f="text"'],
  ] as const;
  for (const [src, marker] of picker) {
    const at = src.indexOf(marker);
    assert.ok(at >= 0, `${marker} is in the page`);
    const tag = src.slice(src.lastIndexOf("<", at), src.indexOf(">", at));
    assert.match(tag, /data-tags=\\?["']picker\\?["']/, `${marker} has the picker`);
  }
  for (const marker of ['id="caption"', "data-edit-caption"]) {
    const at = html.indexOf(marker);
    const tag = html.slice(html.lastIndexOf("<", at), html.indexOf(">", at));
    assert.match(tag, /data-tags="mention"/, `${marker} colours ^@ mentions only`);
  }
});
