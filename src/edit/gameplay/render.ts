// Draws a Pure Gameplay video: the planned shots of gameplay cut together at 1080x1920, 30 fps, each zoomed out to
// a centred window over a blurred copy of itself (portrait footage shown whole; landscape cropped around the action,
// or letterboxed when the action is too wide), each shot's own game sound 18 dB under the voice, captions in the lower third and cards up top.
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { filterPath } from "../transcribe.ts";
import { assHex, FONT_FAMILY, fancyFontDir, PALETTE } from "../fancy/palette.ts";
import { runFfmpeg } from "../render.ts";
import { FPS, H, W } from "../slideshow/render.ts";
import type { FootageFile } from "./directives.ts";
import type { Shot } from "./shots.ts";

/** How far the game's own sound sits under the voice. */
export const GAME_SOUND_DB = -18;
const CARD_Y = Math.round(H * 0.22);
const CARD_SIZE = 96;
const CARD_MARGIN = 64;
const RATE = 48000;

const clock = (t: number) => {
  const cs = Math.max(0, Math.round(t * 100));
  return `${Math.floor(cs / 360000)}:${String(Math.floor(cs / 6000) % 60).padStart(2, "0")}:${String(Math.floor(cs / 100) % 60).padStart(2, "0")}.${String(cs % 100).padStart(2, "0")}`;
};
/** ASS reads { } as override tags and \ as escapes; show look-alikes instead. */
const escape = (text: string) => text.replace(/\\/g, "＼").replace(/\{/g, "｛").replace(/\}/g, "｝");

