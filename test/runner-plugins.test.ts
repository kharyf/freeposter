import "./isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import type { Publisher, PublishContext } from "../src/platforms/base.ts";
import { PluginRegistry } from "../src/plugins/registry.ts";
import { limitHashtags, type PostRequest, type PostResult } from "../src/plugins/run.ts";
import { Runner } from "../src/runner.ts";
import type { Platform, TikTokOptions } from "../src/types.ts";
import { account, mockFetch, newStore, pluginDir, sha256, tmp, verticalSilent } from "./helpers.ts";

let video: string;
let dir: string;
let images: string[];
before(() => {
  dir = tmp();
  video = verticalSilent(dir);
  images = [1, 2].map((n) => {
    const out = join(dir, `still${n}.jpg`);
    execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", video, "-ss", String(n), "-frames:v", "1", out]);
    return out;
  });
});

const TIKTOK: TikTokOptions = { privacyLevel: "SELF_ONLY", disableComment: true, disableDuet: false, disableStitch: false, brandContent: false, brandOrganic: false };

function publisher(platform: Platform, calls: string[]): Publisher {
  return {
    platform, label: platform, analyticsScopes: [], minDurationSec: 1, maxDurationSec: () => 60, validate: () => null,
    authorizeUrl: () => "", exchangeCode: async () => [],
    refresh: async () => ({ accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 3_600_000, refreshExpiresAt: null }),
    publish: async (_ctx: PublishContext) => { calls.push(platform); return { url: `https://${platform}.example/api` }; },
  };
}

const answer = (over: Partial<PostResult>): PostResult =>
  ({ outcome: "posted", jobId: "pp1", url: "https://vm.tiktok.com/x/", urlError: null, error: null, retryable: false, blockingJobId: null, ...over });

/** A runner with TikTok and X accounts, a registered plugin whose program is faked, and a switch saying which posts use it. */
function setup(reply: (r: PostRequest) => Promise<PostResult> | PostResult, manifest: Record<string, unknown> = {}) {
  const store = newStore();
  const plugins = new PluginRegistry(store);
  plugins.add(pluginDir({ posting: { platforms: { tiktok: { photos: true, sound: true, maxHashtags: 5 }, instagram: {}, x: {} } }, ...manifest }));
  const tiktok = store.upsertAccount(account("tiktok"));
  const x = store.upsertAccount(account("x"));
  const apiCalls: string[] = [];
  const runner = new Runner(store, { tiktok: publisher("tiktok", apiCalls), x: publisher("x", apiCalls) } as Record<Platform, Publisher>, dir);
  const requests: PostRequest[] = [];
  const toggle = { on: true };
  runner.pluginFor = () => (toggle.on ? "test-poster" : null);
  runner.postVia = async (_plugin, r) => (requests.push(r), reply(r));
  let published = 0;
  runner.onPublished = () => { published++; };
  const queue = (opts: { photos?: string[]; accounts?: number[]; tiktok?: TikTokOptions } = {}) => store.createPost({
    caption: 'say "hi" 🔥', title: "", sourcePath: video, sha256: sha256(video), tiktok: opts.tiktok ?? TIKTOK,
    ...(opts.photos ? { photos: { items: opts.photos.map((path) => ({ path, sha256: sha256(path) })) } } : {}),
  } as never, opts.accounts ?? [tiktok.id]);
  const runDue = async () => {
    store.db.prepare("UPDATE jobs SET next_run_at = 0 WHERE state IN ('retry','queued')").run();
    await Promise.all(runner.tick());
  };
  const job = (postId: number) => store.jobsForPost(postId)[0];
  return { store, plugins, runner, requests, apiCalls, toggle, queue, runDue, job, published: () => published, tiktok, x };
}

test("a plugin's job is published with the plugin's link, never through the API", async () => {
  const s = setup(() => answer({}));
  const postId = s.queue();
  await s.runDue();
  const j = s.job(postId);
  assert.equal(j.state, "published");
  assert.equal(j.resultUrl, "https://vm.tiktok.com/x/");
  assert.deepEqual(s.apiCalls, []);
  assert.equal(s.requests.length, 1);
  assert.deepEqual({ ...s.requests[0], files: undefined }, {
    files: undefined, sound: undefined, platform: "tiktok", account: "@tiktokuser", caption: 'say "hi" 🔥', visibility: "public", allowComments: false, ref: `freeposter-job-${j.id}`,
  });
  assert.equal(s.published(), 0, "no analytics polling for a phone post");
});

