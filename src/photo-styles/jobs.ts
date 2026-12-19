// Photo Style jobs: one photo and a style's slides become 1080x1920 JPEG slides. The WanGP edit (when a slide uses
// it) waits for the GPU lane and is kept under data/photo-styles/edits, so the same photo, prompt and model is edited
// once. Jobs live in memory; their files sit in data/photo-styles/jobs/<id>/ and both go 24 h after the job settles.
import { createHash, randomUUID } from "node:crypto";
import { TAG_START } from "../mentions.ts";
import { fetchExternal } from "../resources/external-fetch.ts";
import { ExternalStore } from "../resources/external.ts";
import { defaultSetId } from "../accounts.ts";
import type { Store } from "../db.ts";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, utimesSync } from "node:fs";
import { dirname, join } from "node:path";
import { dataDir } from "../config.ts";
import type { Fetcher } from "../edit/overlays/emoji.ts";
import type { Layer } from "../edit/overlays/layers.ts";
import { assetPath } from "../edit/overlays/library.ts";
import { wangpImageEditModel } from "../produce/tools.ts";
import type { Resource, ResourceStore } from "../resources/store.ts";
import { coverImage, drawSlide, zoomImage } from "./images.ts";
import { needsEdit, parseSlides, type PhotoSlide } from "./model.ts";
import { cleanOldEdits, editImage, editKey, keptEditPath } from "./wangp-edit.ts";

export type JobState = "waiting-gpu" | "editing" | "drawing" | "ready" | "failed" | "cancelled";
export interface JobView { id: string; state: JobState; progress: number; error: string | null; notes: string[]; slides: number; editReused: boolean }
export interface MakeInput { setId: number; photoResourceId: number; styleName: string; prompt: string; slides: unknown; editAgain?: boolean }
export interface JobDeps {
  resources: ResourceStore;
  /** the store, for external resources tagged in a prompt (without it only the account set's resources are found) */
  store?: Store;
  gpu: <T>(fn: () => Promise<T>, o: { signal: AbortSignal; onWaiting?: (w: boolean) => void }) => Promise<T>;
  edit?: typeof editImage;
  /** the image-edit model id (default: the Setup slot) */
  model?: () => string;
  /** where job folders go (default: data/photo-styles/jobs) */
  dir?: string;
  fetcher?: Fetcher;
  /** the clock, for dropping settled jobs (default: Date.now) */
  now?: () => number;
  /** deletes a folder and everything in it (default: rmSync recursive); a failure is logged, never thrown */
  remove?: (path: string) => void;
}

/** How long a settled job and its slides are kept. */
const KEEP_MS = 24 * 3600_000;
const SETTLED: JobState[] = ["ready", "failed", "cancelled"];

interface Job {
  view: JobView;
  dir: string;
  setId: number;
  name: string;
  controller: AbortController;
  settledAt: number | null;
  timer?: NodeJS.Timeout;
  /** each slide's image before its overlays, kept while the job is (for the overlay editor's background) */
  pre: string[];
  /** the resources the first Use these added; later calls return them instead of adding the slides again */
  used?: Resource[];
}

const sha256File = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const tryUnlink = (path: string) => { try { unlinkSync(path); } catch { /* not there */ } };

export class PhotoStyleJobs {
  private deps: JobDeps;
  private root: string;
  private now: () => number;
  private jobs = new Map<string, Job>();
  /** Use these calls run one at a time, so two of them can't pick the same free tag. */
  private useChain: Promise<unknown> = Promise.resolve();

  constructor(deps: JobDeps) {
    this.deps = deps;
    this.root = deps.dir ?? join(dataDir, "photo-styles", "jobs");
    this.now = deps.now ?? Date.now;
    // Jobs are in memory only, so folders left from an earlier run belong to no job.
    this.removeDir(this.root);
  }

