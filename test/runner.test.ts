import assert from "node:assert/strict";
import { before, test } from "node:test";
import { config } from "../src/config.ts";
import { AuthError, FatalError, RetryableError } from "../src/http.ts";
import { StillProcessing, type Publisher, type PublishContext } from "../src/platforms/base.ts";
import { Runner } from "../src/runner.ts";
import type { Platform } from "../src/types.ts";
import { account, newStore, sha256, tmp, verticalSilent } from "./helpers.ts";

let video: string;
let dir: string;
before(() => {
  dir = tmp();
  video = verticalSilent(dir);
});

function fakePublisher(publish: (ctx: PublishContext) => Promise<{ url: string; note?: string }>, extra: Partial<Publisher> = {}): Publisher {
  return {
    platform: "x",
    label: "Fake",
    analyticsScopes: [],
    minDurationSec: 1,
    maxDurationSec: () => 60,
    validate: () => null,
    authorizeUrl: () => "",
    exchangeCode: async () => [],
    refresh: async () => ({ accessToken: "access-2", refreshToken: "refresh-2", expiresAt: Date.now() + 3_600_000, refreshExpiresAt: null }),
    publish,
    ...extra,
  };
}

function setup(publisher: Publisher, host?: Pick<PublishContext, "host">["host"]) {
  const store = newStore();
  const acct = store.upsertAccount(account("x"));
  const runner = new Runner(store, { x: publisher } as Record<Platform, Publisher>, dir, ...(host ? [host] : []));
  const queue = () => store.createPost({ caption: "hi", title: "", sourcePath: video, sha256: sha256(video), tiktok: null }, [acct.id]);
  const runDue = async () => {
    store.db.prepare("UPDATE jobs SET next_run_at = 0 WHERE state IN ('retry','queued')").run();
    await Promise.all(runner.tick());
  };
  return { store, acct, runner, queue, runDue };
}

test("a job publishes and records the platform URL", async () => {
  const { store, queue, runDue } = setup(fakePublisher(async (ctx) => {
    assert.equal(ctx.durationSec > 3.5, true);
    return { url: "https://x.com/u/status/1" };
  }));
  const postId = queue();
  await runDue();
  const [job] = store.jobsForPost(postId);
  assert.equal(job.state, "published");
  assert.equal(job.resultUrl, "https://x.com/u/status/1");
});

test("a crash after upload resumes from the checkpoint and never uploads twice", async () => {
  let uploads = 0;
  let publishes = 0;
  let crash = true;
  const { store, queue, runDue } = setup(fakePublisher(async (ctx) => {
    if (!ctx.progress.uploaded) {
      uploads++;
      ctx.progress.uploaded = true;
      ctx.save(ctx.progress);
    }
    if (crash) {
      crash = false;
      throw new RetryableError("connection reset");
    }
    publishes++;
    return { url: "https://x.com/u/status/2" };
  }));
  const postId = queue();
  await runDue();
  assert.equal(store.jobsForPost(postId)[0].state, "retry");
  await runDue();
  const [job] = store.jobsForPost(postId);
  assert.equal(job.state, "published");
  assert.equal(uploads, 1);
  assert.equal(publishes, 1);
});

test("still-processing re-checks later without spending attempts", async () => {
  let calls = 0;
  const { store, queue, runDue } = setup(fakePublisher(async () => {
    if (++calls < 4) throw new StillProcessing("processing", 1000);
    return { url: "https://x.com/u/status/3" };
  }));
  const postId = queue();
  for (let i = 0; i < 4; i++) await runDue();
  const [job] = store.jobsForPost(postId);
  assert.equal(job.state, "published");
  assert.equal(job.attempts, 1);
});

test("fatal errors fail immediately with the platform's reason", async () => {
  const { store, queue, runDue } = setup(fakePublisher(async () => {
    throw new FatalError("video rejected: copyright");
  }));
  const postId = queue();
  await runDue();
  const [job] = store.jobsForPost(postId);
  assert.equal(job.state, "failed");
  assert.match(job.error!, /copyright/);
});

