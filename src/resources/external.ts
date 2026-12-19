// External resources: links the user lists in Setup (External Resources), tagged @slug exactly as resources are
// tagged @tag. They are global, not per account set, and a name is never both a slug and a resource's tag. The links
// are read only when an edit uses them (external-fetch.ts). A Google Drive folder row can also be watched for videos.
import { accountSets } from "../accounts.ts";
import type { Store } from "../db.ts";
import { folderIdFrom } from "../drive/client.ts";

export type ExternalType = "image" | "video" | "audio" | "folder";
export const EXTERNAL_TYPES: readonly ExternalType[] = ["image", "video", "audio", "folder"];
export const DEFAULT_DRIVE_SLUG = "defaultgoogledrive";

export interface ExternalResource {
  id: number; type: ExternalType; slug: string; link: string; watch: boolean; createdAt: number; deletedAt: number | null;
}

const SLUG = /^[a-z0-9]{1,28}$/;
const SEEDED_PREF = "external.seeded";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS external_resources (
  id INTEGER PRIMARY KEY, type TEXT NOT NULL, slug TEXT NOT NULL, link TEXT NOT NULL,
  watch INTEGER NOT NULL DEFAULT 0, baseline_done INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, deleted_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS external_resources_live_slug ON external_resources (slug) WHERE deleted_at IS NULL;
`;

/** Creates the table if needed (the resource store calls it too, for the clash rule). */
export function ensureExternalSchema(store: Store): void {
  store.db.exec(SCHEMA);
}

export function slugProblem(slug: string): string | null {
  return SLUG.test(slug) ? null : "a slug is 1 to 28 lowercase letters or digits, with no spaces or other characters";
}

/** "https://drive.google.com/file/d/<id>/view", "…/open?id=<id>" or "…/uc?id=<id>" → the id. */
export function driveFileIdFrom(link: string): string | null {
  let u: URL;
  try { u = new URL(link.trim()); } catch { return null; }
  if (u.hostname !== "drive.google.com" && u.hostname !== "docs.google.com") return null;
  const id = /\/file\/d\/([\w-]{10,})/.exec(u.pathname)?.[1] ?? u.searchParams.get("id");
  return id && /^[\w-]{10,}$/.test(id) ? id : null;
}

/** A Google Drive folder link's id, or null for anything else. */
export function driveFolderIdFrom(link: string): string | null {
  let u: URL;
  try { u = new URL(link.trim()); } catch { return null; }
  if (u.hostname !== "drive.google.com") return null;
  return /\/folders\//.test(u.pathname) ? folderIdFrom(link) : null;
}

export function linkProblem(type: ExternalType, link: string): string | null {
  const l = link.trim();
  let u: URL | null = null;
  try { u = new URL(l); } catch {}
  if (!u || u.protocol !== "https:" || !l.startsWith("https://")) return "a link starts with https://";
  if (type === "folder" && !driveFolderIdFrom(l)) return "a Folder must be a Google Drive folder link, like https://drive.google.com/drive/folders/…";
  return null;
}

/** Why `name` can't be used: it's another resource's tag in some account set, or another external slug. */
export function nameTaken(store: Store, name: string, except: { externalId?: number; resourceId?: number } = {}): string | null {
  ensureExternalSchema(store);
  const n = name.toLowerCase();
  const ext = store.db.prepare("SELECT id FROM external_resources WHERE slug = ? AND deleted_at IS NULL").get(n) as { id: number } | undefined;
  if (ext && ext.id !== except.externalId) return `@${n} is already an external resource`;
  const hasResources = store.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'resources'").get();
  if (!hasResources) return null;
  const res = store.db.prepare("SELECT id, set_id AS setId FROM resources WHERE tag = ? AND deleted_at IS NULL ORDER BY id").all(n) as { id: number; setId: number }[];
  const other = res.find((r) => r.id !== except.resourceId);
  if (other) {
    const set = accountSets(store).find((s) => s.id === other.setId)?.name ?? `set ${other.setId}`;
    return `@${n} is already a resource in ${set}`;
  }
  return null;
}

const COLS = "id, type, slug, link, watch, created_at AS createdAt, deleted_at AS deletedAt";
const row = (r: any): ExternalResource | undefined => (r ? { ...r, watch: Boolean(r.watch) } : undefined);

export class ExternalStore {
  private store: Store;

  constructor(store: Store) {
    this.store = store;
    ensureExternalSchema(store);
    this.seed();
  }

  /** Once: the Drive folder FreePoster watched before this table existed becomes its first row, still watched. */
  private seed() {
    if (this.store.pref(SEEDED_PREF)) return;
    const conn = this.store.driveConnection();
    if (conn?.folderId) {
      const id = Number(this.store.db.prepare("INSERT INTO external_resources (type, slug, link, watch, baseline_done, created_at) VALUES ('folder', ?, ?, 1, ?, ?)")
        .run(DEFAULT_DRIVE_SLUG, `https://drive.google.com/drive/folders/${conn.folderId}`, conn.baselineDone ? 1 : 0, Date.now()).lastInsertRowid);
      // Videos that came from it before the table existed are its.
      this.store.db.prepare("UPDATE drive_files SET external_id = ? WHERE external_id IS NULL").run(id);
    }
    this.store.setPref(SEEDED_PREF, true);
  }

  list(): ExternalResource[] {
    return (this.store.db.prepare(`SELECT ${COLS} FROM external_resources WHERE deleted_at IS NULL ORDER BY id`).all() as any[]).map((r) => row(r)!);
  }

  get(id: number): ExternalResource | undefined {
    return row(this.store.db.prepare(`SELECT ${COLS} FROM external_resources WHERE id = ?`).get(id));
  }

  bySlug(slug: string): ExternalResource | undefined {
    return row(this.store.db.prepare(`SELECT ${COLS} FROM external_resources WHERE slug = ? AND deleted_at IS NULL`).get(slug.toLowerCase()));
  }

  private problem(f: { type: ExternalType; slug: string; link: string }, except?: number): string | null {
    if (!EXTERNAL_TYPES.includes(f.type)) return "the type is Image, Video, Audio or Folder";
    return slugProblem(f.slug) ?? linkProblem(f.type, f.link) ?? nameTaken(this.store, f.slug, { externalId: except });
  }

  add(f: { type: ExternalType; slug: string; link: string }): ExternalResource | string {
    const p = this.problem(f);
    if (p) return p;
    const id = Number(this.store.db.prepare("INSERT INTO external_resources (type, slug, link, created_at) VALUES (?, ?, ?, ?)")
      .run(f.type, f.slug, f.link.trim(), Date.now()).lastInsertRowid);
    return this.get(id)!;
  }

  update(id: number, f: Partial<{ type: ExternalType; slug: string; link: string; watch: boolean }>): ExternalResource | string {
    const r = this.get(id);
    if (!r || r.deletedAt !== null) return "no such external resource";
    const next = { type: f.type ?? r.type, slug: f.slug ?? r.slug, link: (f.link ?? r.link).trim() };
    const p = this.problem(next, id);
    if (p) return p;
    if (f.watch && (next.type !== "folder" || !driveFolderIdFrom(next.link))) return "only a Google Drive folder can be watched";
    if (next.type !== "folder" && r.watch) f = { ...f, watch: false };
    this.store.db.prepare("UPDATE external_resources SET type = ?, slug = ?, link = ? WHERE id = ?").run(next.type, next.slug, next.link, id);
    if (f.watch !== undefined) this.store.db.prepare("UPDATE external_resources SET watch = ? WHERE id = ?").run(f.watch ? 1 : 0, id);
    // A watched folder that changed, or starts being watched, starts a new baseline: what's in it now is never posted.
    const now = this.get(id)!;
    if (now.watch && (next.link !== r.link || (f.watch && !r.watch))) {
      this.store.db.prepare("UPDATE external_resources SET baseline_done = 0 WHERE id = ?").run(id);
      if (next.link !== r.link) this.store.setDriveError(null);
    }
    return now;
  }

  /** Live Google Drive folder rows with Watch on, with their folder id and whether their baseline is done. */
  watched(): (ExternalResource & { folderId: string; baselineDone: boolean })[] {
    const rows = this.store.db.prepare(`SELECT ${COLS}, baseline_done AS baselineDone FROM external_resources WHERE deleted_at IS NULL AND watch = 1 AND type = 'folder' ORDER BY id`).all() as any[];
    return rows.flatMap((r) => {
      const folderId = driveFolderIdFrom(r.link);
      return folderId ? [{ ...row(r)!, folderId, baselineDone: Boolean(r.baselineDone) }] : [];
    });
  }

  markBaseline(id: number): void {
    this.store.db.prepare("UPDATE external_resources SET baseline_done = 1 WHERE id = ?").run(id);
  }

  /** Hides the row and frees its slug. Copies already taken stay, so queued edits still render. */
  remove(id: number): void {
    this.store.db.prepare("UPDATE external_resources SET deleted_at = ?, watch = 0 WHERE id = ? AND deleted_at IS NULL").run(Date.now(), id);
  }
}
