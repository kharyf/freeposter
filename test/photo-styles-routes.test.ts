// Photo Style HTTP routes: the library of styles, and making slides from one over HTTP.
import "./isolated-home.ts";
import assert from "node:assert/strict";
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import Fastify from "fastify";
import { coverImage } from "../src/photo-styles/images.ts";
import { PhotoStyleJobs, type JobDeps } from "../src/photo-styles/jobs.ts";
import { registerPhotoStyleRoutes } from "../src/photo-styles/routes.ts";
import { registerResourceRoutes } from "../src/resources/routes.ts";
import { ResourceStore } from "../src/resources/store.ts";
import { makeVideo, newStore, tmp } from "./helpers.ts";
import { config } from "../src/config.ts";

const dir = tmp();
const greenPng = makeVideo(dir, "green.png", ["-f", "lavfi", "-i", "color=c=green:s=200x200", "-frames:v", "1"]);
const photoPng = makeVideo(dir, "photo.png", ["-f", "lavfi", "-i", "testsrc2=s=800x600", "-frames:v", "1"]);

async function server() {
  const store = newStore();
  const resources = new ResourceStore(store);
  const edit: JobDeps["edit"] = async (_b, _p, out) => { await coverImage(greenPng, out); };
  const deps: JobDeps = { resources, gpu: (fn) => fn(), edit, model: () => "test-model", dir: join(tmp(), "jobs") };
  const app = Fastify();
  registerResourceRoutes(app, store, resources);
  registerPhotoStyleRoutes(app, store, { ...deps, jobs: new PhotoStyleJobs(deps) });
  const copy = join(dir, `copy-${Math.random().toString(16).slice(2)}.png`);
  copyFileSync(photoPng, copy);
  const photo = await resources.addFile(1, copy, "cake.png", { tag: "cake" });
  if (typeof photo === "string") throw new Error(photo);
  return { app, photo, store };
}

const slides = [{ source: { kind: "edited" }, layers: [] }, { source: { kind: "zoom", of: 0, percent: 50 }, layers: [] }];

test("styles make a CRUD round trip, and a bad one is a 400", async () => {
  const { app } = await server();
  const made = await app.inject({ method: "POST", url: "/api/photo-styles", payload: { name: "Wrap", prompt: "wrap it", slides } });
  assert.equal(made.statusCode, 200, made.body);
  const id = made.json().id;
  const list = (await app.inject({ url: "/api/photo-styles" })).json();
  assert.deepEqual(list.styles.map((s: { id: string }) => s.id), [id]);
  assert.equal(typeof list.editModel, "string");
  const put = await app.inject({ method: "PUT", url: `/api/photo-styles/${id}`, payload: { name: "Wrap 2" } });
  assert.equal(put.json().name, "Wrap 2");
  assert.equal((await app.inject({ method: "PUT", url: "/api/photo-styles/nope", payload: { name: "x" } })).statusCode, 404);
  const bad = await app.inject({ method: "POST", url: "/api/photo-styles", payload: { name: "Bad", prompt: "p", slides: [{ source: { kind: "edited" }, layers: [] }, { source: { kind: "zoom", of: 1, percent: 50 }, layers: [] }] } });
  assert.equal(bad.statusCode, 400);
  assert.match(bad.json().error, /earlier slide/);
  assert.deepEqual((await app.inject({ method: "DELETE", url: `/api/photo-styles/${id}` })).json(), { ok: true });
  assert.equal((await app.inject({ method: "DELETE", url: `/api/photo-styles/${id}` })).statusCode, 404);
  assert.equal((await app.inject({ url: "/api/photo-styles" })).json().styles.length, 0);
});

