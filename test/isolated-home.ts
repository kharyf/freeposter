import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const ROOT_NAME = /^freeposter-tests-(\d+)-/;

const remove = (dir: string) => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"; // it's there, but another user's
  }
}

const temp = tmpdir();
// A test process that was killed couldn't delete its folder: the next one does.
for (const name of readdirSync(temp)) {
  const pid = ROOT_NAME.exec(name)?.[1];
  if (pid === undefined || running(Number(pid))) continue;
  try {
    remove(join(temp, name));
  } catch {
    // still in use, or another test process is deleting it
  }
}

// Every temp file this test process makes, or a program it starts, goes in one folder, deleted when the process ends.
const root = mkdtempSync(join(temp, `freeposter-tests-${process.pid}-`));
for (const key of ["TEMP", "TMP", "TMPDIR"]) process.env[key] = root;

// Windows won't delete an open file, and tests leave their databases open: each one used is noted, to close it first.
const databases = new Set<DatabaseSync>();
const { exec, prepare } = DatabaseSync.prototype;
DatabaseSync.prototype.exec = function (...args) {
  databases.add(this);
  return exec.apply(this, args);
};
DatabaseSync.prototype.prepare = function (...args) {
  databases.add(this);
  return prepare.apply(this, args);
};

process.on("exit", () => {
  try {
    for (const db of databases) if (db.isOpen) db.close();
    remove(root);
  } catch (err) {
    console.error(`couldn't delete this test's temp files in ${root} (the next run will): ${(err as Error).message}`);
  }
});

// Imported before anything that loads config.ts, so tests never read or write the real .env and data/.
process.env.FREEPOSTER_HOME = mkdtempSync(join(tmpdir(), "freeposter-home-"));
// The app looks for the Lemo-Opuscar library here, never in the real home folder, so a library installed on this
// machine cannot change what a test sees. Tests that want one point this at a fixture.
process.env.LEMO_OPUSCAR_HOME = join(process.env.FREEPOSTER_HOME, "no-lemo-opuscar");
