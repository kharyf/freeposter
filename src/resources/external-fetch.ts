// Reads an external resource's link when an edit uses it, and keeps a copy fixed by its sha256 in
// data/external/, so later changes at the link never alter a video already made or queued. A Google Drive file or
// folder is read through the Drive API with the user's Drive sign-in; any other link is one plain GET that must
// return the media itself. An unchanged file (same Drive md5, or a 304 to a conditional GET) isn't downloaded again.
import { createWriteStream, existsSync, mkdirSync, renameSync, unlinkSync } from "node:fs";
import { extname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { randomBytes } from "node:crypto";
import { dataDir } from "../config.ts";
import type { Store } from "../db.ts";
import { downloadFile, fileMeta, listFolderMedia, type DriveFile } from "../drive/client.ts";
import { DriveWatcher } from "../drive/watcher.ts";
import { AuthError, httpFailure } from "../http.ts";
import { hashFile } from "../review/media.ts";
import { driveFileIdFrom, driveFolderIdFrom, type ExternalResource } from "./external.ts";
import { LIMIT_LABEL, MAX_RESOURCE_BYTES, sniffKind } from "./store.ts";

export type MediaKind = "image" | "video" | "audio";
export interface ExternalFile { externalId: number; slug: string; name: string; kind: MediaKind; path: string; sha256: string }
export interface FetchDeps { token?: () => Promise<string | null> }

const SCHEMA = `CREATE TABLE IF NOT EXISTS external_copies (
  key TEXT PRIMARY KEY, sha256 TEXT NOT NULL, path TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, fetched_at INTEGER NOT NULL
)`;
const LABEL: Record<string, string> = { image: "Image", video: "Video", audio: "Audio", folder: "Folder" };
const MAX_ANY = Math.max(MAX_RESOURCE_BYTES.image, MAX_RESOURCE_BYTES.video, MAX_RESOURCE_BYTES.audio);

export const externalDir = () => join(dataDir, "external");

class Refused extends Error {}

/** The copies of a row's link: one file, or a folder's files in name order. A string is why the edit can't use it. */
export async function fetchExternal(store: Store, row: ExternalResource, deps: FetchDeps = {}): Promise<ExternalFile[] | string> {
  store.db.exec(SCHEMA);
  const token = deps.token ?? (() => new DriveWatcher(store, () => {}).token());
  const at = `@${row.slug}`;
  try {
    const folderId = row.type === "folder" ? driveFolderIdFrom(row.link) : null;
    const fileId = row.type === "folder" ? null : driveFileIdFrom(row.link);
    if (folderId || fileId) {
      const t = await token();
      if (!t) return `${at} is a Google Drive link: connect Google Drive in Setup`;
      const files = folderId ? await listFolderMedia(t, folderId) : [await fileMeta(t, fileId!)];
      const out: ExternalFile[] = [];
      for (const f of files) out.push(await fromDrive(store, row, t, f));
      return out;
    }
    if (row.type === "folder") return `${at}: a Folder must be a Google Drive folder link`;
    return [await fromUrl(store, row)];
  } catch (err) {
    if (err instanceof Refused) return err.message;
    if (err instanceof AuthError) return `${at}: Google Drive refused the sign-in; reconnect Google Drive in Setup`;
    const status = httpFailure(err)?.status;
    if (status) return `${at}: the link answered ${status}`;
    return `${at}: ${(err as Error).message}`;
  }
}

function cached(store: Store, key: string): { sha256: string; path: string; kind: MediaKind; name: string } | undefined {
  const c = store.db.prepare("SELECT sha256, path, kind, name FROM external_copies WHERE key = ?").get(key) as any;
  return c && existsSync(c.path) ? c : undefined;
}

function file(row: ExternalResource, c: { sha256: string; path: string; kind: MediaKind; name: string }): ExternalFile {
  return { externalId: row.id, slug: row.slug, name: c.name, kind: c.kind, path: c.path, sha256: c.sha256 };
}

function tooBig(row: ExternalResource, size: number, kind?: MediaKind): void {
  const k = kind ?? (row.type === "folder" ? undefined : row.type);
  const max = k ? MAX_RESOURCE_BYTES[k] : MAX_ANY;
  if (size > max) throw new Refused(`@${row.slug}: the file is larger than ${k ? LIMIT_LABEL[k] : LIMIT_LABEL.video}`);
}

async function fromDrive(store: Store, row: ExternalResource, token: string, f: DriveFile): Promise<ExternalFile> {
  const key = f.md5Checksum ? `drive:${f.id}:${f.md5Checksum}` : null;
  const hit = key ? cached(store, key) : undefined;
  if (hit) return file(row, hit);
  tooBig(row, f.size, f.mimeType.split("/")[0] as MediaKind);
  const body = await downloadFile(token, f.id);
  return keep(store, row, key, f.name, body);
}

async function fromUrl(store: Store, row: ExternalResource): Promise<ExternalFile> {
  const prior = store.db.prepare("SELECT key FROM external_copies WHERE key LIKE ? ORDER BY fetched_at DESC LIMIT 1").get(`url:${row.link}\n%`) as { key: string } | undefined;
  const priorCopy = prior ? cached(store, prior.key) : undefined;
  const version = priorCopy ? prior!.key.slice(`url:${row.link}\n`.length) : null;
  const headers: Record<string, string> = {};
  if (version?.startsWith("etag:")) headers["if-none-match"] = version.slice(5);
  else if (version?.startsWith("modified:")) headers["if-modified-since"] = version.slice(9);
  let res: Response;
  try {
    res = await fetch(row.link, { headers, redirect: "follow" });
  } catch (err) {
    throw new Refused(`@${row.slug}: couldn't reach the link (${(err as Error).message})`);
  }
  if (res.status === 304 && priorCopy) return file(row, priorCopy);
  if (!res.ok) throw new Refused(`@${row.slug}: the link answered ${res.status}`);
  const length = Number(res.headers.get("content-length"));
  if (Number.isFinite(length) && length > 0) {
    try { tooBig(row, length); } catch (err) { await res.body?.cancel().catch(() => {}); throw err; }
  }
  const etag = res.headers.get("etag");
  const modified = res.headers.get("last-modified");
  const key = etag ? `url:${row.link}\netag:${etag}` : modified ? `url:${row.link}\nmodified:${modified}` : null;
  const name = decodeURIComponent(new URL(row.link).pathname.split("/").pop() || row.slug);
  if (!res.body) throw new Refused(`@${row.slug}: the link sent an empty file`);
  return keep(store, row, key, name, Readable.fromWeb(res.body as any));
}

/** Writes the download to a temp file, checks what it is against the row's type, and keeps it by its sha256. */
async function keep(store: Store, row: ExternalResource, key: string | null, name: string, body: Readable): Promise<ExternalFile> {
  const tmpDir = join(externalDir(), "tmp");
  mkdirSync(tmpDir, { recursive: true });
  const temp = join(tmpDir, randomBytes(8).toString("hex"));
  try {
    await pipeline(body, createWriteStream(temp));
    const meta = await sniffKind(temp, name);
    if (typeof meta === "string") throw new Refused(`@${row.slug}: ${meta}`);
    if (meta.kind === "text") throw new Refused(`@${row.slug}: its link is text, not image, video or audio`);
    if (row.type !== "folder" && meta.kind !== row.type) throw new Refused(`@${row.slug} is ${LABEL[row.type]} but its link is ${meta.kind}`);
    const sha = await hashFile(temp);
    const ext = extname(name).toLowerCase() || { image: ".img", video: ".mp4", audio: ".audio" }[meta.kind];
    const path = join(externalDir(), `${sha}${ext}`);
    if (existsSync(path)) unlinkSync(temp);
    else renameSync(temp, path);
    const c = { sha256: sha, path, kind: meta.kind as MediaKind, name };
    if (key) {
      store.db.prepare("INSERT INTO external_copies (key, sha256, path, kind, name, fetched_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET sha256 = excluded.sha256, path = excluded.path, kind = excluded.kind, name = excluded.name, fetched_at = excluded.fetched_at")
        .run(key, sha, path, c.kind, name, Date.now());
    }
    return file(row, c);
  } finally {
    if (existsSync(temp)) try { unlinkSync(temp); } catch {}
  }
}
