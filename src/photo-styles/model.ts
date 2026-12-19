// Photo Styles: saved carousel recipes. A style is a WanGP image-edit prompt plus slides, each slide an image source
// and the overlay layers drawn on it.
import { parseLayers, type Layer } from "../edit/overlays/layers.ts";

export type SlideSource =
  | { kind: "edited" } | { kind: "original" }
  | { kind: "zoom"; of: number; percent: number }
  | { kind: "resource"; resourceId: number };
export interface PhotoSlide { source: SlideSource; layers: Layer[] }
export interface PhotoStyle { id: string; name: string; description: string; prompt: string; slides: PhotoSlide[]; createdAt: number }

export const MAX_SLIDES = 35;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function parseSource(raw: unknown, index: number, allowResource: boolean): SlideSource {
  if (!isObject(raw)) throw new Error("source must be an object with a kind");
  switch (raw.kind) {
    case "edited": return { kind: "edited" };
    case "original": return { kind: "original" };
    case "zoom": {
      const of = raw.of, percent = raw.percent;
      if (typeof of !== "number" || !Number.isInteger(of) || of < 0 || of >= index) throw new Error("a zoom must be of an earlier slide");
      if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 10 || percent > 100) throw new Error("a zoom's percent must be 10 to 100");
      return { kind: "zoom", of, percent };
    }
    case "resource": {
      if (!allowResource) throw new Error("a style can't hold a specific image; use the edited or original photo");
      const id = raw.resourceId;
      if (typeof id !== "number" || !Number.isInteger(id) || id < 0) throw new Error("a resource source needs a resourceId");
      return { kind: "resource", resourceId: id };
    }
    default: throw new Error("source kind must be edited, original, zoom or resource");
  }
}

/** Checks a list of slides. Throws an Error with a plain message; slide errors start "slide <n>: ". allowResource: false for saved styles. */
export function parseSlides(raw: unknown, o: { allowResource: boolean }): PhotoSlide[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_SLIDES) throw new Error(`a carousel takes 1 to ${MAX_SLIDES} slides`);
  return raw.map((s, i) => {
    try {
      if (!isObject(s)) throw new Error("a slide must be an object with a source and layers");
      const source = parseSource(s.source, i, o.allowResource);
      const layers = parseLayers(s.layers ?? []).map((l): Layer => ({ ...l, start: 0, end: null, fadeSec: 0 }));
      return { source, layers };
    } catch (err) {
      throw new Error(`slide ${i + 1}: ${(err as Error).message}`);
    }
  });
}

/** Whether any slide uses the edited photo, so the style needs its prompt. */
export const needsEdit = (slides: PhotoSlide[]): boolean => slides.some((s) => s.source.kind === "edited");

/**
 * Whether a WanGP image-edit model takes reference images after the photo (image_refs with "KI": the first image is the
 * subject, the rest people or objects). Checked in WanGP's models/qwen (qwen_image_edit*: the plus models take them
 * natively, the first stitches them) and flux kontext, which declares "KI" too.
 */
export function modelTakesReferences(model: string): boolean {
  return /qwen_image_edit|kontext/i.test(model);
}
