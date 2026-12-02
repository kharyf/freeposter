// The overlay layer model: text, emoji and transparent-PNG layers burned into an edited video.
// This file only knows what a layer is, how to check one a person or agent wrote, how to fill {placeholders}
// from per-post text, and where a box of a given size lands on the 1080x1920 frame. Drawing is elsewhere.
import { SAFE_AREA } from "../captions.ts";

export type Anchor = "top-left" | "top" | "top-right" | "left" | "center" | "right" | "bottom-left" | "bottom" | "bottom-right";

interface LayerBase {
  /** seconds into the finished video */
  start: number;
  /** null: until the end */
  end: number | null;
  anchor: Anchor;
  /** pixel offset from the anchor */
  x: number;
  y: number;
  opacity: number;
  /** fade in and out, in seconds */
  fadeSec: number;
  /** keep inside SAFE_AREA, clear of the app's buttons and caption bar */
  safe: boolean;
}

export interface TextLayer extends LayerBase {
  type: "text";
  /** may hold {placeholders}, filled from the post's overlay text */
  text: string;
  font: string;
  size: number;
  color: string;
  outlineColor: string;
  outline: number;
  shadow: number;
  /** background box colour, #RRGGBB or #RRGGBBAA */
  box: string | null;
  bold: boolean;
  italic: boolean;
  /**
   * Which side of the text block sits on the anchor point: the horizontal part of the ASS \an code, and
   * multi-line text is justified to that side too. The vertical part comes from `anchor`, so anchor "top" with
   * align "left" is \an7 at the top anchor point. When left out it follows the anchor's side (top-left: "left",
   * bottom-right: "right", top/center/bottom: "center").
   */
  align: "left" | "center" | "right";
}

export interface EmojiLayer extends LayerBase {
  type: "emoji";
  emoji: string;
  size: number;
}

export interface ImageLayer extends LayerBase {
  type: "image";
  /** sha256 of the uploaded PNG */
  asset: string;
  /** pixels wide, null: the picture's own size */
  width: number | null;
  /** "frame": cover the whole frame instead of sitting at the anchor */
  fit: "free" | "frame";
}

export type Layer = TextLayer | EmojiLayer | ImageLayer;

export const MAX_LAYERS = 20;

const W = 1080;
const H = 1920;
const MAX_SECONDS = 86400;
/** The longest a text layer's text may be, before and after its placeholders are filled. */
export const MAX_TEXT = 200;
const MAX_PLACEHOLDERS = 20;
const ANCHORS: readonly Anchor[] = ["top-left", "top", "top-right", "left", "center", "right", "bottom-left", "bottom", "bottom-right"];

const graphemes = (s: string) => [...new Intl.Segmenter("en", { granularity: "grapheme" }).segment(s)].map((g) => g.segment);

/** One emoji and nothing else (a flag, a skin-toned or joined emoji counts as one). */
export function isSingleEmoji(s: string): boolean {
  const g = graphemes(s.trim());
  return g.length === 1 && /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(g[0]);
}

const EMOJI = "contains an emoji";
/** Emoji in text: ©, ® and ™ are pictographic to Unicode but every font draws them, so they stay allowed. */
const EMOJI_IN_TEXT = /(?![\u00A9\u00AE\u2122])\p{Extended_Pictographic}/u;

/**
 * What's wrong with a text layer's text, as the end of a sentence ("is too long"), or null. Checked when a layer
 * is written and again once its placeholders are filled, since per-post text can make a good layer bad.
 */
export function textProblem(text: string): string | null {
  if (!text.trim()) return "is empty";
  if (text.length > MAX_TEXT) return "is too long";
  // libass can't draw colour emoji; they belong in an emoji layer.
  if (EMOJI_IN_TEXT.test(text)) return EMOJI;
  return null;
}

const COMMON_KEYS =["start", "end", "anchor", "x", "y", "opacity", "fadeSec", "safe"];
const TEXT_DEFAULTS = {
  font: "Montserrat", size: 96, color: "#FFFFFF", outlineColor: "#000000", outline: 6, shadow: 0,
  box: null, bold: true, italic: false, align: "center",
} as const;

type Raw = Record<string, unknown>;

