// A raw Pure Gameplay cut: one footage file played from its first frame, with no voice and no cuts. Which file, and
// for how long, is plain code: the files in path order, at the seed's place, for the row's length less the end card,
// or the whole file when it's shorter. The seed steps by one a calendar day (plus the row's place), so a daily row
// plays every file in turn; a redo avoids the file it replaces.
import type { FootageFile } from "./directives.ts";
import { END_CARD_SEC } from "./render.ts";

/** A task's seed: its date as a day number, plus its slot on that day. */
export function rawSeed(date: string, slot: number): number {
  return Math.floor(Date.parse(`${date}T00:00:00Z`) / 86_400_000) + slot;
}

export function pickRawFile(footage: FootageFile[], seed: number, avoid?: string): FootageFile {
  if (!footage.length) throw new Error("no footage to play");
  const sorted = [...footage].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const at = Math.abs(Math.trunc(seed)) % sorted.length;
  const pick = sorted[at];
  return pick.sha256 === avoid && sorted.length > 1 ? sorted[(at + 1) % sorted.length] : pick;
}

export function rawLength(file: Pick<FootageFile, "durationSec">, targetSec: number, endCard: boolean): number {
  return Math.round(Math.min(file.durationSec, targetSec - (endCard ? END_CARD_SEC : 0)) * 1000) / 1000;
}
