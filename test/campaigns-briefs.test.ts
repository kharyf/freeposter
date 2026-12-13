import "./isolated-home.ts";
import assert from "node:assert/strict";
import { before, test } from "node:test";
import { REVIEW_BUFFER_MINUTES, LEASE_MINUTES, buildBrief, claimBrief, giveUpBrief, openBriefs, renewBrief, submitBrief, useSecondary, type Brief } from "../src/campaigns/briefs.ts";
import type { Look } from "../src/campaigns/looks.ts";
import { CampaignStore } from "../src/campaigns/store.ts";
import type { TaskChoices } from "../src/campaigns/worker.ts";
import { makeVideo, newStore, tmp, account } from "./helpers.ts";

const MIN = 60_000;
const T0 = Date.UTC(2026, 10, 19, 8, 0);
const look: Look = { key: "lemo:ukiyo-e", producer: "lemo-opuscar", name: "Ukiyo-e", description: "", needsImageGen: true, libraryVersion: "1", category: null, hidden: false };
const ch = (cs: CampaignStore, id: number) => cs.task(id)!.choices as unknown as TaskChoices;
const manifest = { look: "lemo:ukiyo-e", libraryVersion: "1" };
/** Claims the brief and returns its claim token. */
const claim = (cs: CampaignStore, id: number, holder: string, now: number) => {
  const r = claimBrief(cs, id, holder, now);
  assert.ok(r.ok, r.ok ? "" : r.error);
  return r.token;
};

let portrait30: string, portrait10: string, wide30: string;
before(() => {
  const dir = tmp();
  const clip = (name: string, size: string, sec: number) =>
    makeVideo(dir, name, ["-f", "lavfi", "-i", `testsrc2=size=${size}:rate=24`, "-t", String(sec), "-c:v", "libx264", "-pix_fmt", "yuv420p"]);
  portrait30 = clip("p30.mp4", "360x640", 30);
  portrait10 = clip("p10.mp4", "360x640", 10);
  wide30 = clip("w30.mp4", "640x360", 30);
});

function setup(opts: { sec?: number | null; postAt?: number | null; ctaUrl?: string; model?: string; secondaryModel?: string } = {}) {
  const store = newStore();
  const cs = new CampaignStore(store);
  const campaignId = cs.create({ name: "Films", text: "x", accountSetId: null, defaultPostTimes: [] });
  const postAt = opts.postAt === undefined ? T0 + 10 * 3_600_000 : opts.postAt;
  const choices = {
    instruction: { kind: "make", count: 1, style: null, look: look.key, sec: opts.sec === undefined ? 30 : opts.sec, ...(opts.model ? { model: opts.model } : {}), ...(opts.secondaryModel ? { secondaryModel: opts.secondaryModel } : {}), hook: { kind: "random" }, angle: { kind: "random" }, cta: { kind: "random" }, types: [], post: null, source: "" },
    campaignName: "Films", day: "Thu", style: null, types: [], postTime: null, accountSetId: null,
    hook: { id: 1, kind: "hook", name: "h", text: "Stop scrolling", keywords: [], url: null, createdAt: 0 },
    ...(opts.ctaUrl ? { cta: { id: 2, kind: "cta", name: "c", text: "Get the guide", keywords: [], url: opts.ctaUrl, createdAt: 0 } } : {}),
  } as unknown as TaskChoices;
  const brief = buildBrief(store, choices, look, postAt, T0);
  const add = (n: number) => cs.addTask({ campaignId, date: "2026-11-19", dayIndex: 4, instructionIndex: n, kind: "make", choices: { ...choices, brief }, state: "awaiting_agent" })!;
  const id = add(1);
  return { store, cs, id, add, campaignId, brief };
}

test("buildBrief takes its deadline from the post time, or a day for a kept video", () => {
  const { brief, store } = setup();
  assert.equal(brief.deadline, T0 + 10 * 3_600_000 - REVIEW_BUFFER_MINUTES * MIN);
  assert.equal(brief.hook, "Stop scrolling");
  assert.equal(brief.language, "en");
  assert.equal(brief.needsImageGen, true);
  assert.equal(setup({ postAt: null }).brief.deadline, T0 + 24 * 3_600_000);
  store.setPref("agent.language", "fr");
  assert.equal(buildBrief(store, { hook: undefined } as unknown as TaskChoices, look, null, T0).language, "fr");
});

