// Photo Styles' edits: one base photo and a saved prompt ("Wrap the subject of this image in bubble wrap") run
// through WanGP's image-edit model, headless, with the same runner as campaign shots (produce/adapters/wan.ts).
// Kept edits live in data/photo-styles/edits/<key>.png so an unchanged photo, prompt and model isn't edited twice.
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { dataDir } from "../config.ts";
import { newestFile, ownSettings, runWanGP, wanCommand } from "../produce/adapters/wan.ts";
import { Fatal } from "../produce/adapters/errors.ts";
import { wangpDir, wangpImageEditModel } from "../produce/tools.ts";
import { coverImage } from "./images.ts";

export interface EditOptions {
  dir?: () => string;
  /** the model id (default: the image-edit slot from Setup) */
  model?: () => string;
  /** how to run WanGP with these arguments (default: its venv Python + wgp.py) */
  command?: (args: string[]) => { bin: string; args: string[] };
  signal: AbortSignal;
  onProgress?: (fraction: number) => void;
  /** reference images tagged in the prompt, sent after the photo (the prompt calls them image 2, image 3…) */
  refs?: string[];
  /** deletes the work folder (default: rmSync recursive); a failure is logged, never thrown */
  remove?: (path: string) => void;
}

/** Kept edits older than this are deleted when a job starts. */
const KEEP_MS = 30 * 24 * 3600_000;
const editsDir = () => join(dataDir, "photo-styles", "edits");

/** sha256 of the base photo's sha256, the prompt, the model and any reference images' sha256s: the same always give the same kept edit. */
export const editKey = (baseSha: string, prompt: string, model: string, refShas: string[] = []) =>
  createHash("sha256").update(`${baseSha}\n${prompt}\n${model}${refShas.length ? `\n${refShas.join(",")}` : ""}`).digest("hex");

export const keptEditPath = (key: string) => join(editsDir(), `${key}.png`);

/** Runs WanGP on base with prompt; writes outPath (1080×1920 PNG via coverImage). Throws Fatal with WanGP's tail. */
export async function editImage(base: string, prompt: string, outPath: string, o: EditOptions): Promise<void> {
  const model = (o.model ?? wangpImageEditModel)();
  if (!model) throw new Fatal("set a WanGP image-edit model in Setup");
  const dir = o.dir ?? wangpDir;
  const d = dir();
  // Checked with --dry-run against WanGP at C:\src\WanGP (qwen_image_edit_plus2_20B, 2026-12-02): the photo goes in
  // image_refs with video_prompt_type "KI", "the conditional image is the main subject / landscape" (the
  // image_ref_choices in models/qwen/qwen_handler.py; flux kontext declares "KI" too). image_mode 1 asks for an image,
  // and background removal stays off so the photo is edited whole.
  const settings: Record<string, unknown> = {
    ...ownSettings(d, model),
    model_type: model,
    prompt,
    image_mode: 1,
    image_refs: [resolve(base), ...(o.refs ?? []).map((r) => resolve(r))],
    video_prompt_type: "KI",
    remove_background_images_ref: 0,
    seed: -1,
    batch_size: 1,
    repeat_generation: 1,
    resolution: "720x1280",
    output_filename: "edit",
  };
  const workDir = mkdtempSync(join(tmpdir(), "freeposter-edit-"));
  try {
    const tail = await runWanGP({
      dir: d, command: o.command ?? wanCommand(dir), settings, workDir, settingsName: "wan-edit-settings.json",
      label: "image edit", signal: o.signal, onProgress: o.onProgress,
    });
    const image = newestFile(workDir, /^edit.*\.(png|jpe?g|webp)$/i);
    if (!image) throw new Fatal(`image edit: WanGP finished but wrote no image:\n${tail}`);
    await coverImage(image, outPath);
  } finally {
    // A cancelled WanGP whose process tree is still exiting, or antivirus, can hold a file (EBUSY on Windows). Thrown
    // from here it would replace WanGP's own error or fail an edit that succeeded, so it's only logged.
    try { (o.remove ?? ((p: string) => rmSync(p, { recursive: true, force: true })))(workDir); }
    catch (err) { console.error(`photo styles: couldn't remove ${workDir}: ${(err as Error).message}`); }
  }
}

/** Deletes kept edits older than 30 days. */
export function cleanOldEdits(now = Date.now()): void {
  let names: string[];
  try { names = readdirSync(editsDir()); } catch { return; }
  for (const name of names) {
    const path = join(editsDir(), name);
    try { if (now - statSync(path).mtimeMs > KEEP_MS) rmSync(path, { force: true }); } catch { /* gone already */ }
  }
}
