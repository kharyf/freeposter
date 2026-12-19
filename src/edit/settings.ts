import { createHash } from "node:crypto";
import type { ResourceKind } from "../resources/store.ts";
import { parseLayers, parseOverlayText, type Layer } from "./overlays/layers.ts";

/** A stretch of the source video, in seconds. */
export interface Range {
  start: number;
  end: number;
}

/** A misheard word: the caption word nearest `at` (source seconds) that reads `from` is shown as `to`. */
export interface CaptionFix {
  at: number;
  from: string;
  to: string;
}

/** Which parts of the edit to apply. Every combination is its own cached edit. */
export interface EditSettings {
  tighten: boolean;
  captions: boolean;
  reframe: boolean;
  audio: boolean;
  punchIn: boolean;
  /** source ranges always kept, whatever the cut plan says (a redo: "don't cut 0:12-0:15") */
  keep?: Range[];
  /** source ranges always cut ("drop the cough at 0:31") */
  drop?: Range[];
  captionFixes?: CaptionFix[];
  /** a whole different look to the edit; only the Fancy, Slideshow and Pure Gameplay built-in styles set it */
  look?: "fancy" | "slideshow" | "pure-gameplay";
  /** what the user asked for in words; resources are also tagged in it as @tag */
  instructions?: string;
  /** text, emoji and picture layers burned into the video */
  layers?: Layer[];
  /** text for the {placeholders} in the layers' text, by name */
  overlayText?: Record<string, string>;
  /** the account set whose resources this edit may use (not part of its key) */
  setId?: number;
  /** the resources this edit uses, fixed when it was made so a later change or delete can't alter it */
  resources?: ResourceUse[];
}

/** What a resource does in an edit: kinds allow some roles (text: context, audio: music, image: slide or overlay, video: clip). */
export type ResourceRole = "music" | "overlay" | "slide" | "clip" | "context";
/** A resource an edit uses, fixed when the edit is made. An external one ("external") has its row id as id and its slug as tag. */
export interface ResourceUse { id: number; tag: string; kind: ResourceKind; path: string; sha256: string; as: ResourceRole; source?: "external" }

export const isFancy = (s: EditSettings): boolean => s.look === "fancy";
export const isSlideshow = (s: EditSettings): boolean => s.look === "slideshow";
export const isPureGameplay = (s: EditSettings): boolean => s.look === "pure-gameplay";
/** The Pure Gameplay built-in style's id. */
export const PURE_GAMEPLAY_ID = "pure-gameplay";
/** Why Pure Gameplay is refused anywhere but a campaign Create or Agent row. */
export const CAMPAIGN_ONLY_PROBLEM = "Pure Gameplay is only made from a campaign row";
export const MAX_INSTRUCTIONS = 2000;

/** The settings as the page and agents see them: resources by id, tag, kind and role, never a path or hash. */
export function publicSettings(s: EditSettings): Omit<EditSettings, "resources"> & { resources?: Pick<ResourceUse, "id" | "tag" | "kind" | "as" | "source">[] } {
  const { resources, ...rest } = s;
  return resources?.length ? { ...rest, resources: resources.map((r) => ({ id: r.id, tag: r.tag, kind: r.kind, as: r.as, ...(r.source ? { source: r.source } : {}) })) } : rest;
}

export const DEFAULT_EDIT: EditSettings = { tighten: true, captions: true, reframe: true, audio: true, punchIn: true };

const SWITCHES = ["tighten", "captions", "reframe", "audio", "punchIn"] as const;
const MAX_ITEMS = 50;

const isSeconds = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v < 24 * 3600;

function ranges(key: string, raw: unknown): Range[] {
  if (!Array.isArray(raw)) throw new Error(`edit setting ${key} must be a list of { start, end } in seconds`);
  if (raw.length > MAX_ITEMS) throw new Error(`edit setting ${key} takes at most ${MAX_ITEMS} ranges`);
  return raw.map((r) => {
    if (!r || typeof r !== "object" || !isSeconds(r.start) || !isSeconds(r.end) || r.end <= r.start) {
      throw new Error(`each ${key} range needs start and end in seconds, with end after start`);
    }
    return { start: r.start, end: r.end };
  });
}

