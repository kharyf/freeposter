import "./isolated-home.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { config } from "../src/config.ts";
import { DEFAULT_EDIT } from "../src/edit/settings.ts";
import { parseLayers } from "../src/edit/overlays/layers.ts";
import { resolveLayers } from "../src/edit/overlays/render.ts";
import { publishers } from "../src/platforms/index.ts";
import { ResourceStore } from "../src/resources/store.ts";
import { Runner } from "../src/runner.ts";
import { buildServer } from "../src/server.ts";
import { makeVideo, mcpFixture, multipart, newStore, sha256, tmp, verticalSilent } from "./helpers.ts";

async function setup() {
  const store = newStore();
  const rs = new ResourceStore(store);
  rs.addText(1, "Line", "this", "line");
  const pic = await rs.addFile(1, makeVideo(tmp(), "p.png", ["-f", "lavfi", "-i", "color=red:s=32x32", "-frames:v", "1"]), "p.png", { tag: "pic" });
  assert.ok(typeof pic !== "string");
  const app = buildServer(store, new Runner(store, publishers, tmp()), publishers);
  return { store, rs, app };
}

test("a style's description takes only text tags, and shows their words on its card", async () => {
  const { app } = await setup();
  const post = (description: string) => {
    const m = multipart({ name: `S ${description.length}`, description, steps: JSON.stringify({ tighten: true }) });
    return app.inject({ method: "POST", url: "/api/styles", headers: m.headers, payload: m.payload });
  };
  const bad = await post("logo @pic");
  assert.equal(bad.statusCode, 400);
  assert.match(bad.json().error, /only text resources can be tagged here/);
  const ok = await post("Try @line now");
  assert.equal(ok.statusCode, 200, ok.body);
  const styles = (await app.inject("/api/styles")).json();
  const list = Array.isArray(styles) ? styles : styles.styles;
  assert.equal(list.find((s: any) => s.id === ok.json().id).description, "Try this now");
});

test("a Photo Style's description takes only text tags, and is listed with their words", async () => {
  const { app } = await setup();
  const bad = await app.inject({ method: "POST", url: "/api/photo-styles", payload: { name: "A", description: "with @pic", prompt: "p", slides: [{ source: { kind: "edited" }, layers: [] }] } });
  assert.equal(bad.statusCode, 400);
  assert.match(bad.json().error, /only text resources can be tagged here/);
  const ok = await app.inject({ method: "POST", url: "/api/photo-styles", payload: { name: "B", description: "say @line", prompt: "p", slides: [{ source: { kind: "edited" }, layers: [] }] } });
  assert.equal(ok.statusCode, 200, ok.body);
  const listed = (await app.inject("/api/photo-styles")).json().styles.find((s: any) => s.name === "B");
  assert.equal(listed.description, "say this");
});

test("hook Words, CTA Spoken text and Angle Description refuse media tags", async () => {
  const { app } = await setup();
  const own = { host: `localhost:${config.port}` };
  for (const kind of ["hook", "angle", "cta"]) {
    const res = await app.inject({ method: "POST", url: "/api/library", headers: own, payload: { kind, name: `${kind}1`, text: "see @pic", ...(kind === "cta" ? { url: "https://example.com" } : {}) } });
    assert.equal(res.statusCode, 400, `${kind}: ${res.body}`);
    assert.match(res.body, /only text resources can be tagged here/);
  }
});

test("an overlay text layer draws a text resource's words", async () => {
  const { store } = await setup();
  const s = { ...DEFAULT_EDIT, setId: 1, layers: parseLayers([{ type: "text", text: "Hi @line" }]) };
  const { steps } = await resolveLayers(s as never, 3, { expand: (t) => t.replace("@line", "this") });
  const ass = steps.find((st) => st.kind === "ass") as { ass: string } | undefined;
  assert.ok(ass, JSON.stringify(steps));
  assert.match(ass.ass, /Hi this/);
  void store;
});

test("a redo that tags more media keeps the old resources and adds the new", async () => {
  const { dir, store, call } = mcpFixture();
  const rs = new ResourceStore(store);
  const logo = await rs.addFile(1, makeVideo(tmp(), "l.png", ["-f", "lavfi", "-i", "color=red:s=32x32", "-frames:v", "1"]), "l.png", { tag: "logo" });
  const song = await rs.addFile(1, makeVideo(tmp(), "s.mp3", ["-f", "lavfi", "-i", "sine=frequency=440", "-t", "1"]), "s.mp3", { tag: "song" });
  assert.ok(typeof logo !== "string" && typeof song !== "string");
  const clip = verticalSilent(dir, 2);
  const made = await call("create_edit", { video_path: clip, settings: { instructions: "with @logo" } });
  assert.equal(made.isError, undefined, made.content?.[0]?.text);
  const id = made.structuredContent.id ?? made.structuredContent.edit_id;
  store.updateEdit(id, { state: "ready", outputPath: clip, durationSec: 2 });
  const redo = await call("revise_edit", { edit_id: id, settings: { instructions: "add @song" } });
  assert.equal(redo.isError, undefined, redo.content?.[0]?.text);
  const newId = redo.structuredContent.id ?? redo.structuredContent.edit_id;
  assert.deepEqual(store.edit(newId)!.settings.resources?.map((r) => r.tag).sort(), ["logo", "song"]);
  void sha256;
});