test("a scripted brief (a Create row's Lemo film) is wanted within a day, whatever its slot, which it keeps while ahead", () => {
  const { store } = setup();
  const c = { instruction: { kind: "make", look: look.key, scripted: true } } as unknown as TaskChoices;
  const slot = T0 + 10 * MIN; // too close for the 30-minute review buffer
  const b = buildBrief(store, c, look, slot, T0);
  assert.equal(b.deadline, T0 + 24 * 3_600_000);
  assert.equal(b.postAt, slot);
  const far = buildBrief(store, c, look, T0 + 10 * 3_600_000, T0);
  assert.equal(far.deadline, T0 + 24 * 3_600_000);
  // A slot already gone: it posts at the next free time once approved.
  assert.equal(buildBrief(store, c, look, T0 - MIN, T0).postAt, null);
  assert.equal(buildBrief(store, c, look, T0, T0).postAt, null);
});

test("buildBrief carries the script FreePoster wrote, and the row's model", () => {
  const { store, brief } = setup();
  assert.equal(brief.script, null, "an Agent row's brief has no script");
  assert.equal(brief.model, null);
  const c = {
    instruction: { kind: "make", look: look.key, scripted: true, model: "claude:claude-sonnet-5-5" },
    script: { lines: ["Stop scrolling.", "Get the guide"], shots: [{ prompt: "a wave", sec: 4 }, { prompt: "a shore", sec: 3 }], caption: "", title: "", musicPrompt: "" },
  } as unknown as TaskChoices;
  const b = buildBrief(store, c, look, null, T0);
  assert.equal(b.script, ["Stop scrolling.", "Get the guide", "", "Shots:", "- a wave (4s)", "- a shore (3s)"].join("\n"));
  assert.equal(b.model, "claude:claude-sonnet-5-5");
});

test("claim takes a lease; a second holder is refused until it expires", () => {
  const { cs, id } = setup();
  assert.deepEqual(openBriefs(cs, T0).map((t) => t.id), [id]);
  const a = claimBrief(cs, id, "A", T0);
  assert.ok(a.ok && a.leaseUntil === T0 + LEASE_MINUTES * MIN);
  assert.match(a.token, /^[0-9a-f-]{36}$/);
  assert.equal(ch(cs, id).lease!.token, a.token);
  assert.equal(ch(cs, id).lease!.holder, "A");
  assert.equal(openBriefs(cs, T0 + MIN).length, 0);
  const again = claimBrief(cs, id, "A", T0 + MIN, a.token);
  assert.ok(again.ok && again.leaseUntil === T0 + LEASE_MINUTES * MIN && again.token === a.token, "the current token's claim is idempotent");
  assert.equal(ch(cs, id).offers, 1);
  const b = claimBrief(cs, id, "B", T0 + MIN);
  assert.ok(!b.ok && /claimed by A until/.test(b.error));
  const later = claimBrief(cs, id, "B", T0 + 121 * MIN);
  assert.ok(later.ok && later.token !== a.token);
  assert.equal(ch(cs, id).offers, 2);
  assert.equal(openBriefs(cs, T0 + 122 * MIN).length, 0);
  const third = claimBrief(cs, id, "C", T0 + 300 * MIN);
  assert.ok(!third.ok && /no offers left for task/.test(third.error));
});

test("two callers with the same client name can't both hold a brief", async () => {
  const { cs, store, id } = setup();
  const first = claim(cs, id, "claude-code", T0);
  const second = claimBrief(cs, id, "claude-code", T0 + MIN);
  assert.ok(!second.ok && /claimed by claude-code until \d{4}-/.test(second.error), "the same name without the token is refused");
  const wrong = claimBrief(cs, id, "claude-code", T0 + MIN, "not-the-token");
  assert.ok(!wrong.ok && /claimed by claude-code until/.test(wrong.error));
  assert.equal(ch(cs, id).lease!.token, first);
  const r = await submitBrief(store, cs, id, "someone-elses-token", { videoPath: portrait30, manifest }, T0 + 2 * MIN);
  assert.ok(!r.ok && /claimed under another claim; call claim_brief to get your own/.test(r.error));
});

