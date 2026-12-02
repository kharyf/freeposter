// Fonts for text overlays. libass (ffmpeg's `ass` filter) reads fonts from ONE directory, so everything lives in
// data/fonts: the fonts FreePoster ships (copied in from the app's assets) and the ones the user adds.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { codeDir, dataDir } from "../../config.ts";
import { fancyFontFile } from "../fancy/palette.ts";

export interface FontInfo { family: string; file: string; builtIn: boolean }

export const MAX_FONT_BYTES = 10 * 1024 * 1024;

/** The overlay fonts shipped with the app; unpacked beside app.asar in the installed app, like the Fancy fonts. */
const shippedOverlayDir = () => join(codeDir.replace(/app\.asar$/, "app.asar.unpacked"), "assets", "fonts", "overlay");

/** Every shipped font file: the overlay ones in assets/fonts/overlay plus the two Playfair files the Fancy style uses. */
function shippedFiles(): string[] {
  const own = existsSync(shippedOverlayDir())
    ? readdirSync(shippedOverlayDir()).filter((f) => f.toLowerCase().endsWith(".ttf")).map((f) => join(shippedOverlayDir(), f))
    : [];
  return [...own, fancyFontFile("italic"), fancyFontFile("boldItalic")];
}

const shippedNames = () => new Set(shippedFiles().map((p) => basename(p)));

let synced = false;

/** The one directory libass reads. The first call in a process also makes sure the shipped fonts are in it, since
 *  renders happen outside the server too (tests, the CLI). */
export function fontsDir(): string {
  const dir = join(dataDir, "fonts");
  mkdirSync(dir, { recursive: true });
  if (!synced) syncShippedFonts(); // sets the flag only once it worked, so a throwing sync is retried
  return dir;
}

/** Copies the shipped fonts into fontsDir() when missing or a different size (so an updated font replaces the old one). */
export function syncShippedFonts(): void {
  const dir = join(dataDir, "fonts");
  mkdirSync(dir, { recursive: true });
  // A wrong unpacked path in a packaged build would otherwise lose the fonts silently (libass falls back to a default one).
  if (!existsSync(shippedOverlayDir())) console.warn(`overlay fonts folder is missing: ${shippedOverlayDir()}`);
  for (const src of shippedFiles()) {
    if (!existsSync(src)) {
      if (existsSync(shippedOverlayDir()) || src.includes("PlayfairDisplay")) console.warn(`shipped font is missing: ${src}`);
      continue;
    }
    const dest = join(dir, basename(src));
    if (!existsSync(dest) || statSync(dest).size !== statSync(src).size) copyFileSync(src, dest);
  }
  synced = true;
}

/** The family name inside a TrueType/OpenType file (name table: nameID 16 if present, else 1), or null if it isn't one.
 *  `legacy` reads only nameID 1, the name libass matches on (it ignores 16, so "Montserrat ExtraBold", not "Montserrat"). */
export function ttfFamily(bytes: Buffer, legacy = false): string | null {
  try {
    if (bytes.length < 12) return null;
    const tag = bytes.readUInt32BE(0);
    if (tag !== 0x00010000 && tag !== 0x4f54544f) return null; // 00 01 00 00, or "OTTO"
    const tables = bytes.readUInt16BE(4);
    let nameOff = -1;
    for (let i = 0; i < tables; i++) {
      const rec = 12 + i * 16;
      if (rec + 16 > bytes.length) return null;
      if (bytes.toString("latin1", rec, rec + 4) === "name") nameOff = bytes.readUInt32BE(rec + 8);
    }
    if (nameOff < 0 || nameOff + 6 > bytes.length) return null;
    const count = bytes.readUInt16BE(nameOff + 2);
    const strings = nameOff + bytes.readUInt16BE(nameOff + 4);
    const found: Record<number, string> = {};
    for (let i = 0; i < count; i++) {
      const r = nameOff + 6 + i * 12;
      if (r + 12 > bytes.length) break;
      const platform = bytes.readUInt16BE(r);
      const id = bytes.readUInt16BE(r + 6);
      if (id !== 1 && id !== 16) continue;
      if (platform !== 3 && platform !== 1) continue;
      const len = bytes.readUInt16BE(r + 8);
      const start = strings + bytes.readUInt16BE(r + 10);
      if (start + len > bytes.length) continue;
      const raw = bytes.subarray(start, start + len);
      let text: string;
      if (platform === 3) {
        text = Buffer.from(raw.subarray(0, len & ~1)).swap16().toString("utf16le");
      } else {
        text = raw.toString("latin1");
      }
      const key = id * 10 + (platform === 3 ? 0 : 1); // a platform 3 name beats a platform 1 one of the same id
      if (text && !(key in found)) found[key] = text;
    }
    return (legacy ? null : found[160] ?? found[161]) ?? found[10] ?? found[11] ?? null;
  } catch {
    return null;
  }
}

