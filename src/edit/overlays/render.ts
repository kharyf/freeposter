// Draws overlay layers over a video with ffmpeg. Text layers become ASS subtitles (libass, reading only the fonts
// folder), while emoji and the user's PNG/WebP images are overlaid as pictures. Pictures stay RGBA until the
// overlay filter, so soft, half-transparent edges blend into the video instead of turning into a box.
// The same graph serves the full render and a one-frame preview.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { probe } from "../../media.ts";
import { clock, escape, SAFE_AREA } from "../captions.ts";
import { assHex } from "../fancy/palette.ts";
import { runFfmpeg } from "../render.ts";
import type { EditSettings } from "../settings.ts";
import { filterPath } from "../transcribe.ts";
import { emojiPng, type Fetcher } from "./emoji.ts";
import { assFamily, fontsDir } from "./fonts.ts";
import { anchorPoint, fillLayers, placeBox, textProblem, type EmojiLayer, type ImageLayer, type Layer, type TextLayer } from "./layers.ts";
import { assetPath, isAnimatedImage } from "./library.ts";

const W = 1080;
const H = 1920;
/** The tallest a picture is scaled: twice the frame. A sliver-thin image at full width would otherwise be
 *  hundreds of thousands of pixels tall, gigabytes a frame. */
const MAX_IMAGE_H = 2 * H;

/** One drawing step, bottom to top: a run of consecutive text layers as one ASS file, or one image or emoji. */
export type DrawStep =
  | { kind: "ass"; ass: string } // the ASS file's contents
  | { kind: "image"; path: string; layer: ImageLayer | EmojiLayer; w: number; h: number }; // w and h are even

/** yuv420p video can't have odd sizes, and a picture under 2 px is nothing. */
const even = (v: number) => Math.max(2, Math.floor(v / 2) * 2);
/** Numbers for the filter graph: never exponent notation, at most millisecond precision. */
const n = (v: number) => String(Number(v.toFixed(3)));
/** A fade in and out that fits the layer's time on screen: at most half of it each, so the out-fade never starts
 *  before the layer does (ffmpeg rejects a negative start, failing the whole render). */
const fadeFor = (l: { start: number; fadeSec: number }, end: number) => Math.max(0, Math.min(l.fadeSec, (end - l.start) / 2));

/**
 * The layers that will actually draw, in order, as drawing steps. Anything that can't be drawn (a missing
 * placeholder, a deleted file, an emoji that couldn't be downloaded) is left out with a note rather than failing
 * the render, since one bad layer shouldn't cost the whole video.
 */
/** o.expand fills a text resource's words in for its @tag in a text layer (resources/fields.ts expandTextTags). */
export async function resolveLayers(s: EditSettings, videoSec: number, o: { fetcher?: Fetcher; expand?: (text: string) => string } = {}): Promise<{ steps: DrawStep[]; notes: string[] }> {
  const notes: string[] = [];
  const skipped = new Set<string>();
  const steps: DrawStep[] = [];
  let run: TextLayer[] = [];
  const flush = () => {
    if (run.length) steps.push({ kind: "ass", ass: buildLayerAss(run, videoSec) });
    run = [];
  };
  const values = s.overlayText ?? {};
  for (const [i, original] of (s.layers ?? []).entries()) {
    // Filled one at a time so a note can name the layer by its place in the list the user wrote.
    const filled = fillLayers([original], values);
    filled.skipped.forEach((name) => skipped.add(name));
    const l: Layer | undefined = filled.layers[0];
    if (!l || l.start >= videoSec) continue;
    const timed = { ...l, end: Math.min(l.end ?? videoSec, videoSec) };
    if (timed.type === "text" && o.expand) timed.text = o.expand(timed.text);
    if (timed.type === "text") {
      // overlayText is only length-checked when saved, so the filled text gets the checks a written layer gets.
      const problem = textProblem(timed.text);
      if (problem) { notes.push(`overlay text for layer ${i + 1} ${problem}`); continue; }
      run.push(timed);
      continue;
    }
    if (timed.type === "emoji") {
      const path = await emojiPng(timed.emoji, o.fetcher);
      if (!path) { notes.push(`emoji ${timed.emoji} couldn't be downloaded`); continue; }
      flush();
      steps.push({ kind: "image", path, layer: timed, w: even(timed.size), h: even(timed.size) });
      continue;
    }
    const path = assetPath(timed.asset);
    if (!path) { notes.push(`overlay image ${timed.asset.slice(0, 8)} is missing`); continue; }
    // Animated images were refused on upload, but a file stored some other way would fail the whole render.
    let animated = false;
    try { animated = isAnimatedImage(readFileSync(path)); } catch { /* unreadable: the probe below says so */ }
    if (animated) { notes.push(`overlay image ${timed.asset.slice(0, 8)} is animated, which isn't supported, so its layer was left out`); continue; }
    let w = W;
    let h = H;
    if (timed.fit !== "frame") {
      // The file's real size, not the library's record of it, so an old or hand-placed file still scales right.
      const p = await probe(path).catch(() => null);
      if (!p?.width || !p.height) { notes.push(`overlay image ${timed.asset.slice(0, 8)} can't be read`); continue; }
      let wide = timed.width ?? Math.min(p.width, W);
      let tall = (wide * p.height) / p.width;
      if (tall > MAX_IMAGE_H) { wide = (wide * MAX_IMAGE_H) / tall; tall = MAX_IMAGE_H; }
      w = even(wide);
      h = even(tall);
    }
    flush();
    steps.push({ kind: "image", path, layer: timed, w, h });
  }
  flush();
  return { steps, notes: [...[...skipped].map((name) => `overlay text ${name} was not given, so its layer was left out`), ...notes] };
}

