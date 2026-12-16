// What a campaign row (or its campaign's Autorun instructions) tells Pure Gameplay: where the gameplay footage is
// ("footage: <path>" lines, a file, a folder searched with its subfolders, or a path with * in it), which voice speaks ("voice: <preset>"),
// whether it's a raw cut ("cut: raw"), the card it ends on ("end card: <image> | <name> | <line>…"), and lines to speak word for
// word (anything in quotes). The footage is read here: each file probed and fixed by its sha256.
import { existsSync, globSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { dataDir } from "../../config.ts";
import { probe } from "../../media.ts";
import { hashFile } from "../../review/media.ts";

export interface EndCardSpec { image: string; title: string; lines: string[] }
/** endCard: the card, or why its line is malformed. cut: the raw value, lower-cased. */
export interface Directives { footage: string[]; voice: string | null; cut: string | null; endCard: EndCardSpec | string | null; quoted: string[]; rest: string }
export interface FootageFile { path: string; sha256: string; durationSec: number; width: number; height: number; hasAudio: boolean }

const FOOTAGE_LINE = /^\s*footage:\s*(.+?)\s*$/i;
const VOICE_LINE = /^\s*voice:\s*(\S+)\s*$/i;
const CUT_LINE = /^\s*cut:\s*(\S+)\s*$/i;
const END_CARD_LINE = /^\s*end card:\s*(.+?)\s*$/i;
/** The most lines of text an end card shows under its name. */
export const MAX_END_LINES = 3;
const QUOTED = /"([^"\n]+)"|“([^”\n]+)”/g;
const VIDEO_EXTS = new Set([".mp4", ".mov", ".mkv", ".webm", ".m4v"]);

const unquote = (s: string) => s.replace(/^["“'](.*)["”']$/, "$1").trim();

function parseEndCard(value: string): EndCardSpec | string {
  const [image, title, ...lines] = value.split("|").map((f) => unquote(f.trim())).filter(Boolean);
  if (!image || !title) return "end card needs an image and a name: end card: <image> | <name> | <line>…";
  if (lines.length > MAX_END_LINES) return `end card has ${lines.length} lines of text; at most ${MAX_END_LINES}`;
  return { image, title, lines };
}

export function parseDirectives(text: string): Directives {
  const footage: string[] = [];
  let voice: string | null = null;
  let cut: string | null = null;
  let endCard: EndCardSpec | string | null = null;
  const kept: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const f = FOOTAGE_LINE.exec(line);
    const v = VOICE_LINE.exec(line);
    const c = CUT_LINE.exec(line);
    const e = END_CARD_LINE.exec(line);
    if (f) footage.push(unquote(f[1]));
    else if (v) voice = v[1];
    else if (c) cut = c[1].toLowerCase();
    else if (e) endCard = parseEndCard(e[1]);
    else kept.push(line);
  }
  const rest = kept.join("\n").trim();
  const quoted = [...rest.matchAll(QUOTED)].map((m) => (m[1] ?? m[2]).trim()).filter(Boolean);
  return { footage, voice, cut, endCard, quoted, rest };
}

/** The row's end card, or the campaign's Autorun instructions' when the row names none. */
export function endCardFor(rowText: string, autorunInstructions: string): EndCardSpec | string | null {
  return parseDirectives(rowText).endCard ?? parseDirectives(autorunInstructions).endCard;
}

/** The row's footage pointers, or the campaign's Autorun instructions' when the row names none. */
export function pointersFor(rowText: string, autorunInstructions: string): string[] {
  const row = parseDirectives(rowText).footage;
  return row.length ? row : parseDirectives(autorunInstructions).footage;
}

// ---- the files ----

const hashCachePath = () => join(dataDir, "footage", "hashes.json");
type HashCache = Record<string, string>;

function readHashCache(): HashCache {
  try { return JSON.parse(readFileSync(hashCachePath(), "utf8")); } catch { return {}; }
}

/** A file's sha256, read once while its size and modified time stay the same. */
async function cachedHash(path: string, hash: (p: string) => Promise<string>): Promise<string> {
  const st = statSync(path);
  const key = `${path}|${st.size}|${st.mtimeMs}`;
  const cache = readHashCache();
  if (cache[key]) return cache[key];
  const sha = await hash(path);
  const fresh = readHashCache(); // another task may have written meanwhile
  fresh[key] = sha;
  mkdirSync(join(dataDir, "footage"), { recursive: true });
  writeFileSync(hashCachePath(), JSON.stringify(fresh));
  return sha;
}

/** The video files in a folder and every folder below it. */
function videosUnder(dir: string): string[] {
  const found: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, e.name);
    if (e.isDirectory()) found.push(...videosUnder(path));
    else if (e.isFile() && VIDEO_EXTS.has(extname(e.name).toLowerCase())) found.push(path);
  }
  return found;
}

/** The footage files the pointers name, probed and hashed; or why there's nothing to use. */
export async function resolveFootage(pointers: string[], o: { hash?: (path: string) => Promise<string> } = {}): Promise<FootageFile[] | string> {
  if (!pointers.length) return 'no footage: add a line "footage: <path>" to the row or the campaign\'s Autorun instructions';
  const hash = o.hash ?? hashFile;
  const paths: string[] = [];
  for (const p of pointers) {
    if (p.includes("*")) {
      const videos = globSync(p.replace(/\\/g, "/")).filter((v) => VIDEO_EXTS.has(extname(v).toLowerCase()) && statSync(v).isFile()).sort();
      if (!videos.length) return `${p} matches no video files`;
      paths.push(...videos);
      continue;
    }
    if (!existsSync(p)) return `footage ${p} doesn't exist`;
    if (statSync(p).isDirectory()) {
      const videos = videosUnder(p).sort();
      if (!videos.length) return `${p} holds no video files`;
      paths.push(...videos);
    } else paths.push(p);
  }
  const files: FootageFile[] = [];
  for (const path of [...new Set(paths)]) {
    let info;
    try { info = await probe(path); } catch { return `${path} isn't a video ffmpeg can read`; }
    if (!info.width || !info.height || !(info.durationSec > 0)) return `${path} isn't a video ffmpeg can read`;
    files.push({ path, sha256: await cachedHash(path, hash), durationSec: info.durationSec, width: info.width, height: info.height, hasAudio: info.hasAudio });
  }
  return files;
}
