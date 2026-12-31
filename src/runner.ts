import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { postedCaption } from "./mentions.ts";
import { config, dataDir } from "./config.ts";
import type { Store } from "./db.ts";
import { AuthError, FatalError, RetryableError } from "./http.ts";
import { probe, render, specProblems } from "./media.ts";
import { queueEvent } from "./notify.ts";
import { StillProcessing, type PhotoPublishContext, type Publisher } from "./platforms/base.ts";
import { R2Host, r2Configured } from "./hosting/r2.ts";
import { preparePhoto, PULLS_BY_URL } from "./photos.ts";
import { hashFile } from "./review/media.ts";
import { pluginOfProgress } from "./plugins/legacy.ts";
import { PluginRegistry, type Plugin } from "./plugins/registry.ts";
import { limitHashtags, postViaPlugin } from "./plugins/run.ts";
import type { Account, Job, Platform, Post } from "./types.ts";

export const MAX_ATTEMPTS = 6;

/** 30s, 1m, 2m, 4m ... capped at 30m, with ±20% jitter so retries don't stampede. */
export function backoffMs(attempt: number, random = Math.random): number {
  const base = Math.min(30_000 * 2 ** Math.max(attempt - 1, 0), 30 * 60_000);
  return Math.round(base * (0.8 + random() * 0.4));
}

const log = (job: Job, msg: string) => console.log(`[job ${job.id} ${job.platform}] ${msg}`);

export class Runner {
  store: Store;
  publishers: Record<Platform, Publisher>;
  busy = new Set<Platform>();
  timer: NodeJS.Timeout | undefined;
  refreshing = new Map<number, Promise<Account>>();
  rendersDir: string;
  /** where photo posts' images go for platforms that download them */
  host: Pick<R2Host, "put" | "remove">;
  /** called once a job is published (the metrics poller schedules its first look) */
  onPublished: (jobId: number) => void = () => {};
  /** The plugins that can make posts instead of the platforms' APIs. */
  plugins: PluginRegistry;
  /** The id of the plugin that makes a post on a platform (its campaign's choice), or null for the platform's API. */
  pluginFor: (postId: number, platform: Platform) => string | null = () => null;
  postVia: (plugin: Plugin, r: Parameters<typeof postViaPlugin>[1]) => ReturnType<typeof postViaPlugin> = (plugin, r) => postViaPlugin(plugin, r);
  /** The plugins making a post now: each makes one at a time, whatever the platform. */
  pluginBusy = new Set<string>();

  constructor(store: Store, publishers: Record<Platform, Publisher>, rendersDir = join(dataDir, "renders"), host: Pick<R2Host, "put" | "remove"> = new R2Host()) {
    this.store = store;
    this.publishers = publishers;
    this.plugins = new PluginRegistry(store);
    this.rendersDir = rendersDir;
    this.host = host;
  }

  start(intervalMs = 2_000) {
    const tick = () => {
      this.tick();
      this.timer = setTimeout(tick, intervalMs);
    };
    tick();
    // Keep long-lived tokens alive even when nothing is being posted.
    const sweep = () => void this.refreshExpiring().catch((e) => console.error("token sweep:", e.message));
    sweep();
    setInterval(sweep, 6 * 3_600_000).unref();
  }

  stop() {
    clearTimeout(this.timer);
  }

  /**
   * Starts every due job, one at a time per platform; different platforms run in parallel. A plugin's
   * job also takes the plugin: while one runs, its others wait.
   */
  tick(): Promise<void>[] {
    const started: Promise<void>[] = [];
    let skip = this.waitingForPlugin();
    for (;;) {
      const job = this.store.claimNextJob(this.busy, skip);
      if (!job) return started;
      const plugin = this.pluginOfJob(job);
      this.busy.add(job.platform);
      if (plugin) this.pluginBusy.add(plugin);
      started.push(this.run(job, plugin).finally(() => {
        this.busy.delete(job.platform);
        if (plugin) this.pluginBusy.delete(plugin);
        this.notePostDone(job.postId);
      }));
      if (plugin) skip = this.waitingForPlugin();
    }
  }

