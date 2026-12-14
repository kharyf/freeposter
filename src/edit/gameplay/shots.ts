// The shot plan: which stretch of footage plays under each spoken line. Plain code, no AI: the script already named a
// moment for every line. A line plays its own moment first; a line longer than MAX_SHOT is cut into even pieces of at
// most MAX_SHOT, each from a different moment (sharing a tag with the line's own when one is left, most intense first),
// so there's a visible cut at least every 3 s. A moment too short for its piece runs on into the usable footage after
// it. No moment is used twice until every usable one has been. Cuts move to a word's start nearby.
import type { GameplayLine } from "../../campaigns/gameplay-script.ts";
import type { FootageIndex, Moment } from "./footage-index.ts";

export interface TimedLine { line: GameplayLine; start: number; end: number }
export interface Shot { file: string; srcStart: number; srcEnd: number; outStart: number; outEnd: number; focusX: number; wide: boolean }

export const MAX_SHOT = 3;
/** How far a cut may move to land on a word's start. */
export const SNAP = 0.25;
/** The shortest piece of footage worth cutting to. */
const MIN_PIECE = 0.3;

const r3 = (t: number) => Math.round(t * 1000) / 1000;

export function planShots(lines: TimedLine[], indexes: FootageIndex[], wordStarts: number[]): Shot[] {
  const all = indexes.flatMap((i) => i.moments);
  const usable = all.filter((m) => m.usable);
  if (!usable.length) throw new Error("no usable gameplay in the footage");
  const byId = new Map(all.map((m) => [m.id, m]));
  const fileLength = new Map(indexes.map((i) => [i.sha256, i.durationSec]));
  /** Each file's moments in time order, to run on from one into the next. */
  const inFile = new Map<string, Moment[]>();
  for (const i of indexes) inFile.set(i.sha256, [...i.moments].sort((a, b) => a.start - b.start));
  const used = new Set<string>();

  const markUsed = (file: string, from: number, to: number) => {
    for (const m of inFile.get(file) ?? []) if (m.start < to && m.end > from) used.add(m.id);
    if (usable.every((m) => used.has(m.id))) used.clear(); // all shown: they may come round again
  };
  /** Seconds of usable footage from `at` in the moment's file: the moment, then the usable moments right after it. */
  const available = (m: Moment, at: number) => {
    let end = m.end;
    for (const next of inFile.get(m.file) ?? []) {
      if (next.start < end - 1e-6) continue;
      if (Math.abs(next.start - end) > 1e-6 || !next.usable) break;
      end = next.end;
    }
    return Math.min(end, fileLength.get(m.file) ?? end) - at;
  };
  /** The next moment to cut to: unused, sharing a tag with `like` when one is left, most intense first. */
  const pick = (like: Moment | undefined): Moment => {
    const fresh = usable.filter((m) => !used.has(m.id));
    const tagged = like ? fresh.filter((m) => m.tags.some((t) => like.tags.includes(t))) : [];
    const pool = tagged.length ? tagged : fresh;
    return [...pool].sort((a, b) => b.intensity - a.intensity)[0];
  };

  const shots: Shot[] = [];
  let at = 0;
  for (const tl of lines) {
    const own = byId.get(tl.line.moment);
    let remaining = tl.end - at;
    let source: Moment | undefined = own && own.usable && !used.has(own.id) ? own : pick(own);
    while (remaining > 1e-6) {
      const pieces = Math.ceil(remaining / MAX_SHOT - 1e-9);
      const want = remaining / pieces;
      let take = Math.min(want, available(source, source.start));
      // The last bit of the line is too short to cut to: the shot before it stretches instead.
      if (remaining - take < MIN_PIECE && remaining - take > 1e-6 && available(source, source.start) >= remaining) take = remaining;
      if (take < MIN_PIECE && remaining > take) take = Math.min(remaining, available(source, source.start));
      if (!(take > 1e-6)) throw new Error(`moment ${source.id} has no footage to show`);
      shots.push({ file: source.file, srcStart: source.start, srcEnd: r3(source.start + take), outStart: r3(at), outEnd: r3(at + take), focusX: source.focusX, wide: source.wide });
      markUsed(source.file, source.start, source.start + take);
      at += take;
      remaining -= take;
      if (remaining > 1e-6) source = pick(own ?? source);
    }
  }
  if (shots.length) shots[shots.length - 1].outEnd = r3(lines[lines.length - 1].end);

  // Move each cut to a word's start within SNAP. Only the shots' lengths change, never where a shot starts in its
  // footage (that's a scene cut or a moment's start), and neither shot may run past the end of the moment it's in.
  const momentEnd = (file: string, at: number) =>
    (inFile.get(file) ?? []).find((m) => m.start <= at + 1e-6 && at < m.end - 1e-6)?.end ?? at;
  for (let i = 0; i < shots.length - 1; i++) {
    const a = shots[i], b = shots[i + 1];
    const cut = a.outEnd;
    const word = wordStarts.filter((w) => Math.abs(w - cut) <= SNAP && Math.abs(w - cut) > 1e-6).sort((x, y) => Math.abs(x - cut) - Math.abs(y - cut))[0];
    if (word === undefined) continue;
    const d = word - cut;
    if (word - a.outStart < MIN_PIECE || b.outEnd - word < MIN_PIECE) continue;
    if (d > 0 && a.srcEnd + d > momentEnd(a.file, a.srcEnd - 1e-3) + 1e-6) continue;
    if (d < 0 && b.srcEnd - d > momentEnd(b.file, b.srcEnd - 1e-3) + 1e-6) continue;
    a.outEnd = r3(word); a.srcEnd = r3(a.srcEnd + d);
    b.outStart = r3(word); b.srcEnd = r3(b.srcEnd - d);
  }
  return shots;
}
