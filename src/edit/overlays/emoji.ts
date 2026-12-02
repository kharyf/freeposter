// Emoji for overlays. libass can't draw colour emoji, so an emoji layer is drawn as a Noto Emoji picture instead.
// Each picture is fetched once from the jsDelivr CDN (Noto Emoji on GitHub) and kept in data/emoji, so later renders work offline.
import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { dataDir } from "../../config.ts";
import { imageKind } from "../styles.ts";

export type Fetcher = (url: string) => Promise<{ ok: boolean; arrayBuffer(): Promise<ArrayBuffer> }>;

/** Pinned to a release tag so the pictures never change under us. */
const NOTO_BASE = "https://cdn.jsdelivr.net/gh/googlefonts/noto-emoji@v2.047/png/512";

/** The file name Noto uses for an emoji: its codepoints in hex (at least 4 digits: "00a9", "0023_20e3") joined by "_".
 *  The invisible "show as emoji" selector (U+FE0F) is left out unless keepFe0f, since most Noto names omit it. */
export function emojiCodepoints(emoji: string, keepFe0f = false): string {
  return [...emoji].map((c) => c.codePointAt(0)!).filter((cp) => keepFe0f || cp !== 0xfe0f).map((cp) => cp.toString(16).padStart(4, "0")).join("_");
}

/** The cached picture's path, fetching it on first use. Null when it can't be had (offline, unknown emoji): a miss
 *  is not remembered, so the next edit simply tries again. The request carries nothing but the codepoints. */
export async function emojiPng(emoji: string, fetcher: Fetcher = (url) => fetch(url, { signal: AbortSignal.timeout(10000) })): Promise<string | null> {
  const codes = emojiCodepoints(emoji);
  if (!codes) return null;
  const dir = join(dataDir, "emoji");
  const file = join(dir, `${codes}.png`);
  if (existsSync(file)) return file;
  try {
    let res = await fetcher(`${NOTO_BASE}/emoji_u${codes}.png`);
    // A few ZWJ sequences (e.g. heart on fire) keep the selector in Noto's file names, so retry once with it.
    // The picture is still cached under the stripped name, which is what the lookup above checks.
    if (!res.ok && emoji.includes(String.fromCodePoint(0xfe0f))) res = await fetcher(`${NOTO_BASE}/emoji_u${emojiCodepoints(emoji, true)}.png`);
    if (!res.ok) return null;
    const bytes = Buffer.from(await res.arrayBuffer());
    if (imageKind(bytes) !== "png") return null; // an error page is not a picture
    mkdirSync(dir, { recursive: true });
    // Written under a unique name and renamed, so two fetches of the same emoji can't leave a half-written file.
    const part = `${file}.${randomUUID()}.part`;
    try {
      writeFileSync(part, bytes);
      renameSync(part, file);
    } catch (e) {
      try { unlinkSync(part); } catch { /* nothing to clean up */ }
      throw e;
    }
    return file;
  } catch {
    return null;
  }
}
