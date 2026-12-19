// What an @tag may be in each kind of free-text field, and how a text resource's words stand in for its tag where
// text is shown or spoken as written.
//   media        — the tagged media goes into what the text makes (edit instructions, campaign rows, Autorun, redo reasons)
//   shown        — text shown on screen or spoken as written: only text resources, replaced by their words
//   photo-prompt — a Photo Style prompt: images go to WanGP as references, text resources are pasted in
//   gameplay     — a Pure Gameplay row: only text resources, whose words reach the script writer
import { readFileSync } from "node:fs";
import { accountSets } from "../accounts.ts";
import type { Store } from "../db.ts";
import { ExternalStore } from "./external.ts";
import { ResourceStore, type ResourceKind } from "./store.ts";
import { mentionedTags } from "./use.ts";
import { TAG_START } from "../mentions.ts";

export type TagField = "media" | "shown" | "photo-prompt" | "gameplay";
export interface TagInfo { tag: string; kind: ResourceKind | "folder"; external: boolean; name: string }

/** Every tag usable from a set: its live resources, then the external resources. */
export function tagsFor(store: Store, setId: number): TagInfo[] {
  const internal = new ResourceStore(store).list(setId).map((r) => ({ tag: r.tag, kind: r.kind, external: false, name: r.name }));
  const external = new ExternalStore(store).list().map((r) => ({ tag: r.slug, kind: r.type, external: true, name: r.link }));
  return [...internal, ...external];
}

/** Why `text` can't be saved in a field of this kind, or null. */
export function tagFieldProblem(store: Store, field: TagField, text: string, setId: number): string | null {
  const known = new Map(tagsFor(store, setId).map((t) => [t.tag, t]));
  for (const tag of mentionedTags(text)) {
    const t = known.get(tag);
    if (!t) {
      const set = accountSets(store).find((s) => s.id === setId)?.name ?? `set ${setId}`;
      return `no resource tagged @${tag} in the account set ${set}`;
    }
    if (field === "shown" && t.kind !== "text") return "only text resources can be tagged here";
    if (field === "photo-prompt" && t.kind !== "text" && t.kind !== "image") return "only images and text resources can be tagged here";
    // Pure Gameplay has no music, logo or end-clip step (user, 2026-12-19): only a text resource's words are used.
    if (field === "gameplay" && t.kind !== "text") return `Pure Gameplay can't use @${tag} (${t.kind}): tag only text resources in a Pure Gameplay row`;
  }
  return null;
}

/** The text with each text resource's @tag replaced by its words, and ^@name written @name. Other tags stay as written. */
export function expandTextTags(store: Store, text: string, setId: number): string {
  const rs = new ResourceStore(store);
  const start = TAG_START.source;
  return text
    .replace(new RegExp(`(${start})@([a-z0-9][a-z0-9-]{0,31})(?![a-z0-9-])`, "gi"), (whole, lead: string, tag: string) => {
      const r = rs.byTag(setId, tag);
      if (!r || r.kind !== "text") return whole;
      try { return lead + readFileSync(r.path, "utf8").trim(); } catch { return whole; }
    })
    .replace(new RegExp(`(${start})\\^@(?=[A-Za-z0-9_])`, "g"), "$1@");
}