  /**
   * The plugin a job goes through, or null for the platform's API: one a plugin has already tried stays with it (it's in
   * the job's progress, so a campaign changed since can't send it to the API too); one not started yet goes where its
   * post's campaign sends that platform now.
   */
  pluginOfJob(job: Pick<Job, "postId" | "progress" | "platform">): string | null {
    return pluginOfProgress(job.progress) ?? (Object.keys(job.progress).length === 0 ? this.pluginFor(job.postId, job.platform) : null);
  }

  /** The due jobs of plugins that are busy. */
  private waitingForPlugin(): Set<number> {
    if (!this.pluginBusy.size) return new Set();
    return new Set(this.store.dueJobs().filter((j) => this.pluginBusy.has(this.pluginOfJob(j) ?? "")).map((j) => j.id));
  }

  /** Once every account of a post has published or failed, tells the webhook (once per post). */
  notePostDone(postId: number) {
    const jobs = this.store.jobsForPost(postId);
    if (!jobs.length || !jobs.every((j) => j.state === "published" || j.state === "failed")) return;
    const results = jobs.map((j) => ({ platform: j.platform, account: this.store.account(j.accountId)?.name ?? null, state: j.state, url: j.resultUrl, error: j.state === "failed" ? j.error : null }));
    const ok = results.filter((r) => r.state === "published").length;
    queueEvent(this.store, "post.done", `post.done:${postId}`, { post_id: postId, results },
      `Post ${postId} finished: ${ok} of ${results.length} account${results.length === 1 ? "" : "s"} published.`);
  }

  async run(job: Job, pluginId = this.pluginOfJob(job)): Promise<void> {
    const publisher = this.publishers[job.platform];
    const post = this.store.post(job.postId)!;
    let account = this.store.account(job.accountId);
    if (!account) return this.store.finishJob(job.id, "failed", { error: "account was disconnected" });

    try {
      // Quota is only checked before anything was sent, never in the middle of a post.
      if (Object.keys(job.progress).length === 0) {
        const cap = config.dailyCap[job.platform];
        if (this.store.publishedInLast24h(account.id) >= cap) {
          const at = this.store.quotaFreesAt(account.id, cap);
          this.store.refundAttempt(job.id);
          log(job, `daily cap of ${cap} reached; waiting until ${new Date(at).toLocaleString()}`);
          return this.store.finishJob(job.id, "waiting_quota", {
            nextRunAt: at,
            error: `daily cap of ${cap} posts reached; will post at ${new Date(at).toLocaleString()}`,
          });
        }
        // The API's own rules (tokens, privacy choices, caption limits) don't apply to a plugin.
        if (!pluginId) {
          const reason = publisher.validate(post, account);
          if (reason) throw new FatalError(reason);
        }
      }

      if (pluginId) return await this.runPlugin(job, post, account, publisher, pluginId);
      if (job.platform === "tiktok" && post.tiktok?.phoneSound) {
        throw new FatalError(`this post's Phone sound (${post.tiktok.phoneSound}) is added by a plugin; choose one for its campaign, with TikTok ticked`);
      }
      if (post.photos) return await this.runPhotos(job, post, account, publisher);

      const video = await this.videoFor(job, post, account, publisher);
      const { durationSec } = video.probe;

      account = await this.freshAccount(account);
      const progress = { ...job.progress };
      const ctx = {
        account,
        post: { ...post, caption: postedCaption(post.caption) }, // ^@name goes out as the platform's @name
        videoPath: video.path,
        videoSize: video.size,
        durationSec,
        ...(r2Configured() ? { host: this.host } : {}),
        progress,
        save: (p: Record<string, unknown>) => {
          if (p !== progress) {
            for (const k of Object.keys(progress)) delete progress[k];
            Object.assign(progress, p);
          }
          this.store.saveProgress(job.id, progress);
        },
        log: (m: string) => log(job, m),
      };

      this.published(job, await this.withAuthRetry(job, ctx, () => publisher.publish(ctx)));
    } catch (err) {
      this.handleFailure(job, err as Error);
    }
  }