test("renew/submit/give up need the claim token", async () => {
  const { cs, store, id } = setup();
  const token = claim(cs, id, "A", T0);
  const msg = /this brief is claimed under another claim; call claim_brief to get your own/;
  for (const bad of ["", "nope"]) {
    const rn = renewBrief(cs, id, bad, T0 + MIN);
    assert.ok(!rn.ok && msg.test(rn.error), JSON.stringify(rn));
    const sb = await submitBrief(store, cs, id, bad, { videoPath: portrait30, manifest }, T0 + MIN);
    assert.ok(!sb.ok && msg.test(sb.error), JSON.stringify(sb));
    const gu = giveUpBrief(cs, id, bad, "no", T0 + MIN);
    assert.ok(!gu.ok && msg.test(gu.error), JSON.stringify(gu));
  }
  assert.ok(renewBrief(cs, id, token, T0 + MIN).ok);
  // A lease that ran out can't be given up: claim it again first.
  const lapsed = giveUpBrief(cs, id, token, "no", T0 + 500 * MIN);
  assert.ok(!lapsed.ok && /run out/.test(lapsed.error));
  assert.equal(cs.task(id)!.state, "awaiting_agent");
  assert.deepEqual(await submitBrief(store, cs, id, token, { videoPath: portrait30, manifest }, T0 + 2 * MIN), { ok: true, repeat: false });
});

test("renew never passes the deadline", () => {
  const { cs, id, brief } = setup({ postAt: T0 + 150 * MIN });
  const token = claim(cs, id, "A", T0);
  const r = renewBrief(cs, id, token, T0 + 100 * MIN);
  assert.ok(r.ok && r.leaseUntil === brief.deadline);
  const other = renewBrief(cs, id, "B", T0 + 101 * MIN);
  assert.ok(!other.ok);
});

test("claim is refused when the campaign is stopped or the kill switch is on", () => {
  const { cs, id, campaignId, store } = setup();
  cs.setEnabled(campaignId, false);
  let r = claimBrief(cs, id, "A", T0);
  assert.ok(!r.ok && /campaign is stopped/.test(r.error));
  cs.setEnabled(campaignId, true);
  store.setPref("campaigns.killed", true);
  r = claimBrief(cs, id, "A", T0);
  assert.ok(!r.ok && /campaign is stopped/.test(r.error));
});

test("a stopped campaign's brief isn't open", () => {
  const { cs, id, campaignId, store } = setup();
  assert.deepEqual(openBriefs(cs, T0).map((t) => t.id), [id]);
  cs.setEnabled(campaignId, false);
  assert.deepEqual(openBriefs(cs, T0), [], "Stop Campaign");
  cs.setEnabled(campaignId, true);
  store.setPref("campaigns.killed", true);
  assert.deepEqual(openBriefs(cs, T0), [], "the kill switch");
  store.setPref("campaigns.killed", false);
  assert.deepEqual(openBriefs(cs, T0).map((t) => t.id), [id]);
});

test("submit checks the file", async () => {
  const { cs, store, id } = setup();
  const token = claim(cs, id, "A", T0);
  const lease = ch(cs, id).lease;
  const refuse = async (videoPath: string, pattern: RegExp) => {
    const r = await submitBrief(store, cs, id, token, { videoPath, manifest }, T0 + MIN);
    assert.ok(!r.ok && pattern.test(r.error), JSON.stringify(r));
    assert.deepEqual(ch(cs, id).lease, lease);
  };
  await refuse(wide30, /9:16/);
  await refuse(portrait10, /length/);
  await refuse(portrait30 + ".missing", /no file/);
  await refuse("relative.mp4", /absolute path/);
  const ok = await submitBrief(store, cs, id, token, { videoPath: portrait30, manifest, caption: "c" }, T0 + MIN);
  assert.deepEqual(ok, { ok: true, repeat: false });
  const c = ch(cs, id);
  assert.equal(c.lease, undefined);
  assert.equal(c.delivery!.path, portrait30);
  assert.equal(c.delivery!.caption, "c");
  assert.ok(Math.abs(c.delivery!.durationSec - 30) < 1);
  assert.equal(cs.task(id)!.state, "awaiting_agent");
  assert.equal(openBriefs(cs, T0 + 500 * MIN).length, 0);
});

test("submit is idempotent for the same file and refuses it for another task", async () => {
  const { cs, store, id, add } = setup();
  const id2 = add(2);
  const t1 = claim(cs, id, "A", T0);
  const t2 = claim(cs, id2, "A", T0);
  assert.deepEqual(await submitBrief(store, cs, id, t1, { videoPath: portrait30, manifest }, T0 + MIN), { ok: true, repeat: false });
  assert.deepEqual(await submitBrief(store, cs, id, t1, { videoPath: portrait30, manifest }, T0 + 2 * MIN), { ok: true, repeat: true });
  const r = await submitBrief(store, cs, id2, t2, { videoPath: portrait30, manifest }, T0 + 3 * MIN);
  assert.ok(!r.ok && new RegExp(`already delivered for task ${id}`).test(r.error));
});

