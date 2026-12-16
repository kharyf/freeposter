// A Pure Gameplay edit's source: not a video but a small manifest of the footage files (each fixed by sha256), the
// script and the voice, whether it's a raw cut (one footage file from its start, no voice) and the card it ends on.
// Its hash is the edit's source hash, so the same footage, script, voice and card make the same edit. A manifest from
// before raw cuts and end cards has neither field: it's narrated, with no card.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { GameplayScript } from "../../campaigns/gameplay-script.ts";
import { dataDir } from "../../config.ts";
import type { EndCardSpec, FootageFile } from "./directives.ts";

export interface ManifestEndCard extends EndCardSpec { imageSha256: string }
export interface GameplayManifest {
  kind: "pure-gameplay";
  footage: FootageFile[];
  script: GameplayScript;
  voice: string;
  /** absent: narrated */
  cut?: "narrated" | "raw";
  /** a raw cut: the footage file (sha256) played from its start to `end` seconds */
  raw?: { file: string; end: number };
  /** absent or null: no card */
  endCard?: ManifestEndCard | null;
}

export function writeGameplayManifest(m: GameplayManifest): { path: string; sha256: string } {
  const body = JSON.stringify(m);
  const sha256 = createHash("sha256").update(body).digest("hex");
  const dir = join(dataDir, "edits", "sources");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${sha256.slice(0, 16)}.gameplay.json`);
  writeFileSync(path, body);
  return { path, sha256 };
}

export function readGameplayManifest(path: string): GameplayManifest {
  let m: GameplayManifest;
  try { m = JSON.parse(readFileSync(path, "utf8")); } catch (err) { throw new Error(`the Pure Gameplay manifest can't be read: ${(err as Error).message}`); }
  const complete = m?.kind === "pure-gameplay" && Array.isArray(m.footage) && Array.isArray(m.script?.lines) && typeof m.voice === "string"
    && (m.cut === "raw"
      ? m.footage.some((f) => f.sha256 === m.raw?.file) && typeof m.raw?.end === "number" && m.raw.end > 0
      : (m.cut === undefined || m.cut === "narrated") && m.script.lines.length > 0);
  if (!complete) throw new Error("the Pure Gameplay manifest is incomplete");
  return m;
}
