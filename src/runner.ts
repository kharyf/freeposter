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
import { limitHashtags, TIKTOK_MAX_HASHTAGS, type PhonePosterRequest, type PhonePosterResult } from "./phoneposter.ts";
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
  /**
   * PhonePoster (posting through the phone): `uses` says whether a post's campaign hands this platform's posts to
   * PhonePoster (Use PhonePoster on, with the platform ticked), `post` runs PhonePoster for one post. Null: every post
   * goes through the platforms' APIs.
   */
  phonePoster: { uses: (postId: number, platform: Platform) => boolean; post: (r: PhonePosterRequest) => Promise<PhonePosterResult> } | null = null;
  /** One phone posts one video at a time, whatever the platform. */
  phoneBusy = false;

  constructor(store: Store, publishers: Record<Platform, Publisher>, rendersDir = join(dataDir, "renders"), host: Pick<R2Host, "put" | "remove"> = new R2Host()) {
    this.store = store;
    this.publishers = publishers;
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
   * Starts every due job, one at a time per platform; different platforms run in parallel. PhonePoster jobs also
   * take the phone: while one runs, the others wait.
   */
  tick(): Promise<void>[] {
    const started: Promise<void>[] = [];
    let skip = this.waitingForPhone();
    for (;;) {
      const job = this.store.claimNextJob(this.busy, skip);
      if (!job) return started;
      const phone = this.isPhoneJob(job);
      this.busy.add(job.platform);
      if (phone) this.phoneBusy = true;
      started.push(this.run(job, phone).finally(() => {
        this.busy.delete(job.platform);
        if (phone) this.phoneBusy = false;
        this.notePostDone(job.postId);
      }));
      if (phone) skip = this.waitingForPhone();
    }
  }

  /**
   * Whether a job posts through PhonePoster: one PhonePoster has already tried always does (its ref is in its
   * progress, so a toggle switched off since can't send it to the API too); one not started yet does when its
   * post's campaign hands its platform to PhonePoster now.
   */
  isPhoneJob(job: Pick<Job, "postId" | "progress" | "platform">): boolean {
    if (typeof job.progress.phoneposter === "string") return true;
    return Object.keys(job.progress).length === 0 && Boolean(this.phonePoster?.uses(job.postId, job.platform));
  }

  /** The due PhonePoster jobs, while the phone is busy (none otherwise). */
  private waitingForPhone(): Set<number> {
    if (!this.phoneBusy) return new Set();
    return new Set(this.store.dueJobs().filter((j) => this.isPhoneJob(j)).map((j) => j.id));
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

  async run(job: Job, phone = this.isPhoneJob(job)): Promise<void> {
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
        // The API's own rules (tokens, privacy choices, caption limits) don't apply to the phone.
        if (!phone) {
          const reason = publisher.validate(post, account);
          if (reason) throw new FatalError(reason);
        }
      }

      if (phone) return await this.runPhone(job, post, account, publisher);
      if (job.platform === "tiktok" && post.tiktok?.phoneSound) {
        throw new FatalError(`this post's Phone sound (${post.tiktok.phoneSound}) is added on the phone; turn Use PhonePoster on for its campaign, with TikTok ticked`);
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

  /**
   * A job of a post whose campaign has Use PhonePoster on: PhonePoster posts it from the phone. Its ref (this job)
   * goes into the job's progress before PhonePoster runs, so the job stays with PhonePoster, and PhonePoster never
   * posts the same ref twice: Retry here answers with what already happened, or tries again only a post that never
   * reached the Post button. Errors go to run()'s handler.
   */
  private async runPhone(job: Job, post: Post, account: Account, publisher: Publisher): Promise<void> {
    if (!this.phonePoster) throw new FatalError("PhonePoster isn't set up in this FreePoster");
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
    this.store.saveProgress(job.id, { phoneposter: ref });
    log(job, `posting through PhonePoster (${ref})`);
    // A post's TikTok settings (its Phone sound, comments off) are TikTok's: other apps get neither.
    const tiktok = job.platform === "tiktok";
    // TikTok would drop the hashtags past its limit, and PhonePoster refuses to post a caption that isn't there in full.
    const caption = tiktok ? limitHashtags(post.caption, TIKTOK_MAX_HASHTAGS) : post.caption;
    if (caption !== post.caption) log(job, `TikTok takes ${TIKTOK_MAX_HASHTAGS} hashtags: the rest were left off`);
    const r = await this.phonePoster.post({
      files, sound: tiktok ? post.tiktok?.phoneSound : undefined, platform: job.platform, account: account.name, caption,
      // Everyone: a campaign post's Only me is only there because the TikTok API demands it of posts FreePoster makes
      // on its own (nobody can choose another), and the phone doesn't post through that API.
      visibility: "public", allowComments: tiktok ? !(post.tiktok?.disableComment ?? false) : true, ref,
    });
    const said = r.error ? ` (${r.error})` : "";
    switch (r.outcome) {
      case "posted":
      case "dry_run_ok": {
        // Published, with PhonePoster's link when it could read one. Not handed to onPublished: the metrics poller
        // reads posts through the platform API, which knows nothing of a post made on the phone.
        const note = r.url ? undefined : `Posted through PhonePoster, but its link couldn't be read: ${r.urlError ?? "no reason given"}`;
        log(job, `published through PhonePoster ${r.url ?? "(no link)"}`);
        return this.store.finishJob(job.id, "published", { resultUrl: r.url ?? "", error: note });
      }
      case "paused":
        // PhonePoster says why (its account has unknown posts in a row); an older PhonePoster gives only the job.
        throw new StillProcessing(`Waiting: ${r.error ?? `PhonePoster has a post it can't tell went out (${r.blockingJobId ?? "unknown job"}) to settle first; check TikTok, then run phoneposter resolve ${r.blockingJobId ?? "<job>"} posted|retry`}`, 5 * 60_000);
      case "unknown":
        throw new FatalError(r.jobId
          ? `PhonePoster can't tell whether ${publisher.label} got this video. Check ${account.name}, then run phoneposter resolve ${r.jobId} posted (or retry) in the PhonePoster folder, and press Retry here.${said}`
          : `PhonePoster can't tell whether ${publisher.label} got this video${said}`);
      case "failed":
        if (r.retryable) throw new RetryableError(`PhonePoster couldn't post it${said}`);
        throw new FatalError(`PhonePoster couldn't post it${said}`);
      default:
        throw new FatalError(r.error ?? `PhonePoster refused it (${r.outcome})`);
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
