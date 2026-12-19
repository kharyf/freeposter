import "./isolated-home.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { publishers } from "../src/platforms/index.ts";
import { ExternalStore } from "../src/resources/external.ts";
import { expandTextTags, tagFieldProblem } from "../src/resources/fields.ts";
import { ResourceStore } from "../src/resources/store.ts";
import { Runner } from "../src/runner.ts";
import { buildServer } from "../src/server.ts";
import { makeVideo, newStore, tmp } from "./helpers.ts";

async function setup() {
  const store = newStore();
  const rs = new ResourceStore(store);
  rs.addText(1, "Line", "this", "line");
  const png = makeVideo(tmp(), "p.png", ["-f", "lavfi", "-i", "color=red:s=32x32", "-frames:v", "1"]);
  const pic = await rs.addFile(1, png, "p.png", { tag: "pic" });
  assert.equal(typeof pic, "object", typeof pic === "string" ? pic : "");
  const mp3 = makeVideo(tmp(), "s.mp3", ["-f", "lavfi", "-i", "sine=frequency=440", "-t", "1"]);
  await rs.addFile(1, mp3, "s.mp3", { tag: "song" });
  const ext = new ExternalStore(store);
  ext.add({ type: "image", slug: "extpic", link: "https://example.com/a.png" });
  ext.add({ type: "folder", slug: "trip", link: "https://drive.google.com/drive/folders/1AbCdEfGhIjK" });
  return { store, rs, ext };
}

test("an unknown tag is refused in every field kind, naming the set", async () => {
  const { store } = await setup();
  for (const field of ["media", "shown", "photo-prompt"] as const) {
    assert.equal(tagFieldProblem(store, field, "use @nope", 1), "no resource tagged @nope in the account set Personal Brand", field);
  }
  assert.equal(tagFieldProblem(store, "media", "use @pic @song @extpic @trip @line", 1), null);
});

test("shown and spoken fields take only text resources", async () => {
  const { store } = await setup();
  assert.equal(tagFieldProblem(store, "shown", "say @line", 1), null);
  for (const t of ["@pic", "@song", "@extpic", "@trip"]) assert.equal(tagFieldProblem(store, "shown", `x ${t}`, 1), "only text resources can be tagged here", t);
});

test("photo prompts take images and text resources only", async () => {
  const { store } = await setup();
  assert.equal(tagFieldProblem(store, "photo-prompt", "wrap in @pic like @line, see @extpic", 1), null);
  for (const t of ["@song", "@trip"]) assert.equal(tagFieldProblem(store, "photo-prompt", `x ${t}`, 1), "only images and text resources can be tagged here", t);
});

test("a ^@mention is never a tag", async () => {
  const { store } = await setup();
  assert.equal(tagFieldProblem(store, "shown", "thanks ^@nope", 1), null);
});

test("expandTextTags puts a text resource's words in place, and ^@ back to @", async () => {
  const { store } = await setup();
  assert.equal(expandTextTags(store, "Try @line today, ^@nike", 1), "Try this today, @nike");
  assert.equal(expandTextTags(store, "no tags", 1), "no tags");
});

test("GET /api/tags lists the set's resources and the external ones", async () => {
  const { store } = await setup();
  const app = buildServer(store, new Runner(store, publishers, tmp()), publishers);
  const res = await app.inject("/api/tags?set=1");
  assert.equal(res.statusCode, 200, res.body);
  const tags = res.json().tags as { tag: string; kind: string; external: boolean }[];
  const by = Object.fromEntries(tags.map((t) => [t.tag, [t.kind, t.external]]));
  assert.deepEqual(by.line, ["text", false]);
  assert.deepEqual(by.pic, ["image", false]);
  assert.deepEqual(by.extpic, ["image", true]);
  assert.deepEqual(by.trip, ["folder", true]);
  assert.equal((await app.inject("/api/tags?set=nope")).statusCode, 400);
});

test("a Pure Gameplay row takes only text resources", async () => {
  const { store } = await setup();
  assert.equal(tagFieldProblem(store, "gameplay", "with @line", 1), null);
  assert.equal(tagFieldProblem(store, "gameplay", "with @song", 1), "Pure Gameplay can't use @song (audio): tag only text resources in a Pure Gameplay row");
  assert.equal(tagFieldProblem(store, "gameplay", "with @trip", 1), "Pure Gameplay can't use @trip (folder): tag only text resources in a Pure Gameplay row");
});
