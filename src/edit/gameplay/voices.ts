// The KittenTTS voices Pure Gameplay may use, chosen in Setup, and the one used when a row names none (a campaign
// rotates through the list instead). A row or an agent can only name a voice on this list.
import type { Store } from "../../db.ts";

const VOICES_PREF = "gameplay.voices";
const DEFAULT_PREF = "gameplay.defaultVoice";
/** KittenTTS's own default voice, used until the user picks. */
export const KITTEN_DEFAULT_VOICE = "expr-voice-2-f";

export function allowedVoices(store: Store): { voices: string[]; defaultVoice: string } {
  const voices = store.pref<string[]>(VOICES_PREF);
  const defaultVoice = store.pref<string>(DEFAULT_PREF);
  if (!voices?.length || !defaultVoice || !voices.includes(defaultVoice)) return { voices: [KITTEN_DEFAULT_VOICE], defaultVoice: KITTEN_DEFAULT_VOICE };
  return { voices, defaultVoice };
}

/** Saves the voices (from KittenTTS's `presets`) and the default. Null when saved, else why not. */
export function setAllowedVoices(store: Store, presets: string[], v: { voices: unknown; defaultVoice: unknown }): string | null {
  if (!Array.isArray(v.voices) || !v.voices.every((x) => typeof x === "string")) return "voices must be a list of KittenTTS voice names";
  const voices = [...new Set(v.voices as string[])];
  if (!voices.length) return "pick at least one voice";
  const unknown = voices.find((x) => !presets.includes(x));
  if (unknown) return `${unknown} isn't a KittenTTS voice; the voices are ${presets.join(", ")}`;
  if (typeof v.defaultVoice !== "string" || !voices.includes(v.defaultVoice)) return "the default voice must be one of the voices picked";
  store.setPref(VOICES_PREF, voices);
  store.setPref(DEFAULT_PREF, v.defaultVoice);
  return null;
}

/**
 * The allowed voice used least recently, from `recent` (newest first): one never used comes first, in the allowed
 * list's order; otherwise the one whose latest use is oldest.
 */
export function leastRecentVoice(allowed: string[], recent: string[]): string {
  let best = allowed[0];
  let bestAge = -1;
  for (const v of allowed) {
    const at = recent.indexOf(v);
    const age = at === -1 ? Infinity : at;
    if (age > bestAge) { best = v; bestAge = age; }
  }
  return best;
}

/**
 * The voice to speak in: the one asked for (it must be allowed); else, given the voices used lately (newest first),
 * the allowed one used least recently; else the default.
 */
export function pickVoice(store: Store, asked: string | null, recent?: string[]): string {
  const { voices, defaultVoice } = allowedVoices(store);
  if (asked === null) return recent ? leastRecentVoice(voices, recent) : defaultVoice;
  if (!voices.includes(asked)) throw new Error(`voice ${asked} isn't one Pure Gameplay may use; allowed: ${voices.join(", ")}`);
  return asked;
}
