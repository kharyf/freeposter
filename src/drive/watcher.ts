// Watches every External Resources Drive folder row with Watch on while FreePoster runs: every ten seconds it asks Drive's change feed what's new
// (Drive's push notifications would need a public address). Every ten minutes, and while an upload is still
// finishing, it also lists the folder, to catch anything the feed missed. Each new video is handed over once,
// after its upload has finished.
import { unlinkSync } from "node:fs";
import type { Store } from "../db.ts";
import { AuthError, FatalError } from "../http.ts";
import { folderChanges, listFolder, refreshDrive, startPageToken, uploadedAt, type DriveFile } from "./client.ts";
import { ExternalStore } from "../resources/external.ts";

/** States where the intake is still working on the file: Sync leaves these until it's done. */
const BUSY = new Set<string>(["queued", "downloading", "transcribing", "processing"]);
const RECONNECT = "Google Drive sign-in expired or was revoked; reconnect Google Drive in Setup";
export const POLL_MS = 10_000;
const FULL_LIST_MS = 10 * 60_000;

export class DriveWatcher {
  store: Store;
  onFile: (f: DriveFile) => void;
  timer: NodeJS.Timeout | undefined;
  polling: Promise<void> | undefined;
  lastFullList = 0;

  constructor(store: Store, onFile: (f: DriveFile) => void) {
    this.store = store;
    this.onFile = onFile;
  }

  start(intervalMs = POLL_MS) {
    const tick = () => {
      void this.poll().catch((err) => console.error(`drive poll: ${(err as Error).message}`));
      this.timer = setTimeout(tick, intervalMs);
    };
    tick();
  }

  stop() {
    clearTimeout(this.timer);
  }

  /** A working access token, refreshed when it's about to expire. Records a reconnect error when Google refuses. */
  async token(force = false): Promise<string | null> {
    const conn = this.store.driveConnection();
    if (!conn || conn.error) return null;
    if (!force && conn.expiresAt !== null && conn.expiresAt - Date.now() > 60_000) return conn.accessToken;
    try {
      const fresh = await refreshDrive(conn);
      this.store.saveDriveTokens(fresh);
      return fresh.accessToken;
    } catch (err) {
      if (err instanceof FatalError) {
        this.store.setDriveError(RECONNECT);
        return null;
      }
      throw err; // network trouble: try again next poll
    }
  }

  poll(): Promise<void> {
    // One poll at a time, even if a slow one overlaps the next tick.
    this.polling ??= this.doPoll().finally(() => (this.polling = undefined));
    return this.polling;
  }

  /** Calls Drive with a working token, signing in again once if Google says it expired. Null when Drive is disconnected. */
  private async api<T>(call: (token: string) => Promise<T>): Promise<T | null> {
    const token = await this.token();
    if (!token) return null;
    try {
      return await call(token);
    } catch (err) {
      if (!(err instanceof AuthError)) throw err;
      const again = await this.token(true);
      return again ? call(again) : null;
    }
  }

  /** The whole folder. Null (with the error recorded) when it can't be opened. */
  private async listAll(folderId: string, slug: string): Promise<DriveFile[] | null> {
    try {
      const files = await this.api((t) => listFolder(t, folderId));
      if (files) this.lastFullList = Date.now();
      return files;
    } catch (err) {
      // Not found / no access: the user has to fix the link or the sharing; say so instead of retrying quietly.
      if (err instanceof FatalError && !(err instanceof AuthError)) {
        this.store.setDriveError(`FreePoster can't open the Drive folder @${slug}. Check its link in External Resources, and that it's shared with the Google account you connected.`);
        return null;
      }
      throw err;
    }
  }

