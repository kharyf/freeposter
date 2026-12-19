import "./isolated-home.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { newStore } from "./helpers.ts";
import { ResourceStore } from "../src/resources/store.ts";
import { driveFileIdFrom, ExternalStore, linkProblem, slugProblem } from "../src/resources/external.ts";

const FOLDER = "https://drive.google.com/drive/folders/1AbCdEfGhIjK";

test("slugProblem allows 1 to 28 lowercase letters and digits only", () => {
  assert.equal(slugProblem("defaultgoogledrive"), null);
  assert.equal(slugProblem("a".repeat(28)), null);
  for (const bad of ["a".repeat(29), "Beach", "my-beach", "my beach", ""]) assert.equal(typeof slugProblem(bad), "string", bad);
});

test("linkProblem wants https, and a Google Drive folder for a Folder", () => {
  assert.equal(typeof linkProblem("image", "http://x.com/a.png"), "string");
  assert.equal(linkProblem("image", "https://x.com/a.png"), null);
  assert.equal(typeof linkProblem("folder", "https://example.com/dir"), "string");
  assert.equal(linkProblem("folder", FOLDER), null);
});

test("driveFileIdFrom reads Drive file links", () => {
  assert.equal(driveFileIdFrom("https://drive.google.com/file/d/1AbCdEfGhIjK/view?usp=sharing"), "1AbCdEfGhIjK");
  assert.equal(driveFileIdFrom("https://drive.google.com/open?id=1AbCdEfGhIjK"), "1AbCdEfGhIjK");
  assert.equal(driveFileIdFrom("https://drive.google.com/uc?id=1AbCdEfGhIjK&export=download"), "1AbCdEfGhIjK");
  assert.equal(driveFileIdFrom("https://example.com/a.png"), null);
});

test("add, bySlug, a duplicate refused, and a removed slug is free again", () => {
  const ext = new ExternalStore(newStore());
  const row = ext.add({ type: "image", slug: "pic", link: "https://x.com/a.png" });
  assert.equal(typeof row, "object");
  assert.equal(ext.bySlug("pic")?.link, "https://x.com/a.png");
  assert.equal(typeof ext.add({ type: "image", slug: "pic", link: "https://x.com/b.png" }), "string");
  ext.remove((row as any).id);
  assert.equal(ext.bySlug("pic"), undefined);
  assert.equal(typeof ext.add({ type: "video", slug: "pic", link: "https://x.com/b.mp4" }), "object");
});

test("update checks the same rules", () => {
  const ext = new ExternalStore(newStore());
  const row = ext.add({ type: "image", slug: "pic", link: "https://x.com/a.png" }) as any;
  assert.equal(typeof ext.update(row.id, { slug: "Bad-Slug" }), "string");
  assert.equal(typeof ext.update(row.id, { link: "ftp://x" }), "string");
  assert.equal((ext.update(row.id, { slug: "pic2" }) as any).slug, "pic2");
});

test("a name can't be both an internal tag and an external slug", () => {
  const store = newStore();
  const rs = new ResourceStore(store);
  const ext = new ExternalStore(store);
  assert.equal(typeof rs.addText(1, "Beach", "x", "beach"), "object");
  assert.equal(ext.add({ type: "image", slug: "beach", link: "https://x.com/a.png" }), "@beach is already a resource in Personal Brand");
  assert.equal(typeof ext.add({ type: "image", slug: "sea", link: "https://x.com/a.png" }), "object");
  assert.equal(rs.addText(1, "Sea", "x", "sea"), "@sea is already an external resource");
  const note = rs.addText(1, "Note", "x", "note") as any;
  assert.equal(rs.update(note.id, { tag: "sea" }), "@sea is already an external resource");
});

test("the watched Drive folder becomes the defaultgoogledrive row, once", () => {
  const store = newStore();
  store.saveDriveTokens({ accessToken: "a", refreshToken: "r", expiresAt: null }, "me@example.com");
  store.setDriveFolder("1AbCdEfGhIjK");
  const ext = new ExternalStore(store);
  const rows = ext.list().map(({ type, slug, link, watch }) => ({ type, slug, link, watch }));
  assert.deepEqual(rows, [{ type: "folder", slug: "defaultgoogledrive", link: FOLDER, watch: true }]);
  new ExternalStore(store);
  assert.equal(ext.list().length, 1);
  ext.remove(ext.list()[0].id);
  assert.equal(new ExternalStore(store).list().length, 0); // deleting it doesn't bring it back
});

test("a resource added without a tag never takes an external slug", () => {
  const store = newStore();
  const rs = new ResourceStore(store);
  new ExternalStore(store).add({ type: "image", slug: "sea", link: "https://x.com/a.png" });
  assert.equal((rs.addText(1, "Sea", "x") as any).tag, "sea-2");
});