test("submit by a non-holder or after the deadline is refused", async () => {
  const { cs, store, id, brief } = setup();
  const token = claim(cs, id, "A", T0);
  let r = await submitBrief(store, cs, id, "B", { videoPath: portrait30, manifest }, T0 + MIN);
  assert.ok(!r.ok && /another claim/.test(r.error));
  renewBrief(cs, id, token, T0 + 100 * MIN);
  r = await submitBrief(store, cs, id, token, { videoPath: portrait30, manifest }, brief.deadline + 1);
  assert.ok(!r.ok && /deadline/.test(r.error));
});

test("give up fails the task with the agent's reason", () => {
  const { cs, id } = setup();
  const token = claim(cs, id, "A", T0);
  assert.ok(!giveUpBrief(cs, id, "B", "no", T0 + MIN).ok);
  assert.deepEqual(giveUpBrief(cs, id, token, "no image model", T0 + MIN), { ok: true });
  const t = cs.task(id)!;
  assert.equal(t.state, "failed");
  assert.equal(t.error, "the agent gave up: no image model");
});

test("concurrent submits of one file: the same task repeats, another task is refused", async () => {
  const { cs, store, id, add } = setup();
  const id2 = add(2);
  const t1 = claim(cs, id, "A", T0);
  claim(cs, id2, "A", T0);
  const [a, b] = await Promise.all([
    submitBrief(store, cs, id, t1, { videoPath: portrait30, manifest }, T0 + MIN),
    submitBrief(store, cs, id, t1, { videoPath: portrait30, manifest }, T0 + MIN),
  ]);
  assert.ok(a.ok && b.ok && a.repeat !== b.repeat, JSON.stringify([a, b]));
  const { cs: cs2, store: store2, id: i1, add: add2 } = setup();
  const i2 = add2(2);
  const tokens = new Map([[i1, claim(cs2, i1, "A", T0)], [i2, claim(cs2, i2, "A", T0)]]);
  const rs = await Promise.all([i1, i2].map((i) => submitBrief(store2, cs2, i, tokens.get(i)!, { videoPath: portrait30, manifest }, T0 + MIN)));
  assert.equal(rs.filter((r) => r.ok).length, 1, JSON.stringify(rs));
  assert.match(rs.find((r) => !r.ok)!.ok === false ? (rs.find((r) => !r.ok) as { error: string }).error : "", /already delivered for task/);
});

test("a give-up, stop or kill during the check stops the delivery", async () => {
  const s = setup();
  const token = claim(s.cs, s.id, "A", T0);
  const p = submitBrief(s.store, s.cs, s.id, token, { videoPath: portrait30, manifest }, T0 + MIN);
  giveUpBrief(s.cs, s.id, token, "changed my mind", T0 + MIN);
  const r = await p;
  assert.ok(!r.ok);
  assert.equal(ch(s.cs, s.id).delivery, undefined);
  const s2 = setup();
  const token2 = claim(s2.cs, s2.id, "A", T0);
  const p2 = submitBrief(s2.store, s2.cs, s2.id, token2, { videoPath: portrait30, manifest }, T0 + MIN);
  s2.cs.setEnabled(s2.campaignId, false);
  const r2 = await p2;
  assert.ok(!r2.ok && /campaign is stopped/.test(r2.error));
  assert.equal(ch(s2.cs, s2.id).delivery, undefined);
});