  /** Checks everything that can be checked now (throws Error with a plain message), then makes the slides in the background. */
  make(input: MakeInput): JobView {
    this.prune();
    const { resources } = this.deps;
    const slides = parseSlides(input.slides, { allowResource: true });
    const photo = resources.get(input.photoResourceId);
    if (!photo || photo.deletedAt !== null) throw new Error("the photo was deleted");
    if (photo.setId !== input.setId) throw new Error("that photo isn't in this account set");
    if (photo.kind !== "image") throw new Error("the photo isn't an image");
    const sources = slides.map((s, i): Resource | null => {
      if (s.source.kind !== "resource") return null;
      const r = resources.get(s.source.resourceId);
      if (!r || r.deletedAt !== null) throw new Error(`slide ${i + 1}: that image was deleted`);
      if (r.setId !== input.setId) throw new Error(`slide ${i + 1}: that image isn't in this account set`);
      if (r.kind !== "image") throw new Error(`slide ${i + 1}: that resource isn't an image`);
      return r;
    });
    const edit = needsEdit(slides);
    const prompt = input.prompt.trim();
    let model = "";
    if (edit) {
      if (!prompt) throw new Error("a style with an edited slide needs a prompt");
      model = (this.deps.model ?? wangpImageEditModel)();
      if (!model) throw new Error("set a WanGP image-edit model in Setup");
    }

    const id = randomUUID();
    const job: Job = {
      view: { id, state: edit ? "editing" : "drawing", progress: 0, error: null, notes: [], slides: slides.length, editReused: false },
      dir: join(this.root, id),
      setId: input.setId,
      name: `${input.styleName.trim()} – ${photo.tag}`,
      controller: new AbortController(),
      settledAt: null,
      pre: [],
    };
    this.jobs.set(id, job);
    this.run(job, photo.path, sources, slides, edit ? { prompt, model, again: !!input.editAgain } : null)
      .catch((err) => console.error(`photo style job ${id}: ${(err as Error).message}`));
    return { ...job.view, notes: [...job.view.notes] };
  }

  /**
   * Runs a style on an image file (a campaign's freshly drawn subject) and copies its slides into outDir as
   * slide-1.jpg, slide-2.jpg…, returning their paths in slide order. The edit always runs again and is never kept, so
   * no picture is reused. Rejects with the job's error, or an AbortError when signal aborts. The job is dropped once it
   * settles: outDir holds the only copy.
   */
  async renderFile(photoPath: string, style: { name: string; prompt: string; slides: unknown }, o: { signal: AbortSignal; outDir: string }): Promise<string[]> {
    const abortError = () => Object.assign(new Error("cancelled"), { name: "AbortError" });
    if (o.signal.aborted) throw abortError();
    const slides = parseSlides(style.slides, { allowResource: false });
    const edit = needsEdit(slides);
    const prompt = style.prompt.trim();
    let model = "";
    if (edit) {
      if (!prompt) throw new Error("a style with an edited slide needs a prompt");
      model = (this.deps.model ?? wangpImageEditModel)();
      if (!model) throw new Error("set a WanGP image-edit model in Setup");
    }
    const id = randomUUID();
    const job: Job = {
      view: { id, state: edit ? "editing" : "drawing", progress: 0, error: null, notes: [], slides: slides.length, editReused: false },
      dir: join(this.root, id), setId: 0, name: style.name.trim(), controller: new AbortController(), settledAt: null, pre: [],
    };
    this.jobs.set(id, job);
    const stop = () => job.controller.abort();
    o.signal.addEventListener("abort", stop, { once: true });
    try {
      await this.run(job, photoPath, slides.map(() => null), slides, edit ? { prompt, model, again: true, keep: false } : null);
      if (job.view.state === "cancelled") throw abortError();
      if (job.view.state !== "ready") throw new Error(job.view.error ?? "the Photo Style failed");
      mkdirSync(o.outDir, { recursive: true });
      return slides.map((_, i) => {
        const to = join(o.outDir, `slide-${i + 1}.jpg`);
        copyFileSync(join(job.dir, `slide-${i + 1}.jpg`), to);
        return to;
      });
    } finally {
      o.signal.removeEventListener("abort", stop);
      this.drop(id);
    }
  }

  get(id: string): JobView | undefined {
    this.prune();
    const job = this.jobs.get(id);
    return job && { ...job.view, notes: [...job.view.notes] };
  }

  /** The n-th slide (0-based) of a ready job, else null. */
  slidePath(id: string, n: number): string | null {
    const job = this.jobs.get(id);
    if (!job || job.view.state !== "ready" || !Number.isInteger(n) || n < 0 || n >= job.view.slides) return null;
    return join(job.dir, `slide-${n + 1}.jpg`);
  }