test("a plugin's post goes out to Everyone: its Only me is the TikTok API's rule, not a choice", async () => {
  for (const privacyLevel of ["SELF_ONLY", "MUTUAL_FOLLOW_FRIENDS"]) {
    const s = setup(() => answer({}));
    s.queue({ tiktok: { ...TIKTOK, privacyLevel } });
    await s.runDue();
    assert.equal(s.requests[0]?.visibility, "public", privacyLevel);
  }
});

test("posted without a link publishes with a note saying why", async () => {
  const s = setup(() => answer({ url: null, urlError: "no link on screen" }));
  const postId = s.queue();
  await s.runDue();
  const j = s.job(postId);
  assert.equal(j.state, "published");
  assert.equal(j.resultUrl, "");
  assert.match(j.error!, /no link on screen/);
});

test("unknown fails without a retry and says how to settle it", async () => {
  const s = setup(() => answer({ outcome: "unknown", jobId: "ab12", url: null, error: "TikTok did not confirm" }));
  const postId = s.queue();
  await s.runDue();
  const j = s.job(postId);
  assert.equal(j.state, "failed");
  assert.match(j.error!, /Test Poster can't tell whether tiktok got this post \(TikTok did not confirm\)\. Check @tiktokuser, .*its job is ab12/);
  await s.runDue();
  assert.equal(s.requests.length, 1, "never tried again on its own");
});

test("paused waits five minutes without using an attempt", async () => {
  const s = setup(() => answer({ outcome: "paused", jobId: null, url: null, blockingJobId: "zz99", retryable: true }));
  const postId = s.queue();
  const before = Date.now();
  await s.runDue();
  const j = s.job(postId);
  assert.equal(j.state, "retry");
  assert.equal(j.attempts, 0);
  assert.ok(j.nextRunAt >= before + 299_000 && j.nextRunAt <= Date.now() + 301_000);
  assert.match(j.error!, /zz99/);
});

test("paused shows the plugin's own reason", async () => {
  const error = "@raineysbeauty2 has 3 posts in a row whose result is unknown (a, b, zz99). Check TikTok, then run: phoneposter resolve zz99 posted|retry";
  const s = setup(() => answer({ outcome: "paused", jobId: null, url: null, blockingJobId: "zz99", retryable: true, error }));
  const postId = s.queue();
  await s.runDue();
  const j = s.job(postId);
  assert.equal(j.state, "retry");
  assert.equal(j.error, `Waiting: ${error}`);
});

test("a retryable failure is retried; rejected and unsupported fail", async () => {
  for (const [reply, state] of [
    [answer({ outcome: "failed", retryable: true, url: null, error: "phone locked" }), "retry"],
    [answer({ outcome: "rejected", url: null, error: "@tiktokuser is not one of the configured accounts" }), "failed"],
    [answer({ outcome: "unsupported", url: null, error: "PhonePoster can't post to x yet" }), "failed"],
  ] as const) {
    const s = setup(() => reply);
    const postId = s.queue();
    await s.runDue();
    assert.equal(s.job(postId).state, state, reply.outcome);
    assert.match(s.job(postId).error!, new RegExp(reply.error!.slice(0, 12)));
  }
});

test("a photo post goes to the plugin as TikTok JPEGs", async () => {
  const s = setup(() => answer({}));
  const postId = s.queue({ photos: images });
  await s.runDue();
  assert.equal(s.job(postId).state, "published", s.job(postId).error ?? undefined);
  assert.equal(s.requests.length, 1);
  assert.deepEqual(s.requests[0].files.map((f) => f.split(/[\\/]/).pop()), images.map((p) => `${sha256(p)}-tiktok.jpg`));
  assert.deepEqual(s.apiCalls, []);
});

test("a photo post whose image changed fails before the plugin is asked", async () => {
  const s = setup(() => answer({}));
  const postId = s.queue({ photos: images });
  const other = join(dir, "other.jpg");
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", video, "-ss", "3", "-frames:v", "1", other]);
  const keep = readFileSync(images[1]);
  writeFileSync(images[1], readFileSync(other));
  try {
    await s.runDue();
  } finally {
    writeFileSync(images[1], keep);
  }
  assert.equal(s.job(postId).state, "failed");
  assert.match(s.job(postId).error!, /changed after it was scheduled/);
  assert.equal(s.requests.length, 0);
});

test("a post with a phone sound asks the plugin to add it", async () => {
  const s = setup(() => answer({}));
  s.queue({ tiktok: { ...TIKTOK, phoneSound: "Mackenzie" } });
  await s.runDue();
  assert.equal(s.requests[0].sound, "Mackenzie");
});

test("a TikTok post with a phone sound is never posted through the API", async () => {
  const s = setup(() => answer({}));
  s.toggle.on = false;
  const postId = s.queue({ tiktok: { ...TIKTOK, phoneSound: "Mackenzie" } });
  const seen = mockFetch(() => { throw new Error("no network"); });
  try {
    await s.runDue();
  } finally {
    seen.restore();
  }
  assert.equal(s.job(postId).state, "failed");
  assert.match(s.job(postId).error!, /Phone sound .* plugin/);
  assert.deepEqual(s.apiCalls, []);
  assert.equal(s.requests.length, 0);
  assert.equal(seen.calls.length, 0);
});

test("a job a plugin already tried stays with it after the toggle goes off", async () => {
  const s = setup(() => answer({ outcome: "failed", retryable: true, url: null, error: "phone locked" }));
  const postId = s.queue();
  await s.runDue();
  assert.equal(s.job(postId).state, "retry");
  s.toggle.on = false;
  await s.runDue();
  assert.equal(s.requests.length, 2);
  assert.equal(s.requests[1].ref, s.requests[0].ref, "the same ref, so the plugin can't post it twice");
  assert.deepEqual(s.apiCalls, []);
});

test("posts no plugin is asked to make use the platform's API", async () => {
  const s = setup(() => answer({}));
  s.toggle.on = false;
  const postId = s.queue();
  await s.runDue();
  assert.equal(s.job(postId).state, "published");
  assert.deepEqual(s.apiCalls, ["tiktok"]);
  assert.equal(s.requests.length, 0);
});

test("only one job of a plugin runs at a time, across platforms", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const s = setup(async () => (await gate, answer({})));
  const a = s.queue({ accounts: [s.tiktok.id] });
  const b = s.queue({ accounts: [s.x.id] });
  s.store.db.prepare("UPDATE jobs SET next_run_at = 0").run();
  const started = s.runner.tick();
  for (const end = Date.now() + 20_000; s.requests.length === 0 && Date.now() < end;) await new Promise((r) => setTimeout(r, 10));
  assert.equal(s.requests.length, 1);
  const second = s.requests[0].platform === "tiktok" ? b : a;
  assert.equal(s.job(second).state, "queued", "the second waits for the phone");
  assert.equal(s.runner.tick().length, 0, "a later tick doesn't start it either");
  release();
  await Promise.all(started);
  s.store.db.prepare("UPDATE jobs SET next_run_at = 0 WHERE state = 'queued'").run();
  await Promise.all(s.runner.tick());
  assert.equal(s.requests.length, 2);
  assert.equal(s.job(a).state, "published");
  assert.equal(s.job(b).state, "published");
});

