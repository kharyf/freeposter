// The Campaigns MCP tools. Reading is open to any agent; changing is only for campaigns the user switched Autorun on
// for, always with a reason, and only within Autorun's limits (autorun.ts). stop_campaigns is the kill switch: any
// agent may stop every campaign, none may start them again (only the window's Resume does).
import type { Store } from "../db.ts";
import type { ToolDef } from "../produce/mcp-tools.ts";
import { applyAgentChange, campaignVocabulary, disabledModelIds, modelIds, REASON_MAX, videoModelIds, type AgentChange } from "./autorun.ts";
import { soundLibrary } from "../sounds.ts";
import { CampaignStore, type Campaign, type LibraryKind } from "./store.ts";
import { campaignBrief, iso } from "./view.ts";
import type { CampaignWorker } from "./worker.ts";

type Args = Record<string, unknown>;

export const CAMPAIGN_INSTRUCTIONS = `Campaigns run the user's weekly posting plans by themselves (list_campaigns, get_campaign), and get_analytics / get_video_metrics show how videos did. Each campaign is a table: one row per kind of video, on the days it ticks. Only a campaign the user switched Autorun on for can be changed by you: update_campaign (its whole table of rows) and add_library_entry (new hooks and angles), each with a reason the user sees. A campaign's autorun_instructions (list_campaigns, get_campaign) are the user's own system instructions for you on that campaign: read them before changing it and follow them in every change (they never widen Autorun's limits). Autorun can never change CTAs or use one the campaign doesn't already use, change a type's "post without approval", start or stop a campaign, or turn Autorun or the kill switch on or off. Every change is logged (under the name your MCP client gave, which is advisory) and the user can undo it; hooks and angles you add belong to that campaign. A row has an origin (create, drive or agent), a model (\"provider:model\": the model that writes it; every Create and Agent row names one, and get_campaign lists the ones on offer — the models left in use under AI Providers; a Drive row has none), a secondaryModel (\"provider:model\" or null: tried when the model fails; a film row's must be Claude or Gemini too), a videoModel (\"wangp:<model>\": the WanGP model a Create row with a FreePoster editing style is made with, or null for the one set in Setup) and a style: an editing style id, or a Lemo style key like \"lemo:ukiyo-e\". Put Lemo styles in style; a row has no separate look field. A Lemo style needs a Claude or Gemini model (the Claude or Google AI provider, \"claude:...\" or \"google:...\"; OpenRouter's models don't count), and a Drive row can't use one. FreePoster never edits a Lemo film afterwards. A Create row with the Slideshow style (or one made from it) posts a photo carousel, not a video: its sec is how many photos (1 to 35), picked from the image resources its text tags as @tag. Unless it names a photoStyle (a Photo Style id from get_campaign's photo_styles): then every post draws a new subject with WanGP (its text says what to draw) and runs that Photo Style on it, and its sec is the video's length in seconds. The Pure Gameplay style (\"pure-gameplay\", on Create and Agent rows only) makes a video entirely of the user's own gameplay recordings, voiced by VoiceStudio's KittenTTS and cut to match what is said: its row text (or the campaign's autorun_instructions, when the row has none) names the footage with lines \"footage: <path>\" (a video file, or a folder whose videos are used) and may pick a voice with \"voice: <preset>\" (only the voices the user allowed in Setup); any line in quotes is spoken word for word. A footage path may use * to match many files (e.g. \"footage: C:/takes/*/clips/r*_battle.mp4\"). A Create row's text may say \"cut: raw\" (the row's own text only, never the Autorun instructions): then it plays one footage file from its start with its own sound, no voice, cuts or captions, for the row's length or the whole file when shorter. \"end card: <image> | <name> | <line>…\" (up to 3 lines; the row's, else the Autorun instructions') ends the video on a 2.5 s card with the image, the name and the lines, inside the row's length. A Create row's script is written by its model from the footage; an Agent row's brief asks you to write it. stop_campaigns stops every campaign at once (the user asked you to, or something is clearly wrong); only the user can resume them.`;