  /** The video a job uploads, recorded before a byte is sent (the audit compares it with what was approved) and checked against the platform's length limits. */
  private async videoFor(job: Job, post: Post, account: Account, publisher: Publisher) {
    const video = await this.renderFor(post);
    const { durationSec } = video.probe;
    this.store.recordUpload(job.id, video.sha256);
    const max = publisher.maxDurationSec(account);
    if (durationSec > max + 0.05) {
      throw new FatalError(`${publisher.label} accepts up to ${max}s; this video is ${durationSec.toFixed(1)}s`);
    }
    if (durationSec < publisher.minDurationSec) {
      throw new FatalError(`${publisher.label} needs at least ${publisher.minDurationSec}s; this video is ${durationSec.toFixed(1)}s`);
    }
    return video;
  }

  /** The plugin, ready to make this post. Throws why it can't: the post is never sent to the platform's API instead. */
  private readyPlugin(id: string, job: Job, post: Post): Plugin {
    const plugin = this.plugins.usable(id);
    if (!plugin) {
      const listed = this.plugins.list().find((p) => p.id === id);
      throw new FatalError(`${!listed ? `the plugin ${id} isn't added` : listed.problem ? `${listed.name} can't be used (${listed.problem})` : `${listed.name} is turned off`}; see Setup → Plugins, then press Retry`);
    }
    const can = plugin.posting.platforms[job.platform];
    if (!can) throw new FatalError(`${plugin.name} can't post to ${job.platform}`);
    if (post.photos && !can.photos) throw new FatalError(`${plugin.name} can't post photos to ${job.platform}`);
    if (job.platform === "tiktok" && post.tiktok?.phoneSound && !can.sound) throw new FatalError(`${plugin.name} can't add a sound on ${job.platform}`);
    return plugin;
  }

