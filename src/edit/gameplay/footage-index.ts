// The footage index: each raw gameplay recording split into short moments (at scene changes, 1.5-6 s each), and each
// moment described by a vision model (the "footage" AI job) — what happens, tags, how intense, whether it's usable
// gameplay at all, where the action sits. Done once per file (kept by sha256 under data/footage) and saved after
// every batch, so an interrupted run picks up where it stopped. The script is written from these descriptions, so
// it only talks about what the footage shows.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { askAi } from "../../ai/router.ts";
import type { Question } from "../../ai/providers.ts";
import { config, dataDir } from "../../config.ts";
import type { FootageFile } from "./directives.ts";

export interface Moment {
  id: string;
  /** the footage file's sha256 */
  file: string;
  start: number;
  end: number;
  what: string;
  tags: string[];
  intensity: 1 | 2 | 3 | 4 | 5;
  usable: boolean;
  /** where the action sits across the frame, 0 (left) to 1 (right) */
  focusX: number;
  /** the action spans too much of a wide frame to crop to 9:16 */
  wide: boolean;
}
export interface FootageIndex { version: number; sha256: string; durationSec: number; moments: Moment[]; complete: boolean }

/** Bump when the prompt or the schema changes: older indexes are made again. */
export const FOOTAGE_INDEX_VERSION = 1;
export const MIN_MOMENT = 1.5, MAX_MOMENT = 6, FRAMES_PER_MOMENT = 3, MOMENTS_PER_CALL = 8;
const MAX_WHAT = 140, MAX_TAGS = 6, FRAME_WIDTH = 512, SCENE_THRESHOLD = 0.3;

const ms = (t: number) => Math.round(t * 1000) / 1000;
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

/**
 * Moments from scene cuts: each piece shorter than 1.5 s joins the one after it (the last joins the one before), then
 * any longer than 6 s is split evenly. Together they cover [0, durationSec] exactly. A clip under 1.5 s is one moment.
 */
export function splitMoments(cuts: number[], durationSec: number): { start: number; end: number }[] {
  const edges = [0, ...cuts.filter((c) => c > 0 && c < durationSec).sort((a, b) => a - b), durationSec];
  const pieces: { start: number; end: number }[] = [];
  for (let i = 1; i < edges.length; i++) if (edges[i] > edges[i - 1]) pieces.push({ start: edges[i - 1], end: edges[i] });
  const merged: { start: number; end: number }[] = [];
  let open: { start: number; end: number } | null = null;
  for (const p of pieces) {
    open = open ? { start: open.start, end: p.end } : { ...p };
    if (open.end - open.start >= MIN_MOMENT) { merged.push(open); open = null; }
  }
  if (open) {
    if (merged.length) merged[merged.length - 1].end = open.end;
    else merged.push(open);
  }
  const out: { start: number; end: number }[] = [];
  for (const m of merged) {
    const n = Math.ceil((m.end - m.start) / MAX_MOMENT - 1e-9);
    const len = (m.end - m.start) / n;
    for (let k = 0; k < n; k++) out.push({ start: ms(m.start + k * len), end: k === n - 1 ? ms(m.end) : ms(m.start + (k + 1) * len) });
  }
  return out;
}

const indexPath = (sha: string) => join(dataDir, "footage", `${sha}.json`);

function savedIndex(f: FootageFile): FootageIndex | null {
  const path = indexPath(f.sha256);
  if (!existsSync(path)) return null;
  try {
    const saved = JSON.parse(readFileSync(path, "utf8")) as FootageIndex;
    return saved.version === FOOTAGE_INDEX_VERSION && saved.sha256 === f.sha256 ? saved : null;
  } catch {
    return null;
  }
}

function save(index: FootageIndex) {
  mkdirSync(join(dataDir, "footage"), { recursive: true });
  writeFileSync(indexPath(index.sha256), JSON.stringify(index));
}

/** Scene changes in a video, in seconds (ffmpeg's scene score over the threshold). */
export function detectSceneCuts(path: string): Promise<number[]> {
  return new Promise((resolve, reject) => {
    execFile(config.ffmpeg, ["-hide_banner", "-nostats", "-i", path, "-an", "-vf", `select='gt(scene,${SCENE_THRESHOLD})',showinfo`, "-f", "null", "-"],
      { maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, _out, stderr) => {
        if (err) return reject(new Error(`couldn't find the scene changes in ${path}: ${stderr.trim().split("\n").at(-1) ?? err.message}`));
        resolve([...stderr.matchAll(/pts_time:([\d.]+)/g)].map((m) => Number(m[1])));
      });
  });
}

/** One frame at `at` seconds, 512 px wide, as JPEG bytes. */
function frameAt(path: string, at: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(config.ffmpeg, ["-hide_banner", "-loglevel", "error", "-ss", at.toFixed(3), "-i", path, "-frames:v", "1", "-vf", `scale=${FRAME_WIDTH}:-2`, "-f", "image2pipe", "-vcodec", "mjpeg", "-q:v", "4", "-"],
      { encoding: "buffer", maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, out, stderr) => {
        if (err || !out.length) return reject(new Error(`couldn't take a frame at ${at.toFixed(1)} s of ${path}: ${String(stderr).trim() || err?.message}`));
        resolve(out);
      });
  });
}