function num(where: string, key: string, v: unknown, min: number, max: number): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) throw new Error(`${where} ${key} must be a number from ${min} to ${max}`);
  return v;
}
function bool(where: string, key: string, v: unknown): boolean {
  if (typeof v !== "boolean") throw new Error(`${where} ${key} must be true or false`);
  return v;
}
function colour(where: string, key: string, v: unknown, alpha = false): string {
  const ok = typeof v === "string" && (alpha ? /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/ : /^#[0-9a-fA-F]{6}$/).test(v);
  if (!ok) throw new Error(`${where} ${key} must be a colour like ${alpha ? "#RRGGBB or #RRGGBBAA" : "#RRGGBB"}`);
  return v as string;
}

function parseLayer(raw: unknown, i: number): Layer {
  const where = `layer ${i + 1}`;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${where} must be an object`);
  const r = raw as Raw;
  const type = r.type;
  if (type !== "text" && type !== "emoji" && type !== "image") throw new Error(`${where} type must be "text", "emoji" or "image", not ${JSON.stringify(type)}`);
  const own: Record<string, readonly string[]> = {
    text: ["text", ...Object.keys(TEXT_DEFAULTS)],
    emoji: ["emoji", "size"],
    image: ["asset", "width", "fit"],
  };
  const known = new Set(["type", ...COMMON_KEYS, ...own[type]]);
  for (const k of Object.keys(r)) if (!known.has(k)) throw new Error(`${where} has an unknown setting ${k}`);
  const get = (k: string, d: unknown): unknown => (r[k] === undefined ? d : r[k]);

  const start = num(where, "start", get("start", 0), 0, MAX_SECONDS);
  const end = r.end === undefined || r.end === null ? null : num(where, "end", r.end, 0, MAX_SECONDS);
  if (end !== null && end <= start) throw new Error(`${where} end must be after start`);
  const anchor = get("anchor", "center");
  if (!ANCHORS.includes(anchor as Anchor)) throw new Error(`${where} anchor must be one of ${ANCHORS.join(", ")}`);
  const base = {
    start, end, anchor: anchor as Anchor,
    x: num(where, "x", get("x", 0), -1920, 1920),
    y: num(where, "y", get("y", 0), -1920, 1920),
    opacity: num(where, "opacity", get("opacity", 1), 0, 1),
    fadeSec: num(where, "fadeSec", get("fadeSec", 0), 0, 2),
    safe: bool(where, "safe", get("safe", true)),
  };

  if (type === "text") {
    const text = r.text;
    const problem = typeof text === "string" ? textProblem(text) : "is missing";
    if (problem === EMOJI) throw new Error(`${where} text ${problem}: put emoji in an emoji layer`);
    if (problem || typeof text !== "string") throw new Error(`${where} text ${problem}: it must be 1 to ${MAX_TEXT} characters`);
    // Left out, align follows the anchor's side, so text anchored top-left grows rightward from the corner
    // instead of being centred on it and hanging off the frame.
    const sideAlign = col(base.anchor) === 0 ? "left" : col(base.anchor) === 1 ? "right" : TEXT_DEFAULTS.align;
    const align = get("align", sideAlign);
    if (align !== "left" && align !== "center" && align !== "right") throw new Error(`${where} align must be left, center or right`);
    const font = get("font", TEXT_DEFAULTS.font);
    if (typeof font !== "string" || !font.trim() || font.length > 60) throw new Error(`${where} font must be a font name`);
    // A control character would end the ASS Style line early and corrupt the file.
    if (/[\x00-\x1f\x7f]/.test(font)) throw new Error(`${where} font name can't contain control characters`);
    return {
      type, ...base, text, font: font.trim(), align,
      size: num(where, "size", get("size", TEXT_DEFAULTS.size), 16, 300),
      color: colour(where, "color", get("color", TEXT_DEFAULTS.color)),
      outlineColor: colour(where, "outlineColor", get("outlineColor", TEXT_DEFAULTS.outlineColor)),
      outline: num(where, "outline", get("outline", TEXT_DEFAULTS.outline), 0, 20),
      shadow: num(where, "shadow", get("shadow", TEXT_DEFAULTS.shadow), 0, 20),
      box: r.box === undefined || r.box === null ? null : colour(where, "box", r.box, true),
      bold: bool(where, "bold", get("bold", TEXT_DEFAULTS.bold)),
      italic: bool(where, "italic", get("italic", TEXT_DEFAULTS.italic)),
    };
  }
  if (type === "emoji") {
    if (typeof r.emoji !== "string" || !isSingleEmoji(r.emoji)) throw new Error(`${where} emoji must be a single emoji`);
    return { type, ...base, emoji: r.emoji.trim(), size: num(where, "size", get("size", 160), 16, 600) };
  }
  if (typeof r.asset !== "string" || !/^[0-9a-f]{64}$/i.test(r.asset)) throw new Error(`${where} asset must be the 64-character sha256 of an uploaded image`);
  const fit = get("fit", "free");
  if (fit !== "free" && fit !== "frame") throw new Error(`${where} fit must be "free" or "frame"`);
  return {
    type, ...base, asset: r.asset.toLowerCase(), fit,
    width: r.width === undefined || r.width === null ? null : num(where, "width", r.width, 8, W),
  };
}