  /** The n-th slide's (0-based) image before its overlays (a 1080x1920 PNG), of a ready job, else null. */
  prePath(id: string, n: number): string | null {
    const job = this.jobs.get(id);
    if (!job || job.view.state !== "ready" || !Number.isInteger(n) || n < 0 || n >= job.view.slides) return null;
    return job.pre[n] ?? null;
  }

  /** Stops a job that hasn't settled (waiting for the GPU, editing or drawing). False when there's nothing to stop. */
  cancel(id: string): boolean {
    const job = this.jobs.get(id);
    if (!job || SETTLED.includes(job.view.state) || job.controller.signal.aborted) return false;
    job.controller.abort();
    return true;
  }

  /** Adds a ready job's slides to its account set as image resources, in slide order. Once: a later call returns the
   *  resources the first one added (a double click or a retry never adds the set twice). */
  use(id: string): Promise<Resource[]> {
    const next = this.useChain.then(() => this.addSlides(id));
    this.useChain = next.catch(() => {});
    return next;
  }

  private async addSlides(id: string): Promise<Resource[]> {
    const job = this.jobs.get(id);
    if (!job) throw new Error("no such job");
    if (job.view.state !== "ready") throw new Error("the slides aren't ready");
    if (job.used) return [...job.used];
    const added: Resource[] = [];
    for (let i = 0; i < job.view.slides; i++) {
      const name = `${job.name} – ${i + 1}`;
      const temp = join(job.dir, `.use-${randomUUID()}.jpg`);
      copyFileSync(join(job.dir, `slide-${i + 1}.jpg`), temp);
      const r = await this.deps.resources.addFile(job.setId, temp, `${name}.jpg`, { name });
      if (typeof r === "string") throw new Error(`slide ${i + 1}: ${r}`);
      added.push(r);
    }
    job.used = added;
    return [...added];
  }

  /**
   * The prompt WanGP gets: each tagged image becomes "image 2", "image 3"… (sent as reference images after the photo),
   * each tagged text resource its words. A string is why it can't be used.
   */
  private async promptInputs(prompt: string, setId: number): Promise<{ prompt: string; refs: { path: string; sha256: string }[] } | string> {
    const refs: { path: string; sha256: string }[] = [];
    const set = setId || (this.deps.store ? defaultSetId(this.deps.store) : 1);
    const ext = this.deps.store ? new ExternalStore(this.deps.store) : null;
    let out = "";
    let last = 0;
    for (const m of prompt.matchAll(new RegExp(`(${TAG_START.source})@([a-z0-9][a-z0-9-]{0,31})(?![a-z0-9-])`, "gi"))) {
      const tag = m[2].toLowerCase();
      let words: string | null = null;
      const r = this.deps.resources.byTag(set, tag);
      if (r?.kind === "text") words = readFileSync(r.path, "utf8").trim();
      else if (r?.kind === "image") { refs.push({ path: r.path, sha256: r.sha256 }); words = `image ${refs.length + 1}`; }
      else if (r) return `@${tag} is ${r.kind}: a Photo Style prompt takes images and text resources`;
      else {
        const row = ext?.bySlug(tag);
        if (!row) return `no resource tagged @${tag}`;
        if (row.type !== "image") return `@${tag} is ${row.type}: a Photo Style prompt takes images and text resources`;
        const files = await fetchExternal(this.deps.store!, row);
        if (typeof files === "string") return files;
        refs.push({ path: files[0].path, sha256: files[0].sha256 });
        words = `image ${refs.length + 1}`;
      }
      out += prompt.slice(last, m.index! + m[1].length) + words;
      last = m.index! + m[0].length;
    }
    return { prompt: out + prompt.slice(last), refs };
  }