test("only the platforms the campaign hands to a plugin go through it; an Instagram request carries no TikTok comment or sound setting", async () => {
  const store = newStore();
  const tiktok = store.upsertAccount(account("tiktok"));
  const ig = store.upsertAccount(account("instagram"));
  const apiCalls: string[] = [];
  const runner = new Runner(store, { tiktok: publisher("tiktok", apiCalls), instagram: publisher("instagram", apiCalls) } as Record<Platform, Publisher>, dir);
  const requests: PostRequest[] = [];
  const asked: [number, Platform][] = [];
  new PluginRegistry(store).add(pluginDir());
  runner.pluginFor = (postId, platform) => (asked.push([postId, platform]), platform === "instagram" ? "test-poster" : null);
  runner.postVia = async (_plugin, r) => (requests.push(r), answer({ url: null, urlError: "it doesn't read Instagram links yet" }));
  const postId = store.createPost({
    caption: "hi", title: "", sourcePath: video, sha256: sha256(video), tiktok: { ...TIKTOK, disableComment: true, phoneSound: "Mackenzie" },
  } as never, [tiktok.id, ig.id]);
  store.db.prepare("UPDATE jobs SET next_run_at = 0").run();
  await Promise.all(runner.tick());
  const byPlatform = Object.fromEntries(store.jobsForPost(postId).map((j) => [j.platform, j]));
  assert.ok(asked.some(([p, pl]) => p === postId && pl === "instagram"));
  assert.equal(byPlatform.instagram!.state, "published");
  assert.deepEqual(requests.map((r) => [r.platform, r.account, r.allowComments, r.sound]), [["instagram", ig.name, true, undefined]]);
  // TikTok goes to its API, which refuses a Phone sound it can't add.
  assert.equal(byPlatform.tiktok!.state, "failed");
  assert.match(byPlatform.tiktok!.error ?? "", /Phone sound/);
  assert.deepEqual(apiCalls, []);
});

