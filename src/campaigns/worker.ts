// Runs confirmed campaigns, with plain code only (the one AI call is the script writer's). Every tick:
//  - materialize: today's instructions of every runnable campaign become tasks, one per copy (local calendar day;
//    a day the app was closed is never back-filled; every line with a post time is made ahead, on the next two days,
//    once its slot is within CLAUDE_LEAD_HOURS, so it has that long to be made and reviewed; a Drive line takes its held
//    file then). Only a time still ahead is made today: one already come (this
//    minute or earlier, as when a line is added late) is next week's. Each task keeps a snapshot of the instruction it came from and
//    the hook / angle / CTA it was given, so editing the campaign never changes a task already made, except that a
//    row's new post time moves its videos not yet out (retime.ts).
//  - make: script (AI) → WanGP voiceover and music → production → the editing style's edit → review. Nothing a
//    campaign makes posts without the user's approval here.
//  - post: a "post" line waits for a kept campaign video with that name, else a Drive file intake held for it (its
//    own edit, or for _RAW the file, goes to a campaign review), until the local day ends (then "missed"). A Drive
//    file with that name already reviewing or scheduled by its filename is never posted again: the task is missed.
//  - placing an approved post: the review service makes a campaign's post held; this worker picks its time (the
//    line's time on its own day, even if approved earlier; now if that has passed today; the next free default time if approved on a later day), keeps
//    the daily cap by the day it actually posts, writes its labels, and only then releases it.
//  - kill switch: stopAll() holds every campaign post not yet out and nothing new is scheduled or started; renders
//    under way finish. resumeAll() lets them go.
// WanGP speech and music aren't production shots, so they borrow the production worker's GPU lane (borrowGpu): they
// run only while no GPU shot is running, one at a time, and no GPU shot starts while they run.
// One task failing never stops another: each step is caught per task, and a failure is told to the user.
import { createHash, randomUUID } from "node:crypto";
import { expandTextTags, tagFieldProblem } from "../resources/fields.ts";
import { escapeMentions } from "../mentions.ts";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { defaultSetId, defaultTikTok, setAccounts } from "../accounts.ts";
import { OverBudget } from "../ai/budget.ts";
import { claudeConnected, googleConnected, type AiService } from "../ai/router.ts";
import { compareLabels, scoreVideos } from "../analytics/score.ts";
import { AnalyticsStore } from "../analytics/store.ts";
import { dataDir } from "../config.ts";
import type { Store } from "../db.ts";
import { campaignOnly, isPhotoStyle, styleById } from "../edit/styles.ts";
import { isPhotoProfile, PHOTO_PLATFORM_NAMES, photoSetFrom, photoSetFromItems, PULLS_BY_URL, type PhotoRef, type PhotoSet } from "../photos.ts";
import { ExternalStore } from "../resources/external.ts";
import { fetchExternal } from "../resources/external-fetch.ts";
import type { PhotoStyleJobs } from "../photo-styles/jobs.ts";
import { PluginRegistry } from "../plugins/registry.ts";
import { listPhotoStyles } from "../photo-styles/store.ts";
import { drawImage } from "../photo-styles/wangp-draw.ts";
import { ResourceStore } from "../resources/store.ts";
import { mentionedTags, resolveAllResources } from "../resources/use.ts";
import { queueEvent } from "../notify.ts";
import { transcriptText, type InstructedCaptionInput } from "../caption.ts";
import type { Transcript } from "../edit/transcribe.ts";
import type { Account } from "../types.ts";
import type { ProductionSpec } from "../produce/spec.ts";
import { dayKey, lineTime, localAt, parseDay } from "./time.ts";
import type { Production, ProductionStore } from "../produce/store.ts";
import { generateMusic, generateSpeech } from "../produce/wan-audio.ts";
import { hashFile } from "../review/media.ts";
import { probe } from "../media.ts";
import { photoSlideshow, soundPath } from "../sounds.ts";
import type { ReviewRequest, ReviewService, Subject } from "../review/service.ts";
import { planRetirements, type Retirement } from "./remake.ts";
import { ROW_INSTRUCTION_BASE, rowIdHex, type Row } from "./rows.ts";
import { accountCaptionProblems, briefCaptionHint, CLAUDE_LEAD_HOURS, GAMEPLAY_LOOK, MAX_BRIEF_OFFERS, REVIEW_BUFFER_MINUTES, buildBrief, giveUpBrief, useSecondary, type Brief, type Delivery, type GameplayBrief, type Lease, type Progress } from "./briefs.ts";
import { AGENT_NAME, agentFor } from "./launcher.ts";
import { lookByKey, type Look } from "./looks.ts";
import { buildGeneratedProduction, writeScript, type Script } from "./script.ts";
import { writeGameplayScript, writeRawCaption, type GameplayScript } from "./gameplay-script.ts";
import { endCardFor, parseDirectives, pointersFor, resolveFootage, type Directives, type FootageFile } from "../edit/gameplay/directives.ts";
import { indexFootage, usableMoments, type Moment } from "../edit/gameplay/footage-index.ts";
import { readGameplayManifest, writeGameplayManifest, type ManifestEndCard } from "../edit/gameplay/manifest.ts";
import { pickRawFile, rawLength, rawSeed } from "../edit/gameplay/raw.ts";
import { END_CARD_SEC } from "../edit/gameplay/render.ts";
import { allowedVoices, pickVoice } from "../edit/gameplay/voices.ts";
import { PURE_GAMEPLAY_ID, type EditSettings, type ResourceUse } from "../edit/settings.ts";
import { DAYS, type MakeInstruction, type Pick as ValuePick, type PostInstruction } from "./spec.ts";
import { CampaignStore, campaignTaskFor, driveFileTaken, fromSourceFolder, mayPostUnseen, postNames, type Campaign, type CampaignTask, type LibraryEntry, type LibraryKind, type TaskState } from "./store.ts";

/** What the worker needs of the production worker (a stand-in in tests). */
export interface Productions {
  productions: ProductionStore;
  createStaged(spec: ProductionSpec): Promise<Production>;
  borrowGpu<T>(fn: () => Promise<T>): Promise<{ value: T } | null>;
  /** Stops a production (a replaced task's video); false when it was already finished. */
  cancel?: (id: number) => boolean;
}

export interface CampaignWorkerDeps {
  store: Store;
  productions: Productions;
  reviews: ReviewService;
  ai: AiService | null;
  now?: () => number;
  random?: () => number;
  /** WanGP's voiceover and soundtrack (stand-ins in tests) */
  speech?: (text: string, outDir: string) => Promise<string>;
  music?: (prompt: string, sec: number, outDir: string) => Promise<string>;
  writeScript?: typeof writeScript;
  /** data/campaigns: each task's voiceover and music */
  dir?: string;
  /** Photo Styles' runner (the app's one instance, shared with the Photo Styles page) for a Photo Style row's slides */
  photoStyles?: Pick<PhotoStyleJobs, "renderFile">;
  /** WanGP text to image, for a Photo Style row's new subject (a stand-in in tests) */
  drawImage?: (prompt: string, outPath: string, o: { signal: AbortSignal }) => Promise<{ seed: number }>;
  /** the GPU lane a drawing waits for (the production worker's); default: none, it runs at once */
  gpu?: <T>(fn: () => Promise<T>, o: { signal: AbortSignal }) => Promise<T>;
  /** Pure Gameplay's footage, index and script writer (stand-ins in tests) */
  gameplay?: { resolve?: typeof resolveFootage; index?: typeof indexFootage; write?: typeof writeGameplayScript; writeRaw?: typeof writeRawCaption };
  /** a held Drive file's speech, for Override Description (the edit pipeline's cached transcript; default: none) */
  transcribe?: (sourcePath: string, sha256: string) => Promise<Transcript>;
  /** Override Description's writer: a caption from the campaign's Autorun instructions (without it the override is skipped) */
  instructedCaption?: (input: InstructedCaptionInput) => Promise<string>;
}

/** A task's resolved instruction, frozen when it was made. */
export interface TaskChoices {
  instruction: MakeInstruction | PostInstruction;
  campaignName: string;
  /** "Sun" … "Sat" */
  day: string;
  /** the editing style id (a post line with no style takes its video's) */
  style: string | null;
  types: number[];
  hook?: LibraryEntry;
  angle?: LibraryEntry;
  cta?: LibraryEntry;
  /** "HH:MM" it is meant to post at on its day; null for a video made to keep */
  postTime: string | null;
  accountSetId: number | null;
  /** a video made to keep (make with no post): its library name */
  libraryName?: string;
  script?: Script;
  /** a Pure Gameplay row's script (its lines also stand in `script`, for the caption, title and analytics) */
  gameplayScript?: GameplayScript;
  /** a raw cut's footage file (sha256), kept so a retry plays the same one */
  rawFile?: string;
  /** the file a redone raw cut played, so its redo plays another */
  rawAvoid?: string;
  /** a Pure Gameplay video's redo: the user's note, given to its script writer (or its agent) next time */
  redoNote?: string;
  /** a Pure Gameplay row's footage and voice, fixed when its script was written (or its brief went out) */
  gameplay?: { footage: FootageFile[]; voice: string; brief?: GameplayBrief; endCard?: ManifestEndCard | null };
  /** a Pure Gameplay task's rotated voice (its row and campaign named none), recorded the moment it was picked */
  voice?: string;
  voiceover?: string;
  music?: string;
  /** a post line: the kept task whose video it posts */
  sourceTaskId?: number;
  /** a post line: the held Drive file it posts (recorded footage) */
  driveId?: string;
  /** a rule's video: the rule and the value it matched */
  rule?: { index: number; label: string; key: string };
  /** what the picker had to fall back on (every value stopped by a rule, say) */
  notes?: string[];
  /** today's AI budget was used up when its script was due: what the tab shows, and when it tries again */
  waiting?: string;
  waitUntil?: number;
  /** an agent film: what the agent is asked to make */
  brief?: Brief;
  /** the agent that has claimed the brief, until the time given */
  lease?: Lease;
  /** how many times the brief has been claimed */
  offers?: number;
  /** which brief this is: 1, then one more for each retry, so each round's events are told afresh */
  briefRound?: number;
  /** the agent's checked film, waiting for the worker to take it on */
  delivery?: Delivery;
  /** how far the agent said its film is (renew_brief's percent and step), for the round under way */
  progress?: Progress;
  /** a Slideshow row's photo post: the tagged images picked for it, in order */
  photos?: PhotoSet;
  /** a Photo Style row's post: what was drawn (the script's subject) and the seed it was drawn with */
  subject?: string;
  seed?: number;
  /** a Photo Style post's drawn subject, saved before its style runs so a restart styles it instead of drawing again */
  drawn?: { path: string; seed: number; subject: string };
}

/** Whether a task's video is an agent film (a make line with a look: an Agent row, or a Create row with a Lemo style). */
const isAgentFilm = (c: TaskChoices) => c.instruction?.kind === "make" && Boolean(c.instruction.look);

/** What the script writer is told for a Slideshow row: only its caption and title are used. */
const PHOTO_SCRIPT_NOTE = "This is a photo carousel post, not a video: only the caption and title are used. Write them for a set of still photos.";
/** A Slideshow row with a sound posts its photos as a slideshow video: its caption is for that video, not a carousel. */
const SLIDESHOW_VIDEO_NOTE = "This is a short video of still images set to music, not a photo carousel: only the caption and title are used. Write them for that video.";

const DAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
/** States a task is still being worked on in. */
const ACTIVE: TaskState[] = ["queued", "awaiting_agent", "scripting", "rendering", "editing", "reviewing", "scheduled"];
const PENDING_JOBS = ["queued", "running", "retry", "waiting_quota"];
/** Campaign reviews wait for the user well past their post time (approved a later day, it takes a later time). */
const REVIEW_HOURS = 24 * 7;
/** How many of a campaign's latest Pure Gameplay voices the next one's rotation looks back over. */
const RECENT_VOICES = 50;
/** How far ahead a post is placed before giving up (a cap of 0, say). */
const MAX_DAYS_AHEAD = 60;
/** A post line takes a kept video made at most this many days before its own day. */
const KEPT_WINDOW_DAYS = 7;
/** The score age "best" ranks by: the "working" default's. */
const BEST_AGE = "72h";
/** A rule's tasks number their instructions from here (1000 + the rule's index), apart from the day's own lines. */
export const RULE_INSTRUCTION_BASE = 1000;

const HOUR = 3_600_000;
export { dayKey, localAt };
const addDays = (key: string, n: number) => {
  const [y, m, d] = parseDay(key);
  return dayKey(new Date(y, m - 1, d + n, 12).getTime());
};
const nextDayKey = (key: string) => addDays(key, 1);
const minute = (ms: number) => Math.floor(ms / 60_000);
/** The local midnight that ends the day. */
const endOfDay = (key: string) => {
  const [y, m, d] = parseDay(key);
  return new Date(y, m - 1, d + 1).getTime();
};

export interface PickContext {
  pool: (kind: LibraryKind) => LibraryEntry[];
  /** values already given to the day's batch, per kind */
  used: Record<LibraryKind, Set<number>>;
  random: () => number;
  /** library ids ranked best first, only those with enough videos */
  best: (kind: LibraryKind) => number[];
  /** values a "stop using" rule took out of the campaign's random and best picks */
  excluded?: Record<LibraryKind, Set<number>>;
  /** the campaign picking: random and best skip entries another campaign's Autorun added */
  campaignId?: number;
  /** a rule's video: the value it matched, for same_as_rule */
  fixed?: Partial<Record<LibraryKind, number>>;
  /** what the picker had to fall back on, for the task to say */
  notes?: string[];
}

/**
 * The hook, angle or CTA for one copy. random: uniform among the values the day's batch hasn't had yet (repeating
 * only once the library runs out); best: the highest median score with enough videos, random until one has;
 * named: that entry; same_as_rule: the value the rule matched. Random and best skip values a rule stopped using
 * (when every value is stopped, they pick from all of them and say so in ctx.notes); named never does. Random and
 * best never pick an entry another campaign's Autorun added (it's that campaign's). Null when there is nothing to
 * pick, and always for none (the part is left out on purpose).
 */
export function pickValue(kind: LibraryKind, pick: ValuePick, ctx: PickContext): LibraryEntry | null {
  if (pick.pick === "none") return null;
  const all = ctx.pool(kind);
  const foreign = (e: LibraryEntry) => e.ownerCampaignId != null && e.ownerCampaignId !== ctx.campaignId;
  const pool = pick.pick === "random" || pick.pick === "best" ? all.filter((e) => !foreign(e)) : all;
  const stopped = ctx.excluded?.[kind];
  let open = stopped?.size ? pool.filter((e) => !stopped.has(e.id)) : pool;
  if ((pick.pick === "random" || pick.pick === "best") && pool.length && !open.length) {
    open = pool;
    ctx.notes?.push(`every ${kind} in the library was stopped by a rule, so it picked from all of them`);
  }
  const random = () => {
    const fresh = open.filter((e) => !ctx.used[kind].has(e.id));
    const from = fresh.length ? fresh : open;
    return from.length ? from[Math.min(Math.floor(ctx.random() * from.length), from.length - 1)] : null;
  };
  let chosen: LibraryEntry | null = null;
  if (pick.pick === "named") chosen = pool.find((e) => e.id === pick.id) ?? null;
  else if (pick.pick === "same_as_rule") chosen = pool.find((e) => e.id === ctx.fixed?.[kind]) ?? null;
  else if (pick.pick === "best") chosen = ctx.best(kind).map((id) => open.find((e) => e.id === id)).find((e) => e !== undefined) ?? random();
  else if (pick.pick === "random") chosen = random();
  if (chosen) ctx.used[kind].add(chosen.id);
  return chosen;
}

