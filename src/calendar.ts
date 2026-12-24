// The Calendar tab: every post going (or gone) out in a stretch of days, and what it goes out with: the editing
// style, the account set, whether it's RAW, and where each account's upload got to. Drive videos still on their way
// (downloading, being edited, in review) are shown at the time their name gave, before they become a post.
// A running campaign's plan is shown too: each line's videos on the days still to come at their time ("planned"),
// and the videos it is making now, until they become a post.
import { accountSets, setToken } from "./accounts.ts";
import { lookByKey } from "./campaigns/looks.ts";
import { ROW_INSTRUCTION_BASE } from "./campaigns/rows.ts";
import { DAYS, type MakeInstruction, type PostInstruction } from "./campaigns/spec.ts";
import { driveFileTaken, PRODUCING, type Campaign, type CampaignStore, type TaskState } from "./campaigns/store.ts";
import { dayKey, lineTime, localAt } from "./campaigns/time.ts";
import type { Store } from "./db.ts";
import { styleById } from "./edit/styles.ts";
import type { DriveFileRecord, Job } from "./types.ts";

export interface CalendarEntry {
  /** "post:12", "drive:<id>", "task:<id>" (a campaign video being made) or "plan:<campaign>:<day>:<instruction>:<copy>" */
  key: string;
  at: number;
  name: string;
  /** a Drive video, a post from this window, one an agent asked for, a campaign's video not yet a post… */
  source: "drive" | "window" | "review" | "legacy" | "campaign";
  /** the campaign of a "campaign" entry, or of a post a campaign placed */
  campaign?: { id: number; name: string };
  /** null: not a Drive video, so no style (or RAW: not edited) */
  style: string | null;
  /** null when the post didn't come from a set (made in the window, or by an agent) */
  set: string | null;
  raw: boolean;
  /** in plain words: "waiting for review", "scheduled", "posted", "failed"… */
  status: string;
  /** true once it can't go out any more (rejected, cancelled, failed everywhere) */
  stopped: boolean;
  accounts: { platform: string; name: string; state: string; url: string | null }[];
  note: string | null;
  /** a campaign video FreePoster or its launched Claude is making right now (the Calendar rings it) */
  making?: boolean;
}

const DRIVE_STATUS: Partial<Record<DriveFileRecord["state"], string>> = {
  queued: "arriving",
  downloading: "downloading",
  transcribing: "transcribing",
  processing: "being edited",
  reviewing: "waiting for your review",
  held: "held for its campaign",
  unreviewed: "review ended undecided",
  edit_failed: "edit failed",
  failed: "failed",
  rejected: "rejected",
  invalid: "refused",
  late: "too late to post",
  cancelled: "cancelled",
};
const STOPPED = new Set<DriveFileRecord["state"]>(["rejected", "invalid", "late", "cancelled", "failed", "edit_failed"]);

/**
 * Where a post's uploads got to, judged only against the accounts it was actually sent to (accounts its set
 * skipped at scheduling never get a job, so they don't count). "posting" covers a post that has started going out
 * (one account running or done) while others are still on their way; it settles once every account is finished.
 */
export type PostOutcome = "scheduled" | "posting" | "posted" | "partial" | "failed";

export function postOutcome(jobs: Pick<Job, "state">[]): PostOutcome | null {
  if (!jobs.length) return null;
  const states = jobs.map((j) => j.state);
  const done = (s: string) => s === "published" || s === "failed";
  if (states.every((s) => s === "published")) return "posted";
  if (states.every((s) => s === "failed")) return "failed";
  if (states.every(done)) return "partial";
  if (states.some((s) => s === "running" || s === "published")) return "posting";
  return "scheduled";
}

function postStatus(jobs: Job[], captionPending: boolean): { status: string; stopped: boolean } {
  switch (postOutcome(jobs)) {
    case null: return { status: "nothing to post to", stopped: true };
    case "posted": return { status: "posted", stopped: false };
    case "failed": return { status: "not posted", stopped: true };
    case "partial": return { status: "partially posted", stopped: false };
    case "posting": return { status: "posting…", stopped: false };
    default: return { status: captionPending ? "waiting for its caption" : "scheduled", stopped: false };
  }
}

const TASK_STATUS: Partial<Record<TaskState, string>> = {
  queued: "waiting to be made",
  awaiting_agent: "waiting for an agent to make it",
  scripting: "script being written",
  rendering: "being made",
  editing: "being edited",
  reviewing: "waiting for your review",
};

const setNameOf = (store: Store, id: number | null | undefined) => {
  const set = accountSets(store).find((s) => s.id === id);
  return set ? setToken(set.name) : id === undefined || id === null ? null : "(deleted set)";
};

