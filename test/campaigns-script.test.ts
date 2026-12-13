import "./isolated-home.ts";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { AiService } from "../src/ai/router.ts";
import type { Question } from "../src/ai/providers.ts";
import { config } from "../src/config.ts";
import type { LibraryEntry } from "../src/campaigns/store.ts";
import { buildGeneratedProduction, checkScript, linksIn, writeScript, type Script } from "../src/campaigns/script.ts";
import type { Adapters } from "../src/produce/adapters/index.ts";
import { ProductionWorker } from "../src/produce/worker.ts";
import { newStore, tmp } from "./helpers.ts";

const entry = (kind: LibraryEntry["kind"], text: string, url: string | null = null): LibraryEntry => ({ id: 1, kind, name: kind, text, keywords: [], url, createdAt: 0 });
const choice = {
  hook: entry("hook", "Stop scrolling!"),
  angle: entry("angle", "Your week is a mess and you never plan it."),
  cta: entry("cta", "Try it free today", "https://example.com/plan"),
};
const good = (): Script => ({
  lines: ["Stop scrolling, this plans your week.", "One tap and it is done.", "Try it free today at example.com/plan"],
  shots: [{ prompt: "a calendar filling in", sec: 4 }, { prompt: "a happy person", sec: 5 }],
  caption: "Plan your week https://example.com/plan",
  title: "Plan your week",
  musicPrompt: "upbeat lo-fi",
});
const fakeAi = (answers: Script[]) => {
  const asked: Question[] = [];
  const ai = { ask: async (job: string, q: Question) => { assert.equal(job, "script"); asked.push(q); return answers[asked.length - 1]; } } as unknown as AiService;
  return { ai, asked };
};

test("checkScript accepts a good script and normalizes the hook and CTA", () => {
  assert.deepEqual(checkScript(good(), choice), []);
});

test("a hook that is not first, an extra URL, a missing caption URL, bad seconds and '#' lines are problems", () => {
  const s = good();
  s.lines = ["Welcome.", "Stop scrolling, this plans your week.", "# note", "Visit other.org or http://evil.com now. Try it free today"];
  s.caption = "no link";
  s.shots = [{ prompt: "x", sec: 2 }];
  const p = checkScript(s, choice).join("\n");
  assert.match(p, /first line must start with the hook/);
  assert.match(p, /other\.org/);
  assert.match(p, /evil\.com/);
  assert.match(p, /caption must contain/);
  assert.match(p, /seconds/);
  assert.match(p, /"#"/);
});

test("the CTA's own URL is allowed in any spelling; the CTA text must be in the last line", () => {
  const s = good();
  s.lines[2] = "Go to HTTP://Example.com/plan/ now";
  assert.match(checkScript(s, choice).join("\n"), /last line must contain/);
  s.lines[2] = "Try it free today, at http://example.com/plan/";
  assert.deepEqual(checkScript(s, choice), []);
});

test("writeScript asks once when the script is good, with the definitions in the system prompt", async () => {
  const { ai, asked } = fakeAi([good()]);
  assert.deepEqual(await writeScript({ ai }, choice), good());
  assert.equal(asked.length, 1);
  assert.match(asked[0].system, /a phrase that the video opens with in the first 2-3 seconds/);
  assert.match(asked[0].system, /the description of the problem the video is claiming to solve/);
  assert.match(asked[0].system, /an explicit, direct call to click a link or go to a web page that comes at the very end of the video/);
});

test("writeScript retries once with the problems listed, then succeeds", async () => {
  const bad = good(); bad.lines[0] = "Hello there.";
  const { ai, asked } = fakeAi([bad, good()]);
  assert.deepEqual(await writeScript({ ai }, choice), good());
  assert.equal(asked.length, 2);
  assert.match(asked[1].prompt, /first line must start with the hook/);
});

test("two bad scripts fail, naming the problems, after exactly two asks", async () => {
  const bad = good(); bad.caption = "nothing";
  const { ai, asked } = fakeAi([bad, bad]);
  await assert.rejects(writeScript({ ai }, choice), (e: Error) => /caption must contain/.test(e.message));
  assert.equal(asked.length, 2);
});

test("a target length goes into the brief, is enforced, and a far-off script is retried", async () => {
  // No target: the 9-second good() is fine on its own.
  assert.deepEqual(checkScript(good(), choice), []);
  assert.match(checkScript(good(), choice, 30).join("\n"), /aim for about 30/);

  const short = good();
  short.shots = [{ prompt: "x", sec: 3 }, { prompt: "y", sec: 3 }]; // 6s, nowhere near 30
  const onTarget = good();
  onTarget.shots = [{ prompt: "a", sec: 10 }, { prompt: "b", sec: 10 }, { prompt: "c", sec: 10 }]; // 30s
  const { ai, asked } = fakeAi([short, onTarget]);
  assert.deepEqual(await writeScript({ ai }, choice, 30), onTarget);
  assert.equal(asked.length, 2);
  assert.match(asked[0].prompt, /Target length: about 30 seconds/);
  assert.match(asked[1].prompt, /aim for about 30/);
});

