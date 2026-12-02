// The overlay library, fonts and one-frame preview over HTTP, and the MCP tools that add to the library.
import "./isolated-home.ts";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import multipart from "@fastify/multipart";
import Fastify from "fastify";
import { MAX_ASSET_BYTES } from "../src/edit/overlays/library.ts";
import { registerOverlayRoutes } from "../src/edit/overlays/routes.ts";
import { fontsDir } from "../src/edit/overlays/fonts.ts";
import { probe } from "../src/media.ts";
import { publishers } from "../src/platforms/index.ts";
import { ReviewService } from "../src/review/service.ts";
import { Runner } from "../src/runner.ts";
import { buildServer } from "../src/server.ts";
import { mcpFixture, newStore, tmp } from "./helpers.ts";

/** A real 1x1 transparent PNG. */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

function server() {
  const store = newStore();
  const runner = new Runner(store, publishers, tmp());
  const reviews = new ReviewService(store, { publishers, runner, dir: tmp() });
  const app = buildServer(store, runner, publishers, {}, undefined, undefined, {} as never, { service: reviews });
  return { store, app };
}

/** A multipart body with a `file` part (and any text fields), like a browser FormData upload. */
function upload(file: { name: string; data: Buffer; type: string }, fields: Record<string, string> = {}) {
  const boundary = "----fp" + Math.random().toString(16).slice(2);
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`), file.data, Buffer.from(`\r\n--${boundary}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { "content-type": `multipart/form-data; boundary=${boundary}` } };
}

test("a library image uploads, lists, comes back byte-identical, and deletes", async () => {
  const { app } = server();
  const up = await app.inject({ method: "POST", url: "/api/overlays/assets", ...upload({ name: "dot.png", data: PNG, type: "image/png" }, { name: "Dot" }) });
  assert.equal(up.statusCode, 200, up.body);
  const asset = up.json();
  assert.equal(asset.name, "Dot");
  const list = (await app.inject("/api/overlays/assets")).json();
  assert.deepEqual(list.assets.map((a: any) => [a.sha256, a.url]), [[asset.sha256, `/api/overlays/assets/${asset.sha256}`]]);
  const got = await app.inject(`/api/overlays/assets/${asset.sha256}`);
  assert.equal(got.statusCode, 200);
  assert.equal(got.headers["content-type"], "image/png");
  assert.match(got.headers["cache-control"] as string, /immutable/);
  assert.ok(got.rawPayload.equals(PNG));
  assert.equal((await app.inject("/api/overlays/assets/not-a-sha")).statusCode, 404);
  assert.equal((await app.inject({ method: "DELETE", url: `/api/overlays/assets/${asset.sha256}` })).statusCode, 200);
  // Gone from the list, but edits and styles already using it still need the picture.
  assert.deepEqual((await app.inject("/api/overlays/assets")).json().assets, []);
  const after = await app.inject(`/api/overlays/assets/${asset.sha256}`);
  assert.equal(after.statusCode, 200);
  assert.ok(after.rawPayload.equals(PNG));
  await app.close();
});

test("a JPEG is refused as a library image", async () => {
  const { app } = server();
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200)]);
  const res = await app.inject({ method: "POST", url: "/api/overlays/assets", ...upload({ name: "a.jpg", data: jpeg, type: "image/jpeg" }) });
  assert.equal(res.statusCode, 400);
  assert.match(res.json().error, /PNG or WebP/);
  await app.close();
});