/** Check a list of layers a person or agent wrote and fill in what they left out. Throws a readable error. */
export function parseLayers(raw: unknown): Layer[] {
  if (!Array.isArray(raw)) throw new Error("edit setting layers must be a list of layers");
  if (raw.length > MAX_LAYERS) throw new Error(`edit setting layers takes at most ${MAX_LAYERS} layers`);
  return raw.map(parseLayer);
}

/** The per-post text that fills {placeholders}: short lower-case names to text. */
export function parseOverlayText(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("edit setting overlayText must be an object of names to text");
  const entries = Object.entries(raw);
  if (entries.length > MAX_PLACEHOLDERS) throw new Error(`edit setting overlayText takes at most ${MAX_PLACEHOLDERS} names`);
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    if (!/^[a-z0-9_]{1,32}$/.test(k)) throw new Error(`overlayText name ${JSON.stringify(k)} must be 1 to 32 lower-case letters, digits or underscores`);
    if (typeof v !== "string" || v.length > MAX_TEXT) throw new Error(`overlayText ${k} must be text of at most ${MAX_TEXT} characters`);
    out[k] = v;
  }
  return out;
}

const PLACEHOLDER = /\{([a-z0-9_]{1,32})\}/g;

/** The names in {braces}, once each, in the order they appear. */
export function placeholders(text: string): string[] {
  return [...new Set([...text.matchAll(PLACEHOLDER)].map((m) => m[1]))];
}

/**
 * Put the post's text into text layers. A layer whose placeholder has no text is dropped rather than shown
 * with a literal "{cta}" on it; the names it was missing come back in `skipped`.
 */
export function fillLayers(layers: Layer[], values: Record<string, string>): { layers: Layer[]; skipped: string[] } {
  const skipped = new Set<string>();
  const out: Layer[] = [];
  for (const l of layers) {
    if (l.type !== "text") { out.push(l); continue; }
    const missing = placeholders(l.text).filter((n) => !values[n]?.trim());
    if (missing.length) { missing.forEach((n) => skipped.add(n)); continue; }
    out.push({ ...l, text: l.text.replace(PLACEHOLDER, (_, n: string) => values[n]) });
  }
  return { layers: out, skipped: [...skipped] };
}

type Placement = Pick<LayerBase, "anchor" | "x" | "y" | "safe">;

/** The safe rectangle's edges, built from the same SAFE_AREA captions keep inside. */
const SAFE = {
  left: Math.ceil(W * SAFE_AREA.left),
  right: W - Math.ceil(W * SAFE_AREA.right),
  top: Math.ceil(H * SAFE_AREA.top),
  bottom: H - Math.ceil(H * SAFE_AREA.bottom),
};

const col = (a: Anchor) => (a.endsWith("left") ? 0 : a.endsWith("right") ? 1 : 0.5);
const row = (a: Anchor) => (a.startsWith("top") ? 0 : a.startsWith("bottom") ? 1 : 0.5);

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Where the box's top-left lands. Safe boxes are pushed inside SAFE_AREA; one too big for it is centred in it. */
export function placeBox(l: Placement, w: number, h: number): { x: number; y: number } {
  const fit = (v: number, size: number, lo: number, hi: number) => (size > hi - lo ? Math.round((lo + hi) / 2 - size / 2) : clamp(v, lo, hi - size));
  const x = Math.round(col(l.anchor) * W + l.x - col(l.anchor) * w);
  const y = Math.round(row(l.anchor) * H + l.y - row(l.anchor) * h);
  return l.safe ? { x: fit(x, w, SAFE.left, SAFE.right), y: fit(y, h, SAFE.top, SAFE.bottom) } : { x, y };
}

/** ASS alignment numbers (\an) by anchor: 1-3 bottom, 4-6 middle, 7-9 top, each left to right. */
const AN: Record<Anchor, number> = { "bottom-left": 1, bottom: 2, "bottom-right": 3, left: 4, center: 5, right: 6, "top-left": 7, top: 8, "top-right": 9 };

const ALIGN_COL = { left: 0, center: 1, right: 2 } as const;

/**
 * The point a text line is pinned to (\pos) with its \an alignment; clamped into SAFE_AREA when safe. The \an
 * row comes from the anchor; its column from `align` when given (see TextLayer.align), else from the anchor.
 */
export function anchorPoint(l: Placement & { align?: TextLayer["align"] }): { x: number; y: number; an: number } {
  const x = Math.round(col(l.anchor) * W + l.x);
  const y = Math.round(row(l.anchor) * H + l.y);
  const rowStart = row(l.anchor) === 0 ? 7 : row(l.anchor) === 1 ? 1 : 4;
  const an = l.align ? rowStart + ALIGN_COL[l.align] : AN[l.anchor];
  return l.safe ? { x: clamp(x, SAFE.left, SAFE.right), y: clamp(y, SAFE.top, SAFE.bottom), an } : { x, y, an };
}