test("a caption with a foreign link is refused", async () => {
  const { cs, store, id } = setup({ ctaUrl: "https://example.com/guide" });
  const token = claim(cs, id, "A", T0);
  for (const input of [
    { caption: "Get the guide https://example.com/guide and evil.example dot com" },
    { caption: "Get the guide https://example.com/guide", title: "see other.io" },
  ]) {
    const r = await submitBrief(store, cs, id, token, { videoPath: portrait30, manifest, ...input }, T0 + MIN);
    assert.ok(!r.ok && /the link .* isn't allowed; the only link is https:\/\/example\.com\/guide/.test(r.error), JSON.stringify(r));
  }
  const none = setup();
  const t2 = claim(none.cs, none.id, "A", T0);
  const r = await submitBrief(none.store, none.cs, none.id, t2, { videoPath: portrait30, manifest, caption: "visit my.site" }, T0 + MIN);
  assert.ok(!r.ok && /the link my\.site isn't allowed; the only link is none/.test(r.error), JSON.stringify(r));
  assert.equal(ch(cs, id).delivery, undefined);
});

test("a caption missing the CTA link is refused", async () => {
  const { cs, store, id } = setup({ ctaUrl: "https://example.com/guide" });
  const token = claim(cs, id, "A", T0);
  for (const caption of [undefined, "   ", "Get the guide today"]) {
    const r = await submitBrief(store, cs, id, token, { videoPath: portrait30, manifest, ...(caption === undefined ? {} : { caption }) }, T0 + MIN);
    assert.ok(!r.ok && r.error.includes("caption must include https://example.com/guide; write the caption, with the link"), JSON.stringify(r));
  }
  assert.equal(ch(cs, id).delivery, undefined);
});

test("a correct caption is accepted", async () => {
  const { cs, store, id } = setup({ ctaUrl: "https://example.com/guide" });
  const token = claim(cs, id, "A", T0);
  const r = await submitBrief(store, cs, id, token, { videoPath: portrait30, manifest, caption: "Stop scrolling. Get the guide: example.com/guide", title: "The guide" }, T0 + MIN);
  assert.deepEqual(r, { ok: true, repeat: false });
  assert.equal(ch(cs, id).delivery!.caption, "Stop scrolling. Get the guide: example.com/guide");
});

test("a holder submitting after its lease expired but before the deadline is refused", async () => {
  const { cs, store, id } = setup();
  const token = claim(cs, id, "A", T0);
  const r = await submitBrief(store, cs, id, token, { videoPath: portrait30, manifest }, T0 + 121 * MIN);
  assert.ok(!r.ok && /lease/.test(r.error));
});

test("submit refuses captions that break the campaign accounts' limits and keeps the lease so the agent can retry", async () => {
  const { cs, store, id } = setup({ ctaUrl: "https://bumplz.com" });
  store.upsertAccount(account("x", { name: "@bumplzgame" }));
  store.upsertAccount(account("youtube", { name: "Bumplz" }));
  store.upsertAccount(account("instagram", { name: "@bumplz.game" }));
  store.upsertAccount(account("tiktok", { name: "@bumplz" }));
  const token = claim(cs, id, "A", T0);
  const lease = ch(cs, id).lease;

  // Over X's 280-char limit (URL counts as 23 chars): 258 + 23 = 281.
  const tooLong = `${"a".repeat(257)} https://bumplz.com`;
  const r1 = await submitBrief(store, cs, id, token, { videoPath: portrait30, manifest, caption: tooLong, title: "Title" }, T0 + MIN);
  assert.ok(!r1.ok && /X \(@bumplzgame\): X allows 280 characters.*281/.test(r1.error), JSON.stringify(r1));
  assert.deepEqual(ch(cs, id).lease, lease, "lease stays live so the agent can shorten and resubmit");
  assert.equal(ch(cs, id).delivery, undefined);

  // YouTube rejects < or > in title.
  const r2 = await submitBrief(store, cs, id, token, { videoPath: portrait30, manifest, caption: "Play https://bumplz.com", title: "Bad <title>" }, T0 + MIN);
  assert.ok(!r2.ok && /YouTube Shorts \(Bumplz\):.*< or >/.test(r2.error), JSON.stringify(r2));

  // Instagram rejects > 30 hashtags (within X's 280-char limit: 31 x "#a " = 93 chars + link).
  const manyTags = `${Array.from({ length: 31 }, (_, i) => `#t${i}`).join(" ")} https://bumplz.com`;
  const r3 = await submitBrief(store, cs, id, token, { videoPath: portrait30, manifest, caption: manyTags, title: "Title" }, T0 + MIN);
  assert.ok(!r3.ok && /Instagram Reels \(@bumplz\.game\):.*30 hashtags/.test(r3.error), JSON.stringify(r3));

  // Shortened valid caption + title succeeds with the same claim token (and TikTok doesn't block).
  const ok = await submitBrief(store, cs, id, token, { videoPath: portrait30, manifest, caption: "Play Bumplz free: https://bumplz.com", title: "Bumplz" }, T0 + 2 * MIN);
  assert.deepEqual(ok, { ok: true, repeat: false });
});

test("submit checks only the task's account set and allows blank caption/title when there is no CTA URL", async () => {
  const store = newStore();
  const cs = new CampaignStore(store);
  const xId = store.upsertAccount(account("x", { name: "@other" }));
  const ytId = store.upsertAccount(account("youtube", { name: "OnlyYT" }));
  store.setPref("accounts.sets", [
    { id: 1, name: "With X", accountIds: [xId] },
    { id: 2, name: "YT Only", accountIds: [ytId] },
  ]);
  const campaignId = cs.create({ name: "YT", text: "x", accountSetId: 2, defaultPostTimes: [] });
  const choices = {
    instruction: { kind: "make", count: 1, style: null, look: look.key, sec: null, hook: { kind: "random" }, angle: { kind: "random" }, cta: { kind: "random" }, types: [], post: null, source: "" },
    campaignName: "YT", day: "Thu", style: null, types: [], postTime: null, accountSetId: 2,
  } as unknown as TaskChoices;
  const brief = buildBrief(store, choices, look, T0 + 10 * 3_600_000, T0);
  const id1 = cs.addTask({ campaignId, date: "2026-11-19", dayIndex: 4, instructionIndex: 1, kind: "make", choices: { ...choices, brief }, state: "awaiting_agent" })!;
  const t1 = claim(cs, id1, "A", T0);
  // 350 chars is fine for YouTube-only set even though set 1 has X.
  const okLong = await submitBrief(store, cs, id1, t1, { videoPath: portrait30, manifest, caption: "a".repeat(350), title: "Long OK" }, T0 + MIN);
  assert.deepEqual(okLong, { ok: true, repeat: false });

  // Blank caption and title are allowed when no CTA URL is required (review generates them).
  const id2 = cs.addTask({ campaignId, date: "2026-11-19", dayIndex: 4, instructionIndex: 2, kind: "make", choices: { ...choices, brief }, state: "awaiting_agent" })!;
  const t2 = claim(cs, id2, "A", T0);
  const okBlank = await submitBrief(store, cs, id2, t2, { videoPath: portrait10, manifest }, T0 + MIN);
  assert.deepEqual(okBlank, { ok: true, repeat: false });
});

test("buildBrief carries the row's secondary model, or null", () => {
  assert.equal(setup().brief.secondaryModel, null);
  const { brief } = setup({ model: "claude:claude-opus-5-5", secondaryModel: "google:default" });
  assert.equal(brief.model, "claude:claude-opus-5-5");
  assert.equal(brief.secondaryModel, "google:default");
});

test("giving up on the primary model hands the brief to the secondary; giving up on that fails the task", () => {
  const { cs, id } = setup({ model: "claude:claude-opus-5-5", secondaryModel: "google:default" });
  const first = claim(cs, id, "claude-code", T0);
  assert.deepEqual(giveUpBrief(cs, id, first, "the render crashed", T0 + MIN), { ok: true, handedTo: "google:default" });
  const t = cs.task(id)!;
  assert.equal(t.state, "awaiting_agent", t.error ?? "");
  assert.equal(ch(cs, id).brief!.model, "google:default");
  assert.equal(ch(cs, id).lease, undefined, "open for the secondary to claim");
  assert.ok(ch(cs, id).notes!.some((n) => /claude:claude-opus-5-5 gave up \(the render crashed\); handed to google:default/.test(n)), JSON.stringify(ch(cs, id).notes));
  const second = claim(cs, id, "antigravity", T0 + 2 * MIN);
  assert.deepEqual(giveUpBrief(cs, id, second, "no image generator", T0 + 3 * MIN), { ok: true });
  assert.equal(cs.task(id)!.state, "failed");
  assert.equal(cs.task(id)!.error, "the agent gave up: no image generator");
});

test("useSecondary switches once, and never a brief without a secondary", () => {
  const plain = setup({ model: "claude:claude-opus-5-5" });
  assert.equal(useSecondary(plain.cs, plain.id, "it failed"), null);
  assert.equal(ch(plain.cs, plain.id).brief!.model, "claude:claude-opus-5-5");
  const { cs, id } = setup({ model: "claude:claude-opus-5-5", secondaryModel: "claude:claude-sonnet-5-5" });
  assert.equal(useSecondary(cs, id, "exit code 1"), "claude:claude-sonnet-5-5");
  assert.equal(ch(cs, id).brief!.model, "claude:claude-sonnet-5-5");
  assert.equal(useSecondary(cs, id, "exit code 1"), null, "already on the secondary");
});