function lineStyle(store: Store, ins: MakeInstruction | PostInstruction): string | null {
  if (ins.kind === "make" && ins.look) return lookByKey(store, ins.look)?.name ?? ins.look;
  return ins.style ? (styleById(store, ins.style)?.name ?? ins.style) : null;
}

function lineName(ins: MakeInstruction | PostInstruction): string {
  if (ins.kind === "post") return ins.name;
  const first = ins.instructions?.split("\n")[0].trim() ?? "";
  return first ? (first.length > 60 ? `${first.slice(0, 59)}…` : first) : "New video";
}

/** A planned line's calendar key. */
const planKey = (campaignId: number, day: string, instructionIndex: number, copy: number) => `plan:${campaignId}:${day}:${instructionIndex}:${copy}`;

/** How far ahead a held Drive file's slot is looked for (rows repeat weekly). */
const HELD_SEARCH_DAYS = 8;

/**
 * Where each held Drive file no task has taken yet shows on the calendar: the slot that will take it. Its holding
 * campaign's (runnable) queued post tasks still waiting for a file, then its post lines not made yet whose time is still
 * ahead, up to HELD_SEARCH_DAYS; files and slots are matched by name, the newest-uploaded file to the earliest slot
 * (the order the worker takes them). Keyed by driveId; slotKey is the campaign entry it stands in for.
 */
export function heldSlots(store: Store, cs: CampaignStore, now: number): Map<string, { at: number; slotKey: string }> {
  const out = new Map<string, { at: number; slotKey: string }>();
  const byCampaign = new Map<number, DriveFileRecord[]>();
  for (const f of store.driveFilesIn(["held"])) {
    if (f.heldBy == null || driveFileTaken(store, f.driveId)) continue;
    byCampaign.set(f.heldBy, [...(byCampaign.get(f.heldBy) ?? []), f]);
  }
  for (const [campaignId, files] of byCampaign) {
    const c = cs.campaign(campaignId);
    if (!c || !cs.isRunnable(c) || !c.compiled) continue;
    const slots = campaignSlots(store, cs, c, now);
    const names = new Set(files.map((f) => (f.choice?.name ?? "").toLowerCase()));
    for (const name of names) {
      const mine = files.filter((f) => (f.choice?.name ?? "").toLowerCase() === name)
        .sort((a, b) => (b.uploadedAt ?? b.createdAt) - (a.uploadedAt ?? a.createdAt));
      const free = slots.filter((x) => x.name === name);
      mine.forEach((f, i) => { if (free[i]) out.set(f.driveId, { at: free[i].at, slotKey: free[i].key }); });
    }
  }
  return out;
}

/** A campaign's upcoming post slots, earliest first: queued post tasks with no Drive file yet, then lines not made yet. */
function campaignSlots(store: Store, cs: CampaignStore, c: Campaign, now: number): { at: number; key: string; name: string }[] {
  const slots: { at: number; key: string; name: string }[] = [];
  const queued = store.db.prepare("SELECT id FROM campaign_tasks WHERE campaign_id = ? AND kind = 'post' AND post_id IS NULL AND state = 'queued'").all(c.id) as { id: number }[];
  for (const { id } of queued) {
    const t = cs.task(id)!;
    const ch = t.choices as { postTime?: string | null; instruction?: MakeInstruction | PostInstruction; driveId?: string };
    if (ch.driveId || typeof ch.postTime !== "string" || ch.instruction?.kind !== "post") continue;
    const at = localAt(t.date, ch.postTime);
    if (at >= now) slots.push({ at, key: `task:${id}`, name: ch.instruction.name.toLowerCase() });
  }
  if (!cs.killed()) {
    const today = new Date(now);
    for (let i = 0; i < HELD_SEARCH_DAYS; i++) {
      const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() + i);
      const key = dayKey(d.getTime());
      const made = new Set(cs.tasksOn(c.id, key).map((t) => `${t.instructionIndex}:${t.copy}`));
      (c.compiled!.days[DAYS[d.getDay()]] ?? []).forEach((ins, index) => {
        if (ins.kind !== "post") return;
        const instructionIndex = ins.row !== undefined ? ROW_INSTRUCTION_BASE + ins.row : index;
        const hhmm = lineTime(ins, 0, c.defaultPostTimes);
        if (made.has(`${instructionIndex}:0`) || !hhmm) return;
        const at = localAt(key, hhmm);
        if (at >= now) slots.push({ at, key: planKey(c.id, key, instructionIndex, 0), name: ins.name.toLowerCase() });
      });
    }
  }
  return slots.sort((a, b) => a.at - b.at);
}

