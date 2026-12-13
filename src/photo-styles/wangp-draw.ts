// New subjects for campaign rows with a Photo Style: one prompt drawn by WanGP's text-to-image model, headless, with the
// same runner as campaign shots and Photo Styles' edits (produce/adapters/wan.ts). A fresh seed every time, so no two
// draws are the same picture.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newestFile, ownSettings, runWanGP, wanCommand } from "../produce/adapters/wan.ts";
import { Fatal } from "../produce/adapters/errors.ts";
import { wangpDir, wangpImageModel } from "../produce/tools.ts";
import { coverImage } from "./images.ts";
import type { EditOptions } from "./wangp-edit.ts";

export interface DrawOptions extends EditOptions {
  /** the seed (default: a new random one, 1 to 2^31-1) */
  seed?: number;
}

const randomSeed = () => 1 + Math.floor(Math.random() * (2 ** 31 - 1));

/** Draws prompt with WanGP; writes outPath (1080×1920 PNG via coverImage) and returns the seed used. Throws Fatal with WanGP's tail. */
export async function drawImage(prompt: string, outPath: string, o: DrawOptions): Promise<{ seed: number }> {
  const model = (o.model ?? wangpImageModel)();
  if (!model) throw new Fatal("set a WanGP text-to-image model in Setup");
  const dir = o.dir ?? wangpDir;
  const d = dir();
  const seed = o.seed ?? randomSeed();
  const settings: Record<string, unknown> = {
    ...ownSettings(d, model),
    model_type: model,
    prompt,
    image_mode: 1,
    seed,
    batch_size: 1,
    repeat_generation: 1,
    resolution: "720x1280",
    output_filename: "draw",
  };
  const workDir = mkdtempSync(join(tmpdir(), "freeposter-draw-"));
  try {
    const tail = await runWanGP({
      dir: d, command: o.command ?? wanCommand(dir), settings, workDir, settingsName: "wan-draw-settings.json",
      label: "image draw", signal: o.signal, onProgress: o.onProgress,
    });
    const image = newestFile(workDir, /^draw.*\.(png|jpe?g|webp)$/i);
    if (!image) throw new Fatal(`image draw: WanGP finished but wrote no image:\n${tail}`);
    await coverImage(image, outPath);
    return { seed };
  } finally {
    // As in editImage: a file still held by an exiting WanGP must not replace its error or fail a finished draw.
    try { (o.remove ?? ((p: string) => rmSync(p, { recursive: true, force: true })))(workDir); }
    catch (err) { console.error(`photo styles: couldn't remove ${workDir}: ${(err as Error).message}`); }
  }
}