const SYSTEM = `You look at frames from raw gameplay recordings of a video game and describe each moment, so a script writer can say what's on screen and an editor can cut to it.
Each moment comes with ${FRAMES_PER_MOMENT} frames, in order (early, middle, late).
For each moment give:
- what: one plain sentence about what the player is doing or what happens (no guesses about the game's name)
- tags: 1-${MAX_TAGS} short lowercase words for the action (e.g. jump, combo, boss, level-up, crash, reward)
- intensity: 1 (calm) to 5 (the most exciting action)
- usable: false for anything that isn't gameplay worth showing: menus, loading screens, pause screens, settings, black or frozen frames, ads; true otherwise
- focusX: where the action sits across the frame, 0 = left edge, 1 = right edge
- wide: true when the action spans so much of the frame that a tall 9:16 crop would cut it off`;

const SCHEMA = {
  type: "object",
  properties: {
    moments: {
      type: "array",
      items: {
        type: "object",
        properties: {
          index: { type: "number" }, what: { type: "string" }, tags: { type: "array", items: { type: "string" } },
          intensity: { type: "number" }, usable: { type: "boolean" }, focusX: { type: "number" }, wide: { type: "boolean" },
        },
        required: ["index", "what", "tags", "intensity", "usable", "focusX", "wide"],
        additionalProperties: false,
      },
    },
  },
  required: ["moments"],
  additionalProperties: false,
};

type Answer = { moments: { index: number; what: string; tags: string[]; intensity: number; usable: boolean; focusX: number; wide: boolean }[] };

function described(f: FootageFile, n: number, span: { start: number; end: number }, a: Answer["moments"][number] | undefined): Moment {
  const base = { id: `${f.sha256.slice(0, 8)}-${n}`, file: f.sha256, start: span.start, end: span.end };
  if (!a) return { ...base, what: "(not described)", tags: [], intensity: 1, usable: false, focusX: 0.5, wide: false };
  const what = String(a.what ?? "").replace(/\s+/g, " ").trim();
  return {
    ...base,
    what: what.length > MAX_WHAT ? what.slice(0, MAX_WHAT) : what,
    tags: [...new Set((Array.isArray(a.tags) ? a.tags : []).map((t) => String(t).trim().toLowerCase()).filter(Boolean))].slice(0, MAX_TAGS),
    intensity: clamp(Math.round(Number(a.intensity) || 1), 1, 5) as Moment["intensity"],
    usable: a.usable === true,
    focusX: clamp(Number.isFinite(Number(a.focusX)) ? Number(a.focusX) : 0.5, 0, 1),
    wide: a.wide === true,
  };
}

/** The file's index: the saved one when complete, else made (or finished) now, saving after every batch. */
export async function indexFootage(
  f: FootageFile,
  o: { ask?: <T>(q: Question) => Promise<T>; sceneCuts?: (path: string) => Promise<number[]>; signal?: AbortSignal } = {},
): Promise<FootageIndex> {
  const saved = savedIndex(f);
  if (saved?.complete) return saved;
  const ask = o.ask ?? (<T>(q: Question) => askAi<T>("footage", { ...q, effort: "low" }));
  const spans = splitMoments(await (o.sceneCuts ?? detectSceneCuts)(f.path), f.durationSec);
  const index: FootageIndex = { version: FOOTAGE_INDEX_VERSION, sha256: f.sha256, durationSec: f.durationSec, moments: saved?.moments ?? [], complete: false };
  for (let from = index.moments.length; from < spans.length; from += MOMENTS_PER_CALL) {
    if (o.signal?.aborted) throw new Error("stopped");
    const batch = spans.slice(from, from + MOMENTS_PER_CALL).map((span, k) => ({ n: from + k, span }));
    const images: Buffer[] = [];
    for (const { span } of batch) {
      for (const frac of [0.2, 0.5, 0.8]) images.push(await frameAt(f.path, span.start + (span.end - span.start) * frac));
    }
    const prompt = batch.map(({ n, span }) => `Moment ${n}: ${span.start.toFixed(1)}-${span.end.toFixed(1)} s (frames ${(n - from) * FRAMES_PER_MOMENT + 1}-${(n - from + 1) * FRAMES_PER_MOMENT})`).join("\n");
    const answer = await ask<Answer>({ system: SYSTEM, prompt: `${prompt}\n\nDescribe every moment.`, schema: SCHEMA, images });
    const byIndex = new Map((answer?.moments ?? []).map((m) => [Number(m.index), m]));
    index.moments.push(...batch.map(({ n, span }) => described(f, n, span, byIndex.get(n))));
    save(index);
  }
  index.complete = true;
  save(index);
  return index;
}

/** Every moment worth showing, across the indexes. */
export const usableMoments = (indexes: FootageIndex[]): Moment[] => indexes.flatMap((i) => i.moments.filter((m) => m.usable));