  private async run(job: Job, photoPath: string, sources: (Resource | null)[], slides: PhotoSlide[], edit: { prompt: string; model: string; again: boolean; keep?: boolean } | null) {
    const { signal } = job.controller;
    const view = job.view;
    const stopIfCancelled = () => { if (signal.aborted) throw Object.assign(new Error("cancelled"), { name: "AbortError" }); };
    try {
      cleanOldEdits();
      mkdirSync(job.dir, { recursive: true });
      const base = join(job.dir, "base.png");
      await coverImage(photoPath, base);
      stopIfCancelled();

      const edited = join(job.dir, "edited.png");
      let drawFrom = 0;
      if (edit) {
        const inputs = await this.promptInputs(edit.prompt, job.setId);
        if (typeof inputs === "string") throw new Error(inputs);
        const kept = keptEditPath(editKey(sha256File(base), inputs.prompt, edit.model, inputs.refs.map((r) => r.sha256)));
        if (!edit.again && existsSync(kept)) {
          copyFileSync(kept, edited);
          view.editReused = true;
          // Kept edits expire 30 days after their last use, not their making, so a series used every day keeps its edit.
          try { const t = new Date(); utimesSync(kept, t, t); }
          catch (err) { console.error(`photo styles: couldn't refresh ${kept}: ${(err as Error).message}`); }
        } else {
          // WanGP writes into the job folder; only a finished edit is copied in beside the kept ones and renamed
          // into place, so a failed or cancelled edit never leaves a kept file.
          await this.deps.gpu(async () => {
            view.state = "editing";
            await (this.deps.edit ?? editImage)(base, inputs.prompt, edited, {
              model: () => edit.model, signal, refs: inputs.refs.map((r) => r.path),
              onProgress: (f) => { view.progress = Math.max(0, Math.min(1, f)) * 0.8; },
            });
          }, { signal, onWaiting: (w) => { view.state = w ? "waiting-gpu" : "editing"; } });
          stopIfCancelled();
          if (edit.keep !== false) {
            mkdirSync(dirname(kept), { recursive: true });
            const part = `${kept}.${randomUUID()}.part`;
            try {
              copyFileSync(edited, part);
              renameSync(part, kept);
            } finally { tryUnlink(part); }
          }
          drawFrom = 0.8;
        }
      }

      view.state = "drawing";
      view.progress = drawFrom;
      const pre: string[] = [];
      for (const [i, slide] of slides.entries()) {
        stopIfCancelled();
        const s = slide.source;
        let image: string;
        if (s.kind === "edited") image = edited;
        else if (s.kind === "original") image = base;
        else {
          image = join(job.dir, `pre-${i + 1}.png`);
          if (s.kind === "zoom") await zoomImage(pre[s.of], s.percent, image);
          else await coverImage(sources[i]!.path, image);
        }
        pre.push(image);
        const layers: Layer[] = [];
        for (const [li, l] of slide.layers.entries()) {
          if (l.type === "image" && !assetPath(l.asset)) view.notes.push(`slide ${i + 1}: layer ${li + 1}'s library image was deleted, so it was left out`);
          else layers.push(l);
        }
        const { notes } = await drawSlide(image, layers, join(job.dir, `slide-${i + 1}.jpg`), { fetcher: this.deps.fetcher });
        view.notes.push(...notes.map((n) => `slide ${i + 1}: ${n}`));
        view.progress = drawFrom + ((1 - drawFrom) * (i + 1)) / slides.length;
      }
      stopIfCancelled();
      // Each slide's pre-overlay image stays for the overlay editor; only images no slide shows go.
      for (const p of [base, edited]) if (!pre.includes(p)) tryUnlink(p);
      job.pre = pre;
      view.progress = 1;
      view.state = "ready";
    } catch (err) {
      if (signal.aborted) view.state = "cancelled";
      else {
        view.state = "failed";
        view.error = (err as Error).message || String(err);
      }
      this.removeDir(job.dir);
    }
    job.settledAt = this.now();
    job.timer = setTimeout(() => this.drop(job.view.id), KEEP_MS);
    job.timer.unref();
  }

  private drop(id: string) {
    const job = this.jobs.get(id);
    if (!job) return;
    clearTimeout(job.timer);
    this.jobs.delete(id);
    this.removeDir(job.dir);
  }

  /** Removes a folder; a file held open (an exiting ffmpeg, antivirus) is logged rather than thrown, so it can't
   *  crash the server, stop it starting, or keep a job from settling. */
  private removeDir(path: string) {
    try { (this.deps.remove ?? ((p: string) => rmSync(p, { recursive: true, force: true })))(path); }
    catch (err) { console.error(`photo styles: couldn't remove ${path}: ${(err as Error).message}`); }
  }

  /** Drops jobs settled more than 24 h ago (the timer does it too; this covers a clock that jumped). */
  private prune() {
    const now = this.now();
    for (const [id, job] of this.jobs) if (job.settledAt !== null && now - job.settledAt >= KEEP_MS) this.drop(id);
  }
}