/** "#RRGGBB" or "#RRGGBBAA" times an opacity, as an ASS colour. */
const boxHex = (box: string, opacity: number) => assHex(box.slice(0, 7), (box.length === 9 ? parseInt(box.slice(7), 16) / 255 : 1) * opacity);

/**
 * An ASS file drawing these text layers, each with its own style; earlier layers are drawn underneath. Each line's
 * \an code takes its row from the anchor and its column from `align` (the side of the text on the anchor point,
 * which multi-line text is justified to); see TextLayer.align.
 */
export function buildLayerAss(layers: TextLayer[], videoSec: number): string {
  const styles = layers.map((l, i) => {
    const an = anchorPoint(l).an;
    const primary = assHex(l.color, l.opacity);
    // BorderStyle 3 draws the outline colour as a box behind the text, with the outline width as its padding.
    const outline = l.box ? boxHex(l.box, l.opacity) : assHex(l.outlineColor, l.opacity);
    const back = l.box ? outline : assHex("#000000", 0.6 * l.opacity);
    // Margins only matter for wrapping a positioned line: a safe line wraps before it reaches the app's buttons.
    const [ml, mr, mv] = l.safe ? [Math.ceil(W * SAFE_AREA.left), Math.ceil(W * SAFE_AREA.right), Math.ceil(H * SAFE_AREA.bottom)] : [0, 0, 0];
    // libass matches the font's legacy family name; a comma would end the field early.
    const font = assFamily(l.font).replace(/,/g, " ");
    return `Style: L${i},${font},${l.size},${primary},${primary},${outline},${back},${l.bold ? -1 : 0},${l.italic ? -1 : 0},0,0,100,100,0,0,${l.box ? 3 : 1},${l.outline},${l.shadow},${an},${ml},${mr},${mv},1`;
  });
  const events = layers.map((l, i) => {
    const { x, y, an } = anchorPoint(l);
    const end = Math.min(l.end ?? videoSec, videoSec);
    const fade = Math.round(fadeFor(l, end) * 1000);
    // A lone \r counts as a line break too: left in, it would end the Dialogue line early.
    const text = escape(l.text).replace(/\r\n|\r|\n/g, "\\N");
    return `Dialogue: ${i},${clock(l.start)},${clock(end)},L${i},,0,0,0,,{\\an${an}\\pos(${x},${y})\\fad(${fade},${fade})}${text}`;
  });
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
    ...styles,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ...events,
    "",
  ].join("\n");
}