test("retryable errors give up after the attempt limit", async () => {
  const { store, queue, runDue } = setup(fakePublisher(async () => {
    throw new RetryableError("503");
  }));
  const postId = queue();
  for (let i = 0; i < 8; i++) await runDue();
  const [job] = store.jobsForPost(postId);
  assert.equal(job.state, "failed");
  assert.equal(job.attempts, 6);
});

test("a rejected token is refreshed once and the post continues", async () => {
  const tokens: string[] = [];
  const { store, queue, runDue } = setup(fakePublisher(async (ctx) => {
    tokens.push(ctx.account.accessToken);
    if (ctx.account.accessToken === "access-1") throw new AuthError("401");
    return { url: "https://x.com/u/status/4" };
  }));
  const postId = queue();
  await runDue();
  assert.equal(store.jobsForPost(postId)[0].state, "published");
  assert.deepEqual(tokens, ["access-1", "access-2"]);
});

test("the daily cap holds jobs instead of failing them", async () => {
  const saved = config.dailyCap.x;
  config.dailyCap.x = 1;
  try {
    const { store, queue, runDue } = setup(fakePublisher(async () => ({ url: "https://x.com/u/status/5" })));
    const first = queue();
    await runDue();
    const second = queue();
    store.db.prepare("UPDATE jobs SET next_run_at = 0 WHERE state = 'queued'").run();
    await runDue();
    assert.equal(store.jobsForPost(first)[0].state, "published");
    const [held] = store.jobsForPost(second);
    assert.equal(held.state, "waiting_quota");
    assert.equal(held.attempts, 0);
    assert.ok(held.nextRunAt > Date.now() + 23 * 3_600_000);
  } finally {
    config.dailyCap.x = saved;
  }
});

test("videos too long for a platform are rejected before upload", async () => {
  let called = false;
  const { store, queue, runDue } = setup(fakePublisher(async () => {
    called = true;
    return { url: "" };
  }, { maxDurationSec: () => 2 }));
  const postId = queue();
  await runDue();
  const [job] = store.jobsForPost(postId);
  assert.equal(job.state, "failed");
  assert.match(job.error!, /up to 2s/);
  assert.equal(called, false);
});

test("post.done is queued once, when the post's last job finishes", async () => {
  const saved = config.produce.webhookUrl;
  config.produce.webhookUrl = "http://localhost:8644/webhooks/freeposter";
  try {
    const { store, queue, runDue } = setup(fakePublisher(async () => ({ url: "https://x.com/u/status/7" })));
    const post = queue();
    await runDue();
    await runDue();
    const rows = store.outbox();
    assert.equal(rows.length, 1);
    const body = JSON.parse(rows[0].body);
    assert.equal(body.event_type, "post.done");
    assert.equal(body.post_id, post);
    assert.equal(body.results[0].url, "https://x.com/u/status/7");
  } finally {
    config.produce.webhookUrl = saved;
  }
});

test("onPublished is told the job id once it is published, and a throwing hook doesn't fail the job", async () => {
  const { store, runner, queue, runDue } = setup(fakePublisher(async () => ({ url: "https://x.com/u/status/9" })));
  const told: { id: number; state: string }[] = [];
  runner.onPublished = (id) => {
    told.push({ id, state: store.job(id)!.state });
    throw new Error("hook broke");
  };
  const postId = queue();
  await runDue();
  const [job] = store.jobsForPost(postId);
  assert.equal(job.state, "published");
  assert.deepEqual(told, [{ id: job.id, state: "published" }]);
});

// ---- photo posts ----

import { copyFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hostPhotos, releasePhotos, type PhotoPublishContext } from "../src/platforms/base.ts";
import { photoSetSha, type PhotoSet } from "../src/photos.ts";
import { ResourceStore } from "../src/resources/store.ts";
import { defaultSetId } from "../src/accounts.ts";
import { makeVideo } from "./helpers.ts";

/** A host that records what it was asked to do; failPut makes the nth put (1-based) throw once. */
function fakeHost(failPut?: number) {
  const puts: string[] = [];
  const removed: string[] = [];
  let n = 0;
  return {
    puts, removed,
    async put(key: string, _path: string, _type: string) {
      n++;
      if (n === failPut) throw new RetryableError("network blip");
      puts.push(key);
      return `https://media.example.com/${key}`;
    },
    async remove(keys: string[]) { removed.push(...keys); },
  };
}

async function photoSetup(publishPhotos: Publisher["publishPhotos"], opts: { images?: number; platform?: Platform } = {}) {
  const store = newStore();
  const rs = new ResourceStore(store);
  const platform = opts.platform ?? "x";
  const acct = store.upsertAccount(account(platform));
  const host = fakeHost();
  const publisher = fakePublisher(async () => { throw new Error("the video path must not run"); }, { platform, photoProfile: "x", publishPhotos });
  const runner = new Runner(store, { [platform]: publisher } as Record<Platform, Publisher>, tmp(), host);
  const src = makeVideo(tmp(), "p.png", ["-f", "lavfi", "-i", "testsrc2=size=320x400", "-frames:v", "1"]);
  const ids: number[] = [];
  for (let i = 0; i < (opts.images ?? 2); i++) {
    const copy = join(tmp(), `p${i}.png`);
    copyFileSync(src, copy);
    const r = await rs.addFile(defaultSetId(store), copy, `p${i}.png`);
    if (typeof r === "string") throw new Error(r);
    ids.push(r.id);
  }
  const photos: PhotoSet = { items: ids.map((id) => ({ resourceId: id, path: rs.get(id)!.path, sha256: rs.get(id)!.sha256 })), coverIndex: 0 };
  const postId = store.createPost({ caption: "pics", title: "", sourcePath: photos.items[0].path, sha256: photoSetSha(photos), tiktok: null, photos }, [acct.id]);
  const runDue = async () => {
    store.db.prepare("UPDATE jobs SET next_run_at = 0 WHERE state IN ('retry','queued')").run();
    await Promise.all(runner.tick());
  };
  return { store, rs, ids, postId, runDue, host };
}

test("a photo post job publishes through publishPhotos with prepared images", async () => {
  let seen: PhotoPublishContext | undefined;
  const t = await photoSetup(async (ctx) => { seen = ctx; return { url: "https://x.com/u/status/9" }; }, { images: 3 });
  await t.runDue();
  const job = t.store.jobsForPost(t.postId)[0];
  assert.equal(job.state, "published", job.error ?? "");
  assert.equal(job.resultUrl, "https://x.com/u/status/9");
  assert.equal(seen!.photos.length, 3);
  assert.match(seen!.photos[0].path, /-x\.jpg$/, "prepared with the publisher's profile");
  assert.equal(job.uploadedSha256, t.store.post(t.postId)!.sha256);
});

test("a photo post whose image changed fails without preparing or uploading", async () => {
  let called = false;
  const t = await photoSetup(async () => { called = true; return { url: "u" }; });
  writeFileSync(t.rs.get(t.ids[1])!.path, "not the same image");
  await t.runDue();
  const job = t.store.jobsForPost(t.postId)[0];
  assert.equal(job.state, "failed");
  assert.equal(job.error, "an image in this post changed after it was scheduled; make the post again");
  assert.equal(called, false);
});

test("a soft-deleted resource still posts", async () => {
  const t = await photoSetup(async () => ({ url: "https://x.com/u/status/1" }));
  t.rs.remove(t.ids[0]);
  await t.runDue();
  assert.equal(t.store.jobsForPost(t.postId)[0].state, "published");
});