test("buildGeneratedProduction: one wan shot per script shot, presenter on the first, stageable without parseSpec", async () => {
  const dir = tmp();
  const vo = join(dir, "vo.wav"), music = join(dir, "m.wav");
  writeFileSync(vo, "a"); writeFileSync(music, "b");
  const saved = config.produce.wangpPresenterModel;
  config.produce.wangpPresenterModel = "infinitetalk";
  try {
    const spec = buildGeneratedProduction(good(), { voiceover: vo, music }, true);
    assert.equal(spec.title, "Plan your week");
    assert.equal(spec.shots.length, 2);
    const [a, b] = spec.shots as any[];
    assert.deepEqual([a.kind, a.duration_sec, a.prompt, a.negative_prompt, a.image, a.model, a.audio_guide], ["wan", 4, "a calendar filling in", "", null, "infinitetalk", vo]);
    assert.equal(b.model, undefined);
    assert.equal(b.audio_guide, undefined);
    assert.notEqual(a.seed, b.seed);
    assert.equal((buildGeneratedProduction(good(), { voiceover: vo, music }, true).shots[0] as any).seed, a.seed);
    assert.deepEqual(spec.audio, { voiceover: vo, music });
    assert.deepEqual(spec.captions, { source: "voiceover" });
    assert.equal(spec.post, null);
    assert.deepEqual(spec.sfx, []);
    assert.deepEqual(spec.transitions, { default: { type: "cut", sec: 0 } });
    assert.equal((buildGeneratedProduction(good(), { voiceover: vo, music }, false).shots[0] as any).model, undefined);

    const w = new ProductionWorker(newStore(), { adapters: { wan: { kind: "wan", lane: "gpu", version: 1 } } as unknown as Adapters, dir: tmp() });
    const staged = await w.stage(spec);
    assert.equal(staged.plan.length, 2);
    assert.match((staged.spec.shots[0] as any).audio_guide, /inputs/);
    assert.match(staged.spec.audio.music!, /inputs/);
  } finally { config.produce.wangpPresenterModel = saved; }
});

test("no presenter model configured: presenter=true still leaves the shot a plain video shot", () => {
  const saved = config.produce.wangpPresenterModel;
  config.produce.wangpPresenterModel = "";
  try {
    const s = buildGeneratedProduction(good(), { voiceover: "v.wav", music: "m.wav" }, true).shots[0] as any;
    assert.equal(s.model, undefined);
    assert.equal(s.audio_guide, undefined);
  } finally { config.produce.wangpPresenterModel = saved; }
});

const problemsWith = (patch: Partial<Script>) => checkScript({ ...good(), ...patch }, choice).join("\n");

test("IPv4, host-only, localhost and non-ASCII links are problems anywhere", () => {
  assert.match(problemsWith({ caption: "Plan https://example.com/plan and http://1.2.3.4/x" }), /1\.2\.3\.4/);
  assert.match(problemsWith({ caption: "Plan https://example.com/plan and 10.0.0.1:8080/pay" }), /10\.0\.0\.1/);
  assert.match(problemsWith({ caption: "Plan https://example.com/plan localhost:3000" }), /localhost/);
  assert.match(problemsWith({ caption: "Plan https://example.com/plan http://intranet/pay" }), /intranet/);
  assert.match(problemsWith({ lines: ["Stop scrolling now.", "Go to пример.рф", "Try it free today"] }), /пример\.рф/);
});

test("obfuscated domains are problems unless they are the CTA's", () => {
  assert.match(problemsWith({ lines: ["Stop scrolling now.", "go to evil dot com", "Try it free today"] }), /evil/);
  assert.match(problemsWith({ lines: ["Stop scrolling now.", "go to evil[.]org", "Try it free today"] }), /evil/);
  assert.match(problemsWith({ lines: ["Stop scrolling now.", "go to evil(dot)net", "Try it free today"] }), /evil/);
  assert.deepEqual(checkScript({ ...good(), lines: ["Stop scrolling now.", "Try it free today at example dot com/plan"] }, choice), []);
});

test("a spelled dot is a link only before a real TLD, so ordinary speech isn't one", () => {
  assert.deepEqual(linksIn("a woman in a polka dot dress"), []);
  assert.deepEqual(linksIn("a red dot on the map"), []);
  assert.deepEqual(linksIn("circle each dot with a pencil"), []);
  assert.ok(linksIn("go to evil dot com").length);
});

