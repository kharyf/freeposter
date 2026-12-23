import "./isolated-home.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Gone, NeedsPermission, type MetricsContext } from "../src/platforms/base.ts";
import { facebook } from "../src/platforms/facebook.ts";
import { instagram } from "../src/platforms/instagram.ts";
import { account, json, mockFetch } from "./helpers.ts";

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/metrics/${name}.json`, import.meta.url), "utf8"));

const ctxFor = (platform: "instagram" | "facebook", progress: Record<string, any>): MetricsContext => ({
  account: { id: 1, ...account(platform) },
  job: {
    id: 7, postId: 1, accountId: 1, platform, state: "published", attempts: 1, nextRunAt: 0,
    progress, resultUrl: "https://example.com/x", error: null, uploadedSha256: null, updatedAt: 0,
  },
  progress,
  publishedAt: Date.UTC(2026, 10, 10, 15),
});
const ig = ctxFor("instagram", { mediaId: "media1" });
const fb = ctxFor("facebook", { videoId: "vid1" });

test("instagram metrics map insights and keep views in raw", async () => {
  const m = mockFetch(() => json(fixture("instagram-insights")));
  try {
    const r = await instagram.metrics!(ig);
    assert.equal(r.views, 1500);
    assert.equal(r.viewsKind, "views");
    assert.equal(r.retention, null);
    assert.equal(r.raw.views, 1500);
    assert.equal(r.raw.reach, 800);
    assert.equal(r.raw.saved, 20);
    assert.equal(r.raw.ig_reels_avg_watch_time, 4210.5);
    const u = new URL(m.calls[0].url);
    assert.match(u.pathname, /\/media1\/insights$/);
    assert.equal(u.searchParams.get("metric"), "reach,views,likes,comments,shares,saved,total_interactions,ig_reels_avg_watch_time");
    assert.equal(m.calls[0].headers.authorization, "OAuth access-1");
  } finally {
    m.restore();
  }
});

test("facebook metrics map video insights to views", async () => {
  const m = mockFetch(() => json(fixture("facebook-insights")));
  try {
    const r = await facebook.metrics!(fb);
    assert.equal(r.views, 2300);
    assert.equal(r.viewsKind, "views");
    assert.equal(r.retention, null);
    assert.equal(r.raw.total_video_views, 2300);
    assert.equal(r.raw.total_video_avg_time_watched, 5100);
    assert.equal(r.raw.total_video_impressions_unique, 1900);
    assert.equal(r.raw.reactions, 52);
    assert.equal(r.raw.shares, 6);
    assert.equal(r.raw.comments, 9);
    assert.match(new URL(m.calls[0].url).pathname, /\/vid1\/video_insights$/);
  } finally {
    m.restore();
  }
});

test("facebook falls back to total_video_plays for views", async () => {
  const m = mockFetch(() => json(fixture("facebook-insights-plays")));
  try {
    const r = await facebook.metrics!(fb);
    assert.equal(r.views, 640);
    assert.equal(r.raw.total_video_plays, 640);
  } finally {
    m.restore();
  }
});

test("facebook reads the reel retention curve in a second request, as fractions in interval order", async () => {
  const m = mockFetch((url) =>
    new URL(url).searchParams.get("metric")!.includes("post_video_retention_graph") ? json(fixture("facebook-reel-retention")) : json(fixture("facebook-insights")),
  );
  try {
    const r = await facebook.metrics!(fb);
    assert.equal(r.views, 2300);
    assert.deepEqual(r.retention, [1, 0.9, 0.8, 0.3]);
    assert.equal(r.raw.post_video_avg_time_watched, 4800);
    assert.equal(m.calls.length, 2);
    const u = new URL(m.calls[1].url);
    assert.match(u.pathname, /\/vid1\/video_insights$/);
    assert.equal(u.searchParams.get("metric"), "post_video_retention_graph,post_video_avg_time_watched");
  } finally {
    m.restore();
  }
});

test("facebook keeps an array curve already on a 0–1 scale", async () => {
  const curve = { data: [{ name: "post_video_retention_graph", values: [{ value: [1, 0.6, 0.25] }] }] };
  const m = mockFetch((url) => (new URL(url).searchParams.get("metric")!.includes("post_video_retention_graph") ? json(curve) : json(fixture("facebook-insights"))));
  try {
    assert.deepEqual((await facebook.metrics!(fb)).retention, [1, 0.6, 0.25]);
  } finally {
    m.restore();
  }
});

test("facebook still reads views when the retention request fails", async () => {
  const m = mockFetch((url) =>
    new URL(url).searchParams.get("metric")!.includes("post_video_retention_graph")
      ? json({ error: { message: "(#100) Invalid metric", type: "OAuthException", code: 100 } }, 400)
      : json(fixture("facebook-insights")),
  );
  try {
    const r = await facebook.metrics!(fb);
    assert.equal(r.views, 2300);
    assert.equal(r.retention, null);
  } finally {
    m.restore();
  }
});

test("facebook falls back to Reels insight metrics when video_insights rejects legacy video metrics with (#100)", async () => {
  const reelsPayload = {
    data: [
      { name: "fb_reels_total_plays", values: [{ value: 420 }] },
      { name: "blue_reels_play_count", values: [{ value: 390 }] },
      { name: "post_video_avg_time_watched", values: [{ value: 3450 }] },
      { name: "post_video_likes_by_reaction_type", values: [{ value: { like: 11, love: 3 } }] },
      { name: "post_video_social_actions", values: [{ value: { share: 2, comment: 4 } }] },
    ],
  };
  const m = mockFetch((url) => {
    const metric = new URL(url).searchParams.get("metric") ?? "";
    if (metric.includes("total_video_views")) {
      return json({ error: { message: "(#100) The value must be a valid insights metric", type: "OAuthException", code: 100 } }, 400);
    }
    if (metric.includes("fb_reels_total_plays")) {
      return json(reelsPayload);
    }
    return json({ error: { message: "(#100) Invalid metric", type: "OAuthException", code: 100 } }, 400);
  });
  try {
    const r = await facebook.metrics!(fb);
    assert.equal(r.views, 420);
    assert.equal(r.viewsKind, "views");
    assert.equal(r.raw.fb_reels_total_plays, 420);
    assert.equal(r.raw.blue_reels_play_count, 390);
    assert.equal(r.raw.post_video_avg_time_watched, 3450);
    assert.equal(r.raw.reactions, 14);
    assert.equal(r.raw.shares, 2);
    assert.equal(r.raw.comments, 4);
  } finally {
    m.restore();
  }
});

for (const [name, p, ctx] of [["instagram", instagram, ig], ["facebook", facebook, fb]] as const) {
  test(`${name} graph code 10 or 200 → NeedsPermission`, async () => {
    for (const f of ["meta-permission-10", "meta-permission-200"]) {
      const m = mockFetch(() => json(fixture(f), 400));
      try {
        await assert.rejects(p.metrics!(ctx), NeedsPermission);
      } finally {
        m.restore();
      }
    }
  });

  test(`${name} object that does not exist → Gone`, async () => {
    const m = mockFetch(() => json(fixture("meta-gone"), 400));
    try {
      await assert.rejects(p.metrics!(ctx), Gone);
    } finally {
      m.restore();
    }
  });

  test(`${name} without a published id → Gone`, async () => {
    await assert.rejects(p.metrics!(ctxFor(name, {})), Gone);
  });
}

test("analytics scopes are declared and requested at sign-in", () => {
  assert.deepEqual(instagram.analyticsScopes, ["instagram_manage_insights"]);
  assert.deepEqual(facebook.analyticsScopes, ["read_insights"]);
  assert.match(decodeURIComponent(instagram.authorizeUrl("s", "v")), /instagram_manage_insights/);
  assert.match(decodeURIComponent(facebook.authorizeUrl("s", "v")), /read_insights/);
});
