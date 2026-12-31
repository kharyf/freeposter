// PhonePoster was built into FreePoster before plugins existed. What its old installs left behind is read here, and
// nowhere else does FreePoster name it.
import { join, resolve } from "node:path";
import { codeDir, setting } from "../config.ts";
import type { Store } from "../db.ts";
import { readManifest } from "./manifest.ts";
import { PluginRegistry } from "./registry.ts";

const PHONEPOSTER = "phoneposter";
const ADOPTED_PREF = "plugins.phoneposterAdopted";

/** Fills a new plugin_id column: campaigns that had Use PhonePoster on post through that plugin. */
export const USE_PHONEPOSTER_TO_PLUGIN = `UPDATE campaigns SET plugin_id = '${PHONEPOSTER}' WHERE use_phoneposter = 1`;

/** The plugin a started job belongs to, or null (not started, or a platform's API has it). */
export function pluginOfProgress(progress: Record<string, unknown>): string | null {
  if (typeof progress.plugin === "string") return progress.plugin;
  return typeof progress.phoneposter === "string" ? PHONEPOSTER : null;
}

/** Whether a photo review's draft goes through a plugin (viaPhonePoster in reviews made before plugins). */
export const draftViaPlugin = (d: object): boolean => {
  const old = d as { viaPlugin?: boolean; viaPhonePoster?: boolean };
  return Boolean(old.viaPlugin ?? old.viaPhonePoster);
};

/** Where it was looked for: the old PHONEPOSTER_DIR setting, beside this checkout, C:\src and the home folder. */
const places = () => [
  setting("PHONEPOSTER_DIR"), resolve(codeDir, "..", "PhonePoster"), "C:\\src\\PhonePoster", process.env.USERPROFILE ? join(process.env.USERPROFILE, "PhonePoster") : "",
];

/**
 * Adds PhonePoster as a plugin, once, when a campaign already posts through it, so an update of FreePoster stops no
 * posts. Not found: it's looked for again at the next start.
 */
export function adoptPhonePoster(store: Store, candidates = places()) {
  if (store.pref<boolean>(ADOPTED_PREF)) return;
  if (!store.db.prepare("SELECT 1 FROM campaigns WHERE plugin_id = ? LIMIT 1").get(PHONEPOSTER)) return;
  const registry = new PluginRegistry(store);
  if (!registry.list().some((p) => p.id === PHONEPOSTER)) {
    const dir = candidates.find((d) => {
      try { return Boolean(d) && readManifest(d).id === PHONEPOSTER; } catch { return false; }
    });
    if (!dir) return console.warn("plugins: a campaign posts through PhonePoster, but it wasn't found; add it in Setup → Plugins");
    registry.add(dir);
    console.log(`plugins: added PhonePoster from ${dir}`);
  }
  store.setPref(ADOPTED_PREF, true);
}
