import "./isolated-home.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { createEditFor } from "../src/edit/create.ts";
import { DEFAULT_EDIT } from "../src/edit/settings.ts";
import { ExternalStore } from "../src/resources/external.ts";
import { resourceTools } from "../src/resources/mcp-tools.ts";
import { ResourceStore } from "../src/resources/store.ts";
import { resolveAllResources } from "../src/resources/use.ts";
import { json, makeVideo, mockFetch, newStore, sha256, tmp, verticalSilent } from "./helpers.ts";

let red: Buffer, blue: Buffer, redPath: string, mp3a: Buffer, mp3b: Buffer, clip: string;
before(() => {
  const dir = tmp();
  redPath = makeVideo(dir, "r.png", ["-f", "lavfi", "-i", "color=red:s=64x64", "-frames:v", "1"]);
  red = readFileSync(redPath);
  blue = readFileSync(makeVideo(dir, "b.png", ["-f", "lavfi", "-i", "color=blue:s=64x64", "-frames:v", "1"]));
  mp3a = readFileSync(makeVideo(dir, "a.mp3", ["-f", "lavfi", "-i", "sine=frequency=440", "-t", "1"]));
  mp3b = readFileSync(makeVideo(dir, "b.mp3", ["-f", "lavfi", "-i", "sine=frequency=660", "-t", "1"]));
  clip = verticalSilent(dir, 2);
});
let restore: (() => void) | undefined;
after(() => restore?.());

const body = (b: Buffer) => new Response(new Uint8Array(b), { status: 200, headers: { "content-length": String(b.length) } });
const drive = { token: async () => "tok" };

function setup() {
  const store = newStore();
  return { store, rs: new ResourceStore(store), ext: new ExternalStore(store) };
}

test("an external @slug in instructions becomes a snapshot use with its default role", async () => {
  const { store, rs, ext } = setup();
  ext.add({ type: "image", slug: "pic", link: "https://example.com/pic.png" });
  const m = mockFetch(() => body(red));
  restore = m.restore;
  const uses = await resolveAllResources(rs, store, 1, [], "put @pic on it", undefined, [], drive);
  assert.ok(Array.isArray(uses), String(uses));
  assert.equal(uses.length, 1);
  const { source, tag, kind, as } = uses[0];
  assert.deepEqual({ source, tag, kind, as }, { source: "external", tag: "pic", kind: "image", as: "overlay" });
  assert.equal(uses[0].sha256, sha256(redPath));
  m.restore();
});

test("an external folder of two songs hits the one-music limit", async () => {
  const { store, rs, ext } = setup();
  ext.add({ type: "folder", slug: "songs", link: "https://drive.google.com/drive/folders/1AbCdEfGhIjK" });
  const m = mockFetch((url) => {
    if (url.includes("/files?")) return json({ files: [
      { id: "songA000000", name: "a.mp3", mimeType: "audio/mpeg", size: String(mp3a.length), md5Checksum: "a" },
      { id: "songB000000", name: "b.mp3", mimeType: "audio/mpeg", size: String(mp3b.length), md5Checksum: "b" },
    ] });
    return body(url.includes("songA") ? mp3a : mp3b);
  });
  restore = m.restore;
  assert.equal(await resolveAllResources(rs, store, 1, [], "with @songs", undefined, [], drive), "only one music resource per edit");
  m.restore();
});

test("a redo keeps the copy it was made with, even after the link changed, and fetches nothing", async () => {
  const { store, rs, ext } = setup();
  ext.add({ type: "image", slug: "pic", link: "https://example.com/pic.png" });
  let serve = red;
  const m = mockFetch(() => body(serve));
  restore = m.restore;
  const edit = await createEditFor(store, rs, { source: { path: clip, sha256: sha256(clip) }, settings: { ...DEFAULT_EDIT, instructions: "logo @pic" }, setId: 1, refs: [] }, drive);
  assert.equal(typeof edit, "object", String(edit));
  const first = (edit as any).settings.resources;
  serve = blue;
  const before = m.calls.length;
  const redo = await createEditFor(store, rs, { source: { path: clip, sha256: sha256(clip) }, settings: { ...DEFAULT_EDIT, instructions: "logo @pic, bigger" }, setId: 1, refs: [], keep: first }, drive);
  assert.equal(typeof redo, "object", String(redo));
  assert.equal((redo as any).settings.resources[0].sha256, sha256(redPath));
  assert.equal(m.calls.length, before, "the redo didn't read the link again");
  m.restore();
});

test("list_resources shows external resources too", async () => {
  const { store, rs, ext } = setup();
  ext.add({ type: "image", slug: "pic", link: "https://example.com/pic.png" });
  const list = resourceTools(store, rs).find((t) => t.name === "list_resources")!;
  const out = (await list.run({})) as any;
  assert.ok(out.external.some((e: any) => e.slug === "pic" && e.type === "image" && e.external === true), JSON.stringify(out));
});