  /**
   * A job whose campaign hands its platform to a plugin. Its ref (this job) goes into the job's progress before the
   * plugin runs, so the job stays with the plugin, and a plugin never posts the same ref twice: Retry here answers
   * with what already happened, or tries again only a post that was never sent. Errors go to run()'s handler.
   */
  private async runPlugin(job: Job, post: Post, account: Account, publisher: Publisher, pluginId: string): Promise<void> {
    const plugin = this.readyPlugin(pluginId, job, post);
    let files: string[];
    if (post.photos) {
      await this.checkPhotos(post);
      this.store.recordUpload(job.id, post.sha256);
      files = [];
      for (const item of post.photos.items) files.push((await preparePhoto(item, "tiktok", join(this.rendersDir, "photos"))).path);
    } else {
      files = [(await this.videoFor(job, post, account, publisher)).path];
    }
    const ref = `freeposter-job-${job.id}`;
    this.store.saveProgress(job.id, { plugin: plugin.id, ref });
    log(job, `posting through ${plugin.name} (${ref})`);
    // A post's TikTok settings (its Phone sound, comments off) are TikTok's: other apps get neither.
    const tiktok = job.platform === "tiktok";
    // The platform would drop the hashtags past its limit there, so the plugin is given only those that stay.
    const max = plugin.posting.platforms[job.platform]!.maxHashtags;
    const caption = max === null ? post.caption : limitHashtags(post.caption, max);
    if (caption !== post.caption) log(job, `${publisher.label} takes ${max} hashtags: the rest were left off`);
    const r = await this.postVia(plugin, {
      files, sound: tiktok ? post.tiktok?.phoneSound : undefined, platform: job.platform, account: account.name, caption,
      // Everyone: a campaign post's Only me is only there because the TikTok API demands it of posts FreePoster makes
      // on its own (nobody can choose another), and a plugin doesn't post through that API.
      visibility: "public", allowComments: tiktok ? !(post.tiktok?.disableComment ?? false) : true, ref,
    });
    const said = r.error ? ` (${r.error})` : "";
    switch (r.outcome) {
      case "posted":
      case "dry_run_ok": {
        // Published, with the plugin's link when it could read one. Not handed to onPublished: the metrics poller
        // reads posts through the platform API, which knows nothing of a post made another way.
        const note = r.url ? undefined : `Posted through ${plugin.name}, but its link couldn't be read: ${r.urlError ?? "no reason given"}`;
        log(job, `published through ${plugin.name} ${r.url ?? "(no link)"}`);
        return this.store.finishJob(job.id, "published", { resultUrl: r.url ?? "", error: note });
      }
      case "paused":
        throw new StillProcessing(`Waiting: ${r.error ?? `${plugin.name} has a post it can't tell went out (${r.blockingJobId ?? "unknown job"}) to settle first`}`, 5 * 60_000);
      case "unknown":
        throw new FatalError(`${plugin.name} can't tell whether ${publisher.label} got this post${said}. Check ${account.name}, settle it in ${plugin.name}${r.jobId ? ` (its job is ${r.jobId})` : ""}, and press Retry here.`);
      case "failed":
        if (r.retryable) throw new RetryableError(`${plugin.name} couldn't post it${said}`);
        throw new FatalError(`${plugin.name} couldn't post it${said}`);
      default:
        throw new FatalError(r.error ?? `${plugin.name} refused it (${r.outcome})`);
    }
  }

  /** Runs a publish step; when the token is rejected, refreshes once and tries again, then gives up (the user must reconnect). */
  private async withAuthRetry<T>(job: Job, ctx: { account: Account }, step: () => Promise<T>): Promise<T> {
    try {
      return await step();
    } catch (err) {
      if (!(err instanceof AuthError)) throw err;
      log(job, "token rejected; refreshing once");
      ctx.account = await this.freshAccount(ctx.account, true);
      return await step();
    }
  }

  private published(job: Job, result: { url: string; note?: string }) {
    log(job, `published ${result.url}`);
    this.store.finishJob(job.id, "published", { resultUrl: result.url, error: result.note });
    try {
      this.onPublished(job.id);
    } catch (err) {
      log(job, `after-publish hook failed: ${(err as Error).message}`);
    }
  }

  /** Every image of a photo post is still the exact file the post was made with. */
  private async checkPhotos(post: Post): Promise<void> {
    for (const item of post.photos!.items) {
      if (!existsSync(item.path) || (await hashFile(item.path)) !== item.sha256) {
        throw new FatalError("an image in this post changed after it was scheduled; make the post again");
      }
    }
  }

  /**
   * A photo post's job: checks each image is still the exact file the post was made with, prepares it for the
   * platform, and hands the set to the publisher. Errors go to run()'s handler.
   */
  private async runPhotos(job: Job, post: Post, account: Account, publisher: Publisher): Promise<void> {
    if (!publisher.publishPhotos || !publisher.photoProfile) throw new FatalError(`${publisher.label} can't take photo posts`);
    if (PULLS_BY_URL.has(job.platform) && !r2Configured()) {
      throw new FatalError("set up photo hosting (R2) in Setup to post photos to TikTok, Instagram or Facebook");
    }
    await this.checkPhotos(post);
    // What this job posts, recorded before anything is sent: the set's hash stands for the images.
    this.store.recordUpload(job.id, post.sha256);
    const photos = [];
    for (const item of post.photos!.items) photos.push(await preparePhoto(item, publisher.photoProfile, join(this.rendersDir, "photos")));

    const progress = { ...job.progress };
    const ctx: PhotoPublishContext = {
      account: await this.freshAccount(account),
      post: { ...post, caption: postedCaption(post.caption) }, // ^@name goes out as the platform's @name
      photos,
      host: this.host,
      progress,
      save: (p) => {
        if (p !== progress) {
          for (const k of Object.keys(progress)) delete progress[k];
          Object.assign(progress, p);
        }
        this.store.saveProgress(job.id, progress);
      },
      log: (m) => log(job, m),
    };
    this.published(job, await this.withAuthRetry(job, ctx, () => publisher.publishPhotos!(ctx)));
  }

  /**
   * The file a job uploads, with its hash. An approved review's post uploads the approved file exactly as it is,
   * and only while it still has the approved hash. Otherwise: the approved edit when the post has one (Drive posts
   * that were edited don't fall back to the original), rendered for the platforms.
   */
  async renderFor(post: Post) {
    if (post.approvedSha256) {
      if (!existsSync(post.sourcePath)) throw new FatalError("the approved file is gone; ask for a new review");
      const sha256 = await hashFile(post.sourcePath);
      if (sha256 !== post.approvedSha256) throw new FatalError("the approved file changed after it was approved; ask for a new review");
      const p = await probe(post.sourcePath);
      const problems = specProblems(p);
      if (problems.length) throw new FatalError(`the approved file doesn't meet the platforms' spec: ${problems.join("; ")}`);
      return { path: post.sourcePath, size: statSync(post.sourcePath).size, probe: p, sha256 };
    }
    const edit = post.editId ? this.store.edit(post.editId) : undefined;
    let out;
    if (edit?.state === "ready" && edit.approvedAt && edit.outputPath && existsSync(edit.outputPath)) {
      out = await render(edit.outputPath, edit.key, this.rendersDir);
    } else {
      if (post.requireEdit) throw new FatalError("the edited video isn't available, and this Drive video posts only its edit (end its name with _RAW to post a video as uploaded)");
      out = await render(post.sourcePath, post.sha256, this.rendersDir);
    }
    return { ...out, sha256: await hashFile(out.path) };
  }

  handleFailure(job: Job, err: Error) {
    if (err instanceof StillProcessing) {
      this.store.refundAttempt(job.id);
      return this.store.finishJob(job.id, "retry", { nextRunAt: Date.now() + err.delayMs, error: err.message });
    }
    if (err instanceof AuthError) {
      log(job, `auth failed: ${err.message}`);
      return this.store.finishJob(job.id, "failed", { error: `Login expired or revoked; reconnect this account. (${err.message})` });
    }
    const retryable = err instanceof RetryableError || !(err instanceof FatalError);
    const attempts = this.store.job(job.id)!.attempts;
    if (retryable && attempts < MAX_ATTEMPTS) {
      const wait = err instanceof RetryableError && err.retryAfterMs ? err.retryAfterMs : backoffMs(attempts);
      log(job, `attempt ${attempts} failed, retrying in ${Math.round(wait / 1000)}s: ${err.message}`);
      return this.store.finishJob(job.id, "retry", { nextRunAt: Date.now() + wait, error: err.message });
    }
    log(job, `failed: ${err.message}`);
    this.store.finishJob(job.id, "failed", { error: err.message });
  }

  /** Refreshes when the access token is within 5 minutes of expiry (or when forced). Deduplicated per account. */
  async freshAccount(account: Account, force = false): Promise<Account> {
    const due = account.expiresAt !== null && account.expiresAt - Date.now() < 5 * 60_000;
    if (!force && !due) return account;
    let pending = this.refreshing.get(account.id);
    if (!pending) {
      pending = (async () => {
        const tokens = await this.publishers[account.platform].refresh(account);
        if (!tokens) {
          if (force || (account.expiresAt !== null && account.expiresAt < Date.now())) {
            throw new AuthError(`${account.platform} token cannot be refreshed`);
          }
          return account;
        }
        this.store.saveTokens(account.id, tokens);
        return this.store.account(account.id)!;
      })().finally(() => this.refreshing.delete(account.id));
      this.refreshing.set(account.id, pending);
    }
    return pending;
  }

  /** Refreshes every token expiring within 7 days so accounts never silently lapse. */
  async refreshExpiring() {
    for (const account of this.store.accounts()) {
      if (account.expiresAt === null || account.expiresAt - Date.now() > 7 * 86_400_000) continue;
      try {
        await this.freshAccount(account, true);
      } catch (err) {
        console.error(`could not refresh ${account.platform} ${account.name}: ${(err as Error).message}`);
      }
    }
  }
}
