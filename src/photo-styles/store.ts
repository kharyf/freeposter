// Saved Photo Styles, global, in the pref photo.styles. Deleted ones are kept (hidden), as with editing styles.
import { randomBytes } from "node:crypto";
import type { Store } from "../db.ts";
import { needsEdit, parseSlides, type PhotoStyle } from "./model.ts";

const PREF = "photo.styles";
const MAX_NAME = 60;
const MAX_DESCRIPTION = 500;
const MAX_PROMPT = 2000;

interface Saved extends PhotoStyle { deleted?: boolean }

const all = (store: Store) => store.pref<Saved[]>(PREF) ?? [];
const view = ({ deleted: _deleted, ...s }: Saved): PhotoStyle => s;

/** Live styles, oldest first. */
export const listPhotoStyles = (store: Store): PhotoStyle[] => all(store).filter((s) => !s.deleted).map(view);

/** Any style by id, deleted ones included. */
export function getPhotoStyle(store: Store, id: string): PhotoStyle | undefined {
  const s = all(store).find((x) => x.id === id);
  return s && view(s);
}

function text(what: string, v: unknown, max: number): string {
  if (typeof v !== "string") throw new Error(`a Photo Style's ${what} must be text`);
  const t = v.trim();
  if (t.length > max) throw new Error(`a Photo Style's ${what} is at most ${max} characters`);
  return t;
}

function checkName(list: Saved[], name: unknown, self?: string): string {
  const n = text("name", name, MAX_NAME).replace(/\s+/g, " ");
  if (!n) throw new Error("give the Photo Style a name");
  if (list.some((s) => !s.deleted && s.id !== self && s.name.toLowerCase() === n.toLowerCase())) throw new Error(`there's already a Photo Style called ${n}`);
  return n;
}

function newId(list: Saved[]): string {
  for (;;) {
    const id = `ps_${randomBytes(4).toString("hex")}`;
    if (!list.some((s) => s.id === id)) return id;
  }
}

function checkPrompt(prompt: string, slides: PhotoStyle["slides"]) {
  if (needsEdit(slides) && !prompt) throw new Error("a style with an edited slide needs a prompt");
}

export function addPhotoStyle(store: Store, input: { name: string; description?: string; prompt?: string; slides: unknown }): PhotoStyle {
  const list = all(store);
  const name = checkName(list, input.name);
  const description = text("description", input.description ?? "", MAX_DESCRIPTION);
  const prompt = text("prompt", input.prompt ?? "", MAX_PROMPT);
  const slides = parseSlides(input.slides, { allowResource: false });
  checkPrompt(prompt, slides);
  const style: Saved = { id: newId(list), name, description, prompt, slides, createdAt: Date.now() };
  store.setPref(PREF, [...list, style]);
  return view(style);
}

export function updatePhotoStyle(store: Store, id: string, input: Partial<{ name: string; description: string; prompt: string; slides: unknown }>): PhotoStyle {
  const list = all(store);
  const s = list.find((x) => x.id === id && !x.deleted);
  if (!s) throw new Error("no such Photo Style");
  const next: Saved = { ...s };
  if (input.name !== undefined) next.name = checkName(list, input.name, id);
  if (input.description !== undefined) next.description = text("description", input.description, MAX_DESCRIPTION);
  if (input.prompt !== undefined) next.prompt = text("prompt", input.prompt, MAX_PROMPT);
  if (input.slides !== undefined) next.slides = parseSlides(input.slides, { allowResource: false });
  checkPrompt(next.prompt, next.slides);
  store.setPref(PREF, list.map((x) => (x === s ? next : x)));
  return view(next);
}

/** False when there's no such live style. */
export function deletePhotoStyle(store: Store, id: string): boolean {
  const list = all(store);
  const s = list.find((x) => x.id === id && !x.deleted);
  if (!s) return false;
  s.deleted = true;
  store.setPref(PREF, list);
  return true;
}
