// How campaigns look to callers (the MCP tools and the Campaigns tab's routes): one place for the summary shape.
import { CampaignStore, type Campaign } from "./store.ts";

export const iso = (ms: number | null | undefined) => (ms === null || ms === undefined ? null : new Date(ms).toISOString());

/** The snake_case summary agents get. */
export const campaignBrief = (cs: CampaignStore, c: Campaign) => ({
  id: c.id, name: c.name, enabled: c.enabled, autorun: c.autorun, runnable: cs.isRunnable(c),
  /** the user's own instructions for the agent running Autorun on this campaign ("" for none) */
  autorun_instructions: c.autorunInstructions,
  /** the plugin that makes this campaign's posts to plugin_platforms ("" for none); only the user changes these three */
  plugin: c.pluginId,
  plugin_platforms: c.pluginPlatforms,
  /** the Favorites sound the plugin adds ("" for none) */
  plugin_sound: c.pluginSound,
  /** descriptions are written from the Autorun instructions; only the user changes this */
  override_description: c.overrideDescription,
});
