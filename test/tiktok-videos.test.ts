import "./isolated-home.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { NeedsPermission } from "../src/platforms/base.ts";
import { publishers } from "../src/platforms/index.ts";
import { listVideos } from "../src/platforms/tiktok.ts";
import { Runner } from "../src/runner.ts";
import { buildServer } from "../src/server.ts";
import { account, json, mockFetch, newStore, tmp } from "./helpers.ts";

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/metrics/${name}.json`, import.meta.url), "utf8"));
const acct = { id: 1, ...account("tiktok") };
const VIDEO = {
  id: "7300000000000000002", title: "Posted by hand #pops", url: "https://www.tiktok.com/@u/video/7300000000000000002?utm_campaign=x",
  cover: "https://p16.example.com/c.jpg", createdAt: 1798329706000, views: 292, likes: 10, comments: 5, shares: 3,
};

test("the video list reads the account's own videos with their ids and counts", async () => {
  const m = mockFetch(() => json(fixture("tiktok-video-list")));
  try {
    assert.deepEqual(await listVideos(acct), { videos: [VIDEO], cursor: 1798323343025 });
    const u = new URL(m.calls[0].url);
    assert.equal(`${u.origin}${u.pathname}`, "https://open.tiktokapis.com/v2/video/list/");
    assert.equal(m.calls[0].method, "POST");
    assert.deepEqual(JSON.parse(m.calls[0].body as string), { max_count: 20 });
    await listVideos(acct, 1798323343025);
    assert.deepEqual(JSON.parse(m.calls[1].body as string), { max_count: 20, cursor: 1798323343025 });
  } finally {
    m.restore();
  }
});

test("the last page has no cursor, and a count TikTok leaves out is unknown, not 0", async () => {
  const m = mockFetch(() => json({ data: { videos: [{ id: "5" }], cursor: 9, has_more: false }, error: { code: "ok" } }));
  try {
    assert.deepEqual(await listVideos(acct), {
      videos: [{ id: "5", title: "", url: null, cover: null, createdAt: null, views: null, likes: null, comments: null, shares: null }], cursor: null,
    });
  } finally {
    m.restore();
  }
});

test("a missing scope is NeedsPermission; any other TikTok error is reported", async () => {
  for (const status of [401, 200]) {
    const m = mockFetch(() => json(fixture("tiktok-scope-not-authorized"), status));
    try {
      await assert.rejects(listVideos(acct), NeedsPermission);
    } finally {
      m.restore();
    }
  }
  const m = mockFetch(() => json({ data: {}, error: { code: "invalid_params", message: "bad cursor" } }));
  try {
    await assert.rejects(listVideos(acct), /invalid_params: bad cursor/);
  } finally {
    m.restore();
  }
});

test("the route serves the list, and tells a missing permission from a failure", async () => {
  const store = newStore();
  const tt = store.upsertAccount(account("tiktok"));
  const x = store.upsertAccount(account("x"));
  const app = buildServer(store, new Runner(store, publishers, tmp()), publishers);
  let answer = () => json(fixture("tiktok-video-list"));
  const m = mockFetch(() => answer());
  const get = (id: number, q = "") => app.inject({ url: `/api/accounts/${id}/tiktok-videos${q}` });
  try {
    const ok = await get(tt.id, "?cursor=1798323343025");
    assert.equal(ok.statusCode, 200, ok.body);
    assert.deepEqual(ok.json(), { videos: [VIDEO], cursor: 1798323343025 });
    assert.equal(JSON.parse(m.calls[0].body as string).cursor, 1798323343025);
    assert.equal((await get(tt.id, "?cursor=abc")).statusCode, 400);
    assert.equal((await get(x.id)).statusCode, 404);
    assert.equal(m.calls.length, 1, "refused requests never reach TikTok");
    answer = () => json(fixture("tiktok-scope-not-authorized"), 401);
    const no = await get(tt.id);
    assert.equal(no.statusCode, 403);
    assert.equal(no.json().needsPermission, true);
    answer = () => json({ data: {}, error: { code: "invalid_params", message: "no" } });
    assert.equal((await get(tt.id)).statusCode, 502);
  } finally {
    m.restore();
    await app.close();
  }
});

test("Analytics has the account's TikTok videos, and the website says what is read", () => {
  const html = readFileSync("public/index.html", "utf8");
  assert.ok(html.includes('id="anTikTok"'));
  assert.ok(html.includes("/tiktok-videos"));
  assert.match(readFileSync("redirect-page/privacy.html", "utf8"), /public videos on your TikTok account<\/strong> \(<code>video\.list<\/code>\)/);
});