function fixes(raw: unknown): CaptionFix[] {
  if (!Array.isArray(raw)) throw new Error("edit setting captionFixes must be a list of { at, from, to }");
  if (raw.length > MAX_ITEMS) throw new Error(`edit setting captionFixes takes at most ${MAX_ITEMS} fixes`);
  return raw.map((f) => {
    if (!f || typeof f !== "object" || !isSeconds(f.at) || typeof f.from !== "string" || !f.from.trim() || typeof f.to !== "string" || !f.to.trim()) {
      throw new Error("each caption fix needs at (seconds), from (the word as captioned) and to (what it should say)");
    }
    return { at: f.at, from: f.from.trim(), to: f.to.trim() };
  });
}

export function parseEditSettings(raw: unknown, base: EditSettings = DEFAULT_EDIT): EditSettings {
  const out: EditSettings = { ...base };
  if (raw === undefined || raw === null) return out;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("edit settings must be an object");
  for (const [k, v] of Object.entries(raw)) {
    if ((SWITCHES as readonly string[]).includes(k)) {
      if (typeof v !== "boolean") throw new Error(`edit setting ${k} must be true or false`);
      out[k as (typeof SWITCHES)[number]] = v;
    } else if (k === "keep" || k === "drop") {
      out[k] = ranges(k, v);
    } else if (k === "captionFixes") {
      out.captionFixes = fixes(v);
    } else if (k === "look") {
      if (v !== "fancy" && v !== "slideshow" && v !== "pure-gameplay") throw new Error('edit setting look must be "fancy", "slideshow" or "pure-gameplay"');
      out.look = v;
    } else if (k === "instructions") {
      if (typeof v !== "string") throw new Error("edit setting instructions must be text");
      if (v.length > MAX_INSTRUCTIONS) throw new Error(`edit setting instructions takes at most ${MAX_INSTRUCTIONS} characters`);
      if (v.trim()) out.instructions = v.trim();
      else delete out.instructions;
    } else if (k === "layers") {
      out.layers = parseLayers(v);
    } else if (k === "overlayText") {
      out.overlayText = parseOverlayText(v);
    } else if (k === "resources" || k === "setId") {
      throw new Error("resources are chosen by tag beside the settings, not inside them");
    } else {
      throw new Error(`${k} is not an edit setting`);
    }
  }
  for (const k of ["keep", "drop", "captionFixes", "layers"] as const) if (out[k] && !out[k]!.length) delete out[k];
  if (out.overlayText && !Object.keys(out.overlayText).length) delete out.overlayText;
  return out;
}

/**
 * Bump when the editing itself changes, so earlier results aren't reused.
 * 2: sound tags like "(upbeat music)" and song lyrics no longer count as speech.
 */
const EDIT_VERSION = 2;

/** Source hash plus a hash of the settings: the same file with the same settings is edited once. */
export function editKey(sourceSha: string, s: EditSettings): string {
  const entries: [string, unknown][] = SWITCHES.slice().sort().map((k) => [k, s[k]]);
  // Only when used, so every edit made before these existed keeps its key (and its cached file).
  for (const k of ["captionFixes", "drop", "keep"] as const) if (s[k]?.length) entries.push([k, s[k]]);
  if (s.look) entries.push(["look", s.look]);
  if (s.instructions) entries.push(["instructions", s.instructions]);
  if (s.layers?.length) entries.push(["layers", s.layers]);
  if (s.overlayText && Object.keys(s.overlayText).length) entries.push(["overlayText", s.overlayText]);
  // The file's hash, not its path or id: the same file under another tag is the same edit.
  if (s.resources?.length) entries.push(["resources", s.resources.map((r) => [r.id, r.sha256, r.as])]);
  const canonical = JSON.stringify([EDIT_VERSION, ...entries]);
  return `${sourceSha}-${createHash("sha256").update(canonical).digest("hex").slice(0, 16)}`;
}