/** How many of a campaign's recent subjects the script writer is shown, to draw something clearly different. */
const RECENT_SUBJECTS = 50;
/** What every drawn subject is: alone on white, so the Photo Style has a clean subject to work on. */
const DRAW_SUFFIX = "alone, centred, on a pure white background, studio photo, vertical 9:16";

const log = (t: { id: number }, msg: string) => console.log(`[campaign task ${t.id}] ${msg}`);

/**
 * The text whose @tags a row's video uses: the row's own instructions when they tag anything, else its campaign's
 * Autorun instructions' tags (the same fallback as footage:, voice: and end card:).
 */
export function rowTagText(rowText: string, autorunInstructions: string): string {
  if (mentionedTags(rowText).length) return rowText;
  return mentionedTags(autorunInstructions).map((t) => `@${t}`).join(" ");
}

export class CampaignWorker {
  store: Store;
  campaigns: CampaignStore;
  analytics: AnalyticsStore;
  productions: Productions;
  reviews: ReviewService;
  ai: AiService | null;
  now: () => number;
  random: () => number;
  speech: (text: string, outDir: string) => Promise<string>;
  music: (prompt: string, sec: number, outDir: string) => Promise<string>;
  write: typeof writeScript;
  dir: string;
  photoStyles: Pick<PhotoStyleJobs, "renderFile"> | null;
  draw: NonNullable<CampaignWorkerDeps["drawImage"]>;
  gpu: NonNullable<CampaignWorkerDeps["gpu"]>;
  gameplay: Required<NonNullable<CampaignWorkerDeps["gameplay"]>>;
  transcribe: NonNullable<CampaignWorkerDeps["transcribe"]>;
  instructedCaption: CampaignWorkerDeps["instructedCaption"];
  /** long steps (the script, the audio) running in this process, by task id */
  work = new Map<number, Promise<void>>();
  /** Photo Style posts waiting for their turn to draw and style (photoLane), and whether one is running or being picked */
  private photoWaiting: { id: number; go: () => void }[] = [];
  private photoBusy = false;
  running: Promise<void> | undefined;
  timer: NodeJS.Timeout | undefined;
  /**
   * Called when campaigns stop: a campaign's id (Stop Campaign) or null (the kill switch). The app ends a running
   * agent launch through it, so this worker never needs the launcher.
   */
  onStop: (campaignId: number | null) => void = () => {};
  /** Called for each task retired because its row changed, before anything of it is undone: the app ends its agent launch through it. */
  onRetire: (taskId: number) => void = () => {};
  /** The task FreePoster's own Claude launch is making now, if any (the app answers it from the launcher). */
  making: () => { taskId: number; campaignId: number } | undefined = () => undefined;

  constructor(deps: CampaignWorkerDeps) {
    this.store = deps.store;
    this.campaigns = new CampaignStore(deps.store);
    this.analytics = new AnalyticsStore(deps.store);
    this.productions = deps.productions;
    this.reviews = deps.reviews;
    this.ai = deps.ai;
    this.now = deps.now ?? Date.now;
    this.random = deps.random ?? Math.random;
    this.speech = deps.speech ?? ((text, dir) => generateSpeech(text, dir));
    this.music = deps.music ?? ((prompt, sec, dir) => generateMusic(prompt, sec, dir));
    this.write = deps.writeScript ?? writeScript;
    this.photoStyles = deps.photoStyles ?? null;
    this.draw = deps.drawImage ?? ((prompt, out, o) => drawImage(prompt, out, o));
    this.gpu = deps.gpu ?? ((fn) => fn());
    this.gameplay = {
      resolve: deps.gameplay?.resolve ?? resolveFootage, index: deps.gameplay?.index ?? indexFootage,
      write: deps.gameplay?.write ?? writeGameplayScript, writeRaw: deps.gameplay?.writeRaw ?? writeRawCaption,
    };
    this.dir = deps.dir ?? join(dataDir, "campaigns");
    this.transcribe = deps.transcribe ?? (async () => ({ words: [], language: null }) as unknown as Transcript);
    this.instructedCaption = deps.instructedCaption;
    this.reviews.ownedByCampaign = (s) => this.owns(s);
    this.reviews.agentFilm = (r) => this.agentFilmReview(r.id);
    this.reviews.campaignRedo = (r) => this.campaignRedoText(r.id);
    // A saved (or restored) table retires the videos its changed rows no longer want. It may run inside the caller's
    // transaction (Autorun's), so it opens none of its own, and its failure never fails the save.
    this.campaigns.onRowsChanged = (id, before, after) => {
      try {
        this.retireChangedRows(id, before, after);
      } catch (err) {
        console.error(`campaign ${id}: couldn't retire the changed rows' videos: ${(err as Error).message}`);
      }
    };
  }

  start(intervalMs = 15_000) {
    const tick = () => {
      void this.tick().catch((err) => console.error(`campaigns: ${(err as Error).message}`));
      this.timer = setTimeout(tick, intervalMs);
    };
    tick();
  }

  stop() {
    clearTimeout(this.timer);
  }

  /** Resolves once no script or audio step started by this worker is still running. */
  async idle() {
    while (this.work.size || this.running) await Promise.all([...this.work.values(), this.running]);
  }

  // ---- making today's tasks ----

  /** Today's (local) tasks of every runnable campaign; repeats are no-ops. Returns how many were made. */
  materialize(date: Date = new Date(this.now())): number {
    const key = dayKey(date.getTime());
    const dayIndex = date.getDay();
    const best = new Map<LibraryKind, number[]>();
    // Every line with a post time is made ahead too: the next two local days, for slots within CLAUDE_LEAD_HOURS.
    const ahead = [1, 2].map((n) => {
      const k = addDays(key, n);
      const [y, m, d] = parseDay(k);
      return { key: k, dayIndex: new Date(y, m - 1, d, 12).getDay() };
    });
    let made = 0;
    for (const c of this.campaigns.campaigns()) {
      if (!this.campaigns.isRunnable(c) || !c.compiled) continue;
      try {
        made += this.materializeCampaign(c, key, dayIndex, best, date.getTime());
        for (const a of ahead) made += this.materializeCampaign(c, a.key, a.dayIndex, best, date.getTime(), true);
      } catch (err) {
        console.error(`campaign ${c.id}: couldn't make today's tasks: ${(err as Error).message}`);
      }
    }
    return made;
  }

  private materializeCampaign(c: Campaign, key: string, dayIndex: number, best: Map<LibraryKind, number[]>, now: number, ahead = false): number {
    const instructions = c.compiled!.days[DAYS[dayIndex]] ?? [];
    if (!instructions.length) return 0;
    let existing = this.campaigns.tasksOn(c.id, key);
    // A slot missed today (no video made) whose row has since moved to a time still ahead is made again, fresh from
    // the row as it is now: saving the new time means it should run at that time.
    const missedSlots = new Map(existing.filter((t) => t.state === "missed" && t.postId === null).map((t) => [`${t.instructionIndex}:${t.copy}`, t]));
    if (missedSlots.size) {
      const retired = new Set<number>();
      instructions.forEach((ins) => {
        if (ins.row === undefined) return; // only a table row's time can be moved
        for (let copy = 0; copy < (ins.kind === "make" ? ins.count : 1); copy++) {
          const t = missedSlots.get(`${ROW_INSTRUCTION_BASE + ins.row}:${copy}`);
          const hhmm = lineTime(ins, copy, c.defaultPostTimes);
          if (!t || hhmm === null || hhmm === (t.choices as unknown as TaskChoices).postTime || localAt(key, hhmm) <= now) continue;
          if (this.campaigns.retireMissed(t.id)) retired.add(t.id);
        }
      });
      if (retired.size) existing = this.campaigns.tasksOn(c.id, key);
    }
    const have = new Set(existing.map((t) => `${t.instructionIndex}:${t.copy}`));
    const ctx = this.pickContext(c, existing, best);
    // Kept videos are numbered across the whole day (instruction, then copy order), so every name is the day's own.
    const keepNo = new Map<string, number>();
    instructions.forEach((ins, index) => {
      if (ins.kind === "make" && ins.post === null) for (let copy = 0; copy < ins.count; copy++) keepNo.set(`${index}:${copy}`, keepNo.size + 1);
    });
    let made = 0;
    instructions.forEach((ins, index) => {
      // An Agent row whose look has left the catalogue (hidden by a sync, or never synced) doesn't run: the table
      // says so, and no task is made (nor a failure sent) until the look is back.
      if (ins.kind === "make" && ins.look && ins.look !== PURE_GAMEPLAY_ID) {
        const look = lookByKey(this.store, ins.look);
        if (!look || look.hidden) return;
      }
      // A table row's tasks are named by the row, so adding, removing or moving rows mid-day never re-makes or skips one.
      const instructionIndex = ins.row !== undefined ? ROW_INSTRUCTION_BASE + ins.row : index;
      const copies = ins.kind === "make" ? ins.count : 1;
      for (let copy = 0; copy < copies; copy++) {
        if (have.has(`${instructionIndex}:${copy}`)) continue;
        // A time already come today (this very minute, or earlier) is next week's: only a time still ahead is made
        // today. A video to keep has no time, so it's always made.
        const hhmm = lineTime(ins, copy, c.defaultPostTimes);
        if (hhmm !== null && localAt(key, hhmm) <= now) continue;
        // A later day's slot is made once it's within CLAUDE_LEAD_HOURS; a video to keep (no time) only on its day.
        if (ahead && (hhmm === null || localAt(key, hhmm) - now > CLAUDE_LEAD_HOURS * HOUR)) continue;
        const { choices, error } = this.resolve(c, ins, copy, DAY_LABELS[dayIndex], ctx, keepNo.get(`${index}:${copy}`) ?? copy + 1);
        const id = this.campaigns.addTask({
          campaignId: c.id, date: key, dayIndex, instructionIndex, copy, kind: ins.kind, choices: choices as unknown as Record<string, unknown>,
          state: error ? "failed" : "queued", error,
        });
        if (id === null) continue;
        made++;
        if (error) this.tell(this.campaigns.task(id)!, "campaign.failed", error);
      }
    });
    return made;
  }

  /** The picker's view of one campaign's day: the values its tasks that day already have, and what rules stopped. */
  private pickContext(c: Campaign, existing: CampaignTask[], best: Map<LibraryKind, number[]>): PickContext {
    const used: Record<LibraryKind, Set<number>> = { hook: new Set(), angle: new Set(), cta: new Set() };
    for (const t of existing) {
      for (const kind of ["hook", "angle", "cta"] as LibraryKind[]) {
        const e = t.choices[kind] as LibraryEntry | undefined;
        if (e) used[kind].add(e.id);
      }
    }
    const stopped = this.campaigns.excluded(c.id);
    const pools = new Map<LibraryKind, LibraryEntry[]>();
    return {
      pool: (kind) => { if (!pools.has(kind)) pools.set(kind, this.campaigns.entries(kind)); return pools.get(kind)!; },
      used,
      random: this.random,
      best: (kind) => { if (!best.has(kind)) best.set(kind, this.bestRanking(kind)); return best.get(kind)!; },
      excluded: { hook: new Set(stopped.hook), angle: new Set(stopped.angle), cta: new Set(stopped.cta) },
      campaignId: c.id,
    };
  }

  /**
   * A rule's videos, dated today: count copies of a make instruction the rule built, picked by the same picker
   * (same_as_rule takes `fixed`) and made by the same pipeline as any make task. Their instruction index is
   * 1000 + the rule's index, each firing taking the next copy numbers, so they never meet the day's own tasks.
   * Returns the new tasks' ids (a copy that can't be made is a failed task, told like any other).
   */
  addRuleTasks(c: Campaign, ruleIndex: number, ins: MakeInstruction, fixed: Partial<Record<LibraryKind, number>>, rule: NonNullable<TaskChoices["rule"]>, now = this.now()): number[] {
    const key = dayKey(now);
    const dayIndex = new Date(now).getDay();
    const existing = this.campaigns.tasksOn(c.id, key);
    const ctx = this.pickContext(c, existing, new Map());
    ctx.fixed = fixed;
    const instructionIndex = RULE_INSTRUCTION_BASE + ruleIndex;
    let copy = Math.max(-1, ...existing.filter((t) => t.instructionIndex === instructionIndex).map((t) => t.copy)) + 1;
    // Kept names go on after the day's own: those already made and those the day's lines will make.
    const dayKeeps = (c.compiled?.days[DAYS[dayIndex]] ?? []).reduce((n, i) => n + (i.kind === "make" && i.post === null ? i.count : 0), 0);
    const keptNo = (t: CampaignTask) => Number(/-(\d+)$/.exec(String((t.choices as unknown as TaskChoices).libraryName ?? ""))?.[1] ?? 0);
    let keepNo = Math.max(dayKeeps, ...existing.map(keptNo));
    const ids: number[] = [];
    for (let i = 0; i < ins.count; i++, copy++) {
      const { choices, error } = this.resolve(c, ins, copy, DAY_LABELS[dayIndex], ctx, ins.post === null ? ++keepNo : copy + 1);
      choices.rule = rule;
      const id = this.campaigns.addTask({
        campaignId: c.id, date: key, dayIndex, instructionIndex, copy, kind: "rule", choices: choices as unknown as Record<string, unknown>,
        state: error ? "failed" : "queued", error,
      });
      if (id === null) continue;
      ids.push(id);
      if (error) this.tell(this.campaigns.task(id)!, "campaign.failed", error);
    }
    return ids;
  }

  /** One copy's choices; an error when it can't be made at all. */
  private resolve(c: Campaign, ins: MakeInstruction | PostInstruction, copy: number, day: string, ctx: PickContext, keepNo: number): { choices: TaskChoices; error: string | null } {
    const defaults = c.defaultPostTimes;
    const choices: TaskChoices = {
      instruction: structuredClone(ins), campaignName: c.name, day, style: ins.style, types: [...ins.types], postTime: null, accountSetId: c.accountSetId,
    };
    const problems: string[] = [];
    if (ins.kind === "make") {
      const notes: string[] = [];
      ctx.notes = notes;
      for (const kind of ["hook", "angle", "cta"] as LibraryKind[]) {
        if (ins[kind].pick === "none") continue; // left out on purpose: nothing to pick, and not a problem
        const entry = pickValue(kind, ins[kind], ctx);
        if (entry) choices[kind] = entry;
        else problems.push(ins[kind].pick === "named" || ins[kind].pick === "same_as_rule" ? `its ${kind} is no longer in the library` : `the library has no ${kind} to pick`);
      }
      if (notes.length) choices.notes = notes;
      if (ins.post === null) choices.libraryName = `${c.name.replace(/\s+/g, "")}-${day}-${keepNo}`;
      else if (ins.post.at !== "default") choices.postTime = ins.post.at;
      else if (defaults.length) choices.postTime = defaults[copy % defaults.length];
      else problems.push("it posts at the default time, and the campaign has no default post times");
    } else {
      choices.postTime = ins.at ?? defaults[0] ?? null;
      if (!choices.postTime) problems.push("the line has no time, and the campaign has no default post times");
      // A table row's labels for the recorded video: only a named one says what it is (random or best would guess).
      for (const kind of ["hook", "angle", "cta"] as LibraryKind[]) {
        const p = ins[kind];
        if (p?.pick !== "named") continue;
        const entry = ctx.pool(kind).find((e) => e.id === p.id);
        if (entry) choices[kind] = entry;
      }
    }
    return { choices, error: problems.length ? problems.join("; ") : null };
  }

  /** Library ids of a kind by median score (enough videos only), best first. Plain code: no AI. */
  private bestRanking(kind: LibraryKind): number[] {
    const labels = this.analytics.allLabels();
    if (!labels.length) return [];
    const jobs = this.analytics.scoredJobs();
    const snapshotsByJob = new Map(jobs.map((j) => [j.id, this.analytics.snapshots(j.id)]));
    const scores = scoreVideos({ labels, snapshotsByJob, jobs, now: this.now() });
    return compareLabels(scores, labels, kind, BEST_AGE).filter((r) => r.enough).map((r) => Number(r.key)).filter(Number.isInteger);
  }

