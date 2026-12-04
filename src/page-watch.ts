// Keeps the desktop window's page alive. Electron runs the page in its own process; when that process dies
// (out of memory, GPU reset, a crash) the window is left blank with nothing logged. This logs why and reloads.
// No Electron import, so it is tested with a stand-in page; desktop.ts passes the window's webContents.

export interface WatchedPage {
  on(event: "render-process-gone", listener: (event: unknown, details: { reason: string; exitCode: number }) => void): unknown;
  on(event: "unresponsive" | "responsive", listener: () => void): unknown;
  isDestroyed(): boolean;
  reload(): void;
  forcefullyCrashRenderer(): void;
}

const MAX_RELOADS = 3;
const RELOAD_WINDOW_MS = 60_000;
const HUNG_MS = 30_000;

export function watchPage(page: WatchedPage, log: (message: string) => void): void {
  let reloads: number[] = [];
  let hung: ReturnType<typeof setTimeout> | undefined;

  page.on("render-process-gone", (_event, { reason, exitCode }) => {
    clearTimeout(hung);
    hung = undefined;
    if (page.isDestroyed()) return;
    const now = Date.now();
    reloads = reloads.filter((at) => now - at < RELOAD_WINDOW_MS);
    if (reloads.length >= MAX_RELOADS) {
      log(`window: page process gone (${reason}, exit code ${exitCode}); it keeps crashing, so not reloading — reopen FreePoster`);
      return;
    }
    reloads.push(now);
    log(`window: page process gone (${reason}, exit code ${exitCode}); reloading the page`);
    page.reload();
  });

  page.on("unresponsive", () => {
    log(`window: page not responding; reloading it if it is still stuck in ${HUNG_MS / 1000} s`);
    clearTimeout(hung);
    hung = setTimeout(() => {
      hung = undefined;
      if (page.isDestroyed()) return;
      log("window: page still not responding; restarting it");
      page.forcefullyCrashRenderer(); // fires render-process-gone, which reloads
    }, HUNG_MS);
  });

  page.on("responsive", () => {
    if (hung === undefined) return;
    clearTimeout(hung);
    hung = undefined;
    log("window: page responding again");
  });
}
