import "./isolated-home.ts";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { CampaignStore } from "../src/campaigns/store.ts";
import { config } from "../src/config.ts";
import { publishers } from "../src/platforms/index.ts";
import { adoptPhonePoster, draftViaPlugin, pluginOfProgress } from "../src/plugins/legacy.ts";
import { PluginRegistry } from "../src/plugins/registry.ts";
import { Runner } from "../src/runner.ts";
import { buildServer } from "../src/server.ts";
import { newStore, pluginDir, tmp } from "./helpers.ts";

const OWN = { host: `localhost:${config.port}` };

function setup() {
  const store = newStore();
  const runner = new Runner(store, publishers, tmp());
  const app = buildServer(store, runner, publishers);
  const send = (method: string, url: string, payload?: unknown, headers: Record<string, string> = OWN) =>
    app.inject({ method: method as "GET", url, headers, ...(payload === undefined ? {} : { payload: payload as object }) });
  return { store, runner, send };
}

// ---- Setup → Plugins routes ----

test("a plugin is added by its folder, listed, turned off and removed", async () => {
  const s = setup();
  assert.deepEqual((await s.send("GET", "/api/plugins")).json(), { plugins: [] });
  const dir = pluginDir();
  let res = await s.send("POST", "/api/plugins", { dir });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(res.json().plugins, [{
    id: "test-poster", name: "Test Poster", dir, enabled: true, problem: null, version: "1.0.0", description: "Posts for tests.",
    platforms: { tiktok: { photos: true, sound: true, maxHashtags: 5 }, instagram: { photos: false, sound: false, maxHashtags: null } }, usedBy: [],
  }]);
  res = await s.send("PUT", "/api/plugins/test-poster", { enabled: false });
  assert.equal(res.json().plugins[0].enabled, false);
  assert.equal((await s.send("PUT", "/api/plugins/test-poster", { enabled: "no" })).statusCode, 400);
  assert.equal((await s.send("PUT", "/api/plugins/nope", { enabled: true })).statusCode, 404);
  res = await s.send("DELETE", "/api/plugins/test-poster");
  assert.deepEqual(res.json().plugins, []);
  assert.equal((await s.send("DELETE", "/api/plugins/test-poster")).statusCode, 404);
});

test("a folder with no plugin is refused with the reason", async () => {
  const s = setup();
  const res = await s.send("POST", "/api/plugins", { dir: tmp() });
  assert.equal(res.statusCode, 400);
  assert.match(res.json().error, /no freeposter-plugin\.json/);
  assert.equal((await s.send("POST", "/api/plugins", {})).statusCode, 400);
});

test("another website can't add a plugin: adding one runs its program", async () => {
  const s = setup();
  const res = await s.send("POST", "/api/plugins", { dir: pluginDir() }, { ...OWN, origin: "https://evil.example" });
  assert.equal(res.statusCode, 403);
  assert.deepEqual(new PluginRegistry(s.store).list(), []);
});

test("the list names the campaigns that post through a plugin", async () => {
  const s = setup();
  const cs = new CampaignStore(s.store);
  new PluginRegistry(s.store).add(pluginDir());
  const id = cs.create({ name: "Warmup", text: "", accountSetId: null, defaultPostTimes: [] });
  cs.setPlugin(id, "test-poster");
  assert.deepEqual((await s.send("GET", "/api/plugins")).json().plugins[0].usedBy, ["Warmup"]);
});

test("Check runs the plugin's own check, except while it is posting", async () => {
  const s = setup();
  const dir = pluginDir();
  writeFileSync(join(dir, "cli.ts"), `console.log(JSON.stringify({ ok: false, checks: [{ level: "fail", text: "No phone connected over USB" }] }));`);
  new PluginRegistry(s.store).add(dir);
  let res = await s.send("POST", "/api/plugins/test-poster/check");
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(res.json(), { ok: false, checks: [{ level: "fail", text: "No phone connected over USB" }] });
  s.runner.pluginBusy.add("test-poster");
  res = await s.send("POST", "/api/plugins/test-poster/check");
  assert.deepEqual(res.json(), { ok: true, checks: [{ level: "ok", text: "Test Poster is posting right now" }] });
  assert.equal((await s.send("POST", "/api/plugins/nope/check")).statusCode, 404);
  new PluginRegistry(s.store).setEnabled("test-poster", false);
  assert.equal((await s.send("POST", "/api/plugins/test-poster/check")).statusCode, 400);
});

// ---- installs from before plugins ----

const phonePosterDir = () => pluginDir({ id: "phoneposter", name: "PhonePoster" });

test("a campaign that used PhonePoster before plugins keeps posting through it: the plugin is added once, by itself", () => {
  const store = newStore();
  const cs = new CampaignStore(store);
  const dir = phonePosterDir();
  adoptPhonePoster(store, [dir]);
  assert.deepEqual(new PluginRegistry(store).list(), [], "nobody uses it: nothing is added");
  cs.setPlugin(cs.create({ name: "Warmup", text: "", accountSetId: null, defaultPostTimes: [] }), "phoneposter");
  adoptPhonePoster(store, [tmp()]);
  assert.deepEqual(new PluginRegistry(store).list(), [], "not found yet: looked for again at the next start");
  adoptPhonePoster(store, ["", tmp(), dir]);
  assert.deepEqual(new PluginRegistry(store).list().map((p) => [p.id, p.dir, p.enabled]), [["phoneposter", dir, true]]);
  new PluginRegistry(store).remove("phoneposter");
  adoptPhonePoster(store, [dir]);
  assert.deepEqual(new PluginRegistry(store).list(), [], "removed by the user: it stays removed");
});

test("adoption takes only PhonePoster, never another plugin found in its place", () => {
  const store = newStore();
  const cs = new CampaignStore(store);
  cs.setPlugin(cs.create({ name: "Warmup", text: "", accountSetId: null, defaultPostTimes: [] }), "phoneposter");
  adoptPhonePoster(store, [pluginDir()]);
  assert.deepEqual(new PluginRegistry(store).list(), []);
});

test("a job's progress names its plugin, also one started before plugins", () => {
  assert.equal(pluginOfProgress({ plugin: "test-poster", ref: "freeposter-job-1" }), "test-poster");
  assert.equal(pluginOfProgress({ phoneposter: "freeposter-job-1" }), "phoneposter");
  assert.equal(pluginOfProgress({}), null);
  assert.equal(pluginOfProgress({ uploadId: "x" }), null);
});

test("a photo review that was waiting before plugins still needs no photo hosting once approved", () => {
  assert.equal(draftViaPlugin({ viaPhonePoster: true }), true);
  assert.equal(draftViaPlugin({ viaPlugin: true }), true);
  assert.equal(draftViaPlugin({}), false);
});