/** "HH:MM" a line's copy posts at, or null when it makes a video to keep (or has no time to post at). */

/**
 * Each running campaign's videos in [from, to) that aren't a post yet: those being made (at the time they're meant
 * to post), and on the days still to come, each line's videos at their time ("planned"). Their real time can still
 * move: a review approved late, or a day at the campaign's cap, puts a post later. `makingTaskId` is the task FreePoster's
 * launched Claude is filming now, if any: it is marked `making` like those FreePoster is making itself.
 */
export function campaignPlan(store: Store, cs: CampaignStore, from: number, to: number, now = Date.now(), makingTaskId?: number): CalendarEntry[] {
  const out: CalendarEntry[] = [];
  const killed = cs.killed();
  for (const c of cs.campaigns()) {
    if (!cs.isRunnable(c) || !c.compiled) continue;
    const base = { source: "campaign" as const, campaign: { id: c.id, name: c.name }, set: setNameOf(store, c.accountSetId), raw: false, stopped: false, accounts: [] };
    // Being made: a video that will post, until its review makes it a post (that post is shown instead).
    const making = store.db
      .prepare("SELECT id FROM campaign_tasks WHERE campaign_id = ? AND post_id IS NULL AND state IN ('queued', 'awaiting_agent', 'scripting', 'rendering', 'editing', 'reviewing')")
      .all(c.id) as { id: number }[];
    for (const { id } of making) {
      const t = cs.task(id)!;
      const ch = t.choices as { postTime?: string | null; instruction?: MakeInstruction | PostInstruction; driveId?: string };
      if (typeof ch.postTime !== "string" || !ch.instruction) continue;
      // A held Drive file it has taken shows here, at its slot (not at the time the file arrived).
      const file = ch.driveId ? store.driveFile(ch.driveId) : undefined;
      const at = localAt(t.date, ch.postTime);
      if (at < from || at >= to) continue;
      out.push({
        ...base, key: `task:${t.id}`, at, name: lineName(ch.instruction), style: lineStyle(store, ch.instruction),
        status: TASK_STATUS[t.state] ?? t.state, note: `Being made by campaign ${c.name}.${file ? ` Drive file ${file.name}.` : ""}`,
        making: PRODUCING.includes(t.state) || t.id === makingTaskId,
      });
    }
    // Planned: the days still to come. Today's lines become tasks within seconds, so today counts only those not made
    // yet. Nothing is planned while the kill switch is on: no campaign starts anything new until it's resumed.
    if (killed) continue;
    const first = new Date(Math.max(from, now));
    for (let d = new Date(first.getFullYear(), first.getMonth(), first.getDate()); d.getTime() < to; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)) {
      const key = dayKey(d.getTime());
      const made = new Set(cs.tasksOn(c.id, key).map((t) => `${t.instructionIndex}:${t.copy}`));
      (c.compiled.days[DAYS[d.getDay()]] ?? []).forEach((ins, index) => {
        if (ins.kind === "make" && ins.look) {
          const look = lookByKey(store, ins.look);
          if (!look || look.hidden) return; // the worker doesn't run it either
        }
        const instructionIndex = ins.row !== undefined ? ROW_INSTRUCTION_BASE + ins.row : index;
        for (let copy = 0; copy < (ins.kind === "make" ? ins.count : 1); copy++) {
          if (made.has(`${instructionIndex}:${copy}`)) continue;
          const hhmm = lineTime(ins, copy, c.defaultPostTimes);
          if (!hhmm) continue;
          const at = localAt(key, hhmm);
          if (at < from || at >= to || at < now) continue;
          out.push({
            ...base, key: planKey(c.id, key, instructionIndex, copy), at, name: lineName(ins), style: lineStyle(store, ins),
            status: "planned", note: `Planned by campaign ${c.name}. It's made up to 48 hours before its time and it waits for your review, so it can post later than this.`,
          });
        }
      });
    }
  }
  return out;
}

/**
 * The campaigns' videos in [from, to) that failed before they became a post: each stays at its slot, saying why, instead
 * of leaving the calendar. (One that became a post is shown as that post.) driveIds are the Drive files of all that have a
 * slot, in the range or not: each is shown there, not at the time the file arrived.
 */
