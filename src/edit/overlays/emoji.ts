// Emoji for overlays. libass can't draw colour emoji, so an emoji layer is drawn as a Noto Emoji picture instead.
// Each picture is fetched once from GitHub and kept in data/emoji, so later renders work offline.
import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { dataDir } from "../../config.ts";
import { imageKind } from "../styles.ts";

export type Fetcher = (url: string) => Promise<{ ok: boolean; arrayBuffer(): Promise<ArrayBuffer> }>;

/** Pinned to a release tag so the pictures never change under us. */
const NOTO_BASE = "https://raw.githubusercontent.com/googlefonts/noto-emoji/v2.047/png/512";

/** The file name Noto uses for an emoji: its codepoints in hex joined by "_", without the invisible
 *  "show as emoji" selector (U+FE0F), which Noto leaves out of its names. */
export function emojiCodepoints(emoji: string): string {
  return [...emoji].map((c) => c.codePointAt(0)!).filter((cp) => cp !== 0xfe0f).map((cp) => cp.toString(16)).join("_");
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
    const res = await fetcher(`${NOTO_BASE}/emoji_u${codes}.png`);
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