/** The cards as ASS: each card's words, upper case, in the keyword card's face and yellow, centred in the upper third. */
export function cardsAss(cards: { text: string; start: number; end: number }[]): string {
  return [
    "[Script Info]",
    "ScriptType: v4.00+",
    `PlayResX: ${W}`,
    `PlayResY: ${H}`,
    "WrapStyle: 0",
    "ScaledBorderAndShadow: yes",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: Card,${FONT_FAMILY},${CARD_SIZE},${assHex(PALETTE.yellow)},${assHex(PALETTE.yellow)},${assHex(PALETTE.ink)},${assHex("#000000", PALETTE.shadowAlpha)},-1,-1,0,0,100,100,0,0,1,6,3,5,${CARD_MARGIN},${CARD_MARGIN},0,1`,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ...cards.map((c) => `Dialogue: 1,${clock(c.start)},${clock(c.end)},Card,,0,0,0,,{\\an5\\pos(${W / 2},${CARD_Y})\\fad(150,100)}${escape(c.text.trim().toUpperCase())}`),
    "",
  ].join("\n");
}

const isPortrait = (f: Pick<FootageFile, "width" | "height">) => f.width / f.height <= W / H + 0.01;

const secs = (t: number) => String(Math.round(t * 1000) / 1000);

/**
 * The ffmpeg inputs: one per shot, seeked to the shot and only its length long. Sharing one input between shots that
 * play out of file order would make ffmpeg hold every decoded frame in between (gigabytes for a normal video).
 */
export function shotInputs(shots: Shot[], files: Record<string, FootageFile>): string[] {
  return shots.flatMap((s) => {
    const f = files[s.file];
    if (!f) throw new Error(`no footage file for ${s.file.slice(0, 8)}`);
    return ["-ss", secs(s.srcStart), "-t", secs(s.srcEnd - s.srcStart), "-i", f.path];
  });
}

/** How much of the frame the footage fills: every shot is zoomed out to a centred window this size. */
export const FIT = 0.885;
const even = (n: number) => Math.round(n / 2) * 2;
const FW = even(W * FIT);
const FH = even(H * FIT);

/**
 * The filter that turns one shot's frames (its own input, already cut) into a 1080x1920 picture: the footage in a
 * centred FW x FH window over a blurred copy of itself filling the frame.
 */
function picture(input: string, s: Shot, f: FootageFile, out: string): string {
  const cut = `${input}setpts=PTS-STARTPTS`;
  // Exactly the shot's planned length (its last frame held if the source runs short), so cuts stay on the voice.
  const len = (s.outEnd - s.outStart).toFixed(3);
  const finish = `fps=${FPS},setsar=1,format=yuv420p,tpad=stop_mode=clone:stop_duration=1,trim=duration=${len}${out}`;
  let window: string;
  if (isPortrait(f) || s.wide) {
    // Portrait footage shown whole; a wide moment letterboxed, as the action spans too much of the frame to crop.
    window = `scale=${FW}:${FH}:force_original_aspect_ratio=decrease`;
  } else {
    // Landscape: as tall as the window, cropped around the action.
    const scaledW = even((f.width * FH) / f.height);
    const x = Math.round(Math.min(Math.max(s.focusX * scaledW - FW / 2, 0), scaledW - FW));
    window = `scale=${scaledW}:${FH},crop=${FW}:${FH}:${x}:0`;
  }
  const a = `${out.slice(0, -1)}a]`, b = `${out.slice(0, -1)}b]`, bg = `${out.slice(0, -1)}bg]`, fg = `${out.slice(0, -1)}fg]`;
  return `${cut},split${a}${b};${a}scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},boxblur=24:2${bg};`
    + `${b}${window}${fg};${bg}${fg}overlay=(W-w)/2:(H-h)/2,${finish}`;
}

export async function renderGameplay(o: {
  shots: Shot[];
  /** sha256 → the footage file */
  files: Record<string, FootageFile>;
  voicePath: string;
  captionsAss: string | null;
  cardsAss: string | null;
  outPath: string;
  signal?: AbortSignal;
  onProgress?: (f: number) => void;
}): Promise<{ durationSec: number }> {
  if (!o.shots.length) throw new Error("no shots to render");
  const inputs = shotInputs(o.shots, o.files);
  const voice = o.shots.length;
  inputs.push("-i", o.voicePath);
  const total = o.shots[o.shots.length - 1].outEnd;
  const parts: string[] = [];
  const pairs: string[] = [];
  o.shots.forEach((s, i) => {
    const f = o.files[s.file];
    // A shot plays exactly its planned length, so the cuts stay on the voice's timeline.
    const len = (s.outEnd - s.outStart).toFixed(3);
    parts.push(picture(`[${i}:v]`, s, f, `[v${i}]`));
    parts.push(f.hasAudio
      ? `[${i}:a]asetpts=PTS-STARTPTS,aresample=${RATE},aformat=sample_fmts=fltp:channel_layouts=stereo,apad,atrim=duration=${len}[a${i}]`
      : `anullsrc=r=${RATE}:cl=stereo,atrim=duration=${len},aformat=sample_fmts=fltp[a${i}]`);
    pairs.push(`[v${i}][a${i}]`);
  });
  parts.push(`${pairs.join("")}concat=n=${o.shots.length}:v=1:a=1[cv][ga]`);
  const overlays = [
    o.captionsAss ? `ass=filename=${filterPath(o.captionsAss)}` : "",
    o.cardsAss ? `ass=filename=${filterPath(o.cardsAss)}:fontsdir=${filterPath(fancyFontDir())}` : "",
  ].filter(Boolean);
  parts.push(`[cv]${overlays.length ? `${overlays.join(",")},` : ""}format=yuv420p[vout]`);
  parts.push(`[ga]volume=${GAME_SOUND_DB}dB[gq]`);
  parts.push(`[${voice}:a]aresample=${RATE},aformat=sample_fmts=fltp:channel_layouts=stereo,apad[vo]`);
  parts.push(`[vo][gq]amix=inputs=2:duration=shortest:normalize=0,loudnorm=I=-14:TP=-1.5:LRA=11,aresample=${RATE}[aout]`);

  mkdirSync(dirname(o.outPath), { recursive: true });
  const script = `${o.outPath}.filter.txt`;
  writeFileSync(script, parts.join(";\n"));
  try {
    await runFfmpeg([
      "-y", "-hide_banner", "-loglevel", "error", "-nostats", "-progress", "pipe:1",
      ...inputs, "-/filter_complex", script, "-map", "[vout]", "-map", "[aout]",
      "-t", total.toFixed(3), "-r", String(FPS), "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", o.outPath,
    ], total, o.onProgress, o.signal);
  } finally {
    try { unlinkSync(script); } catch {}
  }
  return { durationSec: total };
}
