import "./isolated-home.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { publishers } from "../src/platforms/index.ts";
import { Runner } from "../src/runner.ts";
import { buildServer } from "../src/server.ts";
import { ExternalStore } from "../src/resources/external.ts";
import { newStore, tmp } from "./helpers.ts";

const B = "https://drive.google.com/drive/folders/1ZyXwVuTsRqP";

function setup(withFolder = false) {
  const store = newStore();
  if (withFolder) {
    store.saveDriveTokens({ accessToken: "a", refreshToken: "r", expiresAt: null }, "me@example.com");
    store.setDriveFolder("1AbCdEfGhIjK");
  }
  const app = buildServer(store, new Runner(store, publishers, tmp()), publishers);
  const call = (method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: object) => app.inject({ method, url, ...(payload ? { payload } : {}) });
  return { store, app, call };
}

test("a bad slug is refused with the slug rule", async () => {
  const { call } = setup();
  const res = await call("POST", "/api/external-resources", { type: "image", slug: "My-Pic", link: "https://x.com/a.png" });
  assert.equal(res.statusCode, 400);
  assert.match(res.json().error, /1 to 28 lowercase letters or digits/);
});

test("POST then GET lists the row", async () => {
  const { call } = setup();
  const made = await call("POST", "/api/external-resources", { type: "image", slug: "pic", link: "https://x.com/a.png" });
  assert.equal(made.statusCode, 200, made.body);
  const rows = (await call("GET", "/api/external-resources")).json().rows;
  assert.deepEqual(rows.map((r: any) => [r.type, r.slug, r.link]), [["image", "pic", "https://x.com/a.png"]]);
});

test("PATCH changes fields and checks them", async () => {
  const { call } = setup();
  const id = (await call("POST", "/api/external-resources", { type: "image", slug: "pic", link: "https://x.com/a.png" })).json().id;
  assert.equal((await call("PATCH", `/api/external-resources/${id}`, { link: "http://x.com" })).statusCode, 400);
  const ok = await call("PATCH", `/api/external-resources/${id}`, { slug: "pic2" });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().slug, "pic2");
  assert.equal((await call("PATCH", "/api/external-resources/999", { slug: "x" })).statusCode, 400);
});

test("the watched row's link is the folder the watcher reads, and deleting it stops the watching", async () => {
  const { store, call } = setup(true);
  const row = (await call("GET", "/api/external-resources")).json().rows[0];
  assert.equal(row.slug, "defaultgoogledrive");
  assert.equal((await call("PATCH", `/api/external-resources/${row.id}`, { link: B })).statusCode, 200);
  assert.deepEqual(new ExternalStore(store).watched().map((w) => w.folderId), ["1ZyXwVuTsRqP"]);
  assert.deepEqual((await call("DELETE", `/api/external-resources/${row.id}`)).json(), { ok: true });
  assert.deepEqual(new ExternalStore(store).watched(), []);
  assert.equal((await call("GET", "/api/external-resources")).json().rows.length, 0);

});

test("only a Google Drive folder can be watched, and turning Watch on starts a new baseline", async () => {
  const { store, call } = setup();
  const img = (await call("POST", "/api/external-resources", { type: "image", slug: "pic", link: "https://x.com/a.png" })).json();
  const bad = await call("PATCH", `/api/external-resources/${img.id}`, { watch: true });
  assert.equal(bad.statusCode, 400);
  assert.equal(bad.json().error, "only a Google Drive folder can be watched");
  const folder = (await call("POST", "/api/external-resources", { type: "folder", slug: "trip", link: B })).json();
  const on = await call("PATCH", `/api/external-resources/${folder.id}`, { watch: true });
  assert.equal(on.statusCode, 200, on.body);
  assert.equal(on.json().watch, true);
  assert.deepEqual(new ExternalStore(store).watched().map((w) => [w.slug, w.baselineDone]), [["trip", false]]);
  assert.equal((await call("PATCH", `/api/external-resources/${folder.id}`, { watch: "yes" })).statusCode, 400);
});
