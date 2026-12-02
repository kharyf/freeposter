// The overlay library: transparent PNG and WebP images the user keeps to lay over their videos. There is ONE
// library for the whole app (any account set can use any image), so nothing here knows about account sets.
// Each image is stored once, under the hash of its bytes, so adding the same picture twice is one entry. A
// deleted image is only hidden: videos already edited with it can still be re-rendered from the kept file.
import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { dataDir } from "../../config.ts";
import type { Store } from "../../db.ts";
import { probe } from "../../media.ts";
import { imageKind } from "../styles.ts";

export interface OverlayAsset { sha256: string; name: string; type: "png" | "webp"; width: number; height: number; hasAlpha: boolean; createdAt: number }
type Entry = OverlayAsset & { deleted?: boolean };

export const MAX_ASSET_BYTES = 25 * 1024 * 1024;
/** Larger than this on a side is wasted: the video is 1080 wide, and big images slow every render. */
const MAX_SIDE = 4096;
const PREF = "overlays.library";
const TYPES = ["png", "webp"] as const;

const dir = () => join(dataDir, "overlays");
const fileFor = (sha: string, type: string) => join(dir(), `${sha}.${type}`);
const entries = (store: Store) => store.pref<Entry[]>(PREF) ?? [];

/** True when the PNG can have see-through pixels: a colour type with an alpha channel, or a tRNS chunk before the pixels. */
export function pngHasAlpha(bytes: Buffer): boolean {
  if (bytes.length < 26) return false;
  const colourType = bytes[25];
  if (colourType === 4 || colourType === 6) return true;
  // Palette and grey images carry transparency in a tRNS chunk, which must come before the first IDAT.
  let at = 8;
  while (at + 8 <= bytes.length) {
    const type = bytes.toString("ascii", at + 4, at + 8);
    if (type === "tRNS") return true;
    if (type === "IDAT") return false;
    at += 12 + bytes.readUInt32BE(at);
  }
  return false;
}

/** True when the WebP can have see-through pixels: the VP8X alpha flag, or a lossless (VP8L) image that says it uses alpha. */
export function webpHasAlpha(bytes: Buffer): boolean {
  if (bytes.length < 25) return false;
  const chunk = bytes.toString("ascii", 12, 16);
  if (chunk === "VP8X") return (bytes[20] & 0x10) !== 0;
  // VP8L: a signature byte, then 14 bits width, 14 bits height and the alpha_is_used bit.
  if (chunk === "VP8L") return bytes.length >= 25 && ((bytes.readUInt32LE(21) >>> 28) & 1) === 1;
  return false;
}

/** True for an animated PNG (an acTL chunk before the pixels) or animated WebP (the VP8X animation flag). ffprobe
 *  accepts both, but ffmpeg can't loop them as a still, so a layer using one would fail every render. */
export function isAnimatedImage(bytes: Buffer): boolean {
  if (imageKind(bytes) === "webp") return bytes.length >= 21 && bytes.toString("ascii", 12, 16) === "VP8X" && (bytes[20] & 0x02) !== 0;
  let at = 8;
  while (at + 8 <= bytes.length) {
    const type = bytes.toString("ascii", at + 4, at + 8);
    if (type === "acTL") return true;
    if (type === "IDAT") return false;
    at += 12 + bytes.readUInt32BE(at);
  }
  return false;
}

/** Keeps an image in the library. Returns the entry, or (as text) why it can't be used. */
export async function addAsset(store: Store, name: string, bytes: Buffer): Promise<OverlayAsset | string> {
  if (!bytes.length) return "the image is empty";
  if (bytes.length > MAX_ASSET_BYTES) return "the image is larger than 25 MB";
  const kind = imageKind(bytes);
  if (kind !== "png" && kind !== "webp") return "the image must be a PNG or WebP";
  const type: "png" | "webp" = kind;
  if (isAnimatedImage(bytes)) return "animated images aren't supported; use a still PNG or WebP";
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  // A name is a label in a list; cap it so a pasted blob can't fill the library with one huge entry.
  const label = name.trim().slice(0, 200).trim() || "overlay";

  const list = entries(store);
  const existing = list.find(e => e.sha256 === sha256);
  if (existing && existsSync(fileFor(sha256, existing.type))) {
    // Same picture again: bring it back (if it was deleted) under the new name rather than duplicating it.
    existing.name = label;
    delete existing.deleted;
    store.setPref(PREF, list);
    return stripped(existing);
  }

  mkdirSync(dir(), { recursive: true });
  const final = fileFor(sha256, type);
  // ffprobe needs a file; the .part name keeps a half-written or rejected image from ever being a library file.
  const part = `${final}.${randomBytes(4).toString("hex")}.part`;
  writeFileSync(part, bytes);
  let width: number, height: number;
  try {
    ({ width, height } = await probe(part));
  } catch {
    try { unlinkSync(part); } catch {}
    return `that file isn't a readable ${type === "png" ? "PNG" : "WebP"} image`;
  }
  if (width > MAX_SIDE || height > MAX_SIDE) {
    try { unlinkSync(part); } catch {}
    return `the image is ${width}x${height}; the most is ${MAX_SIDE} pixels on a side`;
  }
  renameSync(part, final);

  const entry: Entry = { sha256, name: label, type, width, height, hasAlpha: type === "png" ? pngHasAlpha(bytes) : webpHasAlpha(bytes), createdAt: Date.now() };
  // Read the list again: another upload may have finished while we waited on ffprobe, and this is synchronous so nothing can slip in.
  store.setPref(PREF, [...entries(store).filter(e => e.sha256 !== sha256), entry]);
  return stripped(entry);
}

const stripped = ({ deleted: _deleted, ...asset }: Entry): OverlayAsset => asset;

/** The images the user can pick from, newest first. */
export function listAssets(store: Store): OverlayAsset[] {
  return entries(store).filter(e => !e.deleted).sort((a, b) => b.createdAt - a.createdAt).map(stripped);
}

/** Where an image's file is, deleted images included (an old edit may still use one); null when there is no file. */
export function assetPath(sha256: string): string | null {
  if (!/^[0-9a-f]{64}$/.test(sha256)) return null;
  for (const type of TYPES) if (existsSync(fileFor(sha256, type))) return fileFor(sha256, type);
  return null;
}

/** Hides an image from the library but keeps its file. False when there was no such live image. */
export function deleteAsset(store: Store, sha256: string): boolean {
  const list = entries(store);
  const entry = list.find(e => e.sha256 === sha256 && !e.deleted);
  if (!entry) return false;
  entry.deleted = true;
  store.setPref(PREF, list);
  return true;
}
