// A raw Pure Gameplay cut: one footage file played from its first frame, with no voice and no cuts. Which file, and
// for how long, is plain code: the files in path order, at the seed's place (a task's id, so each task gets its own
// and the same task always the same), for the row's length less the end card, or the whole file when it's shorter.
import type { FootageFile } from "./directives.ts";
import { END_CARD_SEC } from "./render.ts";

export function pickRawFile(footage: FootageFile[], seed: number): FootageFile {
  if (!footage.length) throw new Error("no footage to play");
  const sorted = [...footage].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return sorted[Math.abs(Math.trunc(seed)) % sorted.length];
}

export function rawLength(file: Pick<FootageFile, "durationSec">, targetSec: number, endCard: boolean): number {
  return Math.round(Math.min(file.durationSec, targetSec - (endCard ? END_CARD_SEC : 0)) * 1000) / 1000;
}