  // ---- running tasks ----

  /** Makes today's tasks and moves every open task on by one step. Overlapping calls share one run. */
  tick(): Promise<void> {
    this.running ??= this.run().finally(() => { this.running = undefined; });
    return this.running;
  }

  private async run() {
    try {
      this.sweepHeld();
      // A retried campaign job waits held for its task to place it again.
      if (!this.campaigns.killed()) this.placeHeld();
    } catch (err) {
      console.error(`campaigns: held posts: ${(err as Error).message}`);
    }
    try {
      this.materialize();
    } catch (err) {
      console.error(`campaigns: materialize: ${(err as Error).message}`);
    }
    for (const listed of this.campaigns.tasksIn(ACTIVE)) {
      if (this.work.has(listed.id)) continue;
      // A save while an earlier task's step was awaited may have replaced this one since the list was read.
      const t = this.campaigns.task(listed.id);
      if (!t || !ACTIVE.includes(t.state)) continue;
      try {
        await this.step(t);
      } catch (err) {
        this.fail(t.id, (err as Error).message);
      }
    }
  }

  private async step(t: CampaignTask) {
    const c = t.choices as unknown as TaskChoices;
    switch (t.state) {
      case "queued":
        if (t.kind === "post") return this.findVideo(t);
        // An Agent row's film is never scripted or rendered here: its brief goes out to an agent. A Create row with a
        // Lemo style (scripted) has its script written here first, then its brief goes out.
        if (c.instruction.kind === "make" && c.instruction.look && !c.instruction.scripted) return this.offerBrief(t, c);
        if (c.waitUntil !== undefined && this.now() < c.waitUntil) return; // waiting for tomorrow's AI budget
        if (this.stopped(t)) return; // stopped: nothing new starts
        if (c.waitUntil !== undefined) this.setChoices(t.id, { waiting: undefined, waitUntil: undefined });
        this.campaigns.updateTask(t.id, { state: "scripting" });
        return this.spawn(t, () => this.makeScript(t.id));
      case "awaiting_agent":
        return this.followBrief(t);
      case "scripting":
        // A script left half-written by a restart is written again; a scripted Lemo film whose script is written
        // and whose brief isn't out yet (its lead time, or a stopped campaign) goes straight on to its brief.
        return this.spawn(t, () => this.makeScript(t.id));
      case "rendering":
        // A Photo Style row's subject is drawn and styled (after a restart, a drawing already made is only styled).
        if (t.productionId === null && this.isPhotoStyleTask(c)) return this.spawn(t, () => this.drawSubject(t.id));
        if (t.productionId === null) return this.spawn(t, () => this.makeAudio(t.id));
        return this.checkProduction(t, c);
      case "editing":
        return this.checkEdit(t);
      case "reviewing":
        // A Slideshow row with a sound renders its slideshow first: in the background, so other tasks don't wait.
        if (t.reviewId === null) return c.photos && this.soundsOf(t, c).local ? this.spawn(t, () => this.requestReview(t, c)) : this.requestReview(t, c);
        return this.followReview(t, c);
      case "scheduled":
        return this.followPost(t);
    }
  }

  /** Runs a long step in the background; its failure fails only this task. */
  private spawn(t: CampaignTask, fn: () => Promise<void>) {
    if (this.work.has(t.id)) return;
    const p = fn()
      .catch((err) => this.fail(t.id, (err as Error).message))
      .finally(() => this.work.delete(t.id));
    this.work.set(t.id, p);
  }

  private choices(id: number): TaskChoices {
    return this.campaigns.task(id)!.choices as unknown as TaskChoices;
  }

  private setChoices(id: number, patch: Partial<TaskChoices>) {
    this.campaigns.updateTask(id, { choices: { ...this.choices(id), ...patch } as unknown as Record<string, unknown> });
  }

  /**
   * Writes with the row's model; when it fails, with the row's secondary model (if any). Only when that fails too (or
   * there is none) does it throw, with both reasons. Null: the AI budget is spent, and the task waits for tomorrow's.
   */
  private async withRowModels<T>(id: number, c: TaskChoices, write: (model: string | undefined) => Promise<T>): Promise<{ value: T; note?: string } | null> {
    const model = c.instruction.kind === "make" ? c.instruction.model : undefined;
    const secondary = c.instruction.kind === "make" ? c.instruction.secondaryModel : undefined;
    const overBudget = (err: unknown) => err instanceof OverBudget || (err as Error)?.name === "OverBudget";
    try {
      return { value: await write(model) };
    } catch (err) {
      if (overBudget(err)) { this.waitForBudget(id); return null; }
      if (!secondary || secondary === model) throw err;
      const first = (err as Error).message;
      log({ id }, `${model} failed (${first}); writing the script with ${secondary}`);
      try {
        return { value: await write(secondary), note: `${model} failed (${first}); ${secondary} wrote the script` };
      } catch (err2) {
        if (overBudget(err2)) { this.waitForBudget(id); return null; }
        throw new Error(`${first}; the secondary model ${secondary} failed too: ${(err2 as Error).message}`);
      }
    }
  }

  /** Any Pure Gameplay task: a Create row's (FreePoster writes the script) or an Agent row's (its agent does). */
  private isAnyGameplay(c: TaskChoices): boolean {
    return this.isGameplayTask(c) || (c.instruction?.kind === "make" && c.instruction.look === PURE_GAMEPLAY_ID);
  }

  /**
   * What a redo of this review's campaign video does when FreePoster makes it itself (followReview), so no agent is
   * asked to revise it: a Pure Gameplay video, or a photo task's video (a Slideshow row with a sound). Null for others.
   */
  private campaignRedoText(reviewId: number): string | null {
    const rows = this.store.db.prepare("SELECT id FROM campaign_tasks WHERE review_id = ?").all(reviewId) as { id: number }[];
    for (const { id } of rows) {
      const c = this.campaigns.task(id)?.choices as unknown as TaskChoices | undefined;
      if (!c) continue;
      if (this.isAnyGameplay(c)) {
        return this.isGameplayTask(c) ? "its campaign writes the script again from the footage, with the note, and cuts a new video"
          : "its campaign sends the agent a new brief for the footage, with the note";
      }
      if (c.photos) return "its campaign picks the photos and writes the caption again";
    }
    return null;
  }

  /** A Pure Gameplay video's redo: planned again from its footage (re-indexed if it changed), with the user's note. */
  private redoGameplay(t: CampaignTask, c: TaskChoices, note: string | null, reason: string | null) {
    const ask = note?.trim() || (reason && reason !== "none" ? reason : "make a new version");
    this.setChoices(t.id, {
      gameplayScript: undefined, script: undefined, gameplay: undefined, delivery: undefined, brief: undefined, lease: undefined,
      offers: undefined, progress: undefined, redoNote: ask, ...(this.isGameplayTask(c) ? {} : { briefRound: (c.briefRound ?? 1) + 1 }),
      rawFile: undefined, ...(c.rawFile ? { rawAvoid: c.rawFile } : {}),
    });
    this.campaigns.updateTask(t.id, { state: "queued", editId: null, reviewId: null, error: null });
    log(t, `redo asked: planned again from the footage (${ask})`);
  }

  /** A Create row whose editing style is Pure Gameplay: made from footage, not by WanGP. */
  private isGameplayTask(c: TaskChoices): boolean {
    if (c.instruction?.kind !== "make" || c.instruction.look) return false;
    const style = styleById(this.store, c.style);
    return Boolean(style && campaignOnly(style));
  }

  /**
   * A Pure Gameplay task's footage (from its row's "footage:" lines, else its campaign's Autorun instructions), voice
   * (its "voice:" line, else the Autorun one, else the allowed voice the campaign used least recently; a raw cut, which
   * speaks none, gets the default), cut ("cut: raw" on the row only),
   * end card (the row's "end card:" line, else the Autorun one; its image read and fixed by sha256) and usable moments,
   * each file indexed once (a raw cut needs none). Null: the task failed, with why.
   */
  private async prepareGameplay(id: number): Promise<{ footage: FootageFile[]; voice: string; moments: Moment[]; directives: Directives; raw: boolean; endCard: ManifestEndCard | null } | null> {
    const t = this.campaigns.task(id)!;
    const c = this.choices(id);
    const text = c.instruction.kind === "make" ? c.instruction.instructions ?? "" : "";
    const autorun = this.campaigns.campaign(t.campaignId)?.autorunInstructions ?? "";
    const setId = c.accountSetId ?? defaultSetId(this.store);
    const tagged = tagFieldProblem(this.store, "gameplay", this.tagText(id, c), setId);
    if (tagged) { this.fail(id, tagged); return null; }
    const directives = parseDirectives(text);
    directives.rest = expandTextTags(this.store, directives.rest, setId); // a text resource's @tag reads as its words
    if (directives.cut !== null && directives.cut !== "raw" && directives.cut !== "narrated") { this.fail(id, "cut must be raw or narrated"); return null; }
    const raw = directives.cut === "raw";
    const asked = directives.voice ?? parseDirectives(autorun).voice;
    let voice: string;
    if (asked !== null || raw) {
      try { voice = pickVoice(this.store, asked); } catch (err) { this.fail(id, (err as Error).message); return null; }
    } else {
      // None named: the task keeps the voice it was given (while still allowed), else the campaign's least recent one,
      // recorded at once (nothing awaited since the history was read) so a task made alongside sees it as used.
      voice = c.voice && allowedVoices(this.store).voices.includes(c.voice) ? c.voice : pickVoice(this.store, null, this.recentVoices(t));
      if (c.voice !== voice) this.setChoices(id, { voice });
    }
    const endCard = await this.readEndCard(endCardFor(text, autorun));
    if (typeof endCard === "string") { this.fail(id, endCard); return null; }
    const footage = await this.gameplay.resolve(pointersFor(text, autorun));
    if (typeof footage === "string") { this.fail(id, footage); return null; }
    if (raw) return { footage, voice, moments: [], directives, raw, endCard };
    log({ id }, `indexing ${footage.length} footage ${footage.length === 1 ? "file" : "files"}`);
    const indexes = [];
    for (const f of footage) indexes.push(await this.gameplay.index(f));
    const moments = usableMoments(indexes);
    if (!moments.length) { this.fail(id, "no usable gameplay in the footage"); return null; }
    return { footage, voice, moments, directives, raw, endCard };
  }

  /** An end card's image checked and fixed by its sha256; or why it can't be used. */
  private async readEndCard(card: ReturnType<typeof endCardFor>): Promise<ManifestEndCard | string | null> {
    if (card === null || typeof card === "string") return card;
    if (!existsSync(card.image) || !statSync(card.image).isFile()) return `end card image ${card.image} doesn't exist`;
    try {
      const info = await probe(card.image);
      if (!info.width || !info.height) throw new Error("no picture");
    } catch { return `end card image ${card.image} isn't an image ffmpeg can read`; }
    return { ...card, imageSha256: await hashFile(card.image) };
  }

  /** A Pure Gameplay script's target length: the row's, less the end card's. */
  private gameplayTarget(c: TaskChoices, endCard: ManifestEndCard | null): number | undefined {
    const sec = c.instruction.kind === "make" ? c.instruction.sec ?? undefined : undefined;
    return sec === undefined || !endCard ? sec : sec - END_CARD_SEC;
  }

  /** A Pure Gameplay Create row: footage indexed, script written from it, then its edit speaks and cuts it. */
  private async makeGameplay(id: number) {
    const prep = await this.prepareGameplay(id);
    if (!prep) return;
    if (prep.raw) return this.makeRawGameplay(id, prep);
    const c = this.choices(id);
    // A script written before is kept only while every moment it names is still in the footage (a re-exported
    // recording has new moments, so it's written again).
    const ids = new Set(prep.moments.map((m) => m.id));
    let script = c.gameplayScript?.lines.every((l) => ids.has(l.moment)) ? c.gameplayScript : undefined;
    if (!script) {
      if (!this.ai) throw new Error("no AI provider is set up to write the script");
      log({ id }, "writing the gameplay script");
      const targetSec = this.gameplayTarget(c, prep.endCard);
      const written = await this.withRowModels(id, c, (model) => this.gameplay.write({ ai: this.ai! }, this.spoken(c), prep.moments,
        { targetSec, instructions: [prep.directives.rest, c.redoNote ? `Redo: ${c.redoNote}` : ""].filter(Boolean).join("\n"), quoted: prep.directives.quoted, model }));
      if (!written) return;
      if (this.replaced(id)) return; // its row changed while the script was being written
      script = written.value;
      this.setChoices(id, {
        gameplayScript: script,
        script: { lines: script.lines.map((l) => l.text), shots: [], caption: script.caption, title: script.title, musicPrompt: "" },
        ...(written.note ? { notes: [...(this.choices(id).notes ?? []), written.note] } : {}),
      });
    }
    await this.startGameplayEdit(id, { footage: prep.footage, voice: prep.voice, endCard: prep.endCard }, script);
  }

  /**
   * A raw Pure Gameplay Create row: one footage file (picked by its day, kept on retry, another on redo) from its start, for the row's length
   * less the card; only its caption and title are written. Kept on retry like a script.
   */
  private async makeRawGameplay(id: number, prep: { footage: FootageFile[]; voice: string; directives: Directives; endCard: ManifestEndCard | null }) {
    const c = this.choices(id);
    const t = this.campaigns.task(id)!;
    const file = prep.footage.find((f) => f.sha256 === c.rawFile) ?? pickRawFile(prep.footage, rawSeed(t.date, t.instructionIndex + t.copy), c.rawAvoid);
    this.setChoices(id, { rawFile: file.sha256 });
    const sec = c.instruction.kind === "make" ? c.instruction.sec ?? Infinity : Infinity;
    const end = rawLength(file, sec, prep.endCard !== null);
    let script = c.gameplayScript?.lines.length === 0 ? c.gameplayScript : undefined;
    if (!script) {
      if (!this.ai) throw new Error("no AI provider is set up to write the caption");
      log({ id }, "writing the raw cut's caption");
      const written = await this.withRowModels(id, c, (model) => this.gameplay.writeRaw({ ai: this.ai! }, this.spoken(c),
        {
          instructions: [prep.directives.rest, c.redoNote ? `Redo: ${c.redoNote}` : ""].filter(Boolean).join("\n"), model,
          hint: briefCaptionHint(this.store, c.accountSetId),
          accountProblems: (r) => accountCaptionProblems(this.store, c.accountSetId, r.caption, r.title),
        }));
      if (!written) return;
      if (this.replaced(id)) return;
      script = { lines: [], caption: written.value.caption, title: written.value.title };
      this.setChoices(id, {
        gameplayScript: script,
        script: { lines: [], shots: [], caption: script.caption, title: script.title, musicPrompt: "" },
        ...(written.note ? { notes: [...(this.choices(id).notes ?? []), written.note] } : {}),
      });
    }
    // Only the file it plays: the others needn't stay unchanged for this video to be made.
    await this.startGameplayEdit(id, { footage: [file], voice: prep.voice, endCard: prep.endCard }, script, { file: file.sha256, end });
  }

  /** The Pure Gameplay edit of a written script (or a raw cut's caption, with the stretch it plays). */
  private async startGameplayEdit(id: number, g: { footage: FootageFile[]; voice: string; endCard: ManifestEndCard | null }, script: GameplayScript, raw?: { file: string; end: number }) {
    const style = styleById(this.store, this.choices(id).style);
    if (!style) return this.fail(id, "the Pure Gameplay style is missing");
    const source = writeGameplayManifest({
      kind: "pure-gameplay", footage: g.footage, script, voice: g.voice,
      ...(raw ? { cut: "raw" as const, raw } : {}), ...(g.endCard ? { endCard: g.endCard } : {}),
    });
    if (this.replaced(id)) return;
    const edit = this.store.createEdit(source.path, source.sha256, style.settings);
    this.setChoices(id, { gameplay: g });
    this.campaigns.updateTask(id, { state: "editing", editId: edit.id });
    log({ id }, `edit ${edit.id} (Pure Gameplay, ${g.voice})`);
  }

