// How campaigns look to callers (the MCP tools and the Campaigns tab's routes): one place for the summary shape.
import { CampaignStore, type Campaign } from "./store.ts";

export const iso = (ms: number | null | undefined) => (ms === null || ms === undefined ? null : new Date(ms).toISOString());

/** The snake_case summary agents get. */
export const campaignBrief = (cs: CampaignStore, c: Campaign) => ({
  id: c.id, name: c.name, enabled: c.enabled, autorun: c.autorun, runnable: cs.isRunnable(c),
  /** the user's own instructions for the agent running Autorun on this campaign ("" for none) */
  autorun_instructions: c.autorunInstructions,
  /** every post of this campaign goes through PhonePoster (the phone); only the user changes this */
  use_phoneposter: c.usePhonePoster,
  /** the Favorites sound PhonePoster adds on the phone ("" for none); only the user changes this */
  phone_sound: c.phoneSound,
  /** descriptions are written from the Autorun instructions; only the user changes this */
  override_description: c.overrideDescription,
});
