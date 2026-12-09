import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MAX_AGE_MS = 30 * 60 * 1000;
const SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const SWEEP_LOCK = join(tmpdir(), ".freeposter-sweep");
const SWEEP_PREFIXES = ["freeposter-test-", "freeposter-home-"];

// Windows holds file locks while a test process is alive, so deletion can't happen instantly. Instead, sweep
// stale dirs from previous runs here: anything older than MAX_AGE_MS is removed, and a lock file throttles
// sweeps to at most one per SWEEP_INTERVAL_MS so concurrent test processes don't all sweep at once. This is
// self-healing for interrupted runs and needs no global setup/teardown or env coordination.
function maybeSweepStaleDirs(): void {
  try {
    const lockStat = statSync(SWEEP_LOCK);
    if (Date.now() - lockStat.mtimeMs < SWEEP_INTERVAL_MS) return;
  } catch {
    // No lock file yet — proceed.
  }
  try {
    writeFileSync(SWEEP_LOCK, "");
  } catch {
    return;
  }
  let entries: string[];
  try {
    entries = readdirSync(tmpdir());
  } catch {
    return;
  }
  const cutoff = Date.now() - MAX_AGE_MS;
  for (const name of entries) {
    if (!SWEEP_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
    const full = join(tmpdir(), name);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (!st.isDirectory()) continue;
    if (st.mtimeMs > cutoff) continue;
    try {
      rmSync(full, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Locked or in use; leave it for the next sweep.
    }
  }
}

maybeSweepStaleDirs();

// Imported before anything that loads config.ts, so tests never read or write the real .env and data/.
process.env.FREEPOSTER_HOME = mkdtempSync(join(tmpdir(), "freeposter-home-"));
// The app looks for the Lemo-Opuscar library here, never in the real home folder, so a library installed on this
// machine cannot change what a test sees. Tests that want one point this at a fixture.
process.env.LEMO_OPUSCAR_HOME = join(process.env.FREEPOSTER_HOME, "no-lemo-opuscar");
