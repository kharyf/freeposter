// Making a Pure Gameplay edit from its manifest: check the footage (and end card image) is what was planned, check
// VoiceStudio and KittenTTS, speak every line at 150% pace, time the words with Whisper, plan the shots and render,
// ending on the card when there is one. A raw cut skips the voice and Whisper: one file from its start, full frame. Every failure
// names its cause; nothing falls back to another voice or to footage that wasn't planned.
import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Question } from "../../ai/providers.ts";
import { hashFile } from "../../review/media.ts";
import { buildAss } from "../captions.ts";
import { runFfmpeg } from "../render.ts";
import type { Transcript } from "../transcribe.ts";
import { indexFootage, type FootageIndex } from "./footage-index.ts";
import { readGameplayManifest } from "./manifest.ts";
import { cardsAss, END_CARD_SEC, endCardAss, renderGameplay } from "./render.ts";
import { planShots, type Shot, type TimedLine } from "./shots.ts";
import type { GameplayManifest } from "./manifest.ts";
import { kittenReady, speakLine, vsStatus, type RunCli } from "./voicestudio.ts";

/** The pause between spoken lines. */
export const LINE_GAP = 0.15;
/** How fast KittenTTS speaks: 150% of its own pace, same voice and pitch. */
export const VOICE_SPEED = 1.5;
const VOICE_RATE = 24000;

export interface GameplayDeps {
  run: RunCli;
  speak?: typeof speakLine;
  transcribe: (path: string) => Promise<Transcript>;
  /** the vision model, only asked if a footage index was never finished */
  ask?: <T>(q: Question) => Promise<T>;
}

/** The lines joined, with LINE_GAP of silence between them, as one mono WAV. */
async function joinLines(paths: string[], out: string, signal?: AbortSignal) {
  const inputs = paths.flatMap((p) => ["-i", p]);
  const parts: string[] = [];
  const order: string[] = [];
  paths.forEach((_, i) => {
    parts.push(`[${i}:a]aresample=${VOICE_RATE},aformat=sample_fmts=s16:channel_layouts=mono[l${i}]`);
    order.push(`[l${i}]`);
    if (i < paths.length - 1) {
      parts.push(`anullsrc=r=${VOICE_RATE}:cl=mono,atrim=duration=${LINE_GAP},aformat=sample_fmts=s16[g${i}]`);
      order.push(`[g${i}]`);
    }
  });
  parts.push(`${order.join("")}concat=n=${order.length}:v=0:a=1[aout]`);
  await runFfmpeg(["-y", "-hide_banner", "-loglevel", "error", "-nostats", ...inputs, "-filter_complex", parts.join(";"), "-map", "[aout]", out], 0, undefined, signal);
}