test("make, poll, fetch a slide, then use the slides", async () => {
  const { app, photo } = await server();
  const made = await app.inject({ method: "POST", url: "/api/photo-styles/make", payload: { setId: 1, photoResourceId: photo.id, styleName: "Wrap", prompt: "wrap it", slides } });
  assert.equal(made.statusCode, 200, made.body);
  const id = made.json().id;
  let view = made.json();
  for (let i = 0; i < 200 && view.state !== "ready"; i++) {
    await new Promise((r) => setTimeout(r, 50));
    view = (await app.inject({ url: `/api/photo-styles/jobs/${id}` })).json();
  }
  assert.equal(view.state, "ready", view.error ?? "");
  const img = await app.inject({ url: `/api/photo-styles/jobs/${id}/slides/0` });
  assert.equal(img.headers["content-type"], "image/jpeg");
  assert.equal(img.headers["cache-control"], "no-store");
  assert.equal((await app.inject({ url: `/api/photo-styles/jobs/${id}/slides/5` })).statusCode, 404);
  const pre = await app.inject({ url: `/api/photo-styles/jobs/${id}/pre/1` });
  assert.equal(pre.statusCode, 200);
  assert.equal(pre.headers["content-type"], "image/png");
  assert.equal(pre.headers["cache-control"], "no-store");
  assert.equal((await app.inject({ url: `/api/photo-styles/jobs/${id}/pre/5` })).statusCode, 404);
  assert.equal((await app.inject({ url: `/api/photo-styles/jobs/${id}/pre/x` })).statusCode, 404);
  assert.equal((await app.inject({ url: "/api/photo-styles/jobs/nope/pre/0" })).statusCode, 404);
  assert.equal((await app.inject({ url: "/api/photo-styles/jobs/nope" })).statusCode, 404);
  const used = await app.inject({ method: "POST", url: `/api/photo-styles/jobs/${id}/use` });
  assert.equal(used.statusCode, 200, used.body);
  const { resourceIds } = used.json();
  assert.equal(resourceIds.length, 2);
  const listed = (await app.inject({ url: "/api/resources?set=1" })).json();
  const have = listed.sets.find((s: { id: number }) => s.id === 1).resources.map((r: { id: number }) => r.id);
  for (const r of resourceIds) assert.ok(have.includes(r));
  const usedAgain = await app.inject({ method: "POST", url: `/api/photo-styles/jobs/${id}/use` });
  assert.deepEqual(usedAgain.json().resourceIds, resourceIds, "a second use returns the first one's resources");
});

test("cancelling or using an unknown job is a 404", async () => {
  const { app } = await server();
  assert.equal((await app.inject({ method: "POST", url: "/api/photo-styles/jobs/nope/cancel" })).statusCode, 404);
  assert.equal((await app.inject({ method: "POST", url: "/api/photo-styles/jobs/nope/use" })).statusCode, 404);
  const bad = await app.inject({ method: "POST", url: "/api/photo-styles/make", payload: { setId: 1, photoResourceId: 999, styleName: "x", prompt: "p", slides } });
  assert.equal(bad.statusCode, 400);
});

test("the server serves the Photo Style jobs it is given, so the campaigns' runner and the page share one", async () => {
  const { buildServer } = await import("../src/server.ts");
  const { Runner } = await import("../src/runner.ts");
  const { publishers } = await import("../src/platforms/index.ts");
  const { config } = await import("../src/config.ts");
  const store = newStore();
  const view = { id: "shared", state: "ready", progress: 1, error: null, notes: [], slides: 1, editReused: false };
  const jobs = { get: (id: string) => (id === "shared" ? view : undefined) } as unknown as PhotoStyleJobs;
  const app = buildServer(store, new Runner(store, publishers, tmp()), publishers, { photoStyleJobs: jobs });
  const res = await app.inject({ method: "GET", url: "/api/photo-styles/jobs/shared", headers: { host: `localhost:${config.port}` } });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().id, "shared");
  await app.close();
});

test("a Photo Style prompt refuses video tags, and image tags when the edit model takes no references", async () => {
  const { app, store } = await server();
  const rs = new ResourceStore(store);
  const clip = await rs.addFile(1, makeVideo(tmp(), "c.mp4", ["-f", "lavfi", "-i", "testsrc2=size=64x64:d=1"]), "c.mp4", { tag: "clip" });
  assert.ok(typeof clip !== "string");
  const save = (prompt: string) => app.inject({ method: "POST", url: "/api/photo-styles", payload: { name: `P${Math.random()}`, prompt, slides: [{ source: { kind: "edited" }, layers: [] }] } });
  const bad = await save("wrap in @clip");
  assert.equal(bad.statusCode, 400);
  assert.match(bad.json().error, /only images and text resources can be tagged here/);
  const was = config.produce.wangpImageEditModel;
  config.produce.wangpImageEditModel = "flux_krea";
  try {
    const noRefs = await save("wrap in @cake");
    assert.equal(noRefs.statusCode, 400);
    assert.match(noRefs.json().error, /flux_krea/);
  } finally { config.produce.wangpImageEditModel = was; }
});
