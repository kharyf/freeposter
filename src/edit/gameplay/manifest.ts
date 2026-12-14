// A Pure Gameplay edit's source: not a video but a small manifest of the footage files (each fixed by sha256), the
// script and the voice. Its hash is the edit's source hash, so the same footage, script and voice make the same edit.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { GameplayScript } from "../../campaigns/gameplay-script.ts";
import { dataDir } from "../../config.ts";
import type { FootageFile } from "./directives.ts";

export interface GameplayManifest { kind: "pure-gameplay"; footage: FootageFile[]; script: GameplayScript; voice: string }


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
  if (m?.kind !== "pure-gameplay" || !Array.isArray(m.footage) || !Array.isArray(m.script?.lines) || typeof m.voice !== "string") {
    throw new Error("the Pure Gameplay manifest is incomplete");
  }
  return m;
}