test("a font uploads and is listed, served with its type, and deletes; shipped fonts stay", async () => {
  const { app } = server();
  const shipped = (await app.inject("/api/overlays/fonts")).json().fonts;
  const builtIn = shipped.find((f: any) => f.builtIn);
  assert.ok(builtIn, "a shipped font is listed");
  const bytes = readFileSync(join(fontsDir(), builtIn.file));
  const up = await app.inject({ method: "POST", url: "/api/overlays/fonts", ...upload({ name: "Mine.ttf", data: bytes, type: "font/ttf" }) });
  assert.equal(up.statusCode, 200, up.body);
  const font = up.json();
  const fonts = (await app.inject("/api/overlays/fonts")).json().fonts;
  const listed = fonts.find((f: any) => f.file === font.file);
  assert.ok(listed, "the upload is listed");
  assert.equal(listed.url, `/api/overlays/fonts/${encodeURIComponent(font.file)}`);
  const served = await app.inject(listed.url);
  assert.equal(served.statusCode, 200);
  assert.match(served.headers["content-type"] as string, /^font\/(ttf|otf)$/);
  assert.equal((await app.inject("/api/overlays/fonts/..%2F..%2Fpackage.json")).statusCode, 404);
  assert.equal((await app.inject({ method: "DELETE", url: `/api/overlays/fonts/${font.file}` })).statusCode, 200);
  assert.equal((await app.inject({ method: "DELETE", url: `/api/overlays/fonts/${builtIn.file}` })).statusCode, 404);
  const bad = await app.inject({ method: "POST", url: "/api/overlays/fonts", ...upload({ name: "x.txt", data: Buffer.from("hi"), type: "text/plain" }) });
  assert.equal(bad.statusCode, 400);
  await app.close();
});

test("the preview is one 1080x1920 PNG, and a bad layer is a 400", async () => {
  const { app } = server();
  const layers = [{ type: "text", text: "Hello", anchor: "center" }];
  const res = await app.inject({ method: "POST", url: "/api/overlays/preview", payload: { layers, t: 0 } });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.headers["content-type"], "image/png");
  assert.ok(Array.isArray(JSON.parse(decodeURIComponent(res.headers["x-overlay-notes"] as string))));
  const file = join(tmp(), "preview.png");
  writeFileSync(file, res.rawPayload);
  const info = await probe(file);
  assert.deepEqual([info.width, info.height], [1080, 1920]);
  const bad = await app.inject({ method: "POST", url: "/api/overlays/preview", payload: { layers: [{ type: "nope" }] } });
  assert.equal(bad.statusCode, 400);
  assert.ok(bad.json().error);
  const missing = await app.inject({ method: "POST", url: "/api/overlays/preview", payload: { layers, background: { assetSha: "0".repeat(64) } } });
  assert.equal(missing.statusCode, 400);
  await app.close();
});

test("the presets are served raw as { presets }: four, in order, frame-png with no asset yet", async () => {
  const { app } = server();
  const res = await app.inject("/api/overlays/presets");
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.deepEqual(Object.keys(body), ["presets"]);
  assert.deepEqual(body.presets.map((p: any) => p.id), ["hook-title", "lower-third", "corner-emoji", "frame-png"]);
  const frame = body.presets[3].layers[0];
  assert.equal(frame.asset, "");
  assert.equal(frame.fit, "frame");
  await app.close();
});

test("an image over 25 MB is refused while uploading", async () => {
  const { app } = server();
  const big = Buffer.alloc(MAX_ASSET_BYTES + 1024);
  PNG.copy(big);
  const res = await app.inject({ method: "POST", url: "/api/overlays/assets", ...upload({ name: "big.png", data: big, type: "image/png" }) });
  assert.equal(res.statusCode, 400);
  assert.match(res.json().error, /25 MB/);
  await app.close();
});

test("deleting what isn't there, or a font that isn't the user's, deletes nothing", async () => {
  const { app } = server();
  assert.equal((await app.inject({ method: "DELETE", url: `/api/overlays/assets/${"a".repeat(64)}` })).statusCode, 404);
  assert.equal((await app.inject({ method: "DELETE", url: "/api/overlays/fonts/user-nothing.ttf" })).statusCode, 404);
  const before = readdirSync(fontsDir()).sort();
  const traversal = await app.inject({ method: "DELETE", url: "/api/overlays/fonts/..%2Fx" });
  assert.ok([400, 404].includes(traversal.statusCode), String(traversal.statusCode));
  const builtIn = (await app.inject("/api/overlays/fonts")).json().fonts.find((f: any) => f.builtIn);
  assert.equal((await app.inject({ method: "DELETE", url: `/api/overlays/fonts/${builtIn.file}` })).statusCode, 404);
  assert.deepEqual(readdirSync(fontsDir()).sort(), before);
  await app.close();
});

