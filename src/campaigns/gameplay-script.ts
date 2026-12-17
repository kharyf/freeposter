// A Pure Gameplay video's script: spoken lines, each naming the moment of footage it shows (from the footage index)
// and, on the lines that sell, a short card that echoes it. Written by the row's AI from the hook, angle and CTA and
// the moments, so it only talks about what's on screen; checked here, and asked once more with what was wrong. An
// Agent row's agent writes one too and it is checked the same way.
import type { AiService } from "../ai/router.ts";
import type { Moment } from "../edit/gameplay/footage-index.ts";
import { checkSpoken, NO_CTA, NO_HOOK, scriptLimits, type ScriptChoice } from "./script.ts";

export interface GameplayLine { text: string; moment: string; emphasis?: string }
export interface GameplayScript { lines: GameplayLine[]; caption: string; title: string }

/** Speaking pace used to estimate a script's length before it is spoken. */
export const WORDS_PER_SEC = 2.6;
export const MAX_CARD_WORDS = 4;

const words = (t: string) => t.trim().split(/\s+/).filter(Boolean);
const same = (a: string, b: string) => a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();

/** How many seconds the lines take to say, roughly. */
export const spokenSeconds = (lines: GameplayLine[]) => lines.reduce((n, l) => n + words(String(l?.text ?? "")).length, 0) / WORDS_PER_SEC;

export function checkGameplayScript(s: GameplayScript, choice: ScriptChoice, moments: Pick<Moment, "id">[], quoted: string[], targetSec?: number): string[] {
  const { maxLines } = scriptLimits(targetSec);
  const problems: string[] = [];
  const lines = Array.isArray(s?.lines) ? s.lines : [];
  if (!lines.length) problems.push("the script has no lines");
  if (lines.length > maxLines) problems.push(`the script has ${lines.length} lines; at most ${maxLines}`);
  const texts = lines.map((l) => (typeof l?.text === "string" ? l.text : ""));
  problems.push(...checkSpoken(texts, { caption: String(s?.caption ?? ""), title: String(s?.title ?? ""), also: lines.map((l) => String(l?.emphasis ?? "")) }, choice));
  const ids = new Set(moments.map((m) => m.id));
  lines.forEach((l, i) => {
    if (!ids.has(l?.moment)) problems.push(`line ${i + 1} names moment ${String(l?.moment)}, which isn't in the footage; use one of the moment ids given`);
    if (l?.emphasis !== undefined) {
      const n = words(String(l.emphasis)).length;
      if (n < 1 || n > MAX_CARD_WORDS) problems.push(`line ${i + 1}'s card has ${n} words; at most ${MAX_CARD_WORDS}`);
    }
  });
  if (lines.length && !String(lines[lines.length - 1]?.emphasis ?? "").trim()) problems.push("the last line (the call to action) needs a card");
  let from = 0;
  for (const q of quoted) {
    const at = texts.findIndex((t) => same(t, q));
    if (at < 0) problems.push(`"${q}" must be a line of its own, word for word`);
    else if (at < from) problems.push(`"${q}" must come in the order given`);
    else from = at;
  }
  if (targetSec) {
    const tol = Math.max(4, Math.round(targetSec * 0.2));
    const sec = spokenSeconds(lines);
    if (Math.abs(sec - targetSec) > tol) problems.push(`the lines take about ${Math.round(sec)} seconds spoken; aim for about ${targetSec} (within ${tol}), at about ${WORDS_PER_SEC} words a second`);
  }
  if (typeof s?.title !== "string" || !s.title.trim()) problems.push("the title is empty");
  return problems;
}

export const GAMEPLAY_SCHEMA = {
  type: "object",
  properties: {
    lines: {
      type: "array",
      items: {
        type: "object",
        properties: { text: { type: "string" }, moment: { type: "string" }, emphasis: { type: "string" } },
        required: ["text", "moment"],
        additionalProperties: false,
      },
    },
    caption: { type: "string" },
    title: { type: "string" },
  },
  required: ["lines", "caption", "title"],
  additionalProperties: false,
};

export const GAMEPLAY_RULES = `Rules:
- The first spoken line starts with the hook, word for word; the last contains the CTA's spoken call, word for word.
- The video is built around the angle, and sells the game: the viewer should want to download it and play.
- Every line names the moment of gameplay shown while it's spoken (its id from the list). Say only what those moments show.
- Open on the most intense moment. Use each moment at most once where you can.
- "emphasis" is an optional on-screen card of 1-${MAX_CARD_WORDS} words echoing that line (a number, "free", the hook word). Put one on the lines that sell, never on every line, and always on the last line.
- The only link anywhere (lines, cards, caption) is the CTA's link, and the caption contains it.
- Lines in quotes in the owner's instructions are spoken word for word, each as a line of its own, in the order given.
- No line starts with "#"; no line is empty. Speak plainly: these lines are read by a text-to-speech voice.
- When the brief says there is no hook or no call to action, the rules about it don't apply.
- title is a short name for the video.`;

/** The moments as the writer reads them: id | what | tags | intensity. */
export const momentCatalogue = (moments: Moment[]) =>
  moments.map((m) => `${m.id} | ${m.what} | ${m.tags.join(", ")} | ${m.intensity}`).join("\n");