function failedVideos(store: Store, cs: CampaignStore, from: number, to: number): { entries: CalendarEntry[]; driveIds: Set<string> } {
  const out: CalendarEntry[] = [];
  const driveIds = new Set<string>();
  const rows = store.db.prepare("SELECT id FROM campaign_tasks WHERE post_id IS NULL AND state = 'failed'").all() as { id: number }[];
  for (const { id } of rows) {
    const t = cs.task(id)!;
    const c = cs.campaign(t.campaignId);
    const ch = t.choices as { postTime?: string | null; instruction?: MakeInstruction | PostInstruction; driveId?: string };
    if (!c || typeof ch.postTime !== "string" || !ch.instruction) continue;
    if (ch.driveId) driveIds.add(ch.driveId);
    const at = localAt(t.date, ch.postTime);
    if (at < from || at >= to) continue;
    out.push({
      key: `task:${t.id}`, at, name: lineName(ch.instruction), source: "campaign", campaign: { id: c.id, name: c.name },
      style: lineStyle(store, ch.instruction), set: setNameOf(store, c.accountSetId), raw: false,
      status: "not posted", stopped: true, accounts: [], note: t.error,
    });
  }
  return { entries: out, driveIds };
}

export function calendar(store: Store, from: number, to: number, cs?: CampaignStore, now = Date.now(), makingTaskId?: number): CalendarEntry[] {
  const setName = (id: number | undefined) => setNameOf(store, id);
  const fromDrive = (f: DriveFileRecord | undefined) => ({
    style: f?.choice?.styleId ? (styleById(store, f.choice.styleId)?.name ?? f.choice.styleId) : null,
    set: f?.choice ? setName(f.choice.setId) : null,
    raw: f?.choice?.raw ?? false,
  });

  const posts: CalendarEntry[] = store.postsBetween(from, to).map(({ post, jobs }) => {
    // An approved Drive video's post is made by its review, so the Drive file is what says where it came from.
    const f = store.driveFileForPost(post.id);
    const { status, stopped } = postStatus(jobs, Boolean(post.captionTopic));
    const campaign = cs?.campaignOfPost(post.id) ?? undefined;
    return {
      key: `post:${post.id}`,
      ...(campaign ? { campaign } : {}),
      at: post.scheduledAt ?? post.createdAt,
      name: f?.choice?.name ?? (post.title || post.caption.split("\n")[0] || `Post ${post.id}`),
      source: f ? "drive" : (post.origin ?? "legacy"),
      ...fromDrive(f),
      status,
      stopped,
      accounts: jobs.map((j) => ({ platform: j.platform, name: store.account(j.accountId)?.name ?? "(disconnected)", state: j.state, url: j.resultUrl })),
      note: f?.note ?? null,
    };
  });

  // A held file shows at the campaign slot that will post it (standing in for that slot's entry); one a task has taken
  // shows as that task. One with no upcoming slot stays at the time it arrived, saying so.
  const slots = cs ? heldSlots(store, cs, now) : new Map<string, { at: number; slotKey: string }>();
  const standsIn = new Set<string>();
  const held: CalendarEntry[] = [];
  for (const f of cs ? store.driveFilesIn(["held"]) : []) {
    const holder = f.heldBy == null ? undefined : cs!.campaign(f.heldBy);
    if (holder && cs!.isRunnable(holder) && driveFileTaken(store, f.driveId)) continue;
    const slot = slots.get(f.driveId);
    const at = slot?.at ?? f.scheduledAt;
    if (slot) standsIn.add(slot.slotKey);
    if (at === null || at < from || at >= to) continue;
    held.push({
      key: `drive:${f.driveId}`, at, name: f.choice?.name ?? f.name, source: "drive", ...fromDrive(f),
      ...(holder ? { campaign: { id: holder.id, name: holder.name } } : {}),
      status: DRIVE_STATUS.held!, stopped: false, accounts: [],
      note: slot ? f.note : `Held by campaign ${holder?.name ?? "(deleted)"}: no upcoming slot names it.`,
    });
  }

  const failed = cs ? failedVideos(store, cs, from, to) : { entries: [], driveIds: new Set<string>() };
  const waiting: CalendarEntry[] = store.driveFilesBetween(from, to).filter((f) => (!cs || f.state !== "held") && !failed.driveIds.has(f.driveId)).map((f) => ({
    key: `drive:${f.driveId}`,
    at: f.scheduledAt!,
    name: f.choice?.name ?? f.name,
    source: "drive",
    ...fromDrive(f),
    status: DRIVE_STATUS[f.state] ?? f.state,
    stopped: STOPPED.has(f.state),
    accounts: [],
    note: f.note,
  }));

  const planned = cs ? campaignPlan(store, cs, from, to, now, makingTaskId).filter((e) => !standsIn.has(e.key)) : [];
  return [...posts, ...held, ...waiting, ...planned, ...failed.entries].sort((a, b) => a.at - b.at || a.key.localeCompare(b.key));
}
