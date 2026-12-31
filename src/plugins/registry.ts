// The plugins the user added in Setup → Plugins. Only where each is and whether it's on is kept; what it can do is read
// from its manifest each time, so an updated plugin needs nothing done here.
import { isAbsolute, resolve } from "node:path";
import type { Store } from "../db.ts";
import { readManifest, type Manifest } from "./manifest.ts";

const PREF = "plugins";

interface Saved { id: string; name: string; dir: string; enabled: boolean }

/** A plugin that can be run now. */
export interface Plugin extends Manifest { dir: string }

/** A plugin as Setup lists it. */
export interface ListedPlugin extends Saved {
  manifest: Manifest | null;
  /** why it can't be used (its folder went away, a broken manifest); null when it's fine */
  problem: string | null;
}

export class PluginRegistry {
  private store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  private saved(): Saved[] {
    return this.store.pref<Saved[]>(PREF) ?? [];
  }

  private look(s: Saved): ListedPlugin {
    try {
      const manifest = readManifest(s.dir);
      if (manifest.id !== s.id) return { ...s, manifest: null, problem: `${s.dir} now holds another plugin (${manifest.id})` };
      return { ...s, name: manifest.name, manifest, problem: null };
    } catch (err) {
      return { ...s, manifest: null, problem: (err as Error).message };
    }
  }

  list(): ListedPlugin[] {
    return this.saved().map((s) => this.look(s));
  }

  /** The plugin, when it's added, turned on and in order. */
  usable(id: string): Plugin | null {
    const s = this.saved().find((x) => x.id === id);
    const p = s?.enabled ? this.look(s) : null;
    return p?.manifest ? { ...p.manifest, dir: p.dir } : null;
  }

  /** Every plugin that can be used now. */
  usableAll(): Plugin[] {
    return this.saved().map((s) => this.usable(s.id)).filter((p) => p !== null);
  }

  /** What to call a plugin, also one that was removed. */
  nameOf(id: string): string {
    return this.list().find((p) => p.id === id)?.name ?? id;
  }

  /** Adds the plugin in a folder, turned on. Throws saying why it can't be. */
  add(folder: string): Plugin {
    const typed = folder.trim().replace(/^"(.*)"$/, "$1").trim();
    if (!isAbsolute(typed)) throw new Error("Enter the full path of the plugin's folder, like C:\\src\\PhonePoster");
    const dir = resolve(typed);
    const manifest = readManifest(dir);
    const had = this.saved().find((s) => s.id === manifest.id);
    if (had) throw new Error(`${manifest.name} is already added, from ${had.dir}. Remove it first to add it from another folder.`);
    this.store.setPref(PREF, [...this.saved(), { id: manifest.id, name: manifest.name, dir, enabled: true }]);
    return { ...manifest, dir };
  }

  setEnabled(id: string, enabled: boolean) {
    this.store.setPref(PREF, this.saved().map((s) => (s.id === id ? { ...s, enabled } : s)));
  }

  /** Forgets the plugin. Its folder is left alone. */
  remove(id: string) {
    this.store.setPref(PREF, this.saved().filter((s) => s.id !== id));
  }
}