export async function makeGameplayEdit(
  e: { key: string; sourcePath: string },
  deps: GameplayDeps,
  o: { dir: string; signal?: AbortSignal; progress: (f: number) => void },
): Promise<{ outputPath: string; durationSec: number; transcriptPath: string }> {
  const m = readGameplayManifest(e.sourcePath);
  // The footage must still be what the script was written against.
  for (const f of m.footage) {
    if (!existsSync(f.path)) throw new Error(`footage ${f.path} is gone`);
    if (await hashFile(f.path) !== f.sha256) throw new Error(`footage ${f.path} changed since the video was planned`);
  }
  const card = m.endCard ?? null;
  if (card && (!existsSync(card.image) || await hashFile(card.image) !== card.imageSha256)) {
    throw new Error(`end card image ${card.image} changed since the video was planned`);
  }
  if ((m.cut ?? "narrated") === "raw") return makeRawEdit(m, e.key, o);
  const status = await vsStatus(deps.run, { start: true, signal: o.signal });
  if (!("url" in status)) throw new Error(status.problem);
  const ready = await kittenReady(deps.run);
  if (!ready.ok) throw new Error(ready.problem);

  const speak = deps.speak ?? speakLine;
  const temp: string[] = [];
  const voicePath = join(o.dir, `${e.key}.voice.wav`);
  const captions = join(o.dir, `${e.key}.captions.ass`);
  const cards = join(o.dir, `${e.key}.cards.ass`);
  const endAss = join(o.dir, `${e.key}.endcard.ass`);
  try {
    // 0-0.2: the voice, one line at a time.
    const timed: TimedLine[] = [];
    let at = 0;
    for (const [n, line] of m.script.lines.entries()) {
      if (o.signal?.aborted) throw new Error("stopped");
      const part = join(o.dir, `${e.key}.line-${n}.wav`);
      temp.push(part);
      const { durationSec } = await speak(status.url, line.text, m.voice, part, { signal: o.signal, speed: VOICE_SPEED });
      timed.push({ line, start: at, end: at + durationSec });
      at += durationSec + LINE_GAP;
      o.progress(0.2 * ((n + 1) / m.script.lines.length));
    }
    await joinLines(temp, voicePath, o.signal);
    // A line's span runs to where the next line starts, so the pause after it plays under its footage.
    for (let i = 0; i < timed.length - 1; i++) timed[i].end = timed[i + 1].start;

    // 0.2-0.3: the words' times, for captions and for cutting on a word.
    const transcript = await deps.transcribe(voicePath);
    const transcriptPath = join(o.dir, `${e.key}.words.json`);
    writeFileSync(transcriptPath, JSON.stringify(transcript));
    o.progress(0.3);

    const indexes: FootageIndex[] = [];
    for (const f of m.footage) indexes.push(await indexFootage(f, { ask: deps.ask, signal: o.signal }));
    const shots = planShots(timed, indexes, transcript.words.map((w) => w.start));
    writeFileSync(captions, buildAss(transcript.words, { look: "word" }));
    const cardList = timed.filter((t) => t.line.emphasis?.trim()).map((t) => ({ text: t.line.emphasis!, start: t.start, end: t.end }));
    if (cardList.length) writeFileSync(cards, cardsAss(cardList));

    // 0.3-1: the render.
    const outputPath = join(o.dir, `${e.key}.mp4`);
    const { durationSec } = await renderGameplay({
      shots, files: Object.fromEntries(m.footage.map((f) => [f.sha256, f])), voicePath,
      captionsAss: transcript.words.length ? captions : null, cardsAss: cardList.length ? cards : null,
      endCard: endCardFor(m, shots, endAss),
      outPath: outputPath, signal: o.signal, onProgress: (f) => o.progress(0.3 + 0.7 * f),
    });
    return { outputPath, durationSec, transcriptPath };
  } finally {
    for (const f of [...temp, voicePath, captions, cards, endAss]) try { unlinkSync(f); } catch {}
  }
}

/** The manifest's end card, its text written to `assPath` to show after the shots; null when it has none. */
function endCardFor(m: GameplayManifest, shots: Shot[], assPath: string) {
  if (!m.endCard) return null;
  const from = shots[shots.length - 1].outEnd;
  writeFileSync(assPath, endCardAss(m.endCard, from, from + END_CARD_SEC));
  return { imagePath: m.endCard.image, assPath, sec: END_CARD_SEC };
}

/** A raw cut: its one file from the start to `raw.end`, full frame, its own sound, no voice, captions or cards. */
async function makeRawEdit(m: GameplayManifest, key: string, o: { dir: string; signal?: AbortSignal; progress: (f: number) => void }) {
  const raw = m.raw!;
  const shots: Shot[] = [{ file: raw.file, srcStart: 0, srcEnd: raw.end, outStart: 0, outEnd: raw.end, focusX: 0.5, wide: false }];
  const transcriptPath = join(o.dir, `${key}.words.json`);
  writeFileSync(transcriptPath, JSON.stringify({ words: [], language: null }));
  const endAss = join(o.dir, `${key}.endcard.ass`);
  try {
    const outputPath = join(o.dir, `${key}.mp4`);
    const { durationSec } = await renderGameplay({
      shots, files: Object.fromEntries(m.footage.map((f) => [f.sha256, f])), voicePath: null, fill: true,
      captionsAss: null, cardsAss: null, endCard: endCardFor(m, shots, endAss),
      outPath: outputPath, signal: o.signal, onProgress: o.progress,
    });
    return { outputPath, durationSec, transcriptPath };
  } finally {
    try { unlinkSync(endAss); } catch {}
  }
}