test("a TikTok caption goes to the phone with its first five hashtags: TikTok's caption field keeps no more", async () => {
  const s = setup(() => answer({}));
  const postId = s.queue();
  const say = (caption: string) => s.store.db.prepare("UPDATE posts SET caption = ? WHERE id = ?").run(caption, postId);
  say("Eggshell blooms 💙\n\n#one #two #three #four #five #six #seven");
  await s.runDue();
  assert.equal(s.requests[0].caption, "Eggshell blooms 💙\n\n#one #two #three #four #five");
});

test("a plugin that is turned off or gone fails the post with the reason, never sending it to the API instead", async () => {
  const s = setup(() => answer({}));
  const off = s.queue();
  s.plugins.setEnabled("test-poster", false);
  await s.runDue();
  assert.equal(s.job(off).state, "failed");
  assert.match(s.job(off).error!, /Test Poster is turned off.*Setup → Plugins/);
  s.plugins.remove("test-poster");
  const gone = s.queue({ photos: images });
  await s.runDue();
  assert.equal(s.job(gone).state, "failed");
  assert.match(s.job(gone).error!, /test-poster isn't added.*Setup → Plugins/);
  assert.deepEqual([s.requests.length, s.apiCalls], [0, []]);
});

test("a plugin is only asked for what its manifest says it can do", async () => {
  const s = setup(() => answer({}), { posting: { platforms: { tiktok: {} } } });
  const refused = async (postId: number, why: RegExp) => {
    await s.runDue();
    assert.equal(s.job(postId).state, "failed");
    assert.match(s.job(postId).error!, why);
  };
  await refused(s.queue({ accounts: [s.x.id] }), /Test Poster can't post to x/);
  await refused(s.queue({ photos: images }), /Test Poster can't post photos to tiktok/);
  await refused(s.queue({ tiktok: { ...TIKTOK, phoneSound: "Mackenzie" } }), /Test Poster can't add a sound on tiktok/);
  assert.equal(s.requests.length, 0);
});

test("a job PhonePoster started before plugins stays with that plugin, with the same ref", async () => {
  const s = setup(() => answer({}), { id: "phoneposter", name: "PhonePoster" });
  s.toggle.on = false;
  const postId = s.queue();
  const { id } = s.job(postId);
  s.store.saveProgress(id, { phoneposter: `freeposter-job-${id}` });
  await s.runDue();
  assert.equal(s.job(postId).state, "published", s.job(postId).error ?? "");
  assert.equal(s.requests[0].ref, `freeposter-job-${id}`);
  assert.deepEqual(s.apiCalls, []);
});

test("limitHashtags removes only the hashtags past the limit, wherever they are", () => {
  assert.equal(limitHashtags("#a #b mid #c end", 2), "#a #b mid end");
  assert.equal(limitHashtags("#a#b#c", 2), "#a#b");
  assert.equal(limitHashtags("#a #b\n#c\nLast line", 2), "#a #b\nLast line");
  assert.equal(limitHashtags("#café #日本 #c_1", 2), "#café #日本");
  assert.equal(limitHashtags("We're #1 at this. #a #b", 5), "We're #1 at this. #a #b");
  assert.equal(limitHashtags("See https://x.example/p#top #a #b", 1), "See https://x.example/p#top #a");
  assert.equal(limitHashtags("no tags  here ", 5), "no tags  here ");
});

test("an Instagram caption keeps all its hashtags on the phone", async () => {
  const s = setup(() => answer({}));
  const instagram = s.store.upsertAccount(account("instagram"));
  (s.runner as unknown as { publishers: Record<string, Publisher> }).publishers.instagram = publisher("instagram", s.apiCalls);
  const postId = s.queue({ accounts: [instagram.id] });
  s.store.db.prepare("UPDATE posts SET caption = ? WHERE id = ?").run("#1a #b #c #d #e #f #g", postId);
  await s.runDue();
  assert.equal(s.requests[0].caption, "#1a #b #c #d #e #f #g");
});
