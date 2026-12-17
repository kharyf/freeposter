import "./isolated-home.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AiService } from "../src/ai/router.ts";
import { checkGameplayScript, checkRawCaption, writeGameplayScript, writeRawCaption, type GameplayScript } from "../src/campaigns/gameplay-script.ts";
import { CAMPAIGN_INSTRUCTIONS } from "../src/campaigns/mcp-tools.ts";
import type { ScriptChoice } from "../src/campaigns/script.ts";
import type { LibraryEntry } from "../src/campaigns/store.ts";
import type { Moment } from "../src/edit/gameplay/footage-index.ts";

const entry = (text: string, url: string | null = null) => ({ id: 1, kind: "hook", name: text, text, url, keywords: [] }) as unknown as LibraryEntry;
const choice: ScriptChoice = { hook: entry("Watch this"), angle: entry("Bored on the bus?"), cta: entry("Download Bumplz free", "https://bumplz.app") };
const moment = (id: string, intensity: 1 | 2 | 3 | 4 | 5 = 3): Moment => ({ id, file: "abc", start: 0, end: 3, what: `moment ${id}`, tags: ["jump"], intensity, usable: true, focusX: 0.5, wide: false });
const moments = [moment("m-0", 5), moment("m-1"), moment("m-2")];

const good = (): GameplayScript => ({
  lines: [
    { text: "Watch this chain of bounces.", moment: "m-0" },
    { text: "Every tap sends you higher.", moment: "m-1", emphasis: "Tap to fly" },
    { text: "Download Bumplz free today.", moment: "m-2", emphasis: "Free to play" },
  ],
  caption: "Bounce higher every run https://bumplz.app",
  title: "Bounce higher",
});

test("a good gameplay script has no problems", () => {
  assert.deepEqual(checkGameplayScript(good(), choice, moments, []), []);
});

test("a line must name a moment from the footage", () => {
  const s = good();
  s.lines[1].moment = "m-9";
  assert.ok(checkGameplayScript(s, choice, moments, []).some((p) => /line 2 names moment m-9, which isn't in the footage/.test(p)));
});

test("a card is at most 4 words", () => {
  const s = good();
  s.lines[1].emphasis = "tap tap tap tap tap";
  assert.ok(checkGameplayScript(s, choice, moments, []).some((p) => /line 2's card has 5 words; at most 4/.test(p)));
});

test("the last line, the call to action, has a card", () => {
  const s = good();
  delete s.lines[2].emphasis;
  assert.ok(checkGameplayScript(s, choice, moments, []).includes("the last line (the call to action) needs a card"));
});

test("quoted lines are spoken word for word, in order", () => {
  assert.deepEqual(checkGameplayScript(good(), choice, moments, ["Every tap sends you higher."]), []);
  const s = good();
  s.lines[1].text = "Each tap sends you higher.";
  assert.ok(checkGameplayScript(s, choice, moments, ["Every tap sends you higher."]).some((p) => /"Every tap sends you higher\." must be a line of its own, word for word/.test(p)));
  const order = checkGameplayScript(good(), choice, moments, ["Every tap sends you higher.", "Watch this chain of bounces."]);
  assert.ok(order.some((p) => /in the order given/.test(p)));
});

test("the shared rules still apply: the hook opens, the CTA closes and the caption carries the link", () => {
  const s = good();
  s.lines[0].text = "Look at this.";
  s.caption = "no link";
  const problems = checkGameplayScript(s, choice, moments, []);
  assert.ok(problems.includes('the first line must start with the hook: "Watch this"'));
  assert.ok(problems.includes("the caption must contain the link https://bumplz.app"));
});

test("its spoken length must be near the target", () => {
  assert.ok(checkGameplayScript(good(), choice, moments, [], 30).some((p) => /about 5 seconds spoken; aim for about 30/.test(p)));
});

test("writeGameplayScript asks again with the problems and returns the fixed script", async () => {
  const bad = good();
  bad.lines[0].moment = "nope";
  const prompts: string[] = [];
  const answers = [bad, good()];
  const ai = { ask: async (job: string, q: { prompt: string }, o: { model?: string }) => {
    assert.equal(job, "script");
    assert.equal(o.model, "claude:x");
    prompts.push(q.prompt);
    return answers.shift();
  } } as unknown as AiService;
  const s = await writeGameplayScript({ ai }, choice, moments, { quoted: [], model: "claude:x" });
  assert.deepEqual(s, good());
  assert.match(prompts[0], /m-0 \| moment m-0 \| jump \| 5/);
  assert.match(prompts[1], /names moment nope/);
});

test("a raw cut's caption must carry the CTA's link and no other, and have a title", () => {
  assert.ok(checkRawCaption({ caption: "Play now", title: "t" }, choice).includes("the caption must contain the link https://bumplz.app"));
  assert.ok(checkRawCaption({ caption: "Play https://bumplz.app", title: " " }, choice).includes("the title is empty"));
  assert.deepEqual(checkRawCaption({ caption: "Play https://bumplz.app", title: "Bumplz" }, choice), []);
});

test("writeRawCaption asks for a caption for silent gameplay, and once more with what was wrong", async () => {
  const prompts: string[] = [];
  const answers = [{ caption: "no link", title: "t" }, { caption: "Play https://bumplz.app", title: "Bumplz" }];
  const ai = { ask: async (job: string, q: { system: string; prompt: string }) => { assert.equal(job, "script"); prompts.push(q.prompt); assert.match(q.system, /no voice/); return answers[prompts.length - 1]; } } as unknown as AiService;
  const r = await writeRawCaption({ ai }, choice, { instructions: "keep it short" });
  assert.deepEqual(r, answers[1]);
  assert.match(prompts[0], /keep it short/);
  assert.match(prompts[1], /the caption must contain the link https:\/\/bumplz\.app/);
});

test("the campaign instructions tell agents about raw cuts, end cards and wildcards", () => {
  assert.match(CAMPAIGN_INSTRUCTIONS, /cut: raw/);
  assert.match(CAMPAIGN_INSTRUCTIONS, /end card: <image> \| <name> \| <line>/);
  assert.match(CAMPAIGN_INSTRUCTIONS, /\*/);
});

test("writeRawCaption is told the accounts' caption limits and rewrites a caption they refuse", async () => {
  const prompts: string[] = [];
  const long = `Play ${"x".repeat(300)} https://bumplz.app`;
  const answers = [{ caption: long, title: "t" }, { caption: "Play https://bumplz.app", title: "Bumplz" }];
  const ai = { ask: async (_job: string, q: { prompt: string }) => { prompts.push(q.prompt); return answers[prompts.length - 1]; } } as unknown as AiService;
  const accounts = (s: { caption: string }) => (s.caption.length > 280 ? ["X (@game): X allows 280 characters on this account"] : []);
  const r = await writeRawCaption({ ai }, choice, { hint: "Keep the caption within 280 characters.", accountProblems: accounts });
  assert.deepEqual(r, answers[1]);
  assert.match(prompts[0], /Keep the caption within 280 characters\./);
  assert.match(prompts[1], /X allows 280 characters/);
});
