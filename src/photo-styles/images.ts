// Photo Styles image steps: every slide image is an upright 1080x1920 PNG (cover-scaled, centre-cropped), zooms are
// centred crops of an earlier slide's pre-overlay image, and a slide is that image with its overlay layers drawn on it.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, openSync, readSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { config } from "../config.ts";
import type { Fetcher } from "../edit/overlays/emoji.ts";
import type { Layer } from "../edit/overlays/layers.ts";
import { renderPreviewFrame } from "../edit/overlays/render.ts";
import { DEFAULT_EDIT } from "../edit/settings.ts";

const run = promisify(execFile);
export const SLIDE_W = 1080, SLIDE_H = 1920;

/** 1–8 from a JPEG's EXIF Orientation tag, else 1. */
export function exifOrientation(path: string): number {
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const head = Buffer.alloc(256 * 1024);
    const len = readSync(fd, head, 0, head.length, 0);
    const b = head.subarray(0, len);
    if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return 1;
    let p = 2;
    while (p + 4 <= b.length && b[p] === 0xff) {
      const marker = b[p + 1];
      if (marker === 0xff) { p++; continue; } // fill byte
      if (marker === 0xda || marker === 0xd9) return 1; // image data / end: no EXIF before it
      const size = b.readUInt16BE(p + 2);
      if (marker === 0xe1 && b.toString("latin1", p + 4, p + 10) === "Exif\0\0") {
        const t = p + 10, end = Math.min(p + 2 + size, b.length);
        const le = b.toString("latin1", t, t + 2) === "II";
        const u16 = (o: number) => (le ? b.readUInt16LE(o) : b.readUInt16BE(o));
        const u32 = (o: number) => (le ? b.readUInt32LE(o) : b.readUInt32BE(o));
        if (t + 8 > end) return 1;
        const ifd = t + u32(t + 4);
        if (ifd + 2 > end) return 1;
        const n = u16(ifd);
        for (let i = 0; i < n; i++) {
          const e = ifd + 2 + i * 12;
          if (e + 12 > end) return 1;
          if (u16(e) === 0x0112) { const v = u16(e + 8); return v >= 1 && v <= 8 ? v : 1; }
        }
        return 1;
      }
      p += 2 + size;
    }
    return 1;
  } catch { return 1; } finally { if (fd !== null) try { closeSync(fd); } catch { /* closed */ } }
}

const UPRIGHT: Record<number, string> = { 2: "hflip", 3: "hflip,vflip", 4: "vflip", 5: "transpose=0", 6: "transpose=1", 7: "transpose=3", 8: "transpose=2" };

async function ffmpeg(args: string[]): Promise<void> {
  try { await run(config.ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", ...args], { maxBuffer: 16 * 1024 * 1024 }); }
  catch (e) { throw new Error(`ffmpeg failed: ${String((e as { stderr?: string }).stderr || (e as Error).message).trim().slice(-400)}`); }
}

/** Upright, cover-scaled, centre-cropped 1080×1920 PNG, alpha flattened onto black. */
export async function coverImage(src: string, out: string): Promise<void> {
  const pre = UPRIGHT[exifOrientation(src)];
  const chain = `${pre ? pre + "," : ""}scale=${SLIDE_W}:${SLIDE_H}:force_original_aspect_ratio=increase,crop=${SLIDE_W}:${SLIDE_H},format=rgba[img]`;
  await ffmpeg(["-noautorotate", "-i", src, "-f", "lavfi", "-i", `color=black:s=${SLIDE_W}x${SLIDE_H}`,
    "-filter_complex", `[0:v]${chain};[1:v][img]overlay=format=auto,format=rgb24[o]`, "-map", "[o]", "-frames:v", "1", "-update", "1", out]);
}

/** The centred `percent`% of `src` in each dimension, scaled back to 1080×1920. */
export async function zoomImage(src: string, percent: number, out: string): Promise<void> {
  const p = Math.min(100, Math.max(10, percent));
  await ffmpeg(["-i", src, "-vf", `crop=iw*${p}/100:ih*${p}/100:(iw-ow)/2:(ih-oh)/2,scale=${SLIDE_W}:${SLIDE_H}:flags=lanczos,format=rgb24`, "-frames:v", "1", "-update", "1", out]);
}

/** Layers drawn over `image` → high-quality JPEG (-q:v 2). Notes from resolveLayers. */
export async function drawSlide(image: string, layers: Layer[], out: string, o: { fetcher?: Fetcher } = {}): Promise<{ notes: string[] }> {
  const png = join(dirname(out), `.${randomUUID()}.slide.png`);
  try {
    const { notes } = await renderPreviewFrame({ ...DEFAULT_EDIT, layers }, image, 0, png, o);
    await ffmpeg(["-i", png, "-q:v", "2", "-frames:v", "1", "-update", "1", out]);
    return { notes };
  } finally { try { unlinkSync(png); } catch { /* none written */ } }
}
