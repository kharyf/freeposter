// Photo posts: an ordered set of image resources posted as a carousel (TikTok, Instagram), a multi-photo post
// (Facebook) or a multi-image post (X). Each platform gets its own JPEG of every image (its "profile").
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { config, dataDir } from "./config.ts";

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
