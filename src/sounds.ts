// The user's sound library: the audio files in the folder chosen in Setup (SOUNDS_DIR; subfolders allowed), named by
// their path without the extension ("MackenziePop", "pop/Bright"). FreePoster ships no sounds: each user brings their
// own. A post with a sound has it mixed in before it goes out: under a video's own audio (ducked while someone
// speaks), or as the soundtrack of a slideshow its photos are turned into.
import { readdirSync, renameSync, unlinkSync } from "node:fs";
import { join, relative } from "node:path";
import { config } from "./config.ts";
import { probe } from "./media.ts";
import { audioMixGraph } from "./edit/extras.ts";
import { runFfmpeg } from "./edit/render.ts";
import { sniffKind } from "./resources/store.ts";
import { FPS, renderSlideshow, type RenderSlide } from "./edit/slideshow/render.ts";

const AUDIO = /\.(mp3|wav|m4a|aac|ogg|flac)$/i;
/** How long each photo shows when a photo post with a sound becomes a slideshow. */
export const SECONDS_PER_PHOTO = 3;
/** The shortest slideshow: TikTok and the others turn down videos of only a few seconds. */
const MIN_SLIDESHOW_SEC = 5;
/** A sound up to this many times the photos' own length plays whole (the photos hold longer); a longer one is cut. */
const MAX_STRETCH = 2;

export interface Sound { name: string; path: string }

/** Every sound in the library, by name; empty when no folder is set or it can't be read. */
export function soundLibrary(dir = config.soundsDir): Sound[] {
  if (!dir) return [];
  const out: Sound[] = [];
  const walk = (d: string, depth: number) => {
    let entries;
    try { entries = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) { if (depth < 4) walk(p, depth + 1); }
      else if (AUDIO.test(e.name)) out.push({ name: relative(dir, p).replace(/\\/g, "/").replace(AUDIO, ""), path: p });
    }
  };
  walk(dir, 0);
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** The file for a sound's name, or throws: a post never goes out without the sound it was made with. */
export function soundPath(name: string, dir = config.soundsDir): string {
  const s = soundLibrary(dir).find((x) => x.name === name);
  if (!s) throw new Error(dir ? `there's no sound "${name}" in the sound library (${dir})` : "no sound library is set: choose its folder in Setup → Production tools");
  return s.path;
}

/** A sound name from a request: "" (or absent) for no sound, else the trimmed name; anything else is refused. */
export function soundField(v: unknown): string {
  if (v === undefined || v === null || v === "") return "";
  if (typeof v !== "string" || v.length > 300) throw new Error("sound must be a sound's name from the sound library");
  return v.trim();
}

/**
 * The video with the sound mixed in: looped to the video's length and faded out at the end, ducked under the video's
 * own audio, or at full volume when the video has none. The picture is copied as it is when the container allows.
 */
export async function mixSound(video: string, sound: string, out: string, signal?: AbortSignal): Promise<string> {
  const v = await probe(video);
  const sec = v.durationSec;
  const graph = audioMixGraph({ speechIn: v.hasAudio ? "[0:a:0]" : null, musicIn: "[1:a]", sec, musicVolume: v.hasAudio ? 0.35 : 1 });
  const part = `${out}.part.mp4`;
  const run = (video264: boolean) => runFfmpeg([
    "-y", "-hide_banner", "-loglevel", "error", "-nostats", "-progress", "pipe:1",
    "-i", video, "-stream_loop", "-1", "-i", sound, "-filter_complex", graph,
    "-map", "0:v:0", "-map", "[aout]", "-t", sec.toFixed(3),
    ...(video264 ? ["-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p"] : ["-c:v", "copy"]),
    "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", part,
  ], sec, undefined, signal);
  try {
    // Copying keeps the picture exactly as uploaded; a codec MP4 can't hold (ProRes, say) is re-encoded instead.
    try { await run(false); } catch (err) { if (signal?.aborted) throw err; await run(true); }
    renameSync(part, out);
  } finally {
    try { unlinkSync(part); } catch {}
  }
  return out;
}

/**
 * How long each photo of a slideshow shows: SECONDS_PER_PHOTO per photo, at least MIN_SLIDESHOW_SEC in all. A sound longer
 * than that, up to MAX_STRETCH times it, stretches the photos evenly so the whole sound plays (rounded up to a whole frame);
 * a longer track is cut at the photos' length instead. With totalSec, the photos share exactly that.
 */
export function slideshowSeconds(count: number, soundSec = 0, totalSec?: number): number[] {
  const n = Math.max(1, count);
  // A set length (a Photo Style row's seconds) wins: the photos share it and the sound is cut or looped to fit.
  const total = totalSec !== undefined ? totalSec : soundPlaysWhole(count, soundSec) ? Math.ceil(soundSec * FPS) / FPS : photosSec(count);
  return Array.from({ length: count }, () => total / n);
}

/** The photos' own length, before any sound stretches it. */
const photosSec = (count: number) => Math.max(SECONDS_PER_PHOTO * Math.max(1, count), MIN_SLIDESHOW_SEC);

/** Whether the slideshow is stretched to the sound's length: the sound is longer than the photos alone, but not by much. */
const soundPlaysWhole = (count: number, soundSec: number) => soundSec > photosSec(count) && soundSec <= photosSec(count) * MAX_STRETCH;

/** Photos, in order, as a 1080x1920 slideshow video (a slow zoom on each, crossfades) with the sound as its soundtrack. */
export async function photoSlideshow(images: string[], sound: string, out: string, signal?: AbortSignal, lengthSec?: number): Promise<string> {
  if (!images.length) throw new Error("a slideshow needs at least one photo");
  const sniffed = await sniffKind(sound, sound);
  const soundSec = typeof sniffed === "string" ? 0 : sniffed.durationSec ?? 0;
  const seconds = slideshowSeconds(images.length, soundSec, lengthSec);
  const slides: RenderSlide[] = images.map((path, i) => ({ kind: "image", path, seconds: seconds[i], zoomIn: i % 2 === 0 }));
  const totalSec = seconds.reduce((a, b) => a + b, 0);
  // A stretched slideshow plays its sound once, to its own ending; otherwise the sound is looped or cut to fit, and faded out.
  const musicWhole = lengthSec === undefined && soundPlaysWhole(images.length, soundSec);
  await renderSlideshow({ slides, text: [], captionsAss: null, speechPath: null, musicPath: sound, totalSec, outPath: out, signal, plain: true, musicVolume: 1, musicWhole });
  return out;
}