  /**
   * Brings the app in line with the watched folders now: picks up new videos, then takes videos that were deleted
   * from them off the list (cancelling their posts if those haven't started going out). Videos still being
   * downloaded or edited are left for the next sync. Null when Drive isn't connected, nothing is watched, or a folder can't be opened.
   */
  async sync(): Promise<{ removed: string[]; cancelledPosts: number; busy: string[] } | null> {
    await this.poll();
    const conn = this.store.driveConnection();
    const watched = new ExternalStore(this.store).watched().filter((w) => w.baselineDone);
    if (!conn || conn.error || !watched.length) return null;
    const present = new Set<string>();
    for (const w of watched) {
      const files = await this.listAll(w.folderId, w.slug);
      if (!files) return null;
      for (const f of files) present.add(f.id);
    }
    const out = { removed: [] as string[], cancelledPosts: 0, busy: [] as string[] };
    const listed = new Set(watched.map((w) => w.id));
    for (const f of this.store.driveFiles(Number.MAX_SAFE_INTEGER)) {
      if (present.has(f.driveId)) continue;
      // A video from a folder no longer watched keeps its post (one with no folder recorded is checked as before).
      if (f.externalId != null && !listed.has(f.externalId)) continue;
      if (BUSY.has(f.state)) {
        out.busy.push(f.name);
        continue;
      }
      const { cancelled, orphanedSource } = this.store.removeDriveFile(f.driveId);
      if (cancelled) out.cancelledPosts++;
      if (orphanedSource) try { unlinkSync(orphanedSource); } catch {}
      out.removed.push(f.name);
    }
    return out;
  }

  private async doPoll() {
    const conn = this.store.driveConnection();
    if (!conn || conn.error) return;
    const ext = new ExternalStore(this.store);
    const watched = ext.watched();
    if (!watched.length) return;

    // The change feed is account-wide: one token for every folder. Mark it before any baseline listing, so a file
    // added in between is reported as new rather than missed.
    let fromToken = conn.changesToken;
    if (!fromToken) {
      const start = await this.api(startPageToken);
      if (!start) return;
      this.store.setDriveChangesToken(start);
    }

    // A folder just watched — or every folder, on a new Drive sign-in (no feed token yet): what's already in it is left alone.
    const fresh = conn.changesToken ? watched.filter((x) => !x.baselineDone) : watched;
    for (const w of fresh) {
      const files = await this.listAll(w.folderId, w.slug);
      if (!files) return;
      for (const f of files) {
        if (!this.store.driveFile(f.id)) {
          this.store.upsertDriveFile(f.id, { name: f.name, state: "ignored", size: f.size, md5: f.md5Checksum ?? null, externalId: w.id, note: "was already in the folder when it was connected" });
        }
      }
      ext.markBaseline(w.id);
      w.baselineDone = true;
    }
    if (fresh.length && !fromToken) return; // the feed starts from here; the next poll reads it

    const byFolder = new Map(watched.map((w) => [w.folderId, w.id]));
    const seen = new Map<string, DriveFile & { externalId: number }>();
    if (fromToken) {
      try {
        const changes = await this.api((t) => folderChanges(t, [...byFolder.keys()], fromToken!));
        if (!changes) return;
        for (const f of changes.files) {
          const { folderId, ...file } = f;
          if (!seen.has(f.id)) seen.set(f.id, { ...file, externalId: byFolder.get(folderId)! });
        }
        this.store.setDriveChangesToken(changes.next);
      } catch (err) {
        if (!(err instanceof FatalError) || err instanceof AuthError) throw err;
        fromToken = null; // Drive no longer accepts the token: start the feed again, and list the folders this time
        const start = await this.api(startPageToken);
        if (!start) return;
        this.store.setDriveChangesToken(start);
      }
    }
    const uploading = this.store.driveFilesIn(["pending"]).length > 0;
    if (!fromToken || uploading || Date.now() - this.lastFullList >= FULL_LIST_MS) {
      for (const w of watched) {
        const files = await this.listAll(w.folderId, w.slug);
        if (!files) return;
        for (const f of files) if (!seen.has(f.id)) seen.set(f.id, { ...f, externalId: w.id });
      }
    }

    for (const { externalId, ...f } of seen.values()) {
      const known = this.store.driveFile(f.id);
      if (known && known.state !== "pending") continue;
      const fields = { name: f.name, size: f.size, md5: f.md5Checksum ?? null, externalId, ...(known ? {} : { uploadedAt: uploadedAt(f) }) };
      // Drive only fills in the checksum once the upload is complete.
      if (!f.md5Checksum) {
        this.store.upsertDriveFile(f.id, { ...fields, state: "pending" });
        continue;
      }
      this.store.upsertDriveFile(f.id, { ...fields, state: "queued" });
      this.onFile(f);
    }
  }
}