  private async makeScript(id: number) {
    const c = this.choices(id);
    if (this.isGameplayTask(c)) return this.makeGameplay(id);
    if (!c.script) {
      // A Slideshow row that can't post (no image tagged, or its Photo Style deleted) fails before any AI is spent on its caption.
      const unusable = this.isPhotoStyleTask(c) ? this.photoStyleProblem(c) : this.isPhotoTask(c) ? await this.taggedImages(id, c) : [];
      if (typeof unusable === "string") return this.fail(id, unusable);
      if (!this.ai) throw new Error("no AI provider is set up to write the script");
      log({ id }, "writing the script");
      let script: Script;
      const photo = this.isPhotoTask(c);
      // A photo post's length is its number of photos, and only the script's caption and title are used.
      const targetSec = c.instruction.kind === "make" && !photo ? c.instruction.sec ?? undefined : undefined;
      const given = c.instruction.kind === "make" ? c.instruction.instructions : undefined;
      const instructions = photo
        ? [this.soundsOf(this.campaigns.task(id)!, c).local ? SLIDESHOW_VIDEO_NOTE : PHOTO_SCRIPT_NOTE, given?.replace(/(^|[\s(,;])@([a-z0-9][a-z0-9-]{0,31})/gi, "$1$2")].filter(Boolean).join("\n")
        : given;
      // A Photo Style row's script also says what to draw, unlike the campaign's recent subjects.
      const subject = this.isPhotoStyleTask(c) ? { subject: { recent: this.campaigns.recentSubjects(this.campaigns.task(id)!.campaignId, RECENT_SUBJECTS) } } : {};
      const written = await this.withRowModels(id, c, (m) => this.write({ ai: this.ai! }, this.spoken(c), targetSec, instructions, m, subject));
      if (!written) return;
      script = written.value;
      const note = written.note;
      if (this.replaced(id)) return; // its row changed while the script was being written
      this.setChoices(id, { script, ...(note ? { notes: [...(this.choices(id).notes ?? []), note] } : {}) });
    }
    // A Create row with a Lemo style: an agent films the script (no WanGP voiceover or music). Until its brief is
    // out the task stays scripting, and the next tick comes back here with the script already written.
    const written = this.choices(id);
    if (written.instruction.kind === "make" && written.instruction.look && written.instruction.scripted) return this.offerBrief(this.campaigns.task(id)!, written);
    // A Photo Style row draws its subject and styles it; no voiceover, music or edit.
    if (this.isPhotoStyleTask(written)) {
      this.campaigns.updateTask(id, { state: "rendering" });
      return this.drawSubject(id);
    }
    // A Slideshow row posts its tagged images as a photo carousel: no voiceover, music, video or edit.
    if (this.isPhotoTask(written)) return this.pickPhotos(id);
    this.campaigns.updateTask(id, { state: "rendering" });
    await this.makeAudio(id);
  }

  /** A Photo Style row's task: a Slideshow row that draws a new subject for every post instead of posting tagged images. */
  private isPhotoStyleTask(c: TaskChoices): boolean {
    return c.instruction?.kind === "make" && !!c.instruction.photoStyle && this.isPhotoTask(c);
  }

  /** A saved Photo Style that hasn't been deleted. */
  private livePhotoStyle(id: string) {
    return listPhotoStyles(this.store).find((p) => p.id === id);
  }

  /** Why a Photo Style row's task can't be made (its style deleted, no runner), or null. */
  private photoStyleProblem(c: TaskChoices): string | null {
    const id = (c.instruction as MakeInstruction).photoStyle!;
    if (!this.livePhotoStyle(id)) return "its Photo Style was deleted; pick another in the campaign table";
    if (!this.photoStyles) return "Photo Styles can't run here";
    return null;
  }

  /**
   * A Photo Style row's post: WanGP draws the script's subject alone on pure white (a new seed every time), the row's
   * Photo Style runs on that drawing, and its slides become the post, in a folder of their own so no other post's is
   * reused. The drawing is saved first (choices.drawn): a restart while styling styles it again instead of drawing anew.
   * Never falls back to tagged images: a failure fails the task.
   */
  private drawSubject(id: number): Promise<void> {
    return this.photoLane(id, () => this.drawAndStyle(id));
  }

  /**
   * Runs one Photo Style post's GPU work at a time, so its draw and style go back to back instead of every waiting post
   * drawing before any is styled. When the lane frees, the waiting post with the earliest slot goes next (read then, so
   * a retime while waiting counts); the pick waits one macrotask, so posts arriving together (a restart's) are ordered.
   */
  private photoLane(id: number, fn: () => Promise<void>): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.photoWaiting.push({ id, go: () => fn().then(resolve, reject).finally(() => { this.photoBusy = false; this.nextPhoto(); }) });
      this.nextPhoto();
    });
  }

  private nextPhoto() {
    if (this.photoBusy || !this.photoWaiting.length) return;
    this.photoBusy = true;
    setImmediate(() => {
      const slot = (id: number) => {
        const t = this.campaigns.task(id);
        return `${t?.date ?? "9999-99-99"} ${(t?.choices as unknown as TaskChoices | undefined)?.postTime ?? "99:99"} ${String(id).padStart(12, "0")}`;
      };
      this.photoWaiting.sort((a, b) => (slot(a.id) < slot(b.id) ? -1 : 1));
      this.photoWaiting.shift()!.go();
    });
  }

  private async drawAndStyle(id: number) {
    if (this.replaced(id)) return; // its row changed while it waited for its turn
    const c = this.choices(id);
    const problem = this.photoStyleProblem(c);
    if (problem) return this.fail(id, problem);
    const subject = c.script?.subject?.trim();
    if (!subject) return this.fail(id, "its script has no subject to draw");
    const style = this.livePhotoStyle((c.instruction as MakeInstruction).photoStyle!)!;
    const signal = new AbortController().signal;
    // A drawing saved before a restart is styled again rather than drawn again, if it is still this subject's and on disk.
    const saved = c.drawn && c.drawn.subject === subject && existsSync(c.drawn.path) ? c.drawn : null;
    let base: string, seed: number, dir: string;
    if (saved) {
      ({ path: base, seed } = saved);
      dir = dirname(base);
      log({ id }, "reusing its drawing from before a restart");
    } else {
      dir = join(this.dir, `task-${id}`, `draw-${randomUUID()}`);
      mkdirSync(dir, { recursive: true });
      base = join(dir, "base.png");
      log({ id }, `drawing "${subject}"`);
      ({ seed } = await this.gpu(() => this.draw(`${subject}, ${DRAW_SUFFIX}`, base, { signal }), { signal }));
      if (this.replaced(id)) return;
      this.setChoices(id, { drawn: { path: base, seed, subject } });
    }
    log({ id }, `running the Photo Style ${style.name}`);
    const paths = await this.photoStyles!.renderFile(base, style, { signal, outDir: dir });
    if (this.replaced(id)) return;
    const items = paths.map((path) => ({ resourceId: 0, path, sha256: createHash("sha256").update(readFileSync(path)).digest("hex") }));
    this.setChoices(id, { photos: { items, coverIndex: 0 }, subject, seed });
    this.campaigns.updateTask(id, { state: "reviewing", reviewId: null });
  }

  /** Whether a task posts photos: a Create row (not a Lemo film) whose editing style is a Slideshow. */
  private isPhotoTask(c: TaskChoices): boolean {
    if (c.instruction?.kind !== "make" || c.instruction.look) return false;
    const style = styleById(this.store, c.style);
    return Boolean(style && isPhotoStyle(style));
  }

  /**
   * A Slideshow row's photos: the images its instructions tag (@tag) in the campaign's account set, in the order
   * tagged. Its length is how many photos it posts: with more tagged, that many are picked at random (kept in their
   * tagged order), so its posts vary; with fewer, all of them. Then it goes for review as a photo post.
   */
  private async pickPhotos(id: number) {
    const c = this.choices(id);
    const ins = c.instruction as MakeInstruction;
    const images = await this.taggedImages(id, c);
    if (typeof images === "string") return this.fail(id, images);
    const tags = mentionedTags(this.tagText(id, c));
    const want = Math.max(1, ins.sec ?? images.length);
    let chosen = images;
    if (images.length > want) {
      const pool = images.map((ref, i) => ({ ref, i, key: this.random() }));
      chosen = pool.sort((a, b) => a.key - b.key).slice(0, want).sort((a, b) => a.i - b.i).map((p) => p.ref);
    }
    const photos = photoSetFromItems(chosen, 0);
    if (typeof photos === "string") return this.fail(id, photos);
    const short = images.length < want
      ? `only ${images.length} ${images.length === 1 ? "image is" : "images are"} tagged, so it posts ${images.length === 1 ? "that one" : `those ${images.length}`} (its length asks for ${want})`
      : null;
    this.setChoices(id, { photos, ...(short ? { notes: [...(c.notes ?? []), short] } : {}) });
    this.campaigns.updateTask(id, { state: "reviewing", reviewId: null });
    log({ id }, `${chosen.length} ${chosen.length === 1 ? "photo" : "photos"} picked (${tags.map((t) => `@${t}`).join(", ")})`);
  }

  /** The task's hook, angle and CTA as the script writer gets them: a text resource's @tag in them reads as its words. */
  private spoken(c: TaskChoices): { hook: LibraryEntry | null; angle: LibraryEntry | null; cta: LibraryEntry | null } {
    const setId = c.accountSetId ?? defaultSetId(this.store);
    const fill = (e: LibraryEntry | null | undefined) => (e ? { ...e, text: expandTextTags(this.store, e.text, setId) } : null);
    return { hook: fill(c.hook), angle: fill(c.angle), cta: fill(c.cta) };
  }

  /** The text whose @tags a task uses: its row's instructions, or its campaign's Autorun instructions' tags. */
  private tagText(id: number, c: TaskChoices): string {
    const own = c.instruction.kind === "make" ? c.instruction.instructions ?? "" : "";
    const t = this.campaigns.task(id);
    return rowTagText(own, t ? this.campaigns.campaign(t.campaignId)?.autorunInstructions ?? "" : "");
  }

  /** The resources a task's @tags put in its edit, or why they can't be used. */
  private async taggedResources(id: number, settings: EditSettings): Promise<ResourceUse[] | string> {
    const c = this.choices(id);
    const text = this.tagText(id, c);
    if (!mentionedTags(text).length) return [];
    return resolveAllResources(new ResourceStore(this.store), this.store, c.accountSetId ?? defaultSetId(this.store), [], text, settings.look);
  }

  /**
   * A Slideshow row's tagged images in tagged order, or why it can't post: an account set's image resources, an external
   * Image row's copy, or an external folder's images (in name order). An external image has resourceId 0.
   */
  private async taggedImages(id: number, c: TaskChoices): Promise<PhotoRef[] | string> {
    const setId = c.accountSetId ?? defaultSetId(this.store);
    const rs = new ResourceStore(this.store);
    const tags = mentionedTags(this.tagText(id, c));
    if (!tags.length) return "a Slideshow row posts a photo carousel of the images its instructions tag: write @tag for each image (from Resources) in the row's instructions";
    const ext = new ExternalStore(this.store);
    const images: PhotoRef[] = [];
    for (const tag of tags) {
      const r = rs.byTag(setId, tag);
      if (r) {
        if (r.kind !== "image") return `@${tag} is ${r.kind === "video" ? "a video" : r.kind}: a Slideshow row posts images only`;
        images.push({ resourceId: r.id, path: r.path, sha256: r.sha256 });
        continue;
      }
      const row = ext.bySlug(tag);
      if (!row) return `no resource tagged @${tag} in the campaign's account set`;
      if (row.type === "video" || row.type === "audio") return `@${tag} is ${row.type === "video" ? "a video" : "audio"}: a Slideshow row posts images only`;
      const files = await fetchExternal(this.store, row);
      if (typeof files === "string") return files;
      const imgs = files.filter((f) => f.kind === "image");
      if (!imgs.length) return `@${tag} has no images: a Slideshow row posts images only`;
      for (const f of imgs) if (!images.some((i) => !i.resourceId && i.sha256 === f.sha256)) images.push({ resourceId: 0, path: f.path, sha256: f.sha256 });
    }
    return images;
  }

  /** The voiceover and the music, on the GPU lane when it's free; then the production. */
  private async makeAudio(id: number) {
    if (this.isGameplayTask(this.choices(id))) return this.fail(id, "a Pure Gameplay video is never made by WanGP; retry it to plan it again from its footage");
    const t = this.campaigns.task(id)!;
    if (t.state !== "rendering" || t.productionId !== null) return;
    const c = this.choices(id);
    if (!c.script) throw new Error("the script is missing");
    const script = c.script;
    if (!c.voiceover || !c.music) {
      const dir = join(this.dir, `task-${id}`);
      mkdirSync(dir, { recursive: true });
      const done = await this.productions.borrowGpu(async () => {
        if (!this.choices(id).voiceover) {
          log({ id }, "making the voiceover");
          this.setChoices(id, { voiceover: await this.speech(script.lines.join("\n"), dir) });
        }
        if (!this.choices(id).music) {
          log({ id }, "making the music");
          const sec = script.shots.reduce((n, s) => n + s.sec, 0);
          this.setChoices(id, { music: await this.music(script.musicPrompt, sec, dir) });
        }
      });
      if (!done) return; // a GPU shot is running: next tick
    }
    if (this.replaced(id)) return;
    const audio = this.choices(id);
    const videoModel = audio.instruction.kind === "make" ? audio.instruction.videoModel : undefined;
    const p = await this.productions.createStaged(buildGeneratedProduction(script, { voiceover: audio.voiceover!, music: audio.music! }, true, videoModel));
    if (this.replaced(id)) {
      this.productions.cancel?.(p.id); // its row changed while the production was being staged
      return;
    }
    this.campaigns.updateTask(id, { productionId: p.id });
    log({ id }, `production ${p.id} queued`);
  }

  private async checkProduction(t: CampaignTask, c: TaskChoices) {
    const p = this.productions.productions.get(t.productionId!);
    if (!p) return this.fail(t.id, `its production ${t.productionId} is gone`);
    if (p.state === "failed" || p.state === "cancelled" || p.state === "rejected") {
      return this.fail(t.id, `the video couldn't be made: ${p.error ?? p.state}`);
    }
    if (p.state !== "ready" && p.state !== "approved") return;
    if (!p.outputPath) return this.fail(t.id, `production ${p.id} has no video`);
    await this.startEdit(t.id, p.outputPath, c.style);
  }

  /** The editing style's edit of a finished video. */
  private async startEdit(id: number, video: string, styleId: string | null) {
    const style = styleById(this.store, styleId);
    if (!style) return this.fail(id, `the editing style ${styleId ?? "(none)"} no longer exists`);
    const hash = await hashFile(video);
    if (this.replaced(id)) return; // its row changed while the video was being read
    const resources = await this.taggedResources(id, style.settings);
    if (typeof resources === "string") return this.fail(id, resources);
    if (this.replaced(id)) return;
    const edit = this.store.createEdit(video, hash, resources.length ? { ...style.settings, resources } : style.settings);
    this.campaigns.updateTask(id, { state: "editing", editId: edit.id });
    log({ id }, `edit ${edit.id} (${style.name})`);
  }

  private async checkEdit(t: CampaignTask) {
    const latest = this.store.latestRevision(t.editId!);
    if (latest !== t.editId) this.campaigns.updateTask(t.id, { editId: latest });
    const e = this.store.edit(latest);
    if (!e) return this.fail(t.id, "its edit is gone");
    if (e.state === "failed") return this.fail(t.id, `the edit failed: ${e.error ?? "unknown error"}`);
    if (e.state === "rejected" || e.state === "superseded") return this.fail(t.id, `its edit was ${e.state}`);
    if (e.state !== "ready") return;
    this.campaigns.updateTask(t.id, { state: "reviewing", reviewId: null });
    await this.requestReview(this.campaigns.task(t.id)!, t.choices as unknown as TaskChoices);
  }

  // ---- agent films ----

  /**
   * An Agent row's brief goes out CLAUDE_LEAD_HOURS before its slot (a film to keep, at once); a Create row's Lemo
   * film's (scripted) goes out as soon as its script is written, however close its slot, as a WanGP video starts at
   * once (its task itself is made up to CLAUDE_LEAD_HOURS ahead). Never while its campaign is stopped. Its look must still be in the catalogue then; once the brief is out,
   * it keeps that look.
   */
  private offerBrief(t: CampaignTask, c: TaskChoices) {
    const now = this.now();
    const postAt = c.postTime === null ? null : localAt(t.date, c.postTime);
    const scripted = (c.instruction as MakeInstruction).scripted === true;
    if (!scripted && postAt !== null && now < postAt - CLAUDE_LEAD_HOURS * HOUR) return;
    // An Agent row's deadline has already passed (the app was off, or the campaign stopped, through it): no brief is offered.
    const deadline = postAt === null || scripted ? null : postAt - REVIEW_BUFFER_MINUTES * 60_000;
    if (deadline !== null && now >= deadline) return this.missBrief(t, deadline);
    if (this.stopped(t)) return; // stopped: no new brief is offered
    const key = (c.instruction as MakeInstruction).look!;
    // A Pure Gameplay Agent row: its footage is indexed first (in the background), so the brief can list its moments.
    if (key === PURE_GAMEPLAY_ID) return this.spawn(t, () => this.offerGameplayBrief(t.id, postAt));
    const look = lookByKey(this.store, key);
    if (!look || look.hidden) return this.fail(t.id, `the Lemo style ${key} is no longer in Lemo-Opuscar`);
    this.sendBrief(t, c, buildBrief(this.store, c, look, postAt, now), look.name);
  }

  /** The voices this task's campaign spoke in lately, newest first: not its own, nor a raw cut's (no voice is heard). */
  private recentVoices(t: CampaignTask): string[] {
    return this.campaigns.recentGameplayVoices(t.campaignId, RECENT_VOICES)
      .filter((r) => r.taskId !== t.id && parseDirectives(r.instructions ?? "").cut !== "raw").map((r) => r.voice);
  }

  /** A Pure Gameplay Agent row's brief: its footage's usable moments, the voices it may use and its quoted lines. */
  private async offerGameplayBrief(id: number, postAt: number | null) {
    const prep = await this.prepareGameplay(id);
    if (!prep) return;
    if (prep.raw) return this.fail(id, "a raw cut has no script for an agent to write: make it a Create row");
    if (this.replaced(id)) return;
    const gameplay: GameplayBrief = {
      moments: prep.moments.map((m) => ({ id: m.id, what: m.what, tags: m.tags, intensity: m.intensity })),
      voices: allowedVoices(this.store).voices, defaultVoice: prep.voice, quoted: prep.directives.quoted,
    };
    this.setChoices(id, { gameplay: { footage: prep.footage, voice: prep.voice, brief: gameplay, endCard: prep.endCard } });
    const c = this.choices(id);
    const brief = buildBrief(this.store, c, GAMEPLAY_LOOK, postAt, this.now());
    // The card fits inside the row's length: the agent's script (and its check on submit) aims for what's left.
    if (prep.endCard && brief.sec !== null) brief.sec = brief.sec - END_CARD_SEC;
    if (c.redoNote) brief.instructions = [brief.instructions, `Redo: ${c.redoNote}`].filter(Boolean).join("\n");
    this.sendBrief(this.campaigns.task(id)!, c, brief, GAMEPLAY_LOOK.name);
  }

  /** Puts a brief out: told, saved, and the task waits for an agent. */
  private sendBrief(t: CampaignTask, c: TaskChoices, brief: Brief, lookName: string) {
    const key = brief.look;
    const round = c.briefRound ?? 1;
    // Told first: a crash before the task is written tells it again next tick under the same key, never not at all.
    this.announceBrief(t, brief, lookName, round);
    this.setChoices(t.id, { brief, offers: 0, briefRound: round, progress: undefined });
    this.campaigns.updateTask(t.id, { state: "awaiting_agent", error: null });
    log(t, `brief for a ${key} film, due by ${new Date(brief.deadline).toLocaleString()}`);
  }

  /**
   * The film agent FreePoster starts itself for a brief with this model (Claude, or Gemini through Google AI, when
   * connected), so no other agent should claim it; null when it's another agent's to take.
   */
  private launching(model: string | null | undefined): string | null {
    const agent = agentFor(model, { claude: claudeConnected(this.store), google: googleConnected(this.store) });
    return agent ? AGENT_NAME[agent] : null;
  }

  /** brief.requested, once per round of the task's brief. */
  private announceBrief(t: CampaignTask, brief: Brief, lookName: string, round: number) {
    const { name, what } = this.describe(t);
    // No post time on a video meant to post (a retry too late for its slot) posts at the next free time.
    const keeping = (t.choices as unknown as TaskChoices).postTime === null;
    const posts = brief.postAt !== null ? `posting ${new Date(brief.postAt).toLocaleString()}`
      : keeping ? "a video to keep" : "posting at the next free time once approved";
    const launching = this.launching(brief.model);
    const next = launching ? `FreePoster is starting ${launching} on this computer to make it; don't claim it` : `call claim_brief with task_id ${t.id}`;
    queueEvent(this.store, "brief.requested", `brief.requested:${t.id}:${round}`,
      {
        campaign_id: t.campaignId, task_id: t.id, campaign_task_id: t.id, look: brief.look, deadline: new Date(brief.deadline).toISOString(), post_at: brief.postAt === null ? null : new Date(brief.postAt).toISOString(),
        ...(launching ? { handled_by: "freeposter" } : {}),
      },
      `Campaign "${name}" wants a ${lookName} (${brief.look}) film for ${what} (${posts}), delivered by ${new Date(brief.deadline).toLocaleString()}: ${next}`);
  }

  /** No film by the deadline: the slot is skipped. */
  private missBrief(t: CampaignTask, deadline: number) {
    const when = new Date(deadline).toLocaleString();
    this.campaigns.updateTask(t.id, { state: "missed", error: `the agent didn't deliver before ${when}` });
    this.tell(this.campaigns.task(t.id)!, "campaign.missed", `the agent didn't deliver before ${when}; the slot was skipped`);
  }

  /**
   * A brief waiting for its film. A delivery is taken on; past the deadline the slot is missed; a lease that ran
   * out is cleared so another agent can claim it, until MAX_BRIEF_OFFERS claims have all run out.
   */
  private async followBrief(snapshot: CampaignTask) {
    // The tick's snapshot may be old by now (an agent claimed or delivered since): judge the task as it is.
    const t = this.campaigns.task(snapshot.id);
    if (!t || t.state !== "awaiting_agent") return;
    const c = t.choices as unknown as TaskChoices;
    if (c.delivery) return this.takeDelivery(t, c, c.delivery);
    if (!c.brief) return this.fail(t.id, "its brief is missing");
    const now = this.now();
    // A lease never outlasts the deadline, so at the deadline the slot is missed, not the lease expired.
    if (now >= c.brief.deadline) return this.missBrief(t, c.brief.deadline);
    if (!c.lease || c.lease.until > now) return;
    const judged = c.lease;
    // Only the lease judged expired is acted on; a newer claim since stands.
    const still = (this.campaigns.task(t.id)?.choices as unknown as TaskChoices | undefined)?.lease;
    if (!still || still.holder !== judged.holder || still.until !== judged.until || still.token !== judged.token) return;
    const offers = c.offers ?? 0;
    const last = offers >= MAX_BRIEF_OFFERS;
    // The model's lease ran out without a film: a secondary model not yet tried takes the brief's next offer.
    const handedTo = last ? null : useSecondary(this.campaigns, t.id, `let its lease run out without a film`);
    const launching = this.launching(handedTo ?? c.brief.model);
    const next = last ? "it has no offers left"
      : handedTo ? `it goes to the secondary model ${handedTo}${launching ? `; FreePoster is starting ${launching} on this computer for it, don't claim it` : `: call claim_brief with task_id ${t.id} to take it on`}`
      : launching ? `FreePoster is starting ${launching} on this computer for it again; don't claim it`
      : `call claim_brief with task_id ${t.id} to take it on`;
    queueEvent(this.store, "brief.expired", `brief.expired:${t.id}:${c.briefRound ?? 1}:${offers}`,
      { campaign_id: t.campaignId, task_id: t.id, campaign_task_id: t.id, look: c.brief.look, holder: c.lease.holder, offers, ...(launching ? { handled_by: "freeposter" } : {}) },
      `${c.lease.holder}'s lease on the brief for task ${t.id} ran out without a film; ${next}`);
    if (last) return this.fail(t.id, `no agent delivered after ${MAX_BRIEF_OFFERS} tries`);
    this.setChoices(t.id, { lease: undefined });
  }

  /**
   * The agent's checked film, sent for review as it was delivered: a Lemo film is never edited by FreePoster, even
   * one whose task kept a FreePoster style from a schedule saved before that.
   */
  private async takeDelivery(t: CampaignTask, c: TaskChoices, d: Delivery) {
    // A Pure Gameplay script: its manifest is the edit's source, spoken and cut like a Create row's.
    if (d.script) {
      if (!existsSync(d.path)) return this.fail(t.id, `its script's manifest ${d.path} is gone`);
      // Footage re-exported (or moved) since the brief went out: the script is for frames that aren't there any more.
      const planned = readGameplayManifest(d.path).footage;
      const now = await this.gameplay.resolve(planned.map((f) => f.path));
      if (typeof now === "string" || planned.some((f, i) => now[i]?.sha256 !== f.sha256)) {
        this.setChoices(t.id, { delivery: undefined, brief: undefined, lease: undefined, gameplay: undefined, offers: undefined, progress: undefined, briefRound: (c.briefRound ?? 1) + 1 });
        this.campaigns.updateTask(t.id, { state: "queued", editId: null, error: null });
        log(t, "its footage changed since the brief: a new brief goes out for the footage as it is now");
        return;
      }
      const style = styleById(this.store, c.style);
      if (!style) return this.fail(t.id, "the Pure Gameplay style is missing");
      const edit = this.store.createEdit(d.path, d.hash, style.settings);
      this.campaigns.updateTask(t.id, { state: "editing", editId: edit.id });
      log(t, `edit ${edit.id} (Pure Gameplay, the agent's script, ${d.script.voice})`);
      return;
    }
    if (!existsSync(d.path)) return this.fail(t.id, `its delivered film ${d.path} is gone`);
    this.campaigns.updateTask(t.id, { state: "reviewing", reviewId: null });
    await this.requestReview(this.campaigns.task(t.id)!, c);
  }

  /** The look a brief already out was made in: it keeps it, even one hidden or gone since. */
  private briefLook(old: Brief): Look {
    if (old.look === PURE_GAMEPLAY_ID) return GAMEPLAY_LOOK;
    return lookByKey(this.store, old.look)
      ?? { key: old.look, producer: old.producer, name: old.look, description: "", needsImageGen: old.needsImageGen, libraryVersion: "", category: null, hidden: true };
  }

  /**
   * The user asked for a redo of an agent film: a new round of its brief, for the same slot, with the note added
   * to its instructions, unclaimed and with its offers back. Past an Agent row's brief's deadline the slot is missed
   * instead; a Create row's Lemo film (scripted) is asked for again however close its slot.
   */
  private redoFilm(t: CampaignTask, c: TaskChoices, note: string | null, reason: string | null) {
    const now = this.now();
    const old = c.brief;
    if (!old) return this.fail(t.id, "its brief is missing");
    const briefRound = (c.briefRound ?? 1) + 1;
    this.setChoices(t.id, { briefRound });
    const postAt = old.postAt;
    const scripted = (c.instruction as MakeInstruction).scripted === true;
    if (!scripted && postAt !== null && now >= postAt - REVIEW_BUFFER_MINUTES * 60_000) return this.missBrief(t, postAt - REVIEW_BUFFER_MINUTES * 60_000);
    const look = this.briefLook(old);
    const ask = note?.trim() || (reason && reason !== "none" ? reason : "make a new film");
    const fresh = buildBrief(this.store, c, look, postAt, now);
    const brief: Brief = { ...fresh, instructions: [old.instructions, `Redo: ${ask}`].filter(Boolean).join("\n") };
    const current = this.campaigns.task(t.id)!;
    // Told first, as a first brief is: a crash before the task is written tells it again under the same key.
    this.announceBrief(current, brief, look.name, briefRound);
    this.setChoices(t.id, { brief, offers: 0, lease: undefined, delivery: undefined, briefRound, progress: undefined });
    this.campaigns.updateTask(t.id, { state: "awaiting_agent", editId: null, reviewId: null, error: null });
    log(t, `redo asked: a new brief (round ${briefRound}), due by ${new Date(brief.deadline).toLocaleString()}`);
  }

  /** Whether a review is of an agent film a campaign task is making. */
  private agentFilmReview(reviewId: number): boolean {
    const rows = this.store.db.prepare("SELECT id FROM campaign_tasks WHERE review_id = ?").all(reviewId) as { id: number }[];
    return rows.some((r) => {
      const t = this.campaigns.task(r.id);
      return t !== undefined && isAgentFilm(t.choices as unknown as TaskChoices);
    });
  }

  /** A retried agent film with no film left to take on: a fresh brief, unclaimed, with its offers back, told again. */
  private freshBrief(t: CampaignTask, c: TaskChoices, round: number): Partial<TaskChoices> {
    const now = this.now();
    const old = c.brief!;
    // It keeps its look, even one hidden since.
    const look = this.briefLook(old);
    let postAt = c.postTime === null ? null : localAt(t.date, c.postTime);
    // Its slot is too close to make now: it's wanted within a day, and placed like any later approval (the user
    // asked for this retry, as a retried WanGP video that misses its slot posts at the next free time).
    // A Create row's Lemo film keeps a slot still ahead (buildBrief drops one gone).
    const scripted = (c.instruction as MakeInstruction).scripted === true;
    if (!scripted && postAt !== null && postAt - REVIEW_BUFFER_MINUTES * 60_000 <= now) postAt = null;
    const brief = buildBrief(this.store, c, look, postAt, now);
    this.announceBrief(t, brief, look.name, round);
    return { brief, offers: 0, lease: undefined, delivery: undefined, progress: undefined };
  }

  /** The agent's film a task's video is (a post line's is its kept video's). */
  private deliveryOf(t: CampaignTask): Delivery | undefined {
    const c = t.choices as unknown as TaskChoices;
    if (c.delivery) return c.delivery;
    if (c.sourceTaskId) return (this.campaigns.task(c.sourceTaskId)?.choices as unknown as TaskChoices | undefined)?.delivery;
    return undefined;
  }

  /** The script a task's video was made from (a post line's is its kept video's). */
  private scriptOf(t: CampaignTask): Script | undefined {
    const c = t.choices as unknown as TaskChoices;
    if (c.script) return c.script;
    if (c.sourceTaskId) return (this.campaigns.task(c.sourceTaskId)?.choices as unknown as TaskChoices | undefined)?.script;
    return undefined;
  }

  /**
   * The sound a task's post carries. A campaign's Phone sound (added by its plugin) wins: the row's
   * library sound is then ignored, so a Slideshow row posts as photos. Otherwise it is the row's own sound.
   */
  private soundsOf(t: CampaignTask, c: TaskChoices): { local: string | null; phone: string | null } {
    const phone = this.campaigns.campaign(t.campaignId)?.pluginSound || null;
    return { phone, local: phone ? null : c.instruction.sound || null };
  }

  private async requestReview(t: CampaignTask, c: TaskChoices) {
    const all = setAccounts(this.store, c.accountSetId ?? defaultSetId(this.store));
    if (!all.length) return this.fail(t.id, "the campaign's account set has no accounts to post to");
    // The row's sound (from the user's sound library): mixed into the video when its review's file is made. A
    // Slideshow row with a sound posts its photos as a slideshow video with it, made here, so it goes everywhere.
    const { local: sound, phone } = this.soundsOf(t, c);
    const campaign = this.campaigns.campaign(t.campaignId);
    const pluginId = campaign?.pluginId ?? "";
    // The platforms whose posts go through the campaign's plugin: none without one.
    const viaPlugin = new Set(pluginId ? campaign!.pluginPlatforms : []);
    if (phone && !pluginId) {
      return this.fail(t.id, `the campaign's Phone sound (${phone}) is added by a plugin: choose one for the campaign, or clear the Phone sound`);
    }
    if (phone && !viaPlugin.has("tiktok")) {
      return this.fail(t.id, `the campaign's Phone sound (${phone}) is added on TikTok: tick TikTok beside Use ${new PluginRegistry(this.store).nameOf(pluginId)}, or clear the Phone sound`);
    }
    let slideshow: string | undefined;
    if (sound && c.photos) {
      let soundFile: string;
      try { soundFile = soundPath(sound); } catch (err) { return this.fail(t.id, (err as Error).message); }
      const dir = join(this.dir, `task-${t.id}`);
      mkdirSync(dir, { recursive: true });
      slideshow = join(dir, `slideshow-${Date.now()}.mp4`);
      log(t, `making a slideshow of ${c.photos.items.length} photos with the sound ${sound}`);
      // A Photo Style row's video is the row's seconds long; a tagged-image slideshow's length comes from its photos.
      const lengthSec = this.isPhotoStyleTask(c) && c.instruction.kind === "make" ? c.instruction.sec ?? undefined : undefined;
      try { await photoSlideshow(c.photos.items.map((i) => i.path), soundFile, slideshow, undefined, lengthSec); }
      catch (err) { return this.fail(t.id, `the slideshow couldn't be made: ${(err as Error).message}`); }
    }
    // A photo post goes only to the platforms that take photos (not YouTube).
    const accounts = c.photos && !slideshow ? all.filter((a) => isPhotoProfile(a.platform)) : all;
    if (!accounts.length) {
      return this.fail(t.id, `a photo post goes to ${(["tiktok", "instagram", "facebook", "x"] as const).map((p) => PHOTO_PLATFORM_NAMES[p]).join(", ")}, and the campaign's account set has none of them`);
    }
    // A held Drive file is captioned by intake; an agent's film by the agent (blank: the review writes one); a
    // campaign video by its script.
    const file = c.driveId ? this.store.driveFile(c.driveId) : undefined;
    if (c.driveId && file?.state !== "held") return this.fail(t.id, `its Drive file is ${file ? file.state : "gone"} now`);
    const delivery = file ? undefined : this.deliveryOf(t);
    const text = file ? { caption: file.caption ?? "", title: file.title ?? "" }
      : delivery ? { caption: delivery.caption ?? "", title: delivery.title ?? "" } : this.scriptOf(t);
    if (!text) return this.fail(t.id, "its script is missing");
    const caption = await this.overrideCaption(t, c, text, file, delivery, accounts);
    // An agent's film with no style is reviewed as it was delivered.
    // An agent's film goes under its look's name (or the kept video's), not its bare file name.
    const filmName = delivery ? lookByKey(this.store, delivery.manifest.look)?.name ?? c.libraryName ?? delivery.manifest.look : undefined;
    const subject: Subject = slideshow ? { kind: "file", path: slideshow, name: `${c.photos!.items.length} photos with ${sound}` }
      : c.photos ? { kind: "photos", photos: c.photos }
      : file?.choice?.raw ? { kind: "file", path: file.sourcePath!, name: file.choice.name }
      : delivery && t.editId === null ? { kind: "file", path: delivery.path, name: filmName } : { kind: "edit", id: t.editId! };
    const keep = t.kind !== "post" && c.libraryName ? c.libraryName : undefined;
    const planned = c.postTime ? localAt(t.date, c.postTime) : null;
    const q: ReviewRequest = {
      subject,
      accountIds: accounts.map((a) => a.id),
      caption: escapeMentions(caption), // a script's mention is written ^@name, as captions write them
      title: text.title,
      // What the review shows; the campaign places the post itself once it's approved.
      scheduledAt: !keep && planned !== null && planned > this.now() ? planned : null,
      tiktok: accounts.some((a) => a.platform === "tiktok") ? { ...defaultTikTok(this.store), ...(phone ? { phoneSound: phone } : {}) } : null,
      allowDuplicate: false,
      via: "campaign",
      expireAtSchedule: false,
      expiresInHours: REVIEW_HOURS,
      allowTooLong: true,
      ...(keep ? { keep } : {}),
      ...(sound && !slideshow ? { sound } : {}),
      // Photos need no R2 hosting only when every platform that would pull them by URL gets them from the plugin.
      ...(pluginId && accounts.every((a) => !PULLS_BY_URL.has(a.platform) || viaPlugin.has(a.platform)) ? { viaPlugin: true } : {}),
    };
    // Types that all allow it (the task's own snapshot of them; the review service checks them again itself): it's
    // approved without the user once its file is made, and placed like any approved post. Otherwise it waits.
    const unseen = mayPostUnseen(this.campaigns, c.types ?? []);
    const review = unseen ? await this.reviews.autoApprove(q, c.types) : await this.reviews.request(q);
    if (this.replaced(t.id)) {
      // Its row changed while the review was being made: nobody will place it.
      this.reviews.reviews.close(review.id, "superseded");
      return;
    }
    this.campaigns.updateTask(t.id, { state: "reviewing", reviewId: review.id });
    const what = subject.kind === "photos" ? `${subject.photos.items.length} photos` : slideshow ? `a slideshow of ${c.photos!.items.length} photos` : subject.kind !== "file" ? `edit ${t.editId}` : file ? `the Drive file ${file.name}` : `the agent's film ${subject.path}`;
    log(t, `${what} sent for review (review ${review.id})${review.auto ? ", approved by its types" : ""}`);
  }

  private followReview(t: CampaignTask, c: TaskChoices) {
    const r = this.reviews.reviews.get(t.reviewId!);
    if (!r) {
      this.campaigns.updateTask(t.id, { reviewId: null });
      return;
    }
    switch (r.state) {
      case "preparing":
      case "pending":
        return;
      case "approved":
        if (r.draft.keep) {
          this.campaigns.updateTask(t.id, { state: "kept" });
          log(t, `kept as ${r.draft.keep}`);
          return;
        }
        if (r.postId === null) return; // the review service is still making the post
        if (this.stopped(t)) return; // the post stays held until resumeAll or Start Campaign
        return this.place(t, c, r.postId);
      case "rejected":
        return this.fail(t.id, "you rejected it in review; nothing was posted", false);
      case "redo":
        // A Pure Gameplay video's redo is planned again from its footage, with the user's note.
        if (this.isAnyGameplay(c)) return this.redoGameplay(t, c, r.note, r.reason);
        // An agent film's redo is a new film: the agent gets a fresh brief with the user's note.
        if (isAgentFilm(c)) return this.redoFilm(t, c, r.note, r.reason);
        // A photo post's redo: a new caption, and its photos picked again.
        if (c.photos) {
          this.setChoices(t.id, { script: undefined, photos: undefined, drawn: undefined });
          this.campaigns.updateTask(t.id, { state: "queued", reviewId: null });
          log(t, "redo: its caption is written and its photos picked again");
          return;
        }
      // falls through
      case "superseded": {
        // A redo makes a newer edit (the agent's revise_edit): review that one. (A _RAW file has no edit to redo.)
        const latest = t.editId === null ? null : this.store.latestRevision(t.editId);
        if (latest !== null && latest !== t.editId) {
          this.campaigns.updateTask(t.id, { state: "editing", editId: latest, reviewId: null });
          return;
        }
        if (r.state === "superseded") this.campaigns.updateTask(t.id, { reviewId: null }); // asked again next tick
        return;
      }
      case "expired":
        return this.fail(t.id, "its review ended without a decision; nothing was posted");
      case "failed":
        return this.fail(t.id, `its review failed: ${r.error ?? "unknown error"}`);
    }
  }

  /** An approved post: its time, its labels, then it's released. */
  private place(t: CampaignTask, c: TaskChoices, postId: number) {
    const campaign = this.campaigns.campaign(t.campaignId);
    if (!campaign) return this.fail(t.id, "its campaign is gone");
    const at = this.postTime(t, c, campaign);
    if (at === null) return this.fail(t.id, `no day in the next ${MAX_DAYS_AHEAD} has room under the daily post cap of ${campaign.dailyPostCap}`);
    // A held Drive file removed from the folder (or posted another way) since its review: its post is cancelled.
    const file = c.driveId ? this.store.driveFile(c.driveId) : undefined;
    if (c.driveId && (file?.state !== "held" || file.postId !== null)) return this.fail(t.id, `its Drive file is ${file ? file.state : "gone"} now; nothing was posted`);
    const src = c.sourceTaskId ? (this.campaigns.task(c.sourceTaskId)?.choices as unknown as TaskChoices | undefined) ?? c : c;
    // Labels first: the post must carry them before it can publish. A recorded video has no producer; an agent's
    // film is its look's, at the version it was delivered in.
    this.analytics.setLabels({
      postId, source: c.driveId ? "recorded" : "generated", styleId: c.style,
      producer: c.driveId ? null : src.brief?.producer ?? (c.photos ? "freeposter-photos" : "freeposter-wangp"),
      look: src.brief?.look ?? null, lookVersion: src.delivery?.manifest.libraryVersion ?? null,
      hookId: src.hook?.id ?? null, hookText: src.hook?.text ?? null,
      angleId: src.angle?.id ?? null, angleText: src.angle?.text ?? null,
      ctaId: src.cta?.id ?? null, ctaText: src.cta?.text ?? null,
      campaignId: t.campaignId, campaignTaskId: t.id, types: c.types, labelledBy: "campaign",
      // A photo post's "length" is its number of photos, not seconds.
      lengthSec: c.photos ? null : c.instruction?.sec ?? null,
    });
    this.store.releasePost(postId, { at });
    this.campaigns.updateTask(t.id, { state: "scheduled", postId });
    // The kept video a post line posted is used: it's never taken again.
    if (c.sourceTaskId) this.campaigns.updateTask(c.sourceTaskId, { state: "posted", postId });
    // So is a held Drive file: it's scheduled now, by its campaign.
    if (c.driveId) this.store.linkDrivePost(c.driveId, postId, `posted by campaign ${campaign.name}`);
    log(t, `post ${postId} scheduled for ${new Date(at).toLocaleString()}`);
  }

  /**
   * When an approved post goes out (placed within a tick of the approval, or after a restart or resumeAll, so "now"
   * is when it's placed). Before its day (a film made ahead): its time on its own day. On its own day: its time, or now if that has passed. A later day: the campaign's next free
   * default time. Either way, a day already at the daily cap (counted by the day posts
   * actually go out) passes it on to the next day's first default time, and a minute another campaign post has
   * taken moves it on a minute.
   */
  postTime(t: CampaignTask, c: TaskChoices, campaign: Campaign): number | null {
    const now = this.now();
    const times = [...(campaign.defaultPostTimes.length ? campaign.defaultPostTimes : [c.postTime!])].sort();
    const full = (day: string) => this.postsOn(campaign.id, day, t.id).length >= campaign.dailyPostCap;
    let day = dayKey(now);
    let candidate: number | null = null;
    if (day < t.date) {
      candidate = localAt(t.date, c.postTime!); // approved before its day (a film made ahead): at its own time
    } else if (day === t.date) {
      candidate = Math.max(localAt(t.date, c.postTime!), now);
    } else {
      // The next default time that's still ahead and that no other post of this campaign has taken.
      for (let i = 0; i < MAX_DAYS_AHEAD && candidate === null; i++, day = nextDayKey(day)) {
        if (full(day)) continue;
        const taken = new Set(this.postsOn(campaign.id, day, t.id));
        candidate = times.map((hhmm) => localAt(day, hhmm)).find((ms) => ms >= now && !taken.has(ms)) ?? null;
      }
    }
    const minutes = this.takenMinutes(t.id);
    for (let i = 0; candidate !== null && i < MAX_DAYS_AHEAD; i++) {
      while (minutes.has(minute(candidate))) candidate += 60_000;
      const d = dayKey(candidate);
      if (!full(d)) return candidate;
      candidate = localAt(nextDayKey(d), times[0]);
    }
    return null;
  }

  /**
   * The campaign posts placed or out, each counted once, by the task that placed it (the one whose review made it: a
   * kept video a post line posted shares the post, but isn't its owner). This task's own post is left out.
   */
  private placedPosts(exceptTask: number): { campaignId: number; at: number }[] {
    return this.store.db.prepare(
      `SELECT t.campaign_id AS campaignId, COALESCE(p.scheduled_at, p.created_at) AS at FROM campaign_tasks t
       JOIN posts p ON p.id = t.post_id AND p.review_id = t.review_id
       WHERE t.state IN ('scheduled', 'posted') AND t.id != ?`,
    ).all(exceptTask) as { campaignId: number; at: number }[];
  }

  /** The minutes every campaign's placed posts (but this task's) go out at. */
  private takenMinutes(exceptTask: number): Set<number> {
    return new Set(this.placedPosts(exceptTask).map((r) => minute(r.at)));
  }

  /** The times of this campaign's posts (placed, or out) that go out on a local day. */
  private postsOn(campaignId: number, day: string, exceptTask: number): number[] {
    return this.placedPosts(exceptTask).filter((r) => r.campaignId === campaignId && dayKey(r.at) === day).map((r) => r.at);
  }

  private followPost(t: CampaignTask) {
    const post = t.postId === null ? undefined : this.store.post(t.postId);
    if (!post) return this.fail(t.id, "its post was cancelled", false);
    const jobs = this.store.jobsForPost(post.id);
    if (jobs.some((j) => PENDING_JOBS.includes(j.state))) return;
    const failed = jobs.filter((j) => j.state === "failed").map((j) => `${j.platform}: ${j.error ?? "failed"}`);
    if (jobs.some((j) => j.state === "published")) {
      this.campaigns.updateTask(t.id, { state: "posted", error: failed.length ? failed.join("; ") : null });
      return;
    }
    return this.fail(t.id, `it couldn't be posted: ${failed.join("; ") || "no uploads"}`);
  }

  /**
   * A post line: the newest kept campaign video with that name, made in the week up to the line's day, that no other
   * task has taken (taking it is recorded at once, as this task's sourceTaskId); missed once its day is over.
   */
  private async findVideo(t: CampaignTask) {
    const c = t.choices as unknown as TaskChoices;
    const ins = c.instruction as PostInstruction;
    if (this.now() >= endOfDay(t.date)) {
      this.campaigns.updateTask(t.id, { state: "missed", error: `no video named ${ins.name} turned up by the end of the day` });
      this.tell(this.campaigns.task(t.id)!, "campaign.missed", `no video named ${ins.name} turned up by the end of ${t.date}`);
      return;
    }
    if (this.stopped(t)) return;
    const name = ins.name.toLowerCase();
    const from = addDays(t.date, -(KEPT_WINDOW_DAYS - 1));
    const taken = this.store.db.prepare("SELECT 1 FROM campaign_tasks WHERE id != ? AND state <> 'replaced' AND json_extract(choices, '$.sourceTaskId') = ? LIMIT 1");
    const kept = this.campaigns.tasksIn(["kept"])
      .filter((k) => String((k.choices as unknown as TaskChoices).libraryName ?? "").toLowerCase() === name && k.date >= from && k.date <= t.date)
      .sort((a, b) => (a.date === b.date ? b.id - a.id : a.date < b.date ? 1 : -1))
      .find((k) => !taken.get(t.id, k.id));
    if (!kept) {
      if (this.takeDriveFile(t, name)) return;
      if (this.scheduledByFilename(t, name)) {
        this.campaigns.updateTask(t.id, { state: "missed", error: "already scheduled by its filename" });
        this.tell(this.campaigns.task(t.id)!, "campaign.missed", `the Drive file ${ins.name} was already scheduled by its filename, so it isn't posted again`);
      }
      return; // looked for again next tick
    }
    const keptChoices = kept.choices as unknown as TaskChoices;
    // A kept Lemo film is posted as it was delivered, whatever style the line or its task has (one compiled before
    // Lemo films stopped being edited can have a FreePoster style): FreePoster never edits it.
    if (keptChoices.delivery && !keptChoices.delivery.script) {
      this.setChoices(t.id, { sourceTaskId: kept.id, style: null });
      this.campaigns.updateTask(t.id, { state: "reviewing", reviewId: null });
      log(t, `posting ${keptChoices.libraryName} (the agent's film)`);
      return;
    }
    const style = ins.style ?? keptChoices.style;
    this.setChoices(t.id, { sourceTaskId: kept.id, style });
    const keptEdit = kept.editId === null ? undefined : this.store.edit(kept.editId);
    if (style === keptChoices.style && keptEdit?.state === "ready") {
      this.campaigns.updateTask(t.id, { state: "editing", editId: keptEdit.id });
      log(t, `posting ${keptChoices.libraryName} (edit ${keptEdit.id})`);
      return;
    }
    const made = kept.productionId === null ? null : this.productions.productions.get(kept.productionId)?.outputPath ?? null;
    const video = made;
    if (!video) return this.fail(t.id, `${keptChoices.libraryName}'s video is gone`);
    await this.startEdit(t.id, video, style);
  }

  /**
   * A post line's held Drive file from one of its campaign's source folders (its tagged folders, else the FreePoster
   * folder): the newest uploaded that no task has taken and the user hasn't released; taking it is recorded at once, as
   * this task's driveId): its own edit goes to review (the line's style can't pick another: intake makes one edit),
   * or, for a _RAW file, the file itself. True when one was taken.
   */
  private takeDriveFile(t: CampaignTask, name: string): boolean {
    const campaign = this.campaigns.campaign(t.campaignId);
    if (!campaign) return false;
    const f = this.store.driveFilesIn(["held"])
      .filter((d) => (d.choice?.name ?? "").toLowerCase() === name && !d.releasedAt && fromSourceFolder(this.store, campaign, d.externalId) && !driveFileTaken(this.store, d.driveId))
      .sort((a, b) => (b.uploadedAt ?? b.createdAt) - (a.uploadedAt ?? a.createdAt))[0];
    if (!f) return false;
    this.setChoices(t.id, { driveId: f.driveId, style: f.choice?.styleId ?? null });
    if (f.choice?.raw) {
      this.campaigns.updateTask(t.id, { state: "reviewing", reviewId: null });
      log(t, `posting the Drive file ${f.name} as uploaded (_RAW), after review`);
    } else if (f.editId === null) {
      this.fail(t.id, `the Drive file ${f.name} has no edit`);
    } else {
      const editId = this.store.latestRevision(f.editId);
      this.campaigns.updateTask(t.id, { state: "editing", editId });
      log(t, `posting the Drive file ${f.name} (edit ${editId})`);
    }
    return true;
  }

  /**
   * A Drive file by this name, uploaded in the week up to the line's day, already going out (or gone out) by its own
   * filename: it reached review or has a post (scheduled, posting, posted or partly posted: a Drive file stays
   * "scheduled" while its post goes out). Not one a campaign task posted, nor one from outside the campaign's source folders.
   */
  private scheduledByFilename(t: CampaignTask, name: string): boolean {
    const campaign = this.campaigns.campaign(t.campaignId);
    if (!campaign) return false;
    const from = localAt(addDays(t.date, -(KEPT_WINDOW_DAYS - 1)), "00:00");
    const rows = this.store.db.prepare("SELECT drive_id FROM drive_files WHERE state IN ('reviewing', 'scheduled') OR post_id IS NOT NULL").all() as { drive_id: string }[];
    return rows.map((r) => this.store.driveFile(r.drive_id)!).some((d) =>
      (d.choice?.name ?? "").toLowerCase() === name && (d.uploadedAt ?? d.createdAt) >= from && fromSourceFolder(this.store, campaign, d.externalId) && !driveFileTaken(this.store, d.driveId));
  }

  // ---- failures and notifications ----

  /**
   * Today's AI budget is used up: the task goes back to "queued" (never failed) and waits for the budget to reset at
   * local midnight, then tries again; its post is placed then like any later approval. The user is told once a day.
   */
  private waitForBudget(id: number) {
    const now = this.now();
    const until = endOfDay(dayKey(now));
    const waiting = "waiting for tomorrow's AI budget: today's is used up, so its script is written after midnight";
    this.setChoices(id, { waiting, waitUntil: until });
    this.campaigns.updateTask(id, { state: "queued", error: null });
    const t = this.campaigns.task(id)!;
    const c = t.choices as unknown as TaskChoices;
    const name = c.campaignName ?? this.campaigns.campaign(t.campaignId)?.name ?? `campaign ${t.campaignId}`;
    const what = t.kind === "rule" ? "a rule's video" : `video ${t.copy + 1} of "${c.instruction?.source ?? `line ${t.instructionIndex + 1}`}"`;
    log(t, waiting);
    queueEvent(this.store, "campaign.waiting", `campaign.waiting:${id}:${dayKey(now)}`, { campaign_id: t.campaignId, task_id: id, date: t.date, until: new Date(until).toISOString() },
      `Campaign "${name}": ${what} for ${t.date} is waiting for tomorrow's AI budget (today's is used up); FreePoster tries again after midnight.`);
  }

  /**
   * Retries a failed task from the window: what it already made is kept, and only the step that failed runs again. A
   * failed or gone production, edit or review is dropped, while the script and audio are reused; a video already
   * edited goes straight back for approval. A post that failed on a platform is re-queued exactly as a job Retry, so
   * it is held and placed again under the daily cap. Returns why it can't be retried, or null.
   */
  retryTask(id: number): string | null {
    const t = this.campaigns.task(id);
    if (!t) return "no such task";
    if (t.state !== "failed") return "only a failed video can be retried";
    if (!this.campaigns.campaign(t.campaignId)) return "its campaign was deleted";
    // A post that failed on a platform: its uploads go back to the queue (the same as the job Retry), held until the
    // campaign worker places it again.
    if (t.postId !== null) {
      const jobs = this.store.jobsForPost(t.postId);
      const failed = jobs.filter((j) => j.state === "failed");
      if (jobs.length && failed.length === jobs.length) {
        for (const j of failed) this.store.retryJob(j.id);
        log(t, "retried by the user");
        return null;
      }
    }
    const c = t.choices as unknown as TaskChoices;
    const production = t.productionId === null ? undefined : this.productions.productions.get(t.productionId);
    const edit = t.editId === null ? undefined : this.store.edit(t.editId);
    const patch: Partial<Pick<CampaignTask, "state" | "error" | "productionId" | "editId" | "reviewId" | "postId">> = { error: null, postId: null };
    if (c.photos || (c.script && this.isPhotoTask(c))) {
      // A photo post: its photos are picked again (its caption kept), then it goes back for approval.
      patch.state = "queued";
      patch.reviewId = null;
      this.setChoices(id, { photos: undefined });
    } else if (this.isGameplayTask(c) && c.script && accountCaptionProblems(this.store, c.accountSetId, c.script.caption, c.script.title).length) {
      // A Pure Gameplay video whose saved caption its accounts refuse (written before that was checked): planned
      // again with the caption written afresh, a raw cut on the same file. Going back for approval would only fail again.
      patch.state = "queued";
      patch.productionId = null;
      patch.editId = null;
      patch.reviewId = null;
      this.setChoices(id, { gameplayScript: undefined, script: undefined });
    } else if (edit?.state === "ready") {
      // Its video is edited and ready: it goes back for approval (a fresh review).
      patch.state = "reviewing";
      patch.reviewId = null;
    } else if (this.isGameplayTask(c)) {
      // A Pure Gameplay Create row: planned again from its footage (its script kept while it still fits). Never WanGP.
      patch.state = "queued";
      patch.productionId = null;
      patch.editId = null;
      patch.reviewId = null;
    } else if (c.instruction.kind === "make" && c.instruction.look) {
      // An agent film: a delivered film still on disk is taken on again; otherwise an agent is asked again, afresh.
      // (One that failed before its brief went out is offered again from the start.) Each retry is a new round,
      // so what happens to it is told again.
      const briefRound = (c.briefRound ?? 1) + 1;
      patch.state = c.brief ? "awaiting_agent" : "queued";
      patch.editId = null;
      patch.reviewId = null;
      const fresh = c.brief && (!c.delivery || !existsSync(c.delivery.path));
      this.setChoices(id, { ...(fresh ? this.freshBrief(t, c, briefRound) : {}), briefRound });
    } else if (production && (production.state === "ready" || production.state === "approved") && production.outputPath) {
      // Its video is made: edit it again.
      patch.state = "rendering";
      patch.editId = null;
      patch.reviewId = null;
    } else {
      // Nothing usable yet: write the script if it has none, then make the video again.
      patch.state = c.script ? "rendering" : "queued";
      patch.productionId = null;
      patch.editId = null;
      patch.reviewId = null;
    }
    this.campaigns.updateTask(id, patch);
    log(t, "retried by the user");
    return null;
  }

  fail(id: number, error: string, notify = true) {
    const t = this.campaigns.task(id);
    if (!t || t.state === "replaced") return; // a replaced task has nothing left to fail
    this.campaigns.updateTask(id, { state: "failed", error });
    const r = t.reviewId === null ? undefined : this.reviews.reviews.get(t.reviewId);
    // A held Drive file it took and never posted says why (it isn't taken again, or posted by its filename).
    const driveId = (t.choices as unknown as TaskChoices).driveId;
    const file = driveId ? this.store.driveFile(driveId) : undefined;
    if (file?.state === "held" && file.postId === null) {
      const rejected = r?.state === "rejected";
      this.store.upsertDriveFile(file.driveId, {
        state: rejected ? "rejected" : "failed",
        note: `${rejected ? "you rejected it in its campaign's review" : `its campaign task couldn't post it: ${error}`}; nothing was posted. To post it, upload it again`,
      });
    }
    // An approved post this task never placed is still held: it must never go out on its own.
    const started = r?.postId && t.state !== "scheduled" && t.state !== "posted" ? this.cancelHeld(r.postId) : "";
    log(t, `failed: ${error}`);
    if (notify) this.tell(this.campaigns.task(id)!, "campaign.failed", started ? `${error}. ${started}` : error);
  }

  /** A task's campaign name and which of its videos it is, for the user. */
  private describe(t: CampaignTask): { name: string; what: string } {
    const c = t.choices as unknown as TaskChoices;
    const name = c.campaignName ?? this.campaigns.campaign(t.campaignId)?.name ?? `campaign ${t.campaignId}`;
    const ins = c.instruction;
    const what = ins?.kind === "post" ? `the line "post ${ins.name}"` : `video ${t.copy + 1} of "${ins?.source ?? `line ${t.instructionIndex + 1}`}"`;
    return { name, what };
  }

  /** The agent holding a brief (by its claim token) gives it up: the task fails with its reason, and the user is told. */
  giveUp(taskId: number, token: string, reason: string): { ok: true } | { ok: false; error: string } {
    const r = giveUpBrief(this.campaigns, taskId, token, reason, this.now());
    // Handed to the secondary model, the task is still open: nothing has failed yet.
    if (r.ok && !r.handedTo) this.tell(this.campaigns.task(taskId)!, "campaign.failed", `the agent gave up: ${reason}`);
    return r;
  }

  /**
   * Override Description: with the campaign's switch on and Autorun instructions to follow, the caption is written
   * again from them and what the video says. Any skip or failure keeps the caption it has (told to the user), so the
   * post is never held up. The title is left alone.
   */
  private async overrideCaption(
    t: CampaignTask, c: TaskChoices, text: { caption: string; title: string },
    file: { sourcePath: string | null; sha256: string | null } | undefined, delivery: Delivery | undefined, accounts: Account[],
  ): Promise<string> {
    const campaign = this.campaigns.campaign(t.campaignId);
    const instructions = campaign?.autorunInstructions.trim() ?? "";
    if (!campaign?.overrideDescription || !instructions) return text.caption;
    if (!this.instructedCaption) {
      log(t, "Override Description is on, but no caption writer is set up; the description is kept");
      return text.caption;
    }
    try {
      const words = file
        ? (file.sourcePath && file.sha256 ? transcriptText(await this.transcribe(file.sourcePath, file.sha256)) : "")
        : delivery ? (delivery.script?.lines.map((l) => l.text).join(" ") ?? "")
        // A photo post has no words, so its row's own text says what it shows; a raw cut's row text is directives.
        : this.scriptOf(t)?.lines.join(" ") || (c.photos && c.instruction.kind === "make" ? c.instruction.instructions ?? "" : "");
      const written = await this.instructedCaption({ instructions, words, caption: text.caption, title: text.title, accounts });
      log(t, "description written from the Autorun instructions (Override Description)");
      return written;
    } catch (err) {
      const error = (err as Error).message;
      log(t, `Override Description couldn't write a description, so the old one is kept: ${error}`);
      const { name, what } = this.describe(t);
      queueEvent(this.store, "campaign.description_kept", `campaign.description_kept:${t.id}`, { campaign_id: t.campaignId, task_id: t.id, date: t.date, error },
        `Campaign "${name}" kept the old description for ${what}: ${error}`);
      return text.caption;
    }
  }

  private tell(t: CampaignTask, type: "campaign.failed" | "campaign.missed", error: string) {
    const { name, what } = this.describe(t);
    // A retried agent film is told again: each round after the first has its own key.
    const round = (t.choices as unknown as TaskChoices).briefRound ?? 1;
    const summary = type === "campaign.missed"
      ? `Campaign "${name}" missed ${what} on ${t.date}: ${error}.`
      : `Campaign "${name}" couldn't finish ${what} for ${t.date}: ${error}`;
    queueEvent(this.store, type, round > 1 ? `${type}:${t.id}:${round}` : `${type}:${t.id}`, { campaign_id: t.campaignId, task_id: t.id, date: t.date, error }, summary);
  }

  // ---- a changed row's videos ----

  private replaced(id: number): boolean {
    return this.campaigns.task(id)?.state === "replaced";
  }

  /**
   * A saved table's changed rows: each one's videos not yet out (planRetirements says which) are replaced, so the
   * row as it is now is made in their slots (materialize, right after a save from the tab, else the next tick); a
   * changed row's failed videos whose slots are still ahead give their slots back too (freeFailed). A
   * video whose approved post has been let go to post (or started uploading) is left alone. The user is told once
   * per save. Returns how many were retired.
   */
  retireChangedRows(campaignId: number, before: Row[], after: Row[]): number {
    const plan = planRetirements(before, after);
    if (!plan.length) return 0;
    const find = this.store.db.prepare(
      `SELECT id FROM campaign_tasks WHERE campaign_id = ? AND instruction_index = ? AND state IN (${ACTIVE.map(() => "?").join(",")}) AND copy >= ? ORDER BY id`,
    );
    const findFailed = this.store.db.prepare(
      "SELECT id FROM campaign_tasks WHERE campaign_id = ? AND instruction_index = ? AND state = 'failed' AND post_id IS NULL AND copy >= ? ORDER BY id",
    );
    const done: { taskId: number; r: Retirement }[] = [];
    for (const r of plan) {
      const ids = find.all(campaignId, ROW_INSTRUCTION_BASE + r.rowId, ...ACTIVE, r.fromCopy) as { id: number }[];
      for (const { id } of ids) {
        const t = this.campaigns.task(id);
        if (!t || (r.days !== "all" && !r.days.includes(DAYS[t.dayIndex]))) continue;
        try {
          if (this.retire(t, r.remake)) done.push({ taskId: id, r });
        } catch (err) {
          console.error(`[campaign task ${id}] couldn't be replaced: ${(err as Error).message}`);
        }
      }
      // A changed row's failed video (nothing posted) whose slot is still ahead is made again too: without this, its
      // failure keeps the slot and the row as it is now never runs there.
      if (!r.remake) continue;
      const failed = findFailed.all(campaignId, ROW_INSTRUCTION_BASE + r.rowId, r.fromCopy) as { id: number }[];
      for (const { id } of failed) {
        const t = this.campaigns.task(id);
        if (!t || (r.days !== "all" && !r.days.includes(DAYS[t.dayIndex]))) continue;
        const hhmm = (t.choices as unknown as TaskChoices).postTime;
        if (!hhmm || localAt(t.date, hhmm) <= this.now()) continue;
        if (this.campaigns.freeFailed(id)) done.push({ taskId: id, r });
      }
    }
    if (done.length) {
      const name = this.campaigns.campaign(campaignId)?.name ?? `campaign ${campaignId}`;
      const hexes = [...new Set(done.map((d) => rowIdHex(d.r.rowId)))];
      const part = (remake: boolean) => {
        const these = done.filter((d) => d.r.remake === remake);
        if (!these.length) return null;
        const rows = [...new Set(these.map((d) => rowIdHex(d.r.rowId)))];
        const one = these.length === 1;
        return `${these.length} video${one ? "" : "s"} of row${rows.length === 1 ? "" : "s"} ${rows.join(", ")} ${remake ? (one ? "is being made again" : "are being made again") : one ? "was removed" : "were removed"}`;
      };
      // Keyed by the tasks it retired, which are retired only once: every save is told, however close together.
      queueEvent(this.store, "campaign.remade", `campaign.remade:${campaignId}:${done.map((d) => d.taskId).join(",")}`,
        { campaign_id: campaignId, rows: hexes, retired: done.length },
        `Campaign "${name}": ${[part(true), part(false)].filter(Boolean).join("; ")}`);
    }
    return done.length;
  }

  /**
   * Replaces one task: its agent launch, production, edit, review and post not yet tried stop, then it gives back its
   * slot. Its held Drive file goes to the remade task (remake), or says why nothing was posted.
   */
  private retire(t: CampaignTask, remake: boolean, why = "its row was changed"): boolean {
    const r = t.reviewId === null ? undefined : this.reviews.reviews.get(t.reviewId);
    // An approval not placed yet (still reviewing) has a held post too: it must never go out on its own.
    const postId = t.postId ?? r?.postId ?? null;
    const post = postId === null ? undefined : this.store.post(postId);
    const held = post !== undefined && this.store.jobsForPost(post.id).some((j) => typeof j.progress.heldFrom === "number");
    // A post let go to post is cancelled only whole, when none of its uploads has tried; otherwise it goes out as it is.
    if (post && !held && !this.store.postNeverTried(post.id)) return false;
    try {
      this.onRetire(t.id);
    } catch (err) {
      console.error(`campaigns: after replacing task ${t.id}: ${(err as Error).message}`);
    }
    if (t.productionId !== null) {
      const p = this.productions.productions.get(t.productionId);
      if (p && (p.state === "queued" || p.state === "rendering" || p.state === "assembling")) this.productions.cancel?.(p.id);
    }
    if (t.editId !== null) {
      const e = this.store.edit(t.editId);
      if (e && e.state !== "superseded" && e.state !== "rejected") this.store.closeEdit(t.editId, "superseded");
    }
    if (r && (r.state === "preparing" || r.state === "pending")) {
      this.reviews.reviews.close(r.id, "superseded");
    }
    // A held post always stops (an upload that had tried is failed, with where to look for a leftover draft); a
    // released one never tried is cancelled whole, and should any of it survive, the task stays to follow it.
    let started = "";
    if (post && held) started = this.cancelHeld(post.id);
    else if (post) {
      this.store.cancelPost(post.id);
      // Defensive only: postNeverTried just said every job goes, with no await in between, so this can't fire.
      if (this.store.post(post.id)) return false;
    }
    if (!this.campaigns.retireTask(t.id)) return false;
    const c = t.choices as unknown as TaskChoices;
    // A kept video a post line had placed is kept again, for the remade line to take.
    if (c.sourceTaskId && postId !== null && !this.store.post(postId)) {
      const src = this.campaigns.task(c.sourceTaskId);
      if (src?.state === "posted" && src.postId === postId) this.campaigns.updateTask(src.id, { state: "kept", postId: null });
    }
    if (c.driveId) this.releaseDriveFile(t, c.driveId, remake);
    log(t, `replaced: ${why}${started ? `. ${started}` : ""}`);
    return true;
  }

  /**
   * A replaced task's Drive file, not posted: held again for the remade task to take while the campaign's rows still
   * name it, or (no row does now) finished with a note saying why nothing was posted, as a failed task's is, so it's
   * never let go to post by its filename.
   */
  private releaseDriveFile(t: CampaignTask, driveId: string, remake: boolean) {
    const f = this.store.driveFile(driveId);
    if (!f || f.postId !== null || (f.state !== "held" && f.state !== "cancelled")) return;
    const campaign = this.campaigns.campaign(t.campaignId);
    const named = campaign !== undefined && postNames(campaign).includes((f.choice?.name ?? "").toLowerCase());
    if (remake && named) {
      this.store.upsertDriveFile(driveId, { state: "held", postId: null, note: `held by campaign ${campaign.name}` });
    } else {
      this.store.upsertDriveFile(driveId, {
        state: "failed",
        note: "its campaign row was changed or removed before it posted; nothing was posted. To post it, upload it again",
      });
    }
  }

  // ---- stopping one campaign ----

  /** Whether a task's campaign may not go on: every campaign is stopped, or its own is (Stop Campaign) or gone. */
  private stopped(t: CampaignTask): boolean {
    return this.campaigns.killed() || this.campaigns.campaign(t.campaignId)?.enabled === false;
  }

  /**
   * Stop Campaign: nothing new is made or started for it, and its posts not yet out are held (renders under way
   * finish, and wait). Returns how many posts were held.
   */
  stopCampaign(id: number): number {
    this.campaigns.setEnabled(id, false);
    let held = 0;
    for (const t of this.campaigns.tasksIn(["scheduled"])) if (t.campaignId === id && t.postId !== null && this.store.holdPost(t.postId) > 0) held++;
    console.log(`campaign ${id}: stopped; ${held} post${held === 1 ? "" : "s"} held`);
    this.tellStopped(id);
    return held;
  }

  /** Start Campaign: it runs again, and its held posts are placed again (as resumeAll does; not while every campaign is stopped). */
  startCampaign(id: number): number {
    this.campaigns.setEnabled(id, true);
    const released = this.campaigns.killed() ? 0 : this.placeHeld();
    console.log(`campaign ${id}: started; ${released} post${released === 1 ? "" : "s"} released`);
    void this.tick().catch((err) => console.error(`campaigns: ${(err as Error).message}`));
    return released;
  }

  /**
   * Delete Campaign: it's stopped, its unfinished videos are dropped and its posts not yet out are cancelled, then it's
   * gone. An upload already under way can't be taken back: it finishes, and its task stays to follow it. What it posted
   * stays posted, with its analytics. Returns how many videos were dropped, and how many are still going out.
   */
  deleteCampaign(id: number): { cancelled: number; finishing: number } {
    this.stopCampaign(id); // holds its posts, so none can start while they're cancelled
    let cancelled = 0, finishing = 0;
    for (const t of this.campaigns.tasksIn(ACTIVE)) {
      if (t.campaignId !== id) continue;
      try {
        const jobs = t.state === "scheduled" && t.postId !== null ? this.store.jobsForPost(t.postId) : [];
        if (jobs.some((j) => j.state === "running" || j.state === "published")) {
          this.cancelHeld(t.postId!); // its uploads not started yet
          finishing++;
        } else if (this.retire(t, false, "its campaign was deleted")) cancelled++;
      } catch (err) {
        console.error(`[campaign task ${t.id}] couldn't be dropped: ${(err as Error).message}`);
      }
    }
    this.campaigns.deleteCampaign(id);
    console.log(`campaign ${id}: deleted; ${cancelled} video${cancelled === 1 ? "" : "s"} dropped, ${finishing} still going out`);
    return { cancelled, finishing };
  }

  // ---- the kill switch ----

  /** Stops every campaign at once: no new scheduling or starts, and every campaign post not yet out is held. Returns how many posts were held. */
  stopAll(): number {
    this.campaigns.setKilled(true);
    let held = 0;
    for (const t of this.campaigns.tasksIn(["scheduled"])) if (t.postId !== null && this.store.holdPost(t.postId) > 0) held++;
    console.log(`campaigns: stopped; ${held} post${held === 1 ? "" : "s"} held`);
    this.tellStopped(null);
    return held;
  }

  /** Tells onStop, whose failure never undoes the stop. */
  private tellStopped(campaignId: number | null) {
    try {
      this.onStop(campaignId);
    } catch (err) {
      console.error(`campaigns: after stopping: ${(err as Error).message}`);
    }
  }

  /**
   * Lets campaigns run again. Each held post is placed again, earliest first: its old time if that's still ahead and
   * fits the cap, else the way an approval is placed (now on its own day, else the next free default time, the cap
   * counted by the day it now goes out). Returns how many were released.
   */
  resumeAll(): number {
    this.campaigns.setKilled(false);
    const released = this.placeHeld();
    console.log(`campaigns: resumed; ${released} post${released === 1 ? "" : "s"} released`);
    void this.tick().catch((err) => console.error(`campaigns: ${(err as Error).message}`));
    return released;
  }

  /**
   * Places again every held post of a "scheduled" task (see resumeAll); a retried campaign job (retryJob) comes back
   * this way too, so it never goes out by itself. Only while campaigns run. Returns how many were released.
   */
  private placeHeld(): number {
    const now = this.now();
    const held = this.campaigns.tasksIn(["scheduled"]).flatMap((t) => {
      const from = t.postId === null ? undefined : this.store.jobsForPost(t.postId).map((j) => j.progress.heldFrom).find((h): h is number => typeof h === "number");
      return from === undefined ? [] : [{ t, from }];
    }).sort((a, b) => a.from - b.from || a.t.id - b.t.id);
    let released = 0;
    for (const { t, from } of held) {
      try {
        const c = t.choices as unknown as TaskChoices;
        const campaign = this.campaigns.campaign(t.campaignId);
        if (!campaign) { const started = this.cancelHeld(t.postId!); this.fail(t.id, `its campaign is gone${started ? `. ${started}` : ""}`); continue; }
        if (!campaign.enabled) continue; // its campaign is stopped: held until Start Campaign
        const stillFits = from >= now && this.postsOn(campaign.id, dayKey(from), t.id).length < campaign.dailyPostCap && !this.takenMinutes(t.id).has(minute(from));
        const at = stillFits ? from : this.postTime(t, c, campaign);
        if (at === null) {
          const started = this.cancelHeld(t.postId!);
          this.fail(t.id, `no day in the next ${MAX_DAYS_AHEAD} has room under the daily post cap of ${campaign.dailyPostCap}${started ? `. ${started}` : ""}`);
          continue;
        }
        if (this.store.releasePost(t.postId!, { at }) > 0) released++;
      } catch (err) {
        this.fail(t.id, (err as Error).message);
      }
    }
    return released;
  }

  // ---- held posts nobody will place ----

  /**
   * Stops a campaign post while it's still held: its jobs that never tried are cancelled; one that already tried (or
   * carries an upload checkpoint) can't just be deleted, since it may have half-made a post, so it's finished as
   * failed (kept in the history, never sent on its own). Returns what the user should know: "" when nothing had
   * started, else a sentence naming where to look for a leftover draft.
   */
  private cancelHeld(postId: number): string {
    const held = this.store.jobsForPost(postId).some((j) => typeof j.progress.heldFrom === "number");
    if (!held) return "";
    this.store.cancelPost(postId);
    const started = this.store.post(postId) ? this.store.failHeld(postId) : [];
    if (!started.length) {
      console.log(`campaigns: cancelled held post ${postId}`);
      return "";
    }
    const where = started.join(", ");
    console.log(`campaigns: stopped held post ${postId}; it had already started on ${where}, so those uploads are marked failed`);
    return `Its upload had already started on ${where}, so it was stopped and marked failed rather than deleted: check ${where} for a leftover draft.`;
  }

  /**
   * Every tick: a held campaign post whose task isn't waiting to place it (reviewing that review) or holding it
   * (scheduled with it) would be held forever, e.g. approved after its task failed. It's cancelled, and the user told.
   */
  private sweepHeld() {
    const rows = this.store.db.prepare(
      `SELECT DISTINCT p.id AS post_id, p.review_id AS review_id FROM posts p
       JOIN jobs j ON j.post_id = p.id JOIN reviews r ON r.id = p.review_id
       WHERE r.requested_via = 'campaign' AND json_extract(j.progress, '$.heldFrom') IS NOT NULL`,
    ).all() as { post_id: number; review_id: number }[];
    for (const { post_id, review_id } of rows) {
      const tasks = this.store.db.prepare("SELECT id FROM campaign_tasks WHERE review_id = ? OR post_id = ?").all(review_id, post_id) as { id: number }[];
      const wanted = tasks.map((r) => this.campaigns.task(r.id)!).some((t) =>
        (t.state === "reviewing" && t.reviewId === review_id) || (t.state === "scheduled" && t.postId === post_id));
      if (wanted) continue;
      const started = this.cancelHeld(post_id);
      const task = tasks[0] ? this.campaigns.task(tasks[0].id) : undefined;
      const what = started ? `its post was stopped. ${started}` : "its post was cancelled and nothing was posted.";
      queueEvent(this.store, "campaign.failed", `campaign.failed:post:${post_id}`,
        { campaign_id: task?.campaignId ?? null, task_id: task?.id ?? null, post_id, review_id, error: "approved after its campaign task had stopped", started: Boolean(started) },
        `A campaign video was approved (review ${review_id}) after its campaign task had stopped${task?.error ? ` (${task.error})` : ""}, so ${what}`);
    }
  }

  // ---- whose video it is ----

  /**
   * Whether this video is a campaign's (its production, its edit, a revision of that edit, or an agent's delivered
   * film, in any state): only the campaign worker's own requests may send it for review, so it can never be
   * approved, and posted, twice.
   */
  owns(s: Subject): boolean {
    if (s.kind === "file") {
      const films = this.store.db.prepare(
        "SELECT json_extract(choices, '$.delivery.path') AS path, json_extract(choices, '$.delivery.hash') AS hash FROM campaign_tasks WHERE json_extract(choices, '$.delivery.path') IS NOT NULL",
      ).all() as { path: string; hash: string | null }[];
      if (!films.length) return false;
      // The same path however it's written (relative, "..", or another case on Windows), or the same film copied.
      const key = (p: string) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
      const want = key(s.path);
      if (films.some((f) => key(f.path) === want)) return true;
      if (!existsSync(s.path) || !statSync(s.path).isFile()) return false;
      const hash = createHash("sha256").update(readFileSync(s.path)).digest("hex");
      return films.some((f) => f.hash === hash);
    }
    if (s.kind === "photos") return false; // only a campaign sends photo posts for review (the review service refuses others)
    return campaignTaskFor(this.store, s.kind, s.id) !== null;
  }
}