test("a hook the user wrote that reads as a link is never refused", () => {
  const polka = { ...choice, hook: entry("hook", "Polka dot dresses are back") };
  const s = good();
  s.lines = ["Polka dot dresses are back.", "One tap and it is done.", "Try it free today at example.com/plan"];
  assert.deepEqual(checkScript(s, polka), []);
  const withLink = { ...choice, hook: entry("hook", "Go to mysite.com now") };
  const t = good();
  t.lines = ["Go to mysite.com now.", "One tap and it is done.", "Try it free today at example.com/plan"];
  assert.deepEqual(checkScript(t, withLink), []);
});

test("shot prompts, title and music prompt are scanned for links too", () => {
  assert.match(problemsWith({ shots: [{ prompt: "a sign saying evil.com", sec: 5 }, { prompt: "x", sec: 5 }] }), /evil\.com/);
  assert.match(problemsWith({ title: "see evil.com" }), /evil\.com/);
  assert.match(problemsWith({ musicPrompt: "http://evil.com/x" }), /evil\.com/);
});

test("caption links: another path, www. and capitals", () => {
  assert.match(problemsWith({ caption: "Plan https://example.com/other" }), /isn't allowed|must contain/);
  assert.deepEqual(checkScript({ ...good(), caption: "Plan WWW.EXAMPLE.COM/Plan" }, choice), []);
  assert.match(problemsWith({ caption: "Plan https://example.com/plan and https://example.com/other" }), /example\.com\/other/);
});

test("hook: empty after normalization fails; matching is on word boundaries", () => {
  const empty = { ...choice, hook: entry("hook", "!!!") };
  assert.match(checkScript(good(), empty).join("\n"), /hook/);
  const stop = { ...choice, hook: entry("hook", "Stop") };
  assert.deepEqual(checkScript(good(), stop), []);
  assert.match(problemsWith({ lines: ["Stopwatch time.", "x", "Try it free today"] }).concat(checkScript({ ...good(), lines: ["Stopwatch time.", "Try it free today"] }, stop).join("\n")), /first line must start with the hook/);
});

test("full-width, ideographic and zero-width dots, any spelled-out dot, and emails are links too", () => {
  const line = (l: string) => problemsWith({ lines: ["Stop scrolling now.", l, "Try it free today"] });
  assert.match(line("go to evil．com"), /evil/, "full-width dot");
  assert.match(line("go to evil。com"), /evil/, "ideographic dot");
  assert.match(line("go to evil​.com"), /evil/, "zero-width space before the dot");
  assert.match(line("go to ev‍il.c​om"), /evil/, "zero-width characters inside the domain");
  assert.match(line("go to evil dot xyz"), /evil/, "a spelled-out dot before any TLD");
  assert.match(line("go to evil DOT shop dot uk"), /evil/);
  assert.match(line("write to me@evil.com"), /me@evil\.com/, "an email address");
  assert.match(problemsWith({ caption: "Plan https://example.com/plan example.com@evil.com" }), /evil\.com/);
  assert.match(problemsWith({ caption: "Plan https://example.com/plan https://example.com@evil.com/plan" }), /evil\.com/);
  // The CTA's own link, in full-width or with a zero-width character, is still the CTA's.
  assert.deepEqual(checkScript({ ...good(), lines: ["Stop scrolling now.", "Try it free today at example．com/plan"] }, choice), []);
  assert.deepEqual(checkScript({ ...good(), caption: "Plan your week https://exam​ple.com/plan" }, choice), []);
});

test("linksIn finds the links in a hook or angle an agent adds", () => {
  assert.deepEqual(linksIn("Stop scrolling right now"), []);
  assert.ok(linksIn("Go to evil dot xyz").length);
  assert.ok(linksIn("mail me@evil.com").length);
  assert.ok(linksIn("evil．com").length);
});

test("a table row's length stretches or shrinks what a script may be: 5 seconds up to 300", () => {
  const short = { ...good(), shots: [{ prompt: "a calendar filling in", sec: 5 }] };
  assert.deepEqual(checkScript(short, choice, 5), [], "one 5-second shot for a 5-second video");
  assert.ok(checkScript(short, choice).length > 0, "too short without a target");
  const long = (sec: number, lines: number) => ({
    ...good(),
    lines: [good().lines[0], ...Array.from({ length: lines - 2 }, (_, i) => `Point ${i + 1}.`), good().lines[2]],
    shots: Array.from({ length: sec / 10 }, (_, i) => ({ prompt: `scene ${i + 1}`, sec: 10 })),
  });
  assert.deepEqual(checkScript(long(300, 60), choice, 300), [], "30 shots and 60 lines for five minutes");
  assert.ok(checkScript(long(300, 60), choice, 60).length > 0, "but not for a minute");
});

test("a Create row's instructions are in the brief", async () => {
  const { ai, asked } = fakeAi([good()]);
  await writeScript({ ai }, choice, undefined, "  Mention the Android app  ");
  assert.match(asked[0].prompt, /The owner's instructions for this video:\nMention the Android app\n/);
  const plain = fakeAi([good()]);
  await writeScript({ ai: plain.ai }, choice);
  assert.doesNotMatch(plain.asked[0].prompt, /instructions/);
});

test("with no hook the brief says so and the first line isn't checked", async () => {
  const none = { ...choice, hook: null };
  const s = good();
  s.lines = ["Anything at all opens this one.", ...s.lines.slice(1)];
  assert.deepEqual(checkScript(s, none), []);
  const { ai, asked } = fakeAi([s]);
  await writeScript({ ai }, none);
  assert.match(asked[0].prompt, /No hook: open however suits the video\./);
  assert.doesNotMatch(asked[0].prompt, /^Hook:/m);
});

test("with no CTA the caption carries no call to action or link", async () => {
  const none = { ...choice, cta: null };
  const s = good();
  s.lines = [s.lines[0], "One tap and it is done."];
  s.caption = "Plan your week";
  assert.deepEqual(checkScript(s, none), []);
  const linked = { ...s, caption: "Plan your week https://example.com/plan" };
  assert.ok(checkScript(linked, none).some((p) => p.includes("https://example.com/plan")), "any link is refused with no CTA");
  const { ai, asked } = fakeAi([s]);
  await writeScript({ ai }, none);
  assert.match(asked[0].prompt, /No call to action: the script and caption ask nothing of the viewer and contain no link\./);
  assert.doesNotMatch(asked[0].prompt, /CTA/);
});

test("with no angle the brief omits it", async () => {
  const { ai, asked } = fakeAi([good()]);
  await writeScript({ ai }, { ...choice, angle: null });
  assert.doesNotMatch(asked[0].prompt, /Angle:/);
});

const SUBJECT_ASK = 'Also write "subject": one short visual description of a single thing to photograph, following the owner\'s instructions (kind plus specifics: colour, variety, arrangement, angle). Never a person, a face, a body part or a real name. Make it look clearly different from these recent subjects:';

test("asks for a subject and returns it", async () => {
  const { ai, asked } = fakeAi([{ ...good(), subject: "white peonies in a glass jar, seen from above" }]);
  const s = await writeScript({ ai }, choice, undefined, "A random dessert or flower", undefined, { subject: { recent: [] } });
  assert.equal(s.subject, "white peonies in a glass jar, seen from above");
  assert.ok(asked[0].prompt.includes(SUBJECT_ASK), asked[0].prompt);
  assert.match(asked[0].prompt, /\(none yet\)/);
  const schema = asked[0].schema as { required: string[]; properties: Record<string, unknown> };
  assert.ok(schema.required.includes("subject") && "subject" in schema.properties);
});

test("shows the recent subjects", async () => {
  const { ai, asked } = fakeAi([{ ...good(), subject: "a lemon tart" }]);
  await writeScript({ ai }, choice, undefined, undefined, undefined, { subject: { recent: ["red roses", "a chocolate eclair"] } });
  assert.match(asked[0].prompt, /- red roses\n- a chocolate eclair/);
});

test("rejects a subject naming a person", async () => {
  const twice = fakeAi([{ ...good(), subject: "a woman holding peonies" }, { ...good(), subject: "white peonies in a glass jar" }]);
  const s = await writeScript({ ai: twice.ai }, choice, undefined, undefined, undefined, { subject: { recent: [] } });
  assert.equal(s.subject, "white peonies in a glass jar");
  assert.match(twice.asked[1].prompt, /the subject must not show a person/);
  const bad = fakeAi([{ ...good(), subject: "a celebrity made of roses" }, { ...good(), subject: "a girl with a cupcake" }]);
  await assert.rejects(writeScript({ ai: bad.ai }, choice, undefined, undefined, undefined, { subject: { recent: [] } }), /the script writer failed twice/);
  assert.ok(checkScript({ ...good(), subject: "  " }, choice, undefined, { subject: true }).includes("the subject is empty"));
});

test("no subject asked: schema and brief unchanged", async () => {
  const { ai, asked } = fakeAi([good()]);
  await writeScript({ ai }, choice);
  assert.doesNotMatch(asked[0].prompt, /"subject"/);
  assert.ok(!(asked[0].schema as { required: string[] }).required.includes("subject"));
  assert.deepEqual(checkScript({ ...good(), subject: "a woman" }, choice), [], "a subject nobody asked for isn't checked");
});
