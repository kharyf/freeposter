// Draws a Pure Gameplay video: the planned shots of gameplay cut together at 1080x1920, 30 fps, each zoomed out to
// a centred window over a blurred copy of itself (portrait footage shown whole; landscape cropped around the action,
// or letterboxed when the action is too wide), each shot's own game sound 18 dB under the voice, captions in the lower third and cards up top.
// A raw cut has no voice: its game sound plays at full level, and `fill` shows portrait footage edge to edge. An end
// card holds the last frame, blurred and darkened, with an image and text over it, for END_CARD_SEC after the shots.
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

/** How long an end card stays up. */
export const END_CARD_SEC = 2.5;
const END_IMAGE = 560;
const END_IMAGE_Y = Math.round(H * 0.33);
const END_TITLE_Y = Math.round(H * 0.58);
const END_LINE_Y = Math.round(H * 0.66);
const END_LINE_STEP = Math.round(H * 0.06);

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

/** The end card's text as ASS: the name in white, each line under it in yellow, centred, all above the bottom fifth. */
export function endCardAss(card: { title: string; lines: string[] }, start: number, end: number): string {
  const at = (y: number) => `{\\an5\\pos(${W / 2},${y})\\fad(150,0)}`;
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
    `Style: Name,${FONT_FAMILY},120,${assHex("#FFFFFF")},${assHex("#FFFFFF")},${assHex(PALETTE.ink)},${assHex("#000000", PALETTE.shadowAlpha)},-1,0,0,0,100,100,0,0,1,6,3,5,${CARD_MARGIN},${CARD_MARGIN},0,1`,
    `Style: Line,${FONT_FAMILY},84,${assHex(PALETTE.yellow)},${assHex(PALETTE.yellow)},${assHex(PALETTE.ink)},${assHex("#000000", PALETTE.shadowAlpha)},-1,0,0,0,100,100,0,0,1,5,3,5,${CARD_MARGIN},${CARD_MARGIN},0,1`,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    `Dialogue: 2,${clock(start)},${clock(end)},Name,,0,0,0,,${at(END_TITLE_Y)}${escape(card.title.trim())}`,
    ...card.lines.map((l, i) => `Dialogue: 2,${clock(start)},${clock(end)},Line,,0,0,0,,${at(END_LINE_Y + i * END_LINE_STEP)}${escape(l.trim())}`),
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
function picture(input: string, s: Shot, f: FootageFile, out: string, fill = false): string {
  const cut = `${input}setpts=PTS-STARTPTS`;
  // Exactly the shot's planned length (its last frame held if the source runs short), so cuts stay on the voice.
  const len = (s.outEnd - s.outStart).toFixed(3);
  const finish = `fps=${FPS},setsar=1,format=yuv420p,tpad=stop_mode=clone:stop_duration=1,trim=duration=${len}${out}`;
  // A raw cut fills the frame: the footage scaled to cover it and centre-cropped, with no blurred window.
  if (fill) return `${cut},scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},${finish}`;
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

export interface GameplayRender {
  shots: Shot[];
  /** sha256 → the footage file */
  files: Record<string, FootageFile>;
  /** null: no voice (a raw cut); the game sound plays at full level */
  voicePath: string | null;
  captionsAss: string | null;
  cardsAss: string | null;
  /** footage fills the whole frame instead of a window over a blurred copy */
  fill?: boolean;
  endCard?: { imagePath: string; assPath: string; sec: number } | null;
}

/** The ffmpeg inputs and filter graph for a render, and the video's length. */
export function buildGameplayGraph(o: GameplayRender): { inputs: string[]; filter: string; total: number } {
  if (!o.shots.length) throw new Error("no shots to render");
  const inputs = shotInputs(o.shots, o.files);
  const voice = o.voicePath === null ? null : o.shots.length;
  if (o.voicePath !== null) inputs.push("-i", o.voicePath);
  const image = o.endCard ? inputs.filter((a) => a === "-i").length : null;
  if (o.endCard) inputs.push("-i", o.endCard.imagePath);
  const shotsEnd = o.shots[o.shots.length - 1].outEnd;
  const total = shotsEnd + (o.endCard?.sec ?? 0);
  const parts: string[] = [];
  const pairs: string[] = [];
  o.shots.forEach((s, i) => {
    const f = o.files[s.file];
    // A shot plays exactly its planned length, so the cuts stay on the voice's timeline.
    const len = (s.outEnd - s.outStart).toFixed(3);
    parts.push(picture(`[${i}:v]`, s, f, `[v${i}]`, o.fill));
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
  if (o.endCard) {
    // The card: the last frame held, blurred and darkened from the end of the shots, the image and text over it.
    const from = `enable='gte(t,${shotsEnd.toFixed(3)})'`;
    parts.push(`[cv]${overlays.length ? `${overlays.join(",")},` : ""}tpad=stop_mode=clone:stop_duration=${o.endCard.sec.toFixed(3)},boxblur=24:2:${from},eq=brightness=-0.3:${from}[held]`);
    parts.push(`[${image}:v]scale=${END_IMAGE}:${END_IMAGE}[img]`);
    parts.push(`[held][img]overlay=(W-w)/2:${END_IMAGE_Y - END_IMAGE / 2}:${from},ass=filename=${filterPath(o.endCard.assPath)}:fontsdir=${filterPath(fancyFontDir())},format=yuv420p[vout]`);
  } else {
    parts.push(`[cv]${overlays.length ? `${overlays.join(",")},` : ""}format=yuv420p[vout]`);
  }
  const pad = o.endCard ? "apad," : "";
  const loud = `loudnorm=I=-14:TP=-1.5:LRA=11,aresample=${RATE}[aout]`;
  if (voice === null) {
    parts.push(`[ga]${pad}${loud}`);
  } else {
    parts.push(`[ga]${pad}volume=${GAME_SOUND_DB}dB[gq]`);
    parts.push(`[${voice}:a]aresample=${RATE},aformat=sample_fmts=fltp:channel_layouts=stereo,apad[vo]`);
    parts.push(`[vo][gq]amix=inputs=2:duration=shortest:normalize=0,${loud}`);
  }
  return { inputs, filter: parts.join(";\n"), total };
}

export async function renderGameplay(o: GameplayRender & {
  outPath: string;
  signal?: AbortSignal;
  onProgress?: (f: number) => void;
}): Promise<{ durationSec: number }> {
  const { inputs, filter, total } = buildGameplayGraph(o);
  mkdirSync(dirname(o.outPath), { recursive: true });
  const script = `${o.outPath}.filter.txt`;
  writeFileSync(script, filter);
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
