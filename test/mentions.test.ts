import assert from "node:assert/strict";
import test from "node:test";
import { captionLength, captionProblem, escapeMentions, postedCaption } from "../src/mentions.ts";
import { mentionedTags } from "../src/resources/use.ts";

test("a caption with a plain @name is refused; ^@name, emails and URLs are fine", () => {
  assert.equal(captionProblem("hi @nike"), "write ^@name for a mention");
  assert.equal(captionProblem("(@nike)"), "write ^@name for a mention");
  assert.equal(captionProblem("hi ^@nike"), null);
  assert.equal(captionProblem("mail me@x.com"), null);
  assert.equal(captionProblem("see https://x.com/@me"), null);
  assert.equal(captionProblem("just text"), null);
});

test("postedCaption turns ^@ back into @", () => {
  assert.equal(postedCaption("^@a and ^@b"), "@a and @b");
  assert.equal(postedCaption("no mentions"), "no mentions");
});

test("escapeMentions writes plain @names as ^@names, once", () => {
  const s = "@a, (@b) me@x.com ^@c";
  assert.equal(escapeMentions(s), "^@a, (^@b) me@x.com ^@c");
  assert.equal(escapeMentions(escapeMentions(s)), escapeMentions(s));
});

test("captionLength counts ^@ as @", () => {
  assert.equal(captionLength("^@ab"), 3);
  assert.equal(captionLength("abc"), 3);
});

test("a ^@mention isn't a resource tag", () => {
  assert.deepEqual(mentionedTags("^@nike @logo"), ["logo"]);
});
