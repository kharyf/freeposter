// Campaigns: the library of hooks/angles/CTAs, video types, campaigns (text plus its confirmed compiled schedule),
// the daily tasks they materialize, rule firings and the Autorun audit log.
import { USE_PHONEPOSTER_TO_PLUGIN } from "../plugins/legacy.ts";
import { createHash } from "node:crypto";
import type { Store } from "../db.ts";
import { DEFAULT_DRIVE_SLUG, ExternalStore } from "../resources/external.ts";
import { mentionedTags } from "../resources/use.ts";
import type { DriveFileRecord, Platform } from "../types.ts";
import { retimeRows } from "./retime.ts";
import { retypeRows } from "./retype.ts";
import { compileRows, isLemo, migrateRow, ROW_ID_PREF, ROW_IDS_MIGRATED_PREF, ROW_INSTRUCTION_BASE, type Row } from "./rows.ts";
import type { CompiledCampaign } from "./spec.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS library (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  text TEXT NOT NULL,
  keywords TEXT NOT NULL DEFAULT '[]',
  url TEXT,
  owner_campaign_id INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS video_types (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  color TEXT NOT NULL,
  auto_post INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS campaigns (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  text TEXT NOT NULL,
  text_sha TEXT NOT NULL,
  compiled TEXT,
  compiled_sha TEXT,
  confirmed_at INTEGER,
  enabled INTEGER NOT NULL DEFAULT 1,
  autorun INTEGER NOT NULL DEFAULT 0,
  account_set_id INTEGER,
  default_post_times TEXT NOT NULL DEFAULT '[]',
  daily_post_cap INTEGER NOT NULL DEFAULT 3,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS campaign_tasks (
  id INTEGER PRIMARY KEY,
  campaign_id INTEGER NOT NULL,
  date TEXT NOT NULL,
  day_index INTEGER NOT NULL,
  instruction_index INTEGER NOT NULL,
  copy INTEGER NOT NULL DEFAULT 1,
  kind TEXT NOT NULL,
  choices TEXT NOT NULL DEFAULT '{}',
  state TEXT NOT NULL DEFAULT 'queued',
  production_id INTEGER,
  edit_id INTEGER,
  review_id INTEGER,
  post_id INTEGER,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (campaign_id, date, instruction_index, copy)
);
CREATE INDEX IF NOT EXISTS campaign_tasks_state ON campaign_tasks(state);
CREATE TABLE IF NOT EXISTS rule_firings (
  campaign_id INTEGER NOT NULL,
  rule_index INTEGER NOT NULL,
  matched_key TEXT NOT NULL,
  fired_at INTEGER NOT NULL,
  PRIMARY KEY (campaign_id, rule_index, matched_key)
);
CREATE TABLE IF NOT EXISTS campaign_changes (
  id INTEGER PRIMARY KEY,
  campaign_id INTEGER NOT NULL,
  agent TEXT NOT NULL,
  at INTEGER NOT NULL,
  before TEXT NOT NULL,
  after TEXT NOT NULL,
  reason TEXT NOT NULL,
  undone_at INTEGER
);
CREATE INDEX IF NOT EXISTS campaign_changes_campaign ON campaign_changes(campaign_id);
`;

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export type LibraryKind = "hook" | "angle" | "cta";

export interface LibraryEntry {
  id: number;
  kind: LibraryKind;
  name: string;
  text: string;
  keywords: string[];
  url: string | null;
  /**
   * The campaign whose Autorun added it: only that campaign's random and best picks use it, and no other campaign's
   * agent may name it. Null (or absent in older snapshots) = the user's own, for every campaign.
   */
  ownerCampaignId?: number | null;
  createdAt: number;
}

export interface VideoType {
  id: number;
  name: string;
  color: string;
  autoPost: boolean;
  createdAt: number;
}

export interface Campaign {
  id: number;
  name: string;
  /** the table the Campaigns tab edits; its compiled schedule is what runs */
  rows: Row[];
  text: string;
  textSha: string;
  compiled: CompiledCampaign | null;
  compiledSha: string | null;
  confirmedAt: number | null;
  enabled: boolean;
  autorun: boolean;
  /** the user's own instructions for the agent running Autorun on this campaign ("" for none) */
  autorunInstructions: string;
  accountSetId: number | null;
  /** the plugin that makes this campaign's posts to the pluginPlatforms, instead of the platforms' APIs ("" for none) */
  pluginId: string;
  /** the platforms whose posts go through the plugin (TikTok until the user picks) */
  pluginPlatforms: Platform[];
  /** the title of a sound in the TikTok account's Favorites that the plugin adds ("" for none) */
  pluginSound: string;
  /** descriptions are written from the Autorun instructions when a video goes to review; only the user changes this */
  overrideDescription: boolean;
  defaultPostTimes: string[];
  dailyPostCap: number;
  createdAt: number;
  updatedAt: number;
}

export type TaskKind = "make" | "post" | "rule";
export type TaskState = "queued" | "awaiting_agent" | "scripting" | "rendering" | "editing" | "reviewing" | "scheduled" | "posted" | "kept" | "missed" | "failed" | "replaced";

/** The states in which FreePoster itself is making a task's video (not waiting on an agent, the user or a post time). */
export const PRODUCING: readonly TaskState[] = ["scripting", "rendering", "editing"];

export interface CampaignTask {
  id: number;
  campaignId: number;
  /** local calendar date, YYYY-MM-DD */
  date: string;
  dayIndex: number;
  instructionIndex: number;
  copy: number;
  kind: TaskKind;
  /** the resolved hook / angle / CTA / style / types for this copy */
  choices: Record<string, unknown>;
  state: TaskState;
  productionId: number | null;
  editId: number | null;
  reviewId: number | null;
  postId: number | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

export type NewTask = Pick<CampaignTask, "campaignId" | "date" | "dayIndex" | "instructionIndex" | "kind"> &
  Partial<Pick<CampaignTask, "copy" | "choices" | "state" | "productionId" | "editId" | "reviewId" | "postId" | "error">>;

export interface CampaignChange {
  id: number;
  campaignId: number;
  agent: string;
  at: number;
  before: unknown;
  after: unknown;
  reason: string;
  undoneAt: number | null;
}

const toEntry = (r: any): LibraryEntry => ({
  id: r.id, kind: r.kind, name: r.name, text: r.text, keywords: JSON.parse(r.keywords), url: r.url, ownerCampaignId: r.owner_campaign_id ?? null, createdAt: r.created_at,
});
const toType = (r: any): VideoType => ({ id: r.id, name: r.name, color: r.color, autoPost: Boolean(r.auto_post), createdAt: r.created_at });
const toCampaign = (r: any): Campaign => ({
  id: r.id, name: r.name, rows: r.rows ? (JSON.parse(r.rows) as Record<string, unknown>[]).map(migrateRow) as unknown as Row[] : [], text: r.text, textSha: r.text_sha, compiled: r.compiled ? JSON.parse(r.compiled) : null,
  compiledSha: r.compiled_sha, confirmedAt: r.confirmed_at, enabled: Boolean(r.enabled), autorun: Boolean(r.autorun),
  autorunInstructions: r.autorun_instructions ?? "", accountSetId: r.account_set_id, pluginId: r.plugin_id ?? "", pluginPlatforms: JSON.parse(r.phone_platforms ?? '["tiktok"]'), pluginSound: r.phone_sound ?? "", overrideDescription: Boolean(r.override_description), defaultPostTimes: JSON.parse(r.default_post_times), dailyPostCap: r.daily_post_cap,
  createdAt: r.created_at, updatedAt: r.updated_at,
});
/** Whether a campaign's row isn't a deleted one's (deleteCampaign). The column is missing until a CampaignStore opens an older database. */
const isLive = (r: any): boolean => (r.deleted_at ?? null) === null;
/** Every campaign that hasn't been deleted, by id. */
const liveCampaigns = (store: Store): Campaign[] => store.db.prepare("SELECT * FROM campaigns ORDER BY id").all().filter(isLive).map(toCampaign);
const toTask = (r: any): CampaignTask => ({
  id: r.id, campaignId: r.campaign_id, date: r.date, dayIndex: r.day_index, instructionIndex: r.instruction_index, copy: r.copy,
  kind: r.kind, choices: JSON.parse(r.choices), state: r.state, productionId: r.production_id, editId: r.edit_id,
  reviewId: r.review_id, postId: r.post_id, error: r.error, createdAt: r.created_at, updatedAt: r.updated_at,
});
/** A logged campaign with its rows in today's shape (a change logged before an upgrade holds them as they were). */
const loggedCampaign = (v: unknown): unknown => {
  if (typeof v !== "object" || v === null || !Array.isArray((v as { rows?: unknown }).rows)) return v;
  const rows = (v as { rows: unknown[] }).rows.map((r) => (typeof r === "object" && r !== null && !Array.isArray(r) ? migrateRow(r as Record<string, unknown>) : r));
  return { ...v, rows };
};
const toChange = (r: any): CampaignChange => ({
  id: r.id, campaignId: r.campaign_id, agent: r.agent, at: r.at, before: loggedCampaign(JSON.parse(r.before)), after: loggedCampaign(JSON.parse(r.after)),
  reason: r.reason, undoneAt: r.undone_at,
});

const TASK_COLUMNS: Record<string, string> = {
  state: "state", choices: "choices", productionId: "production_id", editId: "edit_id", reviewId: "review_id",
  postId: "post_id", error: "error", copy: "copy",
};
const ENTRY_COLUMNS: Record<string, string> = { name: "name", text: "text", keywords: "keywords", url: "url" };

const ready = new WeakSet<Store>();

/** The daily post cap every campaign made from the window gets: no longer shown, a safety net only. */
export const HIDDEN_CAP = 100;

/** Enabled, and its compiled schedule was confirmed for its current text. */
/** Whether the confirmed schedule is the one for the campaign's current text (editing the text unconfirms it). */
export const confirmedForText = (c: Campaign) => c.compiledSha !== null && c.compiledSha === c.textSha;
const runnable = (c: Campaign) => c.enabled && confirmedForText(c);

/**
 * Whether a campaign video with these types may post without the user's approval: it has at least one type, and
 * every one of them exists and allows it. Anything else (no types, one that doesn't allow it, one since deleted)
 * waits for approval. Asked when the video goes to review, so a type switched off before then means it waits.
 */
export function mayPostUnseen(cs: CampaignStore, typeIds: number[]): boolean {
  if (!typeIds.length) return false;
  const types = new Map(cs.types().map((t) => [t.id, t]));
  return typeIds.every((id) => types.get(id)?.autoPost === true);
}

/**
 * The campaign task a production or edit belongs to (an edit: itself or any edit it was revised from), or null.
 * Other workers ask, to tell agents that the campaign sends it for review itself.
 */
export function campaignTaskFor(store: Store, kind: "production" | "edit", id: number): number | null {
  if (!ready.has(store)) { store.db.exec(SCHEMA); ready.add(store); }
  if (kind === "production") {
    const r = store.db.prepare("SELECT id FROM campaign_tasks WHERE production_id = ? ORDER BY id LIMIT 1").get(id) as { id: number } | undefined;
    return r?.id ?? null;
  }
  const find = store.db.prepare("SELECT id FROM campaign_tasks WHERE edit_id = ? ORDER BY id LIMIT 1");
  let edit: number | null = id;
  for (let hops = 0; edit !== null && hops < 50; hops++) {
    const r = find.get(edit) as { id: number } | undefined;
    if (r) return r.id;
    edit = store.edit(edit)?.parentEditId ?? null;
  }
  return null;
}

/** The lowercased Drive names a compiled schedule's "post" lines mention. */
export const postNames = (c: Campaign): string[] =>
  c.compiled ? Object.values(c.compiled.days).flatMap((lines) => (lines ?? []).flatMap((ins) => (ins.kind === "post" ? [ins.name.toLowerCase()] : []))) : [];

// ---- which Drive folders a campaign takes files from (user, 2026-12-20) ----
// The FreePoster folder (External Resources @defaultgoogledrive) is the default set's. Any other folder is watched only
// for the campaigns that tag it: a campaign tags a folder by its @slug in the Autorun instructions (Autorun on or
// off), and then takes Drive files only from its tagged folders. A campaign tagging none takes them from the
// FreePoster folder.

/** The live FreePoster folder row's id, or null when there is none. */
export function defaultFolderId(store: Store): number | null {
  return new ExternalStore(store).bySlug(DEFAULT_DRIVE_SLUG)?.id ?? null;
}

/** Whether a Drive file from this folder row is the FreePoster folder's (a file with no folder recorded is). */
export function isDefaultFolder(store: Store, externalId: number | null | undefined): boolean {
  return externalId == null || externalId === defaultFolderId(store);
}

/** The live Drive folder rows whose @slug the campaign's Autorun instructions mention, in the order mentioned. */
export function taggedFolders(store: Store, c: Campaign): { id: number; slug: string }[] {
  const folders = new ExternalStore(store).list().filter((r) => r.type === "folder");
  return mentionedTags(c.autorunInstructions).flatMap((tag) => folders.filter((f) => f.slug === tag).map((f) => ({ id: f.id, slug: f.slug })));
}

/** The folder rows a campaign takes Drive files from: its tagged folders, else the FreePoster folder (null: none exists). */
export function sourceFolders(store: Store, c: Campaign): (number | null)[] {
  const tagged = taggedFolders(store, c);
  return tagged.length ? tagged.map((f) => f.id) : [defaultFolderId(store)];
}

/** Whether a Drive file from this folder row is one the campaign may take. */
export function fromSourceFolder(store: Store, c: Campaign, externalId: number | null | undefined): boolean {
  const tagged = taggedFolders(store, c);
  if (!tagged.length) return isDefaultFolder(store, externalId);
  return externalId != null && tagged.some((f) => f.id === externalId);
}

/** The campaigns whose Autorun instructions tag this folder row, by id. */
export function taggingCampaigns(store: Store, externalId: number): Campaign[] {
  if (!ready.has(store)) { store.db.exec(SCHEMA); ready.add(store); }
  return liveCampaigns(store)
    .filter((c) => taggedFolders(store, c).some((f) => f.id === externalId));
}

/**
 * The campaign a Drive file named `name` from this folder row is held for: the first by id whose source folders
 * include the folder and whose last confirmed schedule's post lines name it (a campaign paused for an edit holds by
 * the schedule it last confirmed), so it's never also posted by its filename. For the FreePoster folder only an
 * enabled campaign holds; a tagged folder's file is held even while its campaign is stopped, since it never posts
 * by its filename.
 */
export function holderFor(store: Store, name: string, externalId: number | null | undefined): Campaign | undefined {
  if (!ready.has(store)) { store.db.exec(SCHEMA); ready.add(store); }
  const n = name.toLowerCase();
  const fromDefault = isDefaultFolder(store, externalId);
  return liveCampaigns(store)
    .find((c) => (c.enabled || !fromDefault) && postNames(c).includes(n) && fromSourceFolder(store, c, externalId));
}

/**
 * The campaign holding this held Drive file, or undefined when none can be found (it was deleted: an orphan). A file
 * held before the holder was recorded is tied to the campaign its note names, else one whose schedule names it.
 */
export function holderOf(store: Store, f: DriveFileRecord): Campaign | undefined {
  if (!ready.has(store)) { store.db.exec(SCHEMA); ready.add(store); }
  const all = liveCampaigns(store);
  if (f.heldBy != null) return all.find((c) => c.id === f.heldBy);
  const noted = /^held by campaign (.+)$/.exec(f.note ?? "")?.[1];
  const name = (f.choice?.name ?? "").toLowerCase();
  return all.find((c) => c.name === noted) ?? all.find((c) => postNames(c).includes(name) && fromSourceFolder(store, c, f.externalId));
}

/**
 * The user lets a held Drive file go from its campaign (the Campaigns tab's Release): Drive intake then carries it
 * on by its filename, and it's never held again. A file a campaign task has already taken can't be released.
 */
export function releaseHeldFile(store: Store, driveId: string, now = Date.now()): { ok: true } | { ok: false; error: string } {
  const f = store.driveFile(driveId);
  if (!f || f.state !== "held") return { ok: false, error: "no held Drive file with that id" };
  if (driveFileTaken(store, driveId)) return { ok: false, error: "its campaign has already taken it to post; it can't be released" };
  if (!f.releasedAt) store.upsertDriveFile(driveId, { releasedAt: now });
  return { ok: true };
}

/** The held Drive files a campaign holds, for the Campaigns tab. campaignFolder: from a campaign's folder, so releasing it sets it aside. */
export function filesHeldBy(store: Store, campaignId: number): { driveId: string; name: string; taken: boolean; released: boolean; campaignFolder: boolean }[] {
  return store.driveFilesIn(["held"]).filter((f) => f.heldBy === campaignId)
    .map((f) => ({ driveId: f.driveId, name: f.name, taken: driveFileTaken(store, f.driveId), released: Boolean(f.releasedAt), campaignFolder: !isDefaultFolder(store, f.externalId) }));
}

/** Whether a campaign task has taken this held Drive file to post (in any state since: it's never released). */
export function driveFileTaken(store: Store, driveId: string): boolean {
  if (!ready.has(store)) { store.db.exec(SCHEMA); ready.add(store); }
  // A task its changed row replaced gave the file back (to the remade task, or with a note when nothing will post it).
  return Boolean(store.db.prepare("SELECT 1 FROM campaign_tasks WHERE json_extract(choices, '$.driveId') = ? AND state <> 'replaced' LIMIT 1").get(driveId));
}

export class CampaignStore {
  store: Store;

  constructor(store: Store) {
    this.store = store;
    store.db.exec(SCHEMA);
    const libraryColumns = store.db.prepare("PRAGMA table_info(library)").all() as { name: string }[];
    if (!libraryColumns.some((c) => c.name === "owner_campaign_id")) store.db.exec("ALTER TABLE library ADD COLUMN owner_campaign_id INTEGER");
    const campaignColumns = store.db.prepare("PRAGMA table_info(campaigns)").all() as { name: string }[];
    if (!campaignColumns.some((c) => c.name === "rows")) {
      // The table replaced the plain-English text: every campaign starts with an empty table (the user's choice),
      // so nothing runs from text it no longer shows. Default post times and the daily cap left the window too: the
      // cap stays as a hidden safety net at its highest.
      store.db.exec("BEGIN");
      try {
        store.db.exec("ALTER TABLE campaigns ADD COLUMN rows TEXT");
        store.db.prepare(`UPDATE campaigns SET rows = '[]', compiled = ?, compiled_sha = text_sha, confirmed_at = ?, default_post_times = '[]', daily_post_cap = ?`)
          .run(JSON.stringify(compileRows([])), Date.now(), HIDDEN_CAP);
        store.db.exec("COMMIT");
      } catch (err) {
        store.db.exec("ROLLBACK");
        throw err;
      }
    }
    if (!campaignColumns.some((c) => c.name === "autorun_instructions")) store.db.exec("ALTER TABLE campaigns ADD COLUMN autorun_instructions TEXT NOT NULL DEFAULT ''");
    // From before plugins: use_phoneposter only fills plugin_id, once; phone_platforms and phone_sound hold the plugin's.
    if (!campaignColumns.some((c) => c.name === "use_phoneposter")) store.db.exec("ALTER TABLE campaigns ADD COLUMN use_phoneposter INTEGER NOT NULL DEFAULT 0");
    if (!campaignColumns.some((c) => c.name === "phone_platforms")) store.db.exec(`ALTER TABLE campaigns ADD COLUMN phone_platforms TEXT NOT NULL DEFAULT '["tiktok"]'`);
    if (!campaignColumns.some((c) => c.name === "phone_sound")) store.db.exec("ALTER TABLE campaigns ADD COLUMN phone_sound TEXT NOT NULL DEFAULT ''");
    if (!campaignColumns.some((c) => c.name === "plugin_id")) {
      store.db.exec("ALTER TABLE campaigns ADD COLUMN plugin_id TEXT NOT NULL DEFAULT ''");
      store.db.exec(USE_PHONEPOSTER_TO_PLUGIN);
    }
    if (!campaignColumns.some((c) => c.name === "override_description")) store.db.exec("ALTER TABLE campaigns ADD COLUMN override_description INTEGER NOT NULL DEFAULT 0");
    if (!campaignColumns.some((c) => c.name === "deleted_at")) store.db.exec("ALTER TABLE campaigns ADD COLUMN deleted_at INTEGER");
    this.migrateLooks();
    this.migrateRowIds();
  }

  /** Told after a table is saved or restored, with the rows before and after (the worker sets it). */
  onRowsChanged?: (campaignId: number, before: Row[], after: Row[]) => void;

  /**
   * Row ids used to count from 1 in each campaign. Once, every campaign's rows are renumbered from the one global
   * counter, and what names a row follows: its tasks (instruction index and the row in their choices) and the rows,
   * schedules and row numbers in the change log. Written with SQL directly, so no hook fires.
   */
  private migrateRowIds() {
    if (this.store.pref<boolean>(ROW_IDS_MIGRATED_PREF) === true) return;
    this.db.exec("BEGIN");
    try {
      let next = 1; // whatever the counter held so far came from saving old rows (migrateLooks); numbering starts over
      const maps = new Map<number, Map<number, number>>();
      const mapOf = (campaignId: number) => {
        let m = maps.get(campaignId);
        if (!m) maps.set(campaignId, (m = new Map()));
        return m;
      };
      // A row id seen only in a task or the log (its row was deleted before) still gets a fresh id of its own.
      const newId = (campaignId: number, old: number) => {
        const m = mapOf(campaignId);
        if (!m.has(old)) m.set(old, next++);
        return m.get(old)!;
      };
      const campaigns = this.db.prepare("SELECT id, rows FROM campaigns ORDER BY id").all() as { id: number; rows: string | null }[];
      for (const c of campaigns) {
        const old = (c.rows ? JSON.parse(c.rows) : []) as Record<string, unknown>[];
        const rows = old.map((r) => ({ ...r, id: newId(c.id, r.id as number) }));
        this.db.prepare("UPDATE campaigns SET rows = ?, compiled = ? WHERE id = ?")
          .run(JSON.stringify(rows), JSON.stringify(compileRows(rows.map(migrateRow) as unknown as Row[])), c.id);
      }
      // Two passes, so a task's new number never meets another task's old one under the UNIQUE constraint.
      const tasks = this.db.prepare("SELECT id, campaign_id, instruction_index, choices FROM campaign_tasks WHERE instruction_index >= ?")
        .all(ROW_INSTRUCTION_BASE) as { id: number; campaign_id: number; instruction_index: number; choices: string }[];
      this.db.prepare("UPDATE campaign_tasks SET instruction_index = instruction_index + 10000000 WHERE instruction_index >= ?").run(ROW_INSTRUCTION_BASE);
      for (const t of tasks) {
        const id = newId(t.campaign_id, t.instruction_index - ROW_INSTRUCTION_BASE);
        const choices = JSON.parse(t.choices);
        if (choices?.instruction && typeof choices.instruction.row === "number") choices.instruction.row = id;
        this.db.prepare("UPDATE campaign_tasks SET instruction_index = ?, choices = ? WHERE id = ?")
          .run(ROW_INSTRUCTION_BASE + id, JSON.stringify(choices), t.id);
      }
      const changes = this.db.prepare("SELECT id, campaign_id, before, after FROM campaign_changes").all() as { id: number; campaign_id: number; before: string; after: string }[];
      for (const ch of changes) {
        const renumber = (json: string) => {
          const v = JSON.parse(json);
          if (!v || !Array.isArray(v.rows)) return json;
          v.rows = v.rows.map((r: Record<string, unknown>) => (r && typeof r.id === "number" ? { ...r, id: newId(ch.campaign_id, r.id) } : r));
          v.compiled = compileRows(v.rows.map((r: Record<string, unknown>) => migrateRow(r)) as unknown as Row[]);
          return JSON.stringify(v);
        };
        this.db.prepare("UPDATE campaign_changes SET before = ?, after = ? WHERE id = ?").run(renumber(ch.before), renumber(ch.after), ch.id);
      }
      this.store.setPref(ROW_ID_PREF, next);
      this.store.setPref(ROW_IDS_MIGRATED_PREF, true);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /**
   * Agent rows saved with a `look` hold it as their editing style now. Each campaign that still has one is saved in
   * the new shape once, and the change is logged; a FreePoster edit such a row had is dropped (Lemo films aren't
   * edited by FreePoster), and the log says so.
   */
  private migrateLooks() {
    const saved = this.db.prepare(`SELECT id, rows FROM campaigns WHERE deleted_at IS NULL AND rows LIKE '%"look":"%'`).all() as { id: number; rows: string }[];
    for (const { id, rows } of saved) {
      const old = JSON.parse(rows) as Record<string, unknown>[];
      if (!old.some((r) => r.look !== undefined && r.look !== null)) continue;
      const notes = old.flatMap((r, i) =>
        r.origin === "agent" && typeof r.look === "string" && typeof r.style === "string" && !isLemo(r.style)
          ? [`Row ${i + 1}: Lemo films are no longer edited by FreePoster; its ${r.style} edit was removed.`] : []);
      const before = this.campaign(id)!;
      this.db.exec("BEGIN");
      try {
        this.setRows(id, old.map(migrateRow) as unknown as Row[]);
        this.logChange({
          campaignId: id, agent: "FreePoster", before: { ...before, rows: old }, after: this.campaign(id)!,
          reason: ["Agent rows now hold their Lemo style as their editing style.", ...notes].join(" "),
        });
        this.db.exec("COMMIT");
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }
    }
  }

  get db() {
    return this.store.db;
  }

  // ---- library ----

  addEntry(e: { kind: LibraryKind; name: string; text: string; keywords?: string[]; url?: string; ownerCampaignId?: number | null }): number {
    const { lastInsertRowid } = this.db
      .prepare("INSERT INTO library (kind, name, text, keywords, url, owner_campaign_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(e.kind, e.name, e.text, JSON.stringify(e.keywords ?? []), e.url ?? null, e.ownerCampaignId ?? null, Date.now());
    return Number(lastInsertRowid);
  }

  entries(kind?: LibraryKind): LibraryEntry[] {
    const rows = kind
      ? this.db.prepare("SELECT * FROM library WHERE kind = ? ORDER BY id").all(kind)
      : this.db.prepare("SELECT * FROM library ORDER BY id").all();
    return rows.map(toEntry);
  }

  entry(id: number): LibraryEntry | undefined {
    const r = this.db.prepare("SELECT * FROM library WHERE id = ?").get(id);
    return r ? toEntry(r) : undefined;
  }

  updateEntry(id: number, patch: Partial<Pick<LibraryEntry, "name" | "text" | "keywords" | "url">>) {
    this.patch("library", ENTRY_COLUMNS, id, patch, false);
  }

  deleteEntry(id: number) {
    this.db.prepare("DELETE FROM library WHERE id = ?").run(id);
  }

  // ---- video types ----

  addType(t: { name: string; color: string }): number {
    const { lastInsertRowid } = this.db.prepare("INSERT INTO video_types (name, color, created_at) VALUES (?, ?, ?)").run(t.name, t.color, Date.now());
    return Number(lastInsertRowid);
  }

  types(): VideoType[] {
    return this.db.prepare("SELECT * FROM video_types ORDER BY id").all().map(toType);
  }

  setTypeAutoPost(id: number, on: boolean) {
    this.db.prepare("UPDATE video_types SET auto_post = ? WHERE id = ?").run(on ? 1 : 0, id);
  }

  // ---- campaigns ----

  create(c: { name: string; text: string; accountSetId: number | null; defaultPostTimes: string[]; dailyPostCap?: number }): number {
    const now = Date.now();
    const { lastInsertRowid } = this.db
      .prepare(`INSERT INTO campaigns (name, text, text_sha, account_set_id, default_post_times, daily_post_cap, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(c.name, c.text, sha(c.text), c.accountSetId, JSON.stringify(c.defaultPostTimes), c.dailyPostCap ?? 3, now, now);
    return Number(lastInsertRowid);
  }

  campaign(id: number): Campaign | undefined {
    const r = this.db.prepare("SELECT * FROM campaigns WHERE id = ?").get(id);
    return r && isLive(r) ? toCampaign(r) : undefined;
  }

  campaigns(): Campaign[] {
    return liveCampaigns(this.store);
  }

  /** New text: the old compiled schedule stays stored, but stops being runnable until it is confirmed again. */
  setText(id: number, text: string) {
    this.db.prepare("UPDATE campaigns SET text = ?, text_sha = ?, updated_at = ? WHERE id = ?").run(text, sha(text), Date.now(), id);
  }

  /** The user confirmed this compiled schedule for the campaign's current text. */
  confirm(id: number, compiled: CompiledCampaign) {
    const now = Date.now();
    this.db
      .prepare("UPDATE campaigns SET compiled = ?, compiled_sha = text_sha, confirmed_at = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(compiled), now, now, id);
  }

  /**
   * The table saved: its schedule is what runs, confirmed at once (the table is the user's own authority). A row's new
   * time also moves the videos it already started that haven't gone out (retimeRows), and a new Type relabels them
   * (retypeRows).
   */
  setRows(id: number, given: Row[]): Row[] {
    const now = Date.now();
    const before = this.campaign(id)?.rows ?? [];
    // A row with no id yet (<= 0) gets the next one from the global counter; the caller's rows are left alone.
    const rows = given.map((r) => (r.id <= 0 ? { ...r, id: this.nextRowId() } : { ...r }));
    const highest = Math.max(0, ...rows.map((r) => r.id));
    if (highest >= (this.store.pref<number>(ROW_ID_PREF) ?? 1)) this.store.setPref(ROW_ID_PREF, highest + 1);
    this.db
      .prepare("UPDATE campaigns SET rows = ?, compiled = ?, compiled_sha = text_sha, confirmed_at = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(rows), JSON.stringify(compileRows(rows)), now, now, id);
    retimeRows(this.store, id, before, rows, now);
    retypeRows(this.store, id, before, rows, now);
    this.onRowsChanged?.(id, before, rows);
    return rows;
  }

  /** The next row id, from the one counter every campaign shares (only setRows asks). */
  nextRowId(): number {
    const next = this.store.pref<number>(ROW_ID_PREF) ?? 1;
    this.store.setPref(ROW_ID_PREF, next + 1);
    return next;
  }

  setEnabled(id: number, on: boolean) {
    this.db.prepare("UPDATE campaigns SET enabled = ?, updated_at = ? WHERE id = ?").run(on ? 1 : 0, Date.now(), id);
  }

  /**
   * Deletes a campaign: no read finds it again. Its row stays, so its id is never given to a new campaign (which would
   * take over its tasks, labels and changes), and an upload under way still finds its plugin (pluginFor). The
   * worker's deleteCampaign ends its videos and posts first.
   */
  deleteCampaign(id: number) {
    const now = Date.now();
    this.db.prepare("UPDATE campaigns SET deleted_at = ?, enabled = 0, autorun = 0, updated_at = ? WHERE id = ? AND deleted_at IS NULL").run(now, now, id);
  }

  setAutorun(id: number, on: boolean) {
    this.db.prepare("UPDATE campaigns SET autorun = ?, updated_at = ? WHERE id = ?").run(on ? 1 : 0, Date.now(), id);
  }

  setAutorunInstructions(id: number, text: string) {
    this.db.prepare("UPDATE campaigns SET autorun_instructions = ?, updated_at = ? WHERE id = ?").run(text, Date.now(), id);
  }

  setPluginSound(id: number, sound: string) {
    this.db.prepare("UPDATE campaigns SET phone_sound = ?, updated_at = ? WHERE id = ?").run(sound, Date.now(), id);
  }

  setPlugin(id: number, pluginId: string) {
    this.db.prepare("UPDATE campaigns SET plugin_id = ?, updated_at = ? WHERE id = ?").run(pluginId, Date.now(), id);
  }

  setOverrideDescription(id: number, on: boolean) {
    this.db.prepare("UPDATE campaigns SET override_description = ?, updated_at = ? WHERE id = ?").run(on ? 1 : 0, Date.now(), id);
  }

  setPluginPlatforms(id: number, platforms: Platform[]) {
    this.db.prepare("UPDATE campaigns SET phone_platforms = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(platforms), Date.now(), id);
  }

  /**
   * The plugin that makes this post on this platform, or null for the platform's API: its campaign's, when the
   * campaign ticks the platform for it. The campaign is the one whose task placed the post (the newest task holding
   * it: a kept video's own task gets the post id too, after the post line that placed it).
   */
  pluginFor(postId: number, platform: Platform): string | null {
    const r = this.db.prepare(
      `SELECT c.plugin_id AS plugin, c.phone_platforms AS platforms FROM campaign_tasks t JOIN campaigns c ON c.id = t.campaign_id WHERE t.post_id = ? ORDER BY t.id DESC LIMIT 1`,
    ).get(postId) as { plugin: string; platforms: string } | undefined;
    return r?.plugin && (JSON.parse(r.platforms) as Platform[]).includes(platform) ? r.plugin : null;
  }

  /** The campaign that placed this post (the newest task holding it, as in pluginFor), or null. */
  campaignOfPost(postId: number): { id: number; name: string } | null {
    const r = this.db.prepare(
      `SELECT c.id, c.name FROM campaign_tasks t JOIN campaigns c ON c.id = t.campaign_id WHERE t.post_id = ? ORDER BY t.id DESC LIMIT 1`,
    ).get(postId) as { id: number; name: string } | undefined;
    return r ? { id: r.id, name: r.name } : null;
  }

  setAccountSet(id: number, accountSetId: number | null) {
    this.db.prepare("UPDATE campaigns SET account_set_id = ?, updated_at = ? WHERE id = ?").run(accountSetId, Date.now(), id);
  }

  setDefaultPostTimes(id: number, times: string[]) {
    this.db.prepare("UPDATE campaigns SET default_post_times = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(times), Date.now(), id);
  }

  setDailyPostCap(id: number, cap: number) {
    this.db.prepare("UPDATE campaigns SET daily_post_cap = ?, updated_at = ? WHERE id = ?").run(cap, Date.now(), id);
  }

  /** Undoing an Autorun change: the table, text, compiled schedule (and what it was confirmed for) and cap as they were. */
  restore(id: number, c: Pick<Campaign, "text" | "textSha" | "compiled" | "compiledSha" | "confirmedAt" | "dailyPostCap"> & { rows?: Row[] }) {
    const before = this.campaign(id)?.rows ?? [];
    this.db
      .prepare(`UPDATE campaigns SET rows = ?, text = ?, text_sha = ?, compiled = ?, compiled_sha = ?, confirmed_at = ?, daily_post_cap = ?, updated_at = ?
                WHERE id = ?`)
      .run(JSON.stringify(c.rows ?? []), c.text, c.textSha, c.compiled ? JSON.stringify(c.compiled) : null, c.compiledSha, c.confirmedAt, c.dailyPostCap, Date.now(), id);
    retimeRows(this.store, id, before, c.rows ?? []);
    retypeRows(this.store, id, before, c.rows ?? []);
    this.onRowsChanged?.(id, before, c.rows ?? []);
  }

  isRunnable(c: Campaign): boolean {
    return runnable(c);
  }

  // ---- tasks ----

  /** Materialize one instruction copy for a date; null when it already exists (a day is never materialized twice). */
  addTask(t: NewTask): number | null {
    const now = Date.now();
    const { changes, lastInsertRowid } = this.db
      .prepare(`INSERT OR IGNORE INTO campaign_tasks (campaign_id, date, day_index, instruction_index, copy, kind, choices, state,
                  production_id, edit_id, review_id, post_id, error, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(t.campaignId, t.date, t.dayIndex, t.instructionIndex, t.copy ?? 1, t.kind, JSON.stringify(t.choices ?? {}), t.state ?? "queued",
        t.productionId ?? null, t.editId ?? null, t.reviewId ?? null, t.postId ?? null, t.error ?? null, now, now);
    return changes > 0 ? Number(lastInsertRowid) : null;
  }

  /**
   * Gives back the slot of a task missed without a video (no post), so its row can be made again that day. The task
   * stays, missed, as that day's history, moved to a copy number no slot uses (minus its id); anything else is kept
   * as it is. It isn't deleted, so its id (which events are keyed by) is never handed to the new task. Returns
   * whether the slot was given back.
   */
  retireMissed(id: number): boolean {
    return this.db.prepare("UPDATE campaign_tasks SET copy = -id, updated_at = ? WHERE id = ? AND state = 'missed' AND post_id IS NULL AND copy >= 0")
      .run(Date.now(), id).changes > 0;
  }

  /**
   * A failed task (nothing posted) whose row was changed: it gives back its slot as retireMissed does, keeping its
   * state and error as that day's history, so the row as it is now can be made there. Returns whether it was freed.
   */
  freeFailed(id: number): boolean {
    return this.db.prepare("UPDATE campaign_tasks SET copy = -id, updated_at = ? WHERE id = ? AND state = 'failed' AND post_id IS NULL AND copy >= 0")
      .run(Date.now(), id).changes > 0;
  }

  /**
   * A task whose row was changed (or removed) before its video went out: it's finished as replaced and gives back its
   * slot as retireMissed does (copy = minus its id), so the row as it is now can be made there. It stays, with its
   * id, as that day's history. Returns whether it was retired (a task already out of its slot isn't).
   */
  retireTask(id: number): boolean {
    return this.db.prepare("UPDATE campaign_tasks SET state = 'replaced', copy = -id, updated_at = ? WHERE id = ? AND copy >= 0")
      .run(Date.now(), id).changes > 0;
  }

  task(id: number): CampaignTask | undefined {
    const r = this.db.prepare("SELECT * FROM campaign_tasks WHERE id = ?").get(id);
    return r ? toTask(r) : undefined;
  }

  tasksOn(campaignId: number, date: string): CampaignTask[] {
    return this.db
      .prepare("SELECT * FROM campaign_tasks WHERE campaign_id = ? AND date = ? ORDER BY instruction_index, copy")
      .all(campaignId, date).map(toTask);
  }

  /** The subjects a campaign's Photo Style posts drew, newest first, at most `limit` (what the next one must differ from). */
  recentSubjects(campaignId: number, limit: number): string[] {
    return (this.db
      .prepare("SELECT json_extract(choices, '$.subject') AS s FROM campaign_tasks WHERE campaign_id = ? AND json_extract(choices, '$.subject') IS NOT NULL ORDER BY id DESC LIMIT ?")
      .all(campaignId, limit) as { s: string }[]).map((r) => r.s);
  }

  /**
   * The voices a campaign's Pure Gameplay tasks were given, newest first, at most `limit`, with each task's row text
   * (a raw cut's voice is never heard). Replaced and failed tasks are left out.
   */
  recentGameplayVoices(campaignId: number, limit: number): { taskId: number; voice: string; instructions: string | null }[] {
    return this.db
      .prepare(`SELECT id AS taskId, coalesce(json_extract(choices, '$.voice'), json_extract(choices, '$.gameplay.voice')) AS voice,
        json_extract(choices, '$.instruction.instructions') AS instructions FROM campaign_tasks
        WHERE campaign_id = ? AND state NOT IN ('replaced', 'failed') AND voice IS NOT NULL ORDER BY id DESC LIMIT ?`)
      .all(campaignId, limit) as { taskId: number; voice: string; instructions: string | null }[];
  }

  tasksIn(states: TaskState[]): CampaignTask[] {
    if (!states.length) return [];
    return this.db
      .prepare(`SELECT * FROM campaign_tasks WHERE state IN (${states.map(() => "?").join(",")}) ORDER BY id`)
      .all(...states).map(toTask);
  }

  /** A replaced task is never changed again: a step still running when its row changed can't bring it back. */
  updateTask(id: number, patch: Partial<Pick<CampaignTask, "state" | "choices" | "productionId" | "editId" | "reviewId" | "postId" | "error" | "copy">>) {
    this.patch("campaign_tasks", TASK_COLUMNS, id, patch, true, "state <> 'replaced'");
  }

  // ---- rules ----

  /** True the first time a rule fires for a matched key, false after that. */
  ruleFired(campaignId: number, ruleIndex: number, key: string): boolean {
    const { changes } = this.db
      .prepare("INSERT OR IGNORE INTO rule_firings (campaign_id, rule_index, matched_key, fired_at) VALUES (?, ?, ?, ?)")
      .run(campaignId, ruleIndex, key, Date.now());
    return changes > 0;
  }

  /**
   * The hooks, angles and CTAs a "stop using" rule took out of this campaign's random and best picks (pref
   * `campaign.<id>.excluded`). Named lines still use them; the week table warns next to those.
   */
  excluded(campaignId: number): Record<LibraryKind, number[]> {
    const raw = this.store.pref<Partial<Record<LibraryKind, number[]>>>(`campaign.${campaignId}.excluded`) ?? {};
    return { hook: [...(raw.hook ?? [])], angle: [...(raw.angle ?? [])], cta: [...(raw.cta ?? [])] };
  }

  /** A rule stopped using this value: random and best skip it from now on. */
  exclude(campaignId: number, kind: LibraryKind, id: number) {
    const x = this.excluded(campaignId);
    if (x[kind].includes(id)) return;
    x[kind].push(id);
    this.store.setPref(`campaign.${campaignId}.excluded`, x);
  }

  // ---- Autorun audit log ----

  logChange(c: { campaignId: number; agent: string; before: unknown; after: unknown; reason: string }): number {
    const { lastInsertRowid } = this.db
      .prepare("INSERT INTO campaign_changes (campaign_id, agent, at, before, after, reason) VALUES (?, ?, ?, ?, ?, ?)")
      .run(c.campaignId, c.agent, Date.now(), JSON.stringify(c.before), JSON.stringify(c.after), c.reason);
    return Number(lastInsertRowid);
  }

  changes(campaignId: number): CampaignChange[] {
    return this.db.prepare("SELECT * FROM campaign_changes WHERE campaign_id = ? ORDER BY id").all(campaignId).map(toChange);
  }

  change(id: number): CampaignChange | undefined {
    const r = this.db.prepare("SELECT * FROM campaign_changes WHERE id = ?").get(id);
    return r ? toChange(r) : undefined;
  }

  markUndone(id: number) {
    this.db.prepare("UPDATE campaign_changes SET undone_at = ? WHERE id = ?").run(Date.now(), id);
  }

  // ---- global kill switch ----

  killed(): boolean {
    return this.store.pref<boolean>("campaigns.killed") === true;
  }

  setKilled(on: boolean) {
    this.store.setPref("campaigns.killed", on);
  }

  private patch(table: string, columns: Record<string, string>, id: number, patch: Record<string, unknown>, touch: boolean, also?: string) {
    const sets: string[] = [];
    const args: (string | number | null)[] = [];
    for (const [k, v] of Object.entries(patch)) {
      const col = columns[k];
      if (!col || v === undefined) continue;
      sets.push(`${col} = ?`);
      args.push(typeof v === "object" && v !== null ? JSON.stringify(v) : (v as string | number | null));
    }
    if (touch) {
      sets.push("updated_at = ?");
      args.push(Date.now());
    }
    if (!sets.length) return;
    this.db.prepare(`UPDATE ${table} SET ${sets.join(", ")} WHERE id = ?${also ? ` AND ${also}` : ""}`).run(...args, id);
  }
}