/** Appends to `parts` the filters drawing `steps` over `vIn`. Image inputs start at ffmpeg input `firstInput`, in step order. Returns the output label. */
export function layersGraph(parts: string[], vIn: string, steps: DrawStep[], o: { firstInput: number; videoSec: number; assFiles: string[] }): string {
  let v = vIn;
  let input = o.firstInput;
  let ass = 0;
  steps.forEach((st, i) => {
    const out = `[ov${i}]`;
    if (st.kind === "ass") {
      parts.push(`${v}ass=filename=${filterPath(o.assFiles[ass++])}:fontsdir=${filterPath(fontsDir())}${out}`);
    } else {
      const l = st.layer;
      const end = Math.min(l.end ?? o.videoSec, o.videoSec);
      // format=rgba first: scaling or fading in a format without alpha would flatten soft edges onto black.
      const f = fadeFor(l, end);
      const fade = f > 0
        ? `,fade=t=in:st=${n(l.start)}:d=${n(f)}:alpha=1,fade=t=out:st=${n(Math.max(l.start, end - f))}:d=${n(f)}:alpha=1`
        : "";
      parts.push(`[${input++}:v]format=rgba,scale=${st.w}:${st.h},colorchannelmixer=aa=${n(l.opacity)}${fade}[im${i}]`);
      const { x, y } = l.type === "image" && l.fit === "frame" ? { x: 0, y: 0 } : placeBox(l, st.w, st.h);
      // format=auto blends with the picture's alpha whatever the video's format; eof_action=pass keeps the video
      // going if the picture's stream ends first.
      parts.push(`${v}[im${i}]overlay=x=${x}:y=${y}:enable='between(t,${n(l.start)},${n(end)})':format=auto:eof_action=pass${out}`);
    }
    v = out;
  });
  return v;
}

/** ffmpeg input args for the image steps, in order: ["-loop","1","-framerate","30","-t",sec,"-i",path] each. */
export function layerInputArgs(steps: DrawStep[], videoSec: number): string[] {
  // A looped still gets advancing timestamps, which the fades and enable= need; at 30 fps, the output's rate,
  // a fade steps once per frame instead of image2's default 25.
  return steps.flatMap((st) => (st.kind === "image" ? ["-loop", "1", "-framerate", "30", "-t", n(videoSec), "-i", st.path] : []));
}

const isImage = (path: string) => /\.(png|jpe?g|webp|bmp)$/i.test(path);

/** One frame at second `t`, drawn over `background` (an image or video path; null = a grey checkerboard), as a PNG. */
export async function renderPreviewFrame(s: EditSettings, background: string | null, at: number, outPath: string, o: { fetcher?: Fetcher } = {}): Promise<{ notes: string[] }> {
  const duration = background && !isImage(background) ? (await probe(background)).durationSec : 0;
  // Past a video's end there is no frame to seek to, so show one near its end instead. Half a second back, since
  // the container's duration can run past the last frame's start (frame length, a longer audio track).
  const t = duration > 0 ? Math.max(0, Math.min(at, duration - 0.5)) : at;
  // Layers run to the end of the video; with no video length to go by, end a few seconds after t, past the
  // longest fade-out, so a layer showing at t isn't caught fading out.
  const videoSec = duration > t ? duration : t + 3;
  const { steps, notes } = await resolveLayers(s, videoSec, o);
  const assFiles: string[] = [];
  try { unlinkSync(outPath); } catch { /* no old frame */ } // so the check below can't pass on a stale file
  try {
    for (const st of steps) {
      if (st.kind !== "ass") continue;
      const file = join(dirname(outPath), `.${basename(outPath)}.${randomUUID()}.ass`);
      writeFileSync(file, st.ass);
      assFiles.push(file);
    }
    const bgInput = background === null
      ? ["-f", "lavfi", "-i", `color=gray:s=${W}x${H}:r=30:d=${n(videoSec)}`]
      : isImage(background) ? ["-loop", "1", "-i", background] : ["-ss", n(t), "-i", background];
    const bg = background === null
      // 60 px squares in two greys, the usual "this is see-through" pattern.
      ? "format=yuv420p,geq=lum='if(mod(floor(X/60)+floor(Y/60),2),150,100)':cb=128:cr=128"
      : `scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,format=yuv420p`;
    // The video was seeked to t (or starts at 0), so its first frame is moved to time t for enable= and the fades.
    const parts = [`[0:v]${bg},setpts=PTS-STARTPTS+${n(t)}/TB[bg]`];
    const out = layersGraph(parts, "[bg]", steps, { firstInput: 1, videoSec, assFiles });
    parts.push(`${out}format=rgb24[vout]`);
    await runFfmpeg([
      "-hide_banner", "-loglevel", "error", "-y",
      ...bgInput, ...layerInputArgs(steps, videoSec),
      "-filter_complex", parts.join(";"), "-map", "[vout]", "-frames:v", "1", "-update", "1", outPath,
    ], 0);
    // ffmpeg exits cleanly having written nothing when there's no frame at t; say so rather than leave no file.
    if (!existsSync(outPath)) throw new Error(`no frame at ${n(t)}s to preview`);
  } finally {
    for (const f of assFiles) try { unlinkSync(f); } catch { /* already gone */ }
  }
  return { notes };
}