test("a preview note naming an emoji survives the header: URL-encoded JSON", async () => {
  const app = Fastify();
  app.register(multipart);
  registerOverlayRoutes(app, newStore(), { fetcher: async () => { throw new Error("offline"); } });
  // A rare emoji, so no copy cached by another test hides the failed download.
  const emoji = "🦩";
  const res = await app.inject({ method: "POST", url: "/api/overlays/preview", payload: { layers: [{ type: "emoji", emoji }] } });
  assert.equal(res.statusCode, 200, res.body);
  const notes = JSON.parse(decodeURIComponent(res.headers["x-overlay-notes"] as string));
  assert.deepEqual(notes, [`emoji ${emoji} couldn't be downloaded`]);
  await app.close();
});

test("MCP: add_overlay_asset and add_font read local files, and refuse bad paths", async () => {
  const { dir, call, app } = mcpFixture();
  const missing = await call("add_overlay_asset", { path: join(dir, "nope.png"), name: "x" });
  assert.equal(missing.isError, true);
  assert.match(JSON.stringify(missing.content), /no file|regular file/);
  const folder = await call("add_overlay_asset", { path: dir, name: "x" });
  assert.equal(folder.isError, true);
  const relative = await call("add_overlay_asset", { path: "dot.png", name: "x" });
  assert.equal(relative.isError, true);
  assert.match(JSON.stringify(relative.content), /absolute/);
  const txt = join(dir, "notes.txt");
  writeFileSync(txt, "hello");
  const notFont = await call("add_font", { path: txt, name: "notes.txt" });
  assert.equal(notFont.isError, true);
  assert.match(JSON.stringify(notFont.content), /\.ttf or \.otf/);
  const png = join(dir, "dot.png");
  writeFileSync(png, PNG);
  const added = await call("add_overlay_asset", { path: png, name: "Dot" });
  assert.ok(!added.isError, JSON.stringify(added));
  assert.equal(added.structuredContent.name, "Dot");
  const listed = await call("list_overlay_assets");
  assert.equal(listed.structuredContent.assets.length, 1);
  assert.ok(Array.isArray((await call("list_fonts")).structuredContent.fonts));
  const font = join(fontsDir(), readdirSync(fontsDir()).find((f) => /\.ttf$/i.test(f))!);
  const f = await call("add_font", { path: font, name: "Copy.ttf" });
  assert.ok(!f.isError, JSON.stringify(f));
  await app.close();
});

test("a huge t is held near the layers' end, so the preview stays quick", async () => {
  const { app } = server();
  const up = await app.inject({ method: "POST", url: "/api/overlays/assets", ...upload({ name: "dot.png", data: PNG, type: "image/png" }) });
  const layers = [{ type: "image", asset: up.json().sha256, start: 0 }];
  const started = Date.now();
  const res = await app.inject({ method: "POST", url: "/api/overlays/preview", payload: { layers, t: 86400 } });
  assert.equal(res.statusCode, 200, res.body);
  assert.ok(Date.now() - started < 10_000, `took ${Date.now() - started} ms`);
  await app.close();
});

test("a second preview while one is running is a 429", async () => {
  const { app } = server();
  const payload = { layers: [{ type: "text", text: "Hi" }], t: 0 };
  const [a, b] = await Promise.all([
    app.inject({ method: "POST", url: "/api/overlays/preview", payload }),
    app.inject({ method: "POST", url: "/api/overlays/preview", payload }),
  ]);
  assert.deepEqual([a.statusCode, b.statusCode].sort(), [200, 429]);
  const refused = a.statusCode === 429 ? a : b;
  assert.equal(refused.json().error, "a preview is already being made; try again in a moment");
  // Once done, the next one is allowed.
  assert.equal((await app.inject({ method: "POST", url: "/api/overlays/preview", payload })).statusCode, 200);
  await app.close();
});