const legacyNames = new Map<string, { stamp: string; family: string | null; legacy: string | null }>();

/**
 * The name to put in an ASS style for a family as listFonts shows it. Fonts with a weight in their legacy family
 * name (Montserrat's ExtraBold file is "Montserrat ExtraBold" there, "Montserrat" only as its typographic family)
 * are matched by libass under the legacy name, so asking for "Montserrat" would silently fall back to Arial.
 * A name libass already knows, or that no file in fontsDir() has, comes back unchanged.
 */
export function assFamily(font: string): string {
  const dir = fontsDir();
  const want = font.toLowerCase();
  let alias: string | null = null;
  for (const file of readdirSync(dir)) {
    if (!/\.(ttf|otf)$/i.test(file)) continue;
    const path = join(dir, file);
    const st = statSync(path);
    const stamp = `${st.size}:${st.mtimeMs}`;
    let names = legacyNames.get(path);
    // Cached per file, since this runs on every render and font files can be megabytes.
    if (names?.stamp !== stamp) {
      const bytes = readFileSync(path);
      names = { stamp, family: ttfFamily(bytes), legacy: ttfFamily(bytes, true) };
      legacyNames.set(path, names);
    }
    // A file libass finds under this very name wins: then a user's Montserrat Regular isn't swapped for ExtraBold.
    if (names.legacy?.toLowerCase() === want) return font;
    if (!alias && names.family?.toLowerCase() === want && names.legacy) alias = names.legacy;
  }
  return alias ?? font;
}

/** Shipped fonts first, then the user's, each sorted by family. */
export function listFonts(): FontInfo[] {
  const dir = fontsDir();
  const built = shippedNames();
  const all: FontInfo[] = [];
  for (const file of readdirSync(dir)) {
    if (!/\.(ttf|otf)$/i.test(file)) continue;
    const family = ttfFamily(readFileSync(join(dir, file)));
    if (family) all.push({ family, file, builtIn: built.has(file) });
  }
  return all.sort((a, b) => Number(b.builtIn) - Number(a.builtIn) || a.family.localeCompare(b.family) || a.file.localeCompare(b.file));
}

/** Saves a font the user uploaded. Returns why not, as a string, when it can't be used. */
export function addFont(name: string, bytes: Buffer): FontInfo | string {
  if (!/\.(ttf|otf)$/i.test(name)) return "the font must be a .ttf or .otf file";
  if (bytes.length > MAX_FONT_BYTES) return "the font is bigger than 10 MB";
  const family = ttfFamily(bytes);
  if (!family) return "that file has no readable font family name";
  const cleaned = basename(name).replace(/[^A-Za-z0-9._-]+/g, "_");
  const ext = /\.(ttf|otf)$/i.exec(cleaned)![0];
  const clean = cleaned.slice(0, -ext.length).slice(0, 80) + ext; // keeps the file name within what the disk allows
  const file = `user-${createHash("sha256").update(bytes).digest("hex").slice(0, 8)}-${clean}`;
  const dir = fontsDir();
  try {
    if (!existsSync(join(dir, file))) writeFileSync(join(dir, file), bytes);
  } catch (e) {
    return `could not save the font: ${e instanceof Error ? e.message : String(e)}`;
  }
  return { family, file, builtIn: false };
}

/** Removes a user font. Shipped fonts stay. Layers that name a removed font fall back to libass's default font. */
export function deleteFont(file: string): boolean {
  if (file !== basename(file) || !file.startsWith("user-") || shippedNames().has(file)) return false;
  const path = join(fontsDir(), file);
  if (!existsSync(path)) return false;
  unlinkSync(path);
  return true;
}