test("a publisher without publishPhotos fails clearly", async () => {
  const t = await photoSetup(undefined);
  await t.runDue();
  const job = t.store.jobsForPost(t.postId)[0];
  assert.equal(job.state, "failed");
  assert.equal(job.error, "Fake can't take photo posts");
});

test("a photo post to a platform that pulls by URL fails clearly when R2 isn't set up", async () => {
  const before = config.r2;
  config.r2 = { accountId: "", accessKeyId: "", secretAccessKey: "", bucket: "", publicUrl: "" };
  try {
    const t = await photoSetup(async () => ({ url: "u" }), { platform: "tiktok" });
    await t.runDue();
    const job = t.store.jobsForPost(t.postId)[0];
    assert.equal(job.state, "failed");
    assert.equal(job.error, "set up photo hosting (R2) in Setup to post photos to TikTok, Instagram or Facebook");
  } finally {
    config.r2 = before;
  }
});

for (const configured of [true, false]) {
  test(`a video publish ${configured ? "gets the R2 host when R2 is set up" : "gets no host when R2 isn't set up"}`, async () => {
    const before = config.r2;
    config.r2 = configured
      ? { accountId: "acc", accessKeyId: "key", secretAccessKey: "secret", bucket: "b", publicUrl: "https://media.example.com" }
      : { accountId: "", accessKeyId: "", secretAccessKey: "", bucket: "", publicUrl: "" };
    try {
      const host = fakeHost();
      let seen: PublishContext["host"] | "unset" = "unset";
      const { store, queue, runDue } = setup(fakePublisher(async (ctx) => {
        seen = ctx.host;
        return { url: "https://x.com/u/status/1" };
      }), host);
      const postId = queue();
      await runDue();
      assert.equal(store.jobsForPost(postId)[0].state, "published");
      assert.equal(seen, configured ? host : undefined);
    } finally {
      config.r2 = before;
    }
  });
}

function photoCtx(host: ReturnType<typeof fakeHost>, n: number): PhotoPublishContext & { saved: number } {
  const ctx = {
    account: {} as any, post: {} as any,
    photos: Array.from({ length: n }, (_, i) => ({ path: `p${i}.jpg`, size: 1 })),
    host, progress: {} as Record<string, any>, saved: 0,
    save(p: Record<string, any>) { ctx.progress = p; ctx.saved++; },
    log() {},
  };
  return ctx;
}

test("hostPhotos uploads each image once across a restart, in order", async () => {
  const host = fakeHost(2);
  const ctx = photoCtx(host, 3);
  await assert.rejects(hostPhotos(ctx), /network blip/);
  assert.equal(host.puts.length, 1);
  const urls = await hostPhotos(ctx);
  assert.equal(host.puts.length, 3, "the first image isn't uploaded again");
  assert.deepEqual(urls, host.puts.map((k) => `https://media.example.com/${k}`));
  assert.match(host.puts[0], /^freeposter\/[\w-]{22}\/0\.jpg$/);
  assert.deepEqual(host.puts.map((k) => k.split("/")[2]), ["0.jpg", "1.jpg", "2.jpg"]);
  assert.deepEqual(await hostPhotos(ctx), urls, "nothing more is uploaded once all are up");
  assert.equal(host.puts.length, 3);
});

test("releasePhotos removes every key and survives a failing remove", async () => {
  const host = fakeHost();
  const ctx = photoCtx(host, 2);
  await hostPhotos(ctx);
  await releasePhotos(ctx);
  assert.deepEqual(host.removed, host.puts);
  assert.equal(ctx.progress.photoKeys, undefined);
  const broken = { ...fakeHost(), remove: async () => { throw new Error("R2 down"); } };
  const c2 = photoCtx(broken as any, 1);
  await hostPhotos(c2);
  await releasePhotos(c2); // doesn't throw: the sweep catches leftovers
});
