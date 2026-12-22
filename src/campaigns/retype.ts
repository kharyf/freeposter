// A row's new Type reaches the videos it already started: a Type never changes what is made, only whether the video may
// post without approval (read when it goes to review) and how it is labelled in analytics (read when it posts), both
// from the task's own snapshot of the row's types. So a type-only change rewrites that snapshot on the row's videos not
// yet out, instead of making them again (remake.ts leaves Type out of a row's content for this reason).
import type { Store } from "../db.ts";
import { OPEN } from "./retime.ts";
import { ROW_INSTRUCTION_BASE, type Row } from "./rows.ts";

/**
 * Applies the Type changes between a campaign's table before and after a save to each changed row's open videos: their
 * types become the row's. A review already sent keeps its approval path. Returns how many videos were relabelled.
 */
export function retypeRows(store: Store, campaignId: number, before: Row[], after: Row[], now = Date.now()): number {
  const was = new Map(before.map((r) => [r.id, r.type ?? null]));
  let relabelled = 0;
  for (const r of after) {
    if (!was.has(r.id) || was.get(r.id) === (r.type ?? null)) continue;
    const types = r.type === null || r.type === undefined ? [] : [r.type];
    const tasks = store.db
      .prepare(`SELECT id, choices FROM campaign_tasks WHERE campaign_id = ? AND instruction_index = ? AND state IN (${OPEN.map(() => "?").join(",")})`)
      .all(campaignId, ROW_INSTRUCTION_BASE + r.id, ...OPEN) as { id: number; choices: string }[];
    for (const t of tasks) {
      const choices = JSON.parse(t.choices) as { types?: number[]; instruction?: { types?: number[] } };
      choices.types = [...types];
      if (choices.instruction) choices.instruction.types = [...types];
      store.db.prepare("UPDATE campaign_tasks SET choices = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(choices), now, t.id);
      relabelled++;
    }
  }
  return relabelled;
}
