// A plugin describes itself in freeposter-plugin.json, in its own folder (docs/plugins.md). FreePoster never loads its code:
// it runs the entry as a separate program (run.ts).
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { PLATFORMS, type Platform } from "../types.ts";

export const MANIFEST_FILE = "freeposter-plugin.json";
const MANIFEST_VERSION = 1;

/** What a plugin can do on one platform. A video is always possible. */
export interface PostingPlatform {
  photos: boolean;
  /** it can add a sound from the account's own favorites, by its title */
  sound: boolean;
  /** the platform keeps only this many hashtags when posted this way; null = no limit */
  maxHashtags: number | null;
}

export interface Manifest {
  id: string;
  name: string;
  version: string;
  description: string;
  /** the program Node runs, inside the plugin's folder */
  entry: string;
  posting: { platforms: Partial<Record<Platform, PostingPlatform>> };
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Reads and checks a folder's manifest; throws saying what is wrong. */
export function readManifest(dir: string): Manifest {
  const file = join(dir, MANIFEST_FILE);
  if (!existsSync(file)) throw new Error(`There's no ${MANIFEST_FILE} in ${dir}`);
  let m: unknown;
  try { m = JSON.parse(readFileSync(file, "utf8")); } catch { throw new Error(`${file} isn't valid JSON`); }
  if (!isObj(m)) throw new Error(`${file} isn't valid JSON`);
  const bad = (what: string) => new Error(`${file}: ${what}`);
  if (m.manifest !== MANIFEST_VERSION) throw bad(`it was made for a different FreePoster ("manifest" must be ${MANIFEST_VERSION})`);
  const text = (key: string, max: number, required = true) => {
    const v = m[key] ?? "";
    if (typeof v !== "string" || v.length > max || (required && !v.trim())) throw bad(`"${key}" must be text of at most ${max} characters`);
    return v.trim();
  };
  const id = text("id", 40);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) throw bad(`"id" must be small letters, digits and dashes`);
  const entry = text("entry", 200);
  const inside = relative(resolve(dir), resolve(dir, entry));
  if (isAbsolute(entry) || isAbsolute(inside) || inside.startsWith("..") || !/\.(ts|js|mjs)$/.test(entry)) {
    throw bad(`"entry" must be a .ts, .js or .mjs file inside the plugin's folder`);
  }
  if (!existsSync(resolve(dir, entry))) throw bad(`its entry ${entry} isn't there`);
  const listed = isObj(m.posting) && isObj(m.posting.platforms) ? m.posting.platforms : {};
  const platforms: Manifest["posting"]["platforms"] = {};
  // A platform this FreePoster doesn't have is left out, so a newer plugin still works.
  for (const p of PLATFORMS) {
    const v = listed[p];
    if (v === undefined) continue;
    const max = isObj(v) ? v.maxHashtags ?? null : undefined;
    if (!isObj(v) || (max !== null && !(Number.isInteger(max) && (max as number) >= 0))) throw bad(`"posting" for ${p} is wrong (maxHashtags must be a whole number)`);
    platforms[p] = { photos: v.photos === true, sound: v.sound === true, maxHashtags: max as number | null };
  }
  if (!Object.keys(platforms).length) throw bad(`"posting" must list a platform it posts to (${PLATFORMS.join(", ")})`);
  return { id, name: text("name", 60), version: text("version", 30), description: text("description", 300, false), entry, posting: { platforms } };
}