export function campaignTools(opts: {
  store: Store;
  worker: () => CampaignWorker | undefined;
  /** the connected MCP client's name, for the audit log */
  agent: () => string;
  fail: (message: string) => Error;
}): ToolDef[] {
  const { store, fail } = opts;
  let own: CampaignStore | undefined;
  const cs = () => opts.worker()?.campaigns ?? (own ??= new CampaignStore(store));
  const id = (args: Args, key = "campaign_id") => {
    const v = args[key];
    if (!Number.isInteger(v)) throw fail(`${key} must be a whole number`);
    return v as number;
  };
  const campaign = (cid: number) => {
    const c = cs().campaign(cid);
    if (!c) throw fail(`no campaign ${cid}; list_campaigns lists them`);
    return c;
  };
  const brief = (c: Campaign) => campaignBrief(cs(), c);
  const reasonOf = (args: Args) => {
    const r = args.reason;
    if (typeof r !== "string" || !r.trim()) throw fail("reason is required: say in a sentence why you're making this change (the user sees it)");
    return r;
  };
  /** Applies a change or turns its problems into the tool's error. */
  const apply = async (cid: number, change: AgentChange, reason: string) => {
    const campaigns = cs();
    campaign(cid);
    const r = await applyAgentChange(campaigns, cid, change, opts.agent(), reason, campaignVocabulary(store, campaigns, modelIds(opts.worker()?.ai), disabledModelIds(opts.worker()?.ai), videoModelIds(opts.worker()?.ai)));
    if (!r.ok) throw fail(`refused: ${r.problems.join("; ")}`);
    return r;
  };

  return [
    {
      name: "list_campaigns",
      title: "List campaigns",
      description: "Every campaign with whether it's on (enabled: false means the user pressed Stop Campaign), runnable, and Autorun; and whether the kill switch has stopped them all.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, openWorldHint: false },
      async run() {
        return { killed: cs().killed(), campaigns: cs().campaigns().map(brief) };
      },
    },
    {
      name: "get_campaign",
      title: "Get a campaign",
      description: "One campaign: its table (rows), the day-by-day schedule the rows make (compiled), the editing styles and video types a row may name, and the Autorun change log (each with its reason, and whether the user undid it). Library ids are in list_library.",
      inputSchema: {
        type: "object",
        properties: { campaign_id: { type: "integer" } },
        required: ["campaign_id"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      async run(args) {
        const c = campaign(id(args));
        const vocab = campaignVocabulary(store, cs(), modelIds(opts.worker()?.ai), undefined, videoModelIds(opts.worker()?.ai));
        return {
          ...brief(c), rows: c.rows, compiled: c.compiled, account_set_id: c.accountSetId,
          excluded: cs().excluded(c.id), killed: cs().killed(),
          styles: vocab.styles.map((s) => s.id), types: vocab.types,
          /** the models a row may name (`provider:model`): only the ones left in use under AI Providers */
          models: vocab.models ?? [],
          /** the WanGP models a Create row's video may be made with (`wangp:<model>`; null uses the one set in Setup) */
          video_models: vocab.videoModels ?? [],
          /** the user's sound library (the folder chosen in Setup): the names a row's sound may be */
          sounds: soundLibrary().map((s) => s.name),
          /** the saved Photo Styles a Slideshow row's photoStyle may name */
          photo_styles: vocab.photoStyles ?? [],
          changes: cs().changes(c.id).map((ch) => ({ id: ch.id, agent: ch.agent, at: iso(ch.at), reason: ch.reason, undone_at: iso(ch.undoneAt) })),
        };
      },
    },
    {
      name: "update_campaign",
      title: "Change an Autorun campaign",
      description: "Changes a campaign the user switched Autorun on for: its whole table, as get_campaign shows its rows (send every row, changed or not; a row left out is removed). Each row: id (keep a row's id when changing it; send null for a new row, and FreePoster gives it one — the Campaigns tab shows ids as 7 hex digits), quantity (1-10 videos), hook / angle / cta ({\"pick\": \"random\"}, {\"pick\": \"best\"}, {\"pick\": \"none\"} to leave it out, or {\"pick\": \"named\", \"id\": <library id>}), style (an editing style id, or a Lemo style like \"lemo:ukiyo-e\"), model (the AI model that writes it, as \"provider:model\"; required on a Create or Agent row, and get_campaign lists the ones on offer), secondaryModel (the model tried when model fails, as \"provider:model\", or null for none), videoModel (the WanGP model a Create row with a FreePoster editing style is made with, as \"wangp:<model>\" from get_campaign's video_models, or null for the one set in Setup; ignored on other rows), sound (a sound's name from get_campaign's sounds, the user's sound library, mixed into the video before its review; on a Slideshow row the photos then post as a slideshow video with it; or null for none), photoStyle (on a Create row with a Slideshow style: a Photo Style id from get_campaign's photo_styles, so each post draws a new subject and runs that style on it, sec then being seconds; or null to post the images its text tags), type (a video type id or null), time (24-hour \"HH:MM\", required), days (at least one of sun, mon, tue, wed, thu, fri, sat), sec (length, 5-300 seconds), origin (\"create\": a generated video; text is extra instructions for its script; or \"drive\": a recorded Drive file; text is the file name, the part of its Drive filename before the first underscore; its hook, angle, cta and sec only label it for analytics) and text. Checked strictly. A changed row's videos that haven't started posting are made again from the new row (a time-only change just moves them), and a deleted row, an unticked day or a lower quantity removes the videos no longer asked for; videos already posting keep going. Undoing a change doesn't touch tasks made in between. It may only use CTAs, and types that post without approval, the campaign already uses, and never another campaign's own hooks or angles. reason is required and the user sees it; they can undo the change. The change is logged under the name your MCP client introduced itself with (advisory: FreePoster can't verify it).",
      inputSchema: {
        type: "object",
        properties: {
          campaign_id: { type: "integer" },
          reason: { type: "string", maxLength: REASON_MAX, description: "Why: one or two sentences, e.g. what the analytics showed." },
          rows: { type: "array", items: { type: "object" }, description: "The campaign's whole new table, shaped like get_campaign's rows." },
        },
        required: ["campaign_id", "reason", "rows"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      async run(args) {
        const cid = id(args);
        const reason = reasonOf(args);
        if (args.rows === undefined) throw fail("give rows: the campaign's whole new table");
        const { changeId, warnings } = await apply(cid, { rows: args.rows }, reason);
        const c = campaign(cid);
        return { change_id: changeId, ...(warnings.length ? { warnings } : {}), campaign: { ...brief(c), rows: c.rows, compiled: c.compiled } };
      },
    },
    {
      name: "list_library",
      title: "List the library",
      description: "The hooks, angles and CTAs campaigns use, with their ids (for named picks in a campaign's rows), text, keywords, and owner_campaign_id: null for the user's own (any campaign may use them), else the campaign whose Autorun added it (only that campaign uses it).",
      inputSchema: {
        type: "object",
        properties: { kind: { type: "string", enum: ["hook", "angle", "cta"] } },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      async run(args) {
        const kind = args.kind;
        if (kind !== undefined && !["hook", "angle", "cta"].includes(kind as string)) throw fail("kind must be hook, angle or cta");
        return { entries: cs().entries(kind as LibraryKind | undefined).map((e) => ({ id: e.id, kind: e.kind, name: e.name, text: e.text, keywords: e.keywords, url: e.url, owner_campaign_id: e.ownerCampaignId ?? null })) };
      },
    },
    {
      name: "add_library_entry",
      title: "Add a hook or angle",
      description: "Adds a hook or angle to the library for an Autorun campaign (never a CTA). It belongs to that campaign: only its random and best picks use it, and no other campaign can name it. Logged as a change to that campaign, with your reason; undoing it removes the entry if nothing uses it yet. Name it in update_campaign afterwards to use it by name. The change is logged under the name your MCP client introduced itself with (advisory: FreePoster can't verify it).",
      inputSchema: {
        type: "object",
        properties: {
          campaign_id: { type: "integer", description: "The Autorun campaign it's for." },
          kind: { type: "string", enum: ["hook", "angle"] },
          name: { type: "string", maxLength: 100 },
          text: { type: "string", maxLength: 2000, description: "What's said: the hook line, or the angle's idea." },
          keywords: { type: "array", items: { type: "string" }, maxItems: 20, description: "Words that spot it in recorded videos' transcripts." },
          reason: { type: "string", maxLength: REASON_MAX },
        },
        required: ["campaign_id", "kind", "name", "text", "reason"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      async run(args) {
        const cid = id(args);
        const reason = reasonOf(args);
        const entry = { kind: args.kind, name: args.name, text: args.text, ...(args.keywords !== undefined ? { keywords: args.keywords } : {}) } as NonNullable<AgentChange["addEntries"]>[number];
        const { changeId } = await apply(cid, { addEntries: [entry] }, reason);
        const added = (cs().change(changeId)?.after as { addedEntryIds?: number[] } | undefined)?.addedEntryIds?.[0] ?? null;
        return { change_id: changeId, entry_id: added };
      },
    },
    {
      name: "stop_campaigns",
      title: "Stop all campaigns",
      description: "The kill switch: stops every campaign at once. Nothing new is scheduled or started, and every campaign post not yet out is held. Only the user can resume them (in the FreePoster window); no tool can.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      async run() {
        const worker = opts.worker();
        if (!worker) throw fail("campaigns aren't running in this FreePoster");
        const held = worker.stopAll();
        return { stopped: true, held_posts: held, next: "Every campaign is stopped. Only the user can resume them, from the FreePoster window." };
      },
    },
  ];
}
