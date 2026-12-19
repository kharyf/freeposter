// Photo posts: an ordered set of image resources posted as a carousel (TikTok, Instagram), a multi-photo post
// (Facebook) or a multi-image post (X). Each platform gets its own JPEG of every image (its "profile").
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { config, dataDir } from "./config.ts";
import type { ResourceStore } from "./resources/store.ts";
import type { Platform } from "./types.ts";

const run = promisify(execFile);
const MB = 1024 * 1024;

/** One image of a photo post: the resource it came from, and the exact file and hash it was when the post was made. */
export interface PhotoRef { resourceId: number; path: string; sha256: string }
export interface PhotoSet { items: PhotoRef[]; coverIndex: number }

export type PhotoProfile = "tiktok" | "instagram" | "facebook" | "x";

/**
 * Per platform: how many images one post takes, and the most bytes one prepared image may have.
 * Facebook documents no cap for multi-photo posts; 10 is a deliberate, conservative choice.
 */
export const PHOTO_LIMITS: Record<PhotoProfile, { maxImages: number; maxBytes: number }> = {
  tiktok: { maxImages: 35, maxBytes: 20 * MB },
  instagram: { maxImages: 10, maxBytes: 8 * MB },
  facebook: { maxImages: 10, maxBytes: 4 * MB },
  x: { maxImages: 4, maxBytes: 5 * MB },
};

/** What a prepared image looks like: fitted inside a box (never upscaled), or Instagram's fixed 4:5 canvas. */
const SHAPES: Record<PhotoProfile, { w: number; h: number; canvas: boolean }> = {
  tiktok: { w: 1080, h: 1920, canvas: false },
  instagram: { w: 1080, h: 1350, canvas: true },
  facebook: { w: 2048, h: 2048, canvas: false },
  x: { w: 2048, h: 2048, canvas: false },
};

/** Stands for the set as posted: the same images in the same order with the same cover hash the same. */
export function photoSetSha(set: PhotoSet): string {
  return createHash("sha256").update(`${set.coverIndex}:${set.items.map((i) => i.sha256).join(",")}`).digest("hex");
}

function filter(profile: PhotoProfile): string {
  const { w, h, canvas } = SHAPES[profile];
  if (!canvas) {
    return `scale=w='min(${w},iw)':h='min(${h},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,format=yuvj420p`;
  }
  // Instagram crops every carousel item to the first one's shape and refuses anything outside 4:5–1.91:1, so each
  // image is fitted whole onto a 4:5 canvas over a blurred, enlarged copy of itself.
  return `split=2[bg][fg];[bg]scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},boxblur=40[b];` +
    `[fg]scale=${w}:${h}:force_original_aspect_ratio=decrease:force_divisible_by=2[f];[b][f]overlay=(W-w)/2:(H-h)/2,format=yuvj420p`;
}

const QUALITIES = [2, 5, 8, 12, 18, 25];

/** The image as a JPEG for this platform, cached by the source's hash: `<dir>/<sha256>-<profile>.jpg`. */
export async function preparePhoto(ref: PhotoRef, profile: PhotoProfile, dir = join(dataDir, "renders", "photos")): Promise<{ path: string; size: number }> {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${ref.sha256}-${profile}.jpg`);
  if (existsSync(path)) return { path, size: statSync(path).size };
  const part = `${path}.part.jpg`;
  const limit = PHOTO_LIMITS[profile].maxBytes;
  try {
    for (const q of QUALITIES) {
      await run(config.ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-i", ref.path, "-filter_complex", filter(profile),
        "-frames:v", "1", "-map_metadata", "-1", "-q:v", String(q), part]);
      const size = statSync(part).size;
      if (size <= limit) {
        renameSync(part, path);
        return { path, size };
      }
    }
    throw new Error(`this image can't be made small enough for ${profile} (${Math.round(limit / MB)} MB)`);
  } finally {
    if (existsSync(part)) try { unlinkSync(part); } catch {}
  }
}

/** The most images any platform takes in one post (TikTok's 35). */
export const MAX_PHOTOS = Math.max(...Object.values(PHOTO_LIMITS).map((l) => l.maxImages));

/** Platforms that download a photo post's images from a public URL (R2) rather than taking the bytes. */
export const PULLS_BY_URL: ReadonlySet<Platform> = new Set<Platform>(["tiktok", "instagram", "facebook"]);

/** Plain platform names for photo-post messages (the publishers' labels say "Reels" and "Shorts"). */
export const PHOTO_PLATFORM_NAMES: Record<Platform, string> = { tiktok: "TikTok", instagram: "Instagram", facebook: "Facebook", x: "X", youtube: "YouTube" };

export const isPhotoProfile = (p: Platform): p is PhotoProfile => p in PHOTO_LIMITS;

/** A photo set from images already chosen (internal or external copies), with photoSetFrom's limits. */
export function photoSetFromItems(items: PhotoRef[], coverIndex: number): PhotoSet | string {
  if (!items.length) return "pick at least one image";
  if (items.length > MAX_PHOTOS) return `a photo post takes at most ${MAX_PHOTOS} images`;
  // A resource is used once; an external copy (resourceId 0) once by its contents.
  if (new Set(items.map((i) => (i.resourceId ? `r${i.resourceId}` : i.sha256))).size !== items.length) return "each image can be used once per post";
  if (!Number.isInteger(coverIndex) || coverIndex < 0 || coverIndex >= items.length) return "the cover must be one of the post's images";
  return { items, coverIndex };
}

/** The images a photo post uses, from one account set's image resources, in the order given. A string is why not. */
export function photoSetFrom(rs: ResourceStore, setId: number, resourceIds: number[], coverIndex: number): PhotoSet | string {
  if (!resourceIds.length) return "pick at least one image";
  if (resourceIds.length > MAX_PHOTOS) return `a photo post takes at most ${MAX_PHOTOS} images`;
  if (new Set(resourceIds).size !== resourceIds.length) return "each image can be used once per post";
  if (!Number.isInteger(coverIndex) || coverIndex < 0 || coverIndex >= resourceIds.length) return "the cover must be one of the post's images";
  const items: PhotoRef[] = [];
  for (const id of resourceIds) {
    const r = rs.get(id);
    if (!r || r.deletedAt !== null) return "no such resource";
    if (r.setId !== setId) return "that image isn't in this account set";
    if (r.kind !== "image") return `@${r.tag} is ${r.kind}, not an image`;
    items.push({ resourceId: r.id, path: r.path, sha256: r.sha256 });
  }
  return { items, coverIndex };
}