/** The brief a gameplay script is written from (for the row's AI, and an Agent row's agent). */
export function gameplayBrief(choice: ScriptChoice, moments: Moment[], o: { targetSec?: number; instructions?: string; quoted: string[] }): string {
  const { hook, angle, cta } = choice;
  return [
    hook ? `Hook: ${hook.text}` : NO_HOOK,
    angle ? `Angle: ${angle.text}` : "",
    cta ? `CTA (spoken call): ${cta.text}` : NO_CTA,
    !cta ? "" : cta.url ? `CTA link: ${cta.url}` : "The CTA has no link; the lines and caption contain no link.",
    o.targetSec ? `Target length: about ${o.targetSec} seconds spoken (about ${Math.round(o.targetSec * WORDS_PER_SEC)} words).` : "",
    o.instructions?.trim() ? `The owner's instructions for this video:\n${o.instructions.trim()}` : "",
    o.quoted.length ? `Speak these lines word for word, in this order:\n${o.quoted.map((q) => `- ${q}`).join("\n")}` : "",
    `Moments of gameplay (id | what happens | tags | intensity 1-5):\n${momentCatalogue(moments)}`,
  ].filter(Boolean).join("\n");
}

const SYSTEM = (maxLines: number) => `You write the voiceover for a short vertical video made entirely of real gameplay footage of a mobile game. A text-to-speech voice reads your lines while the footage you pick for each line plays, with captions.
Definitions (the owner's own words):
- hook: a phrase that the video opens with in the first 2-3 seconds
- angle: the description of the problem the video is claiming to solve
- CTA: an explicit, direct call to click a link or go to a web page that comes at the very end of the video
${GAMEPLAY_RULES}
- At most ${maxLines} lines.`;

export async function writeGameplayScript(
  deps: { ai: AiService }, choice: ScriptChoice, moments: Moment[],
  o: { targetSec?: number; instructions?: string; quoted: string[]; model?: string },
): Promise<GameplayScript> {
  const brief = gameplayBrief(choice, moments, o);
  const system = SYSTEM(scriptLimits(o.targetSec).maxLines);
  let prompt = `${brief}\n\nWrite the script.`;
  let problems: string[] = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const s = await deps.ai.ask<GameplayScript>("script", { system, prompt, schema: GAMEPLAY_SCHEMA, effort: "medium" }, { model: o.model });
    problems = checkGameplayScript(s, choice, moments, o.quoted, o.targetSec);
    if (!problems.length) return s;
    prompt = `${brief}\n\nYour last script had these problems:\n- ${problems.join("\n- ")}\n\nWrite the whole script again and fix every one.`;
  }
  throw new Error(`the script writer failed twice; problems:\n- ${problems.join("\n- ")}`);
}

// ---- a raw cut's caption: the video is silent gameplay, so only the caption and title are written ----

export interface RawCaption { caption: string; title: string }

export function checkRawCaption(s: RawCaption, choice: ScriptChoice): string[] {
  const problems = checkSpoken([], { caption: String(s?.caption ?? ""), title: String(s?.title ?? ""), also: [] }, choice);
  if (typeof s?.title !== "string" || !s.title.trim()) problems.push("the title is empty");
  return problems;
}

const RAW_SCHEMA = {
  type: "object",
  properties: { caption: { type: "string" }, title: { type: "string" } },
  required: ["caption", "title"],
  additionalProperties: false,
};

const RAW_SYSTEM = `You write the caption and title for a short vertical video of real gameplay of a mobile game, played as it is: no voice, no narration, no cuts, only the game's own sound. The caption is what the post says under the video; the title is a short headline for it.
Rules:
- Open the caption with the hook when there is one; the angle may shape it.
- The caption contains the CTA's link when it has one, and no other link; with no link, no link at all.
- Don't describe anything a player wouldn't see in ordinary play.`;

/**
 * hint: a line on the posting accounts' caption limits (e.g. X's length); accountProblems: those accounts' own
 * checks, so a caption they'd refuse is written again rather than failing at review.
 */
export async function writeRawCaption(
  deps: { ai: AiService }, choice: ScriptChoice,
  o: { instructions?: string; model?: string; hint?: string | null; accountProblems?: (s: RawCaption) => string[] },
): Promise<RawCaption> {
  const { hook, angle, cta } = choice;
  const brief = [
    hook ? `Hook: ${hook.text}` : NO_HOOK,
    angle ? `Angle: ${angle.text}` : "",
    cta ? `CTA: ${cta.text}` : NO_CTA,
    !cta ? "" : cta.url ? `CTA link: ${cta.url}` : "The CTA has no link; the caption contains no link.",
    o.instructions?.trim() ? `The owner's instructions for this video:\n${o.instructions.trim()}` : "",
    o.hint ?? "",
  ].filter(Boolean).join("\n");
  let prompt = `${brief}\n\nWrite the caption and title.`;
  let problems: string[] = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const s = await deps.ai.ask<RawCaption>("script", { system: RAW_SYSTEM, prompt, schema: RAW_SCHEMA, effort: "low" }, { model: o.model });
    problems = checkRawCaption(s, choice);
    if (!problems.length) problems = o.accountProblems?.(s) ?? [];
    if (!problems.length) return s;
    prompt = `${brief}\n\nYour last caption had these problems:\n- ${problems.join("\n- ")}\n\nWrite the caption and title again and fix every one.`;
  }
  throw new Error(`the caption writer failed twice; problems:\n- ${problems.join("\n- ")}`);
}
