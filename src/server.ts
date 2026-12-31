import multipart from "@fastify/multipart";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { expandTextTags, tagFieldProblem } from "./resources/fields.ts";
import { captionProblem, postedCaption } from "./mentions.ts";
import { timingSafeEqual } from "node:crypto";
import { execFile } from "node:child_process";
import { createReadStream, existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { accountSets, createAccountSet, defaultSetId, deleteAccountSet, noteSignInSet, placeInSet, takeSignInSet, defaultTikTokPrefs, renameAccountSet, setDefaultSet, setDefaultTikTokPrefs, setSharing, setToken, sharedFrom, sharingPairs, type Sharing } from "./accounts.ts";
import { calendar, campaignPlan, postOutcome } from "./calendar.ts";
import { allStyles, createStyle, defaultStyleId, deleteStyle, fancyToolNote, hasSample, type ToolHealth, MAX_THUMBNAIL_BYTES, sampleVideoPath, saveThumbnail, setDefaultStyle, setStyleLayers, STYLE_STEPS, styleById, styleToken, thumbnail, thumbnailProblem, thumbnailSvg, uploadedThumbnail, isPhotoStyle } from "./edit/styles.ts";
import * as openrouter from "./ai/openrouter.ts";
import { AI_JOBS, PROVIDER_IDS, type AiJob, type ProviderId } from "./ai/providers.ts";
import type { AiService } from "./ai/router.ts";
import { findClaude } from "./claude.ts";
import { consoleBuffer } from "./console-buffer.ts";
import { codeDir, config, dataDir, DEFAULT_PORT, edition, envFile, isConfigured, isLocalUrl, needsRedirectPage, redirectUri, saveSettings, setting, SETTINGS, type SettingKey } from "./config.ts";
import { randomToken } from "./crypto.ts";
import type { SignIn, Store } from "./db.ts";
import { sendFile } from "./send-file.ts";
import { registerResourceRoutes, setIdFrom } from "./resources/routes.ts";
import { DEFAULT_DRIVE_SLUG, ExternalStore } from "./resources/external.ts";
import { registerExternalRoutes } from "./resources/external-routes.ts";
import { registerOverlayRoutes } from "./edit/overlays/routes.ts";
import { registerGameplayRoutes, type VoiceStudioDeps } from "./edit/gameplay/routes.ts";
import type { PhotoStyleJobs } from "./photo-styles/jobs.ts";
import { registerPhotoStyleRoutes } from "./photo-styles/routes.ts";
import { ResourceStore } from "./resources/store.ts";
import { mcpTools, registerMcp, trustedRequest } from "./mcp.ts";
import { registerAgentApi } from "./api/routes.ts";
import { registerAnalyticsRoutes } from "./analytics/routes.ts";
import { registerCampaignRoutes } from "./campaigns/routes.ts";
import { registerPluginRoutes } from "./plugins/routes.ts";
import { usesVideoModel } from "./campaigns/rows.ts";
import { CampaignStore } from "./campaigns/store.ts";
import type { CampaignWorker } from "./campaigns/worker.ts";
import { postSigned } from "./notify.ts";
import { blenderTemplates } from "./produce/adapters/blender.ts";
import { adapters as productionAdapters } from "./produce/adapters/index.ts";
import { sfxDir, sfxLibrary } from "./produce/sfx.ts";
import { SHOT_KINDS } from "./produce/spec.ts";
import { blenderPath, HYPERFRAMES_VERSION, installHyperframes, installRemotion, REMOTION_VERSION, wangpDir, wangpModel, wangpModels } from "./produce/tools.ts";
import type { ProductionWorker } from "./produce/worker.ts";
import type { Publisher } from "./platforms/base.ts";
import { NeedsPermission } from "./platforms/base.ts";
import { creatorInfo, listVideos } from "./platforms/tiktok.ts";
import { driveAuthorizeUrl, driveRedirectUri, exchangeDriveCode, folderIdFrom } from "./drive/client.ts";
import type { Intake } from "./drive/intake.ts";
import { createEditFor, isManifestSource } from "./edit/create.ts";
import { isSlideshow, parseEditSettings } from "./edit/settings.ts";
import { parseRefs } from "./resources/use.ts";
import { whisperHealth } from "./edit/transcribe.ts";
import { captionTopicFor, checkDraft, coverOf, DuplicateError, editView, parseSchedule, postView, saveUpload, type Draft } from "./posts.ts";

import { isReason } from "./review/store.ts";
import { ReviewService } from "./review/service.ts";

import { R2Host, r2Configured, testR2 } from "./hosting/r2.ts";
import { photoSetFrom, photoSetSha } from "./photos.ts";
import { acceptRedirect, addTikTokFile, checkRedirect, folderPath, makeFolder, redirectDone, tiktokFiles } from "./redirect-page.ts";
import type { Runner } from "./runner.ts";
import { hashFile } from "./review/media.ts";
import { mixSound, photoSlideshow, soundField, soundLibrary, soundPath } from "./sounds.ts";
import { PLATFORMS, type Platform, type TikTokOptions } from "./types.ts";

const isPlatform = (p: string): p is Platform => (PLATFORMS as readonly string[]).includes(p);

const setupMarker = () => join(dataDir, "setup-complete");

/** Resolves to the tool's version line, or null when it can't be run. */
const toolVersion = (bin: string, flag = "-version") =>
  new Promise<string | null>((done) =>
    !bin ? done(null) : execFile(bin, [flag], { timeout: 10_000, windowsHide: true }, (err, stdout) => done(err ? null : stdout.split("\n")[0].trim())),
  );

export interface ServerOptions {
  /** Present in the desktop app: lets the page shut FreePoster down. */
  onQuit?: () => void;
  /**
   * Present in the desktop app, whose sign-ins happen in the system browser: receives the result
   * (as the page's query string) so the app window can show it; the browser tab gets a short note.
   */
  onSignIn?: (query: string) => void;
  /** Present in the desktop app: shows a folder in Explorer. */
  showFolder?: (path: string) => void;
  /** The app's one Photo Style runner, shared with the campaign worker (two would each clear the other's job folders). */
  photoStyleJobs?: PhotoStyleJobs;
  /** VoiceStudio for Pure Gameplay's voice (fixtures in tests); default: the CLI set in Setup */
  voiceStudio?: VoiceStudioDeps;
}

/** How long the Editing Styles tab's note waits on one graphics tool's health check (tests shorten it). */
export const fancyHealthCheck = { timeoutMs: 20_000 };

const NO_REDIRECT_PAGE = "Set up your own redirect URI first (Setup, step 1), so the platform has somewhere to send you back to.";

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** What the system browser shows after a sign-in started from the desktop app. */
const signedInPage = (params: Record<string, string>) => `<!doctype html><meta charset="utf-8"><title>FreePoster</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:520px;margin:15vh auto;padding:0 20px;color:#1c1b19}
@media(prefers-color-scheme:dark){body{background:#161615;color:#ecebe7}}h1{font-size:22px}.err{color:#d14b3f}</style>
${params.connected
  ? `<h1>Connected</h1><p>${esc(params.connected)}</p>`
  : `<h1 class="err">Sign-in didn't finish</h1><p>${esc(params.error ?? "")}</p>`}
<p>You can close this tab and go back to FreePoster.</p>`;

/** The running Drive pipeline, for the settings and review routes. */
export interface DriveServices {
  intake: Intake;
  /** checks the folder now (after it changes) */
  poll: () => Promise<void>;
  /** the Sync button: matches the list to what's in the folder now (null = not connected / folder unreadable) */
  sync: () => Promise<{ removed: string[]; cancelledPosts: number; busy: string[] } | null>;
}

/** Reviews: made by app.ts (a plain service is made here when absent, for tests). */
export interface ReviewServices {
  service: ReviewService;
}

export function buildServer(store: Store, runner: Runner, publishers: Record<Platform, Publisher>, options: ServerOptions = {}, drive?: DriveServices, ai?: AiService, producer?: ProductionWorker, review?: ReviewServices, campaigns?: CampaignWorker): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: 1024 * 1024 });
  const reviews = review?.service ?? new ReviewService(store, { publishers, runner, productions: () => producer?.productions });
  /** Where the user reviews, for agents (describe_production_tools) and the setup screen. */
  const reviewChannel = () => ({ window: "the FreePoster window shows reviews waiting; only the user's Approve there posts" });
  const resources = new ResourceStore(store);
  const external = new ExternalStore(store);
  app.register(multipart, { limits: { fileSize: 4 * 1024 ** 3, files: 1, fields: 20 } });

  // Read per request, so a password saved from the setup screen applies at once.
  app.addHook("onRequest", async (req, reply) => {
    const password = config.appPassword;
    if (!password || req.url === "/api/ping") return;
    if (/^\/callback([/?]|$)/.test(req.url)) return; // protected by the one-time OAuth state instead

    const given = Buffer.from(req.headers.authorization?.match(/^Basic (.+)$/)?.[1] ?? "", "base64").toString().split(":").slice(1).join(":");
    const a = Buffer.from(given);
    const b = Buffer.from(password);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      reply.header("www-authenticate", 'Basic realm="FreePoster"').code(401).send("password required");
    }
  });

  const html = readFileSync(join(codeDir, "public", "index.html"), "utf8");
  app.get("/", (_req, reply) => reply.type("text/html").send(html));
  const layoutJs = readFileSync(join(codeDir, "public", "layout.js"), "utf8");
  app.get("/layout.js", (_req, reply) => reply.type("text/javascript").send(layoutJs));
  const campaignRowsJs = readFileSync(join(codeDir, "public", "campaign-rows.js"), "utf8");
  app.get("/campaign-rows.js", (_req, reply) => reply.type("text/javascript").send(campaignRowsJs));
  const overlayLibraryJs = readFileSync(join(codeDir, "public", "overlay-library.js"), "utf8");
  app.get("/overlay-library.js", (_req, reply) => reply.type("text/javascript").send(overlayLibraryJs));
  const overlayEditorJs = readFileSync(join(codeDir, "public", "overlay-editor.js"), "utf8");
  app.get("/overlay-editor.js", (_req, reply) => reply.type("text/javascript").send(overlayEditorJs));
  const tagFieldJs = readFileSync(join(codeDir, "public", "tag-field.js"), "utf8");
  app.get("/tag-field.js", (_req, reply) => reply.type("text/javascript").send(tagFieldJs));
  const photoStylesJs = readFileSync(join(codeDir, "public", "photo-styles.js"), "utf8");
  app.get("/photo-styles.js", (_req, reply) => reply.type("text/javascript").send(photoStylesJs));
  const consoleViewJs = readFileSync(join(codeDir, "public", "console-view.js"), "utf8");
  app.get("/console-view.js", (_req, reply) => reply.type("text/javascript").send(consoleViewJs));
  app.get("/api/console", async (req) => consoleBuffer.since(Number((req.query as { after?: string }).after ?? 0)));

  /** The editing styles as the window lists them. */
  const styleViews = () => {
    const defaultStyle = defaultStyleId(store);
    return allStyles(store).map((s) => ({
      id: s.id,
      name: s.name,
      token: styleToken(s),
      description: expandTextTags(store, s.description, defaultSetId(store)), // a text resource's @tag shows its words
      builtIn: s.builtIn,
      /** a Slideshow style: a campaign row with it posts photos, its length counting them */
      photos: isPhotoStyle(s),
      steps: Object.fromEntries(STYLE_STEPS.map((step) => [step.key, s.settings[step.key]])),
      layers: s.settings.layers ?? [],
      isDefault: s.id === defaultStyle,
      hasSample: hasSample(s.id),
      // Changes when a new image is given, so the window doesn't show an old one from its cache.
      thumbnailUrl: `/api/styles/${encodeURIComponent(s.id)}/thumbnail${uploadedThumbnail(s.id) ? `?v=${statSync(uploadedThumbnail(s.id)!.path).mtimeMs}` : ""}`,
    }));
  };

  // Which Fancy graphics will fall back because a tool isn't healthy. Checking runs the tools (seconds), so the
  // answer is kept for a minute (or until a tool is installed or its path set); checks already running are shared.
  // A check that hangs counts as not working after fancyHealthCheck.timeoutMs.
  let fancyNote: { at: number; note: Promise<string | null> } | null = null;
  const forgetFancyNote = () => { fancyNote = null; };
  const fancyToolNoteNow = () => {
    if (fancyNote && Date.now() - fancyNote.at < 60_000) return fancyNote.note;
    const tools = producer?.adapters ?? productionAdapters({ speechFor: () => Promise.reject(new Error("not used for health checks")) });
    const check = (tool: "remotion" | "hyperframes" | "blender"): Promise<ToolHealth> => {
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<ToolHealth>((done) => {
        timer = setTimeout(() => done({ ok: false, detail: `its check took longer than ${fancyHealthCheck.timeoutMs / 1000} s` }), fancyHealthCheck.timeoutMs);
      });
      const checked = tools[tool].health().catch((err: Error): ToolHealth => ({ ok: false, detail: err.message }));
      return Promise.race([checked, late]).finally(() => clearTimeout(timer));
    };
    const note = Promise.all([check("remotion"), check("hyperframes"), check("blender")])
      .then(([remotion, hyperframes, blender]) => fancyToolNote({ remotion, hyperframes, blender }));
    const entry = { at: Date.now(), note };
    fancyNote = entry;
    // A failed check isn't kept: the next request checks again.
    note.catch(() => { if (fancyNote === entry) fancyNote = null; });
    return note;
  };

  /** Lets a second launch of the desktop app find this one instead of starting another. */
  app.get("/api/ping", async () => ({ app: "freeposter", edition }));

  app.get("/api/status", async () => {
    const defaultSet = defaultSetId(store);
    const defaults = accountSets(store).find((s) => s.id === defaultSet)?.accountIds ?? [];
    return {
      desktop: Boolean(options.onQuit),
      pendingJobs: store.pendingJobCount(),
      /** photo posts to TikTok, Instagram and Facebook need it (the New Post photo mode says so) */
      r2Configured: r2Configured(),
      needsRedirectPage: needsRedirectPage(),
      setupComplete: existsSync(setupMarker()),
      platforms: PLATFORMS.map((p) => ({ platform: p, label: publishers[p].label, configured: isConfigured(p) })),
      accounts: store.accounts().map((a) => ({
        id: a.id,
        platform: a.platform,
        name: a.name,
        expiresAt: a.expiresAt,
        // Long-lived refresh tokens (TikTok: 1 year) need a manual reconnect before they run out.
        reconnectSoon: a.refreshExpiresAt !== null && a.refreshExpiresAt - Date.now() < 14 * 86_400_000,
        maxDurationSec: publishers[a.platform].maxDurationSec(a),
        // In the default set: where Drive videos go when their name doesn't pick a set.
        isDefault: defaults.includes(a.id),
        // Meta shares posts to this account from that one, so FreePoster never posts to it itself.
        sharedFrom: sharedFrom(store, a)?.id ?? null,
      })),
      accountSets: accountSets(store).map((s) => ({ ...s, token: setToken(s.name), isDefault: s.id === defaultSet })),
      editingStyles: styleViews(),
      styleSteps: STYLE_STEPS,
      sharingPairs: sharingPairs(store).map((p) => ({ pageId: p.pageId, instagramId: p.instagram.id, facebookId: p.facebook.id, sharing: p.sharing })),
      defaultTikTok: { allowComment: true, allowDuet: true, allowStitch: true, ...defaultTikTokPrefs(store) },
    };
  });

  // ---- OAuth ----

  // Google Drive signs in with the YouTube app's Google client, asking only to read files.
  app.get("/connect/drive", async (_req, reply) => {
    if (!isConfigured("youtube")) return reply.code(400).send("Google (YouTube) credentials are missing; add them in Setup");
    if (needsRedirectPage()) return reply.code(400).send(NO_REDIRECT_PAGE);
    const state = `${config.port}.${randomToken(24)}`;
    const verifier = randomToken(48);
    store.putOAuthState(state, "drive", verifier);
    return reply.redirect(driveAuthorizeUrl(state, verifier));
  });

  // OpenRouter accepts a localhost callback, so it needs no redirect page or developer app.
  app.get("/connect/openrouter", async (_req, reply) => {
    if (!ai) return reply.code(404).send("AI providers aren't available");
    const state = `${config.port}.${randomToken(24)}`;
    const verifier = randomToken(48);
    store.putOAuthState(state, "openrouter", verifier);
    return reply.redirect(openrouter.authorizeUrl(`${config.baseUrl}/callback/openrouter`, state, verifier));
  });

  app.get<{ Params: { platform: string }; Querystring: { set?: string } }>("/connect/:platform", async (req, reply) => {
    const { platform } = req.params;
    if (!isPlatform(platform)) return reply.code(404).send("unknown platform");
    if (!isConfigured(platform)) return reply.code(400).send(`${platform} credentials are missing; add them in Setup`);
    if (needsRedirectPage()) return reply.code(400).send(NO_REDIRECT_PAGE);
    // Starts with the port, so the hosted redirect page knows where to hand the result back.
    const state = `${config.port}.${randomToken(24)}`;
    const verifier = randomToken(48);
    store.putOAuthState(state, platform, verifier);
    if (req.query.set) noteSignInSet(store, state, Number(req.query.set));
    return reply.redirect(publishers[platform].authorizeUrl(state, verifier));
  });

  app.get<{ Params: { platform: string }; Querystring: Record<string, string> }>("/callback/:platform", async (req, reply) => {
    const { platform } = req.params;
    if (platform === "drive" || platform === "openrouter") return finishSignIn(platform, req.query, reply);
    if (!isPlatform(platform)) return reply.code(404).send("unknown platform");
    return finishSignIn(platform, req.query, reply);
  });

  // Where the hosted redirect page forwards to: the platform comes from the pending sign-in's state.
  app.get<{ Querystring: Record<string, string> }>("/callback", async (req, reply) => {
    const platform = req.query.state ? store.oauthStatePlatform(req.query.state) : undefined;
    if (!platform) {
      return reply.redirect(`/?${new URLSearchParams({ error: "That sign-in expired or was not started here; press Connect again." })}`);
    }
    return finishSignIn(platform, req.query, reply);
  });

  async function finishSignIn(platform: SignIn, q: Record<string, string>, reply: FastifyReply) {
    const back = (params: Record<string, string>) => {
      if (!options.onSignIn) return reply.redirect(`/?${new URLSearchParams(params)}`);
      options.onSignIn(String(new URLSearchParams(params)));
      return reply.type("text/html").send(signedInPage(params));
    };
    if (q.error) return back({ error: `${platform}: ${q.error_description || q.error}` });
    const verifier = q.state ? store.takeOAuthState(q.state, platform) : undefined;
    if (!verifier) return back({ error: `${platform}: login expired or was not started here; try again` });
    try {
      if (platform === "openrouter") {
        ai!.saveOpenRouterKey(await openrouter.exchangeCode(q.code, verifier, ai!.opts.fetch));
        return back({ connected: "OpenRouter" });
      }
      if (platform === "drive") {
        const { tokens, email } = await exchangeDriveCode(q.code, verifier);
        store.saveDriveTokens(tokens, email);
        return back({ connected: `Google Drive: ${email}` });
      }
      const setId = takeSignInSet(store, q.state);
      const accounts = await publishers[platform].exchangeCode(q.code, verifier);
      const before = new Set(store.accounts().map((a) => a.id));
      const saved = accounts.map((a) => store.upsertAccount(a));
      // New accounts join the set the sign-in started from; reconnected ones stay in their own set.
      if (setId !== undefined) placeInSet(store, setId, saved.filter((a) => !before.has(a.id)).map((a) => a.id));
      return back({ connected: `${publishers[platform].label}: ${accounts.map((a) => a.name).join(", ")}` });
    } catch (err) {
      return back({ error: `${platform}: ${(err as Error).message}` });
    }
  }

  app.delete<{ Params: { id: string } }>("/api/accounts/:id", async (req) => {
    store.deleteAccount(Number(req.params.id));
    return { ok: true };
  });

  // What Drive videos get when their name doesn't say: the account set they post to and the editing style; and
  // the TikTok options posts FreePoster makes on its own use.
  app.put<{ Body: { set?: unknown; style?: unknown; tiktok?: Record<string, unknown> } }>("/api/defaults", async (req, reply) => {
    const body = req.body ?? {};
    if (body.set !== undefined && !accountSets(store).some((s) => s.id === Number(body.set))) return reply.code(400).send({ error: "no such account set" });
    if (body.style !== undefined && !allStyles(store).some((s) => s.id === String(body.style))) return reply.code(400).send({ error: "no such editing style" });
    if (body.set !== undefined) setDefaultSet(store, Number(body.set));
    if (body.style !== undefined) setDefaultStyle(store, String(body.style));
    if (body.tiktok !== undefined) {
      const t = body.tiktok ?? {};
      if ("privacyLevel" in t) return reply.code(400).send({ error: "TikTok posts FreePoster makes on its own always go out as Only me" });
      const allowed = ["allowComment", "allowDuet", "allowStitch"];
      if (Object.keys(t).some((k) => !allowed.includes(k)) || Object.values(t).some((v) => typeof v !== "boolean")) {
        return reply.code(400).send({ error: "tiktok takes allowComment, allowDuet and allowStitch (true or false)" });
      }
      setDefaultTikTokPrefs(store, t);
    }
    return { ok: true };
  });

  const setName = (body: { name?: unknown } | undefined) => {
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    return name && name.length <= 80 ? name : null;
  };

  app.post<{ Body: { name?: unknown } }>("/api/account-sets", async (req, reply) => {
    const name = setName(req.body);
    if (!name) return reply.code(400).send({ error: "a set name is 1 to 80 characters" });
    const made = createAccountSet(store, name);
    return typeof made === "string" ? reply.code(400).send({ error: made }) : made;
  });

  app.delete<{ Params: { id: string } }>("/api/account-sets/:id", async (req, reply) => {
    const id = Number(req.params.id);
    if (resources.list(id).length) return reply.code(400).send({ error: "delete this set's resources first" });
    const error = deleteAccountSet(store, id);
    return error ? reply.code(400).send({ error }) : { ok: true };
  });

  app.put<{ Params: { id: string }; Body: { name?: unknown } }>("/api/account-sets/:id", async (req, reply) => {
    const name = setName(req.body);
    if (!name) return reply.code(400).send({ error: "a set name is 1 to 80 characters" });
    const error = renameAccountSet(store, Number(req.params.id), name);
    if (error) return reply.code(error === "no such account set" ? 404 : 400).send({ error });
    return { ok: true };
  });

  // What the user set up on Meta's side: Meta shares one account's posts to the other in a linked pair.
  app.put<{ Body: { pageId?: unknown; sharing?: unknown } }>("/api/sharing", async (req, reply) => {
    const pageId = String(req.body?.pageId ?? "");
    const sharing = req.body?.sharing ?? null;
    if (!sharingPairs(store).some((p) => p.pageId === pageId)) return reply.code(400).send({ error: "no connected Instagram account and Facebook Page pair for that Page" });
    if (sharing !== null && sharing !== "ig_to_fb" && sharing !== "fb_to_ig") return reply.code(400).send({ error: "sharing is ig_to_fb, fb_to_ig or null" });
    setSharing(store, pageId, sharing as Sharing | null);
    return { ok: true };
  });

  /** TikTok requires the posting UI to be built from this live response (privacy options, toggles, max duration). */
  app.get<{ Params: { id: string } }>("/api/accounts/:id/tiktok-creator", async (req, reply) => {
    const account = store.account(Number(req.params.id));
    if (account?.platform !== "tiktok") return reply.code(404).send({ error: "not a TikTok account" });
    try {
      return await creatorInfo(await runner.freshAccount(account));
    } catch (err) {
      return reply.code(502).send({ error: (err as Error).message });
    }
  });

  /** The account's public TikTok videos with their numbers, read live: posted here, by hand or anywhere else. */
  app.get<{ Params: { id: string }; Querystring: { cursor?: string } }>("/api/accounts/:id/tiktok-videos", async (req, reply) => {
    const account = store.account(Number(req.params.id));
    if (account?.platform !== "tiktok") return reply.code(404).send({ error: "not a TikTok account" });
    const { cursor } = req.query;
    if (cursor !== undefined && !/^\d{1,15}$/.test(cursor)) return reply.code(400).send({ error: "cursor must be a number from the last answer" });
    try {
      return await listVideos(await runner.freshAccount(account), cursor === undefined ? undefined : Number(cursor));
    } catch (err) {
      const needsPermission = err instanceof NeedsPermission;
      return reply.code(needsPermission ? 403 : 502).send({ error: (err as Error).message, needsPermission });
    }
  });

  // ---- AI providers ----

  const isProvider = (id: string): id is ProviderId => (PROVIDER_IDS as readonly string[]).includes(id);

  /**
   * Each model some campaign row names, with how many rows pick it. The campaign store is built further down this
   * function, but this only runs when a request comes in: a model still in use can't be turned off under AI Providers.
   */
  function modelsInUse(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const c of campaignStore.campaigns()) for (const r of c.rows) {
      if (r.origin === "drive") continue; // a Drive row makes nothing, so its models are never asked for
      if (r.model) out[r.model] = (out[r.model] ?? 0) + 1;
      if (r.secondaryModel) out[r.secondaryModel] = (out[r.secondaryModel] ?? 0) + 1;
      if (r.videoModel && usesVideoModel(r)) out[r.videoModel] = (out[r.videoModel] ?? 0) + 1;
    }
    return out;
  }

  const aiRoute = <B>(fn: (id: ProviderId, body: B) => Promise<unknown> | unknown) =>
    async (req: { params: { id: string }; body?: B }, reply: FastifyReply) => {
      if (!ai) return reply.code(404).send({ error: "AI providers aren't available" });
      if (!isProvider(req.params.id)) return reply.code(404).send({ error: "unknown AI provider" });
      try {
        await fn(req.params.id, (req.body ?? {}) as B);
        return ai.view(modelsInUse());
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message });
      }
    };

  app.get("/api/ai", async (_req, reply) => (ai ? ai.view(modelsInUse()) : reply.code(404).send({ error: "AI providers aren't available" })));
  app.post<{ Params: { id: string }; Body: { plan?: unknown; path?: unknown } }>("/api/ai/:id/connect", aiRoute<{ plan?: unknown; path?: unknown }>((id, b) =>
    ai!.connect(id, { plan: typeof b.plan === "string" && b.plan ? b.plan : null, path: typeof b.path === "string" ? b.path : undefined })));
  app.post<{ Params: { id: string } }>("/api/ai/:id/test", aiRoute((id) => ai!.test(id)));
  app.delete<{ Params: { id: string } }>("/api/ai/:id", aiRoute((id) => ai!.disconnect(id)));
  app.put<{ Params: { id: string }; Body: { plan?: unknown; model?: unknown; endpoint?: unknown } }>("/api/ai/:id", aiRoute<{ plan?: unknown; model?: unknown; endpoint?: unknown }>(async (id, b) => {
    if ("plan" in b) ai!.setPlan(id, typeof b.plan === "string" && b.plan ? b.plan : null);
    if ("model" in b) {
      if (id !== "openrouter" || typeof b.model !== "string") throw new Error("only OpenRouter has a model to choose");
      await ai!.setModel(b.model);
    }
    if ("endpoint" in b) {
      if (id !== "openrouter") throw new Error("only OpenRouter has a custom endpoint");
      ai!.setEndpoint(typeof b.endpoint === "string" ? b.endpoint : "");
    }
  }));
  app.put<{ Body: { job?: unknown; order?: unknown } }>("/api/ai-ranking", async (req, reply) => {
    if (!ai) return reply.code(404).send({ error: "AI providers aren't available" });
    const { job, order } = req.body ?? {};
    if (!(AI_JOBS as readonly unknown[]).includes(job) || !Array.isArray(order) || !order.every((id) => typeof id === "string" && isProvider(id))) {
      return reply.code(400).send({ error: "give a job and the order of its providers" });
    }
    ai.setRanking(job as AiJob, order as ProviderId[]);
    return ai.view(modelsInUse());
  });

  /**
   * In Use: a provider's model turned on or off. Off takes it out of every list FreePoster offers a model in, and a
   * save refuses it; a model a campaign row still picks can't be turned off until those rows pick another.
   */
  app.put<{ Body: { model?: unknown; enabled?: unknown } }>("/api/ai-models", async (req, reply) => {
    if (!ai) return reply.code(404).send({ error: "AI providers aren't available" });
    const { model, enabled } = req.body ?? {};
    if (typeof model !== "string" || typeof enabled !== "boolean") return reply.code(400).send({ error: "give a model id and whether it is in use" });
    if (!enabled) {
      const rows = modelsInUse()[model];
      if (rows) {
        return reply.code(400).send({
          error: `${model} is still picked by ${rows} row${rows === 1 ? "" : "s"} of your campaigns; give those rows another model first`,
        });
      }
    }
    try {
      ai.setModelEnabled(model, enabled);
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
    return ai.view(modelsInUse());
  });

  // ---- setup ----

  // Setup choices kept as prefs rather than in .env, each with its check (null = fine). A blank language is the default.
  const SETUP_PREFS: Record<string, (v: unknown) => string | null> = {
    "agent.language": (v) => typeof v === "string" && (v.trim() === "" || /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(v.trim())) ? null : "must be a language code, like en or pt-BR",
  };
  const prefsView = () => ({
    "agent.language": store.pref<string>("agent.language") ?? "en",
    "agent.launch.status": store.pref<string>("agent.launch.status") ?? null,
  });

  const settingsView = async () => {
    const [ffmpeg, ffprobe, claude] = await Promise.all([toolVersion(config.ffmpeg), toolVersion(config.ffprobe), toolVersion(findClaude(), "--version")]);
    const keys = Object.keys(SETTINGS) as SettingKey[];
    return {
      envFile,
      baseUrl: config.baseUrl,
      redirectPage: config.redirectPage,
      redirectOff: config.redirectOff,
      needsRedirectPage: needsRedirectPage(),
      redirectDone: redirectDone(store),
      // the address before the last change: every developer console still has it until the user updates them
      redirectChangedFrom: store.pref<string>("redirect.changedFrom") ?? null,
      redirectFolder: folderPath(),
      tiktokFiles: tiktokFiles(),
      port: config.port,
      redirectUris: { ...Object.fromEntries(PLATFORMS.map((p) => [p, redirectUri(p)])), drive: driveRedirectUri() },
      configured: Object.fromEntries(PLATFORMS.map((p) => [p, isConfigured(p)])),
      /** photo hosting: all five R2 values are in (R2_PUBLIC_URL counts only when it's an https custom domain) */
      r2Configured: r2Configured(),
      tools: { ffmpeg, ffprobe, claude },
      values: Object.fromEntries(keys.filter((k) => !SETTINGS[k].secret).map((k) => [k, setting(k)])),
      secretsSet: Object.fromEntries(keys.filter((k) => SETTINGS[k].secret).map((k) => [k, Boolean(setting(k))])),
      prefs: prefsView(),
    };
  };

  app.get("/api/settings", settingsView);

  // PUT with a JSON body: a cross-site page can't send this without a CORS preflight we never answer.
  app.put<{ Body: { values?: Record<string, unknown>; prefs?: Record<string, unknown> } }>("/api/settings", async (req, reply) => {
    const refused = trustedRequest(req); // the same check as /mcp: no other site or host name may change settings
    if (refused) return reply.code(403).send({ error: refused });
    const input = req.body?.values ?? {};
    const out: Partial<Record<SettingKey, string>> = {};
    const problems: string[] = [];
    const prefs = Object.entries(req.body?.prefs ?? {});
    for (const [key, value] of prefs) {
      const problem = Object.hasOwn(SETUP_PREFS, key) ? SETUP_PREFS[key](value) : "is not a setting";
      if (problem) problems.push(`${key} ${problem}`);
    }
    for (const [key, raw] of Object.entries(input)) {
      if (!(key in SETTINGS)) { problems.push(`${key} is not a setting`); continue; }
      const k = key as SettingKey;
      let value = String(raw ?? "").trim();
      if (SETTINGS[k].secret && !value) continue; // blank secret = keep the saved one
      if (/^(PORT|DAILY_CAP_\w+|X_MAX_\w+)$/.test(k) && value && !(Number.isInteger(Number(value)) && Number(value) > 0)) {
        problems.push(`${k} must be a whole number above 0`);
      }
      if (k === "PORT" && Number(value) > 65535) problems.push("PORT must be 65535 or lower");
      if (k === "REDIRECT_PAGE_URL" && value && value.toLowerCase() !== "off" && !/^https:\/\/[^\s?#]+$/.test(value)) {
        problems.push("REDIRECT_PAGE_URL must be an https address, like https://yourname-freeposter.pages.dev, or off");
      }
      if (/^(WANGP_TIMEOUT_MIN|CPU_LANE_CONCURRENCY|SHOT_RETENTION_DAYS)$/.test(k) && value && !(Number.isInteger(Number(value)) && Number(value) > 0)) {
        problems.push(`${k} must be a whole number above 0`);
      }
      if (k === "NOTIFY_WEBHOOK_URL" && value && !/^https?:\/\/\S+$/.test(value)) problems.push("NOTIFY_WEBHOOK_URL must be an http or https address");
      if (k === "SITE_CONTACT_EMAIL" && value && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) problems.push("the contact email doesn't look like an email address");
      if (k === "SOUNDS_DIR" && value) {
        value = value.replace(/^["']|["']$/g, "");
        let dir = false;
        try { dir = statSync(value).isDirectory(); } catch {}
        if (!dir) problems.push(`the sound library folder ${value} doesn't exist on this computer`);
      }
      if (k === "BASE_URL" && value) {
        value = value.replace(/\/$/, "");
        if (!/^https?:\/\/[^/?#\s]+$/.test(value)) problems.push("BASE_URL must look like https://example.com (no path)");
      }
      out[k] = value;
    }
    // The address as it will be after saving; blank means the localhost default.
    const port = out.PORT !== undefined ? out.PORT || String(DEFAULT_PORT) : String(config.port);
    const baseUrl = out.BASE_URL !== undefined ? out.BASE_URL || `http://localhost:${port}` : config.baseUrl;
    if (!isLocalUrl(baseUrl) && !(out.APP_PASSWORD || config.appPassword)) {
      problems.push(`${baseUrl} is reachable from outside; set an app password so only you can post`);
    }
    if (problems.length) return reply.code(400).send({ error: problems.join("\n") });
    const portBefore = config.port;
    const pageBefore = config.redirectPage;
    saveSettings(out);
    for (const [key, value] of prefs) {
      if (typeof value === "string" && !value.trim()) store.deletePref(key);
      else store.setPref(key, typeof value === "string" ? value.trim() : value);
    }
    if (out.BLENDER_PATH !== undefined) forgetFancyNote();
    if (pageBefore && config.redirectPage !== pageBefore) store.setPref("redirect.changedFrom", pageBefore);
    return { ...(await settingsView()), restartNeeded: config.port !== portBefore };
  });

  // ---- productions: what the setup screen shows about HyperFrames, Remotion, WanGP, Blender, Whisper, the SFX library and the webhook ----

  app.get("/api/produce/health", async (_req, reply) => {
    if (!producer) return reply.code(404).send({ error: "productions aren't available" });
    const kinds = await Promise.all(SHOT_KINDS.map(async (kind) => ({ kind, ...(await producer.adapters[kind].health()) })));
    return {
      kinds,
      templates: Object.keys(blenderTemplates()),
      sfx: sfxLibrary().map((s) => s.name),
      sfxDir: sfxDir(),
      hyperframesVersion: HYPERFRAMES_VERSION,
      remotionVersion: REMOTION_VERSION,
      whisper: await whisperHealth(),
      found: { blender: blenderPath(), wangp: wangpDir(), wangpModel: wangpModel() },
      webhook: { url: config.produce.webhookUrl, secretSet: Boolean(config.produce.webhookSecret), lastError: store.outbox().filter((e) => e.push && !e.sentAt && e.lastError).at(-1)?.lastError ?? null },
      // When an agent last read the event feed (list_events / wait_for_events / freeposter events).
      feedLastRead: store.outbox().reduce<number | null>((at, e) => (e.readAt && (!at || e.readAt > at) ? e.readAt : at), null),
      review: reviewChannel(),
    };
  });

  // The Setup pickers for the WanGP speech, audio and presenter slots: the models the WanGP install has, by group.
  app.get("/api/produce/wangp-models", async () => wangpModels(wangpDir()));

  app.post("/api/produce/hyperframes/install", async (_req, reply) => {
    try {
      await installHyperframes();
      forgetFancyNote();
      return { ok: true };
    } catch (err) {
      return reply.code(500).send({ error: (err as Error).message });
    }
  });

  app.post("/api/produce/remotion/install", async (_req, reply) => {
    try {
      await installRemotion();
      forgetFancyNote();
      return { ok: true };
    } catch (err) {
      return reply.code(500).send({ error: (err as Error).message });
    }
  });

  app.post("/api/notify/test", async (_req, reply) => {
    const url = config.produce.webhookUrl;
    if (!url) return reply.code(400).send({ error: "set the webhook address first" });
    const body = JSON.stringify({ event_type: "test", at: new Date().toISOString(), summary: "FreePoster test event: the webhook works." });
    try {
      await postSigned(url, config.produce.webhookSecret, body, `test:${Date.now()}`);
      return { ok: true };
    } catch (err) {
      return reply.code(502).send({ error: `the webhook didn't take it: ${(err as Error).message}` });
    }
  });

  app.put<{ Body: { complete?: boolean } }>("/api/setup", async (req) => {
    if (req.body?.complete === false) { try { unlinkSync(setupMarker()); } catch {} }
    else {
      writeFileSync(setupMarker(), new Date().toISOString());
      store.setPref("redirect.changedFrom", null); // finishing setup means the consoles were updated
    }
    return { ok: true };
  });

  // ---- the user's own redirect page: make the folder to upload, then check the address it went live at ----

  app.post("/api/redirect-page/folder", async (_req, reply) => {
    try {
      return { path: makeFolder() };
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  });

  app.put("/api/redirect-page/show", async (_req, reply) => {
    if (!options.showFolder) return reply.code(404).send({ error: "only the desktop app can open folders" });
    options.showFolder(folderPath());
    return { ok: true };
  });

  app.post("/api/redirect-page/check", async () => checkRedirect(store));

  // The photo hosting step's Test button: a round trip through the bucket and its public address.
  app.post("/api/r2/test", async (_req, reply) => {
    if (!r2Configured()) return reply.code(400).send({ error: "Fill in the photo hosting settings first" });
    const problem = await testR2(new R2Host());
    return problem ? reply.code(400).send({ error: problem }) : { ok: true };
  });

  app.post("/api/redirect-page/accept", async (_req, reply) => {
    if (!config.redirectPage) return reply.code(400).send({ error: "paste your Cloudflare address first" });
    acceptRedirect(store);
    return { ok: true };
  });

  app.post<{ Body: { name?: unknown; content?: unknown } }>("/api/redirect-page/tiktok-file", async (req, reply) => {
    try {
      addTikTokFile(String(req.body?.name ?? ""), String(req.body?.content ?? ""));
      return { ok: true, files: tiktokFiles() };
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  });

  if (options.onQuit) {
    const quit = options.onQuit;
    app.put("/api/quit", async () => {
      setTimeout(quit, 100); // let this response reach the page first
      return { ok: true };
    });
  }

  // ---- posting ----

  app.post("/api/posts", async (req, reply) => {
    const fields: Record<string, string> = {};
    let saved: { path: string; sha256: string } | undefined;
    let mixed: string | undefined;
    let filename = "";
    try {
      for await (const part of req.parts()) {
        if (part.type === "file") {
          filename = part.filename;
          saved = await saveUpload(part.file, part.filename);
          if (part.file.truncated) throw new Error("file is larger than 4 GB");
        } else {
          fields[part.fieldname] = String(part.value);
        }
      }
      // A post of an approved edit names the edit instead of uploading the video again.
      const edit = !saved && fields.editId ? store.edit(Number(fields.editId)) : undefined;
      if (!saved && fields.editId && !edit) throw new Error("unknown edit");
      let source = saved ?? (edit && { path: edit.sourcePath, sha256: edit.sha256 });
      if (!source) throw new Error("attach a video file");

      // A sound from the library is mixed in now: into the approved edit when there is one, else the upload. The
      // post then carries the mixed file as its own video, with no edit to fall back on.
      const sound = soundField(fields.sound);
      let withSound = false;
      if (sound) {
        const soundFile = soundPath(sound);
        if (edit && !(edit.state === "ready" && edit.approvedAt && edit.outputPath && existsSync(edit.outputPath))) {
          throw new Error("approve the edit before posting it with a sound");
        }
        mixed = join(dataDir, "uploads", `${randomToken(12)}-sound.mp4`);
        await mixSound(edit ? edit.outputPath! : source.path, soundFile, mixed);
        source = { path: mixed, sha256: await hashFile(mixed) };
        withSound = true;
      }

      const draft: Draft = {
        caption: fields.caption ?? "",
        title: fields.title ?? "",
        sourcePath: source.path,
        sha256: source.sha256,
        editId: withSound ? null : edit?.id ?? null,
        // A video-less slideshow has nothing to fall back on but its edit.
        requireEdit: edit && !withSound ? isManifestSource(edit.sourcePath) : false,
        cover: coverOf(edit),
        accountIds: JSON.parse(fields.accounts || "[]").map(Number),
        tiktok: fields.tiktok ? JSON.parse(fields.tiktok) : null,
        scheduledAt: parseSchedule(fields.scheduledAt),
        // A blank caption is written by the AI providers (see Captioner) before the post goes out.
        captionTopic: captionTopicFor(fields.caption ?? "", fields.title ?? "", filename),
      };
      await checkDraft(store, publishers, draft, fields.allowDuplicate === "true");
      const postId = store.createPost(draft, draft.accountIds);
      // The upload the sound was mixed into isn't posted itself.
      if (withSound && saved) try { unlinkSync(saved.path); } catch {}
      runner.tick();
      return { postId };
    } catch (err) {
      if (saved) try { unlinkSync(saved.path); } catch {}
      if (mixed) try { unlinkSync(mixed); } catch {}
      if (err instanceof DuplicateError) return reply.code(409).send({ error: err.message, duplicate: true });
      return reply.code(400).send({ error: (err as Error).message });
    }
  });

  app.get("/api/posts", async () => store.recentPosts().map((p) => postView(store, p)));

  // A photo post from the window: image resources of one account set, in order, to TikTok, Instagram, Facebook and X.
  app.post<{ Body: Record<string, unknown> }>("/api/photo-posts", async (req, reply) => {
    const b = req.body ?? {};
    let mixed: string | undefined;
    try {
      const ids = b.resourceIds;
      if (!Array.isArray(ids) || !ids.every((n) => Number.isInteger(n))) throw new Error("resourceIds must be a list of resource ids");
      const accountIds = b.accounts;
      if (!Array.isArray(accountIds) || !accountIds.every((n) => Number.isInteger(n))) throw new Error("accounts must be a list of account ids");
      for (const k of ["caption", "title"] as const) if (b[k] !== undefined && typeof b[k] !== "string") throw new Error(`${k} must be a string`);
      const setId = setIdFrom(store, b.setId);
      if (typeof setId === "string") throw new Error(setId);
      const photos = photoSetFrom(resources, setId, ids as number[], b.coverIndex === undefined ? 0 : Number(b.coverIndex));
      if (typeof photos === "string") throw new Error(photos);
      // With a sound, the photos become a slideshow video with that soundtrack, posted as a video (platforms take no
      // audio with a photo carousel).
      const sound = soundField(b.sound);
      if (sound) {
        const soundFile = soundPath(sound);
        if (typeof b.caption !== "string" || !b.caption.trim()) throw new Error("write a caption for a photo post");
        mixed = join(dataDir, "uploads", `${randomToken(12)}-slideshow.mp4`);
        await photoSlideshow(photos.items.map((i) => i.path), soundFile, mixed);
        const draft: Draft = {
          caption: b.caption, title: (b.title as string | undefined) ?? "", sourcePath: mixed, sha256: await hashFile(mixed),
          accountIds: accountIds as number[], tiktok: b.tiktok && typeof b.tiktok === "object" ? (b.tiktok as TikTokOptions) : null,
          scheduledAt: parseSchedule(b.scheduledAt), captionTopic: null,
        };
        await checkDraft(store, publishers, draft, b.allowDuplicate === true);
        const postId = store.createPost({ ...draft, origin: "window" }, draft.accountIds);
        mixed = undefined; // the post owns it now
        runner.tick();
        return { postId };
      }
      const draft: Draft = {
        caption: (b.caption as string | undefined) ?? "",
        title: (b.title as string | undefined) ?? "",
        sourcePath: photos.items[0].path,
        sha256: photoSetSha(photos),
        accountIds: accountIds as number[],
        tiktok: b.tiktok && typeof b.tiktok === "object" ? (b.tiktok as TikTokOptions) : null,
        scheduledAt: parseSchedule(b.scheduledAt),
        captionTopic: null,
        photos,
      };
      await checkDraft(store, publishers, draft, b.allowDuplicate === true);
      const postId = store.createPost({ ...draft, origin: "window" }, draft.accountIds);
      runner.tick();
      return { postId };
    } catch (err) {
      if (mixed) try { unlinkSync(mixed); } catch {}
      if (err instanceof DuplicateError) return reply.code(409).send({ error: err.message, duplicate: true });
      return reply.code(400).send({ error: (err as Error).message });
    }
  });

  // The sound library (the folder chosen in Setup): what New Post's and the campaigns' Sound pickers offer.
  app.get("/api/sounds", async () => ({ dir: config.soundsDir, sounds: soundLibrary().map((s) => ({ name: s.name })) }));
  app.get<{ Params: { "*": string } }>("/api/sounds/file/*", async (req, reply) => {
    const s = soundLibrary().find((x) => x.name === req.params["*"]);
    if (!s) return reply.code(404).send({ error: "no such sound" });
    const ext = s.path.slice(s.path.lastIndexOf(".") + 1).toLowerCase();
    const types: Record<string, string> = { mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/mp4", aac: "audio/aac", ogg: "audio/ogg", flac: "audio/flac" };
    return sendFile(req, reply, s.path, types[ext] ?? "application/octet-stream");
  });

  // The Calendar tab: what goes out between two times (ms), at most about six weeks at once, campaigns' plans included.
  // With only=campaign, just the campaigns' videos that aren't a post yet (Upcoming lists them under its posts).
  const campaignStore = campaigns?.campaigns ?? new CampaignStore(store);
  app.get<{ Querystring: { from?: string; to?: string; only?: string } }>("/api/calendar", async (req, reply) => {
    const [from, to] = [Number(req.query.from), Number(req.query.to)];
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || to - from > 45 * 86_400_000) {
      return reply.code(400).send({ error: "from and to are times in ms, at most 45 days apart" });
    }
    const makingTaskId = campaigns?.making?.()?.taskId;
    if (req.query.only === "campaign") return { entries: campaignPlan(store, campaignStore, from, to, Date.now(), makingTaskId).sort((a, b) => a.at - b.at || a.key.localeCompare(b.key)) };
    return { entries: calendar(store, from, to, campaignStore, Date.now(), makingTaskId) };
  });

  // ---- edits: made in the background, previewed and approved here before they can be posted ----

  app.post("/api/edits", async (req, reply) => {
    const fields: Record<string, string> = {};
    let saved: { path: string; sha256: string } | undefined;
    try {
      for await (const part of req.parts()) {
        if (part.type === "file") {
          saved = await saveUpload(part.file, part.filename);
          if (part.file.truncated) throw new Error("file is larger than 4 GB");
        } else {
          fields[part.fieldname] = String(part.value);
        }
      }
      const settings = parseEditSettings(fields.settings ? JSON.parse(fields.settings) : undefined);
      if (!saved && !isSlideshow(settings)) throw new Error("attach a video file");
      const setId = setIdFrom(store, fields.setId);
      if (typeof setId === "string") throw new Error(setId);
      const made = await createEditFor(store, resources, { source: saved ?? null, settings, setId, refs: parseRefs(fields.resources ? JSON.parse(fields.resources) : undefined) });
      if (typeof made === "string") throw new Error(made);
      // The same file and settings were edited before: keep that edit and drop this copy.
      if (saved && made.sourcePath !== saved.path) try { unlinkSync(saved.path); } catch {}
      return { editId: made.id };
    } catch (err) {
      if (saved) try { unlinkSync(saved.path); } catch {}
      return reply.code(400).send({ error: (err as Error).message });
    }
  });

  app.get<{ Params: { id: string } }>("/api/edits/:id", async (req, reply) => {
    const edit = store.edit(Number(req.params.id));
    if (!edit) return reply.code(404).send({ error: "no such edit" });
    return editView(store, publishers, edit);
  });

  const sendVideo = (req: FastifyRequest, reply: FastifyReply, path: string) => sendFile(req, reply, path, "video/mp4");

  registerResourceRoutes(app, store, resources);
  registerExternalRoutes(app, store, external);
  registerOverlayRoutes(app, store);
  registerGameplayRoutes(app, store, options.voiceStudio);
  registerPhotoStyleRoutes(app, store, { resources, gpu: producer ? (fn, o) => producer.waitForGpu(fn, o) : (fn) => fn(), ...(options.photoStyleJobs ? { jobs: options.photoStyleJobs } : {}) });

  // ---- editing styles: the built-in ones and the ones the user adds, each with a thumbnail ----

  // The Editing Styles tab's list, with Fancy's note on which graphics will fall back (null when none will).
  app.get("/api/styles", async () => {
    const toolNote = await fancyToolNoteNow();
    return { styles: styleViews().map((s) => (s.id === "fancy" && s.builtIn ? { ...s, toolNote } : s)) };
  });

  app.get<{ Params: { id: string } }>("/api/styles/:id/thumbnail", async (req, reply) => {
    const style = styleById(store, req.params.id);
    if (!style) return reply.code(404).send({ error: "no such editing style" });
    const t = thumbnail(style);
    return reply.type(t.type).header("cache-control", "no-cache").send(t.body);
  });

  // What a style with these steps would look like, for the Add form before it's saved: ?captions=0&punchIn=1...
  app.get<{ Querystring: Record<string, string> }>("/api/styles/thumbnail-preview", async (req, reply) => {
    const steps = Object.fromEntries(STYLE_STEPS.map((s) => [s.key, req.query[s.key] !== "0"])) as Parameters<typeof thumbnailSvg>[0];
    return reply.type("image/svg+xml").send(thumbnailSvg(steps));
  });

  // A new style: name, description, steps (JSON of true/false), makeDefault ("true"), and an optional thumbnail image.
  app.post("/api/styles", async (req, reply) => {
    const fields: Record<string, string> = {};
    let image: Buffer | undefined;
    try {
      for await (const part of req.parts()) {
        if (part.type === "file") {
          const chunks: Buffer[] = [];
          let size = 0;
          for await (const chunk of part.file) {
            size += chunk.length;
            if (size > MAX_THUMBNAIL_BYTES) throw new Error("the thumbnail is larger than 5 MB");
            chunks.push(chunk);
          }
          if (size) image = Buffer.concat(chunks);
        } else {
          fields[part.fieldname] = String(part.value);
        }
      }
      let steps: unknown;
      try { steps = fields.steps ? JSON.parse(fields.steps) : undefined; } catch { throw new Error("steps must be JSON"); }
      let layers: unknown;
      try { layers = fields.layers ? JSON.parse(fields.layers) : undefined; } catch { throw new Error("layers must be JSON"); }
      const imageProblem = image ? thumbnailProblem(image) : null;
      if (imageProblem) throw new Error(imageProblem);
      const shown = tagFieldProblem(store, "shown", fields.description ?? "", defaultSetId(store));
      if (shown) throw new Error(shown);
      const made = createStyle(store, { name: fields.name ?? "", description: fields.description, steps: steps as never, layers });
      if (typeof made === "string") throw new Error(made);
      if (image) saveThumbnail(made.id, image);
      if (fields.makeDefault === "true") setDefaultStyle(store, made.id);
      return { id: made.id, name: made.name, token: styleToken(made) };
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  });

  // Replaces a custom style's overlay layers: { layers: [...] }; an empty list removes them.
  app.put<{ Params: { id: string }; Body: { layers?: unknown } }>("/api/styles/:id/layers", async (req, reply) => {
    const made = setStyleLayers(store, req.params.id, (req.body ?? {}).layers);
    if (typeof made === "string") return reply.code(made === "no such editing style" ? 404 : 400).send({ error: made });
    return styleViews().find((s) => s.id === made.id);
  });

  app.delete<{ Params: { id: string } }>("/api/styles/:id", async (req, reply) => {
    const error = deleteStyle(store, req.params.id);
    if (error) return reply.code(error === "no such editing style" ? 404 : 400).send({ error });
    return { ok: true };
  });

  app.get<{ Params: { id: string } }>("/api/styles/:id/sample.mp4", async (req, reply) => {
    const style = styleById(store, req.params.id);
    if (!style || !hasSample(style.id)) return reply.code(404).send({ error: "that style has no sample video yet" });
    return sendVideo(req, reply, sampleVideoPath(style.id));
  });

  app.get<{ Params: { id: string } }>("/api/edits/:id/video", async (req, reply) => {
    const edit = store.edit(Number(req.params.id));
    if (!edit?.outputPath || !existsSync(edit.outputPath)) return reply.code(404).send({ error: "the edit isn't ready" });
    return sendVideo(req, reply, edit.outputPath);
  });

  // ---- reviews: what agents asked to post, decided here ----

  app.get("/api/reviews", async () => ({
    pending: reviews.reviews.inState("preparing", "pending").map((r) => {
      const extras = reviews.editExtras(r);
      return {
        ...reviews.view(r),
        videoUrl: r.state === "pending" && !r.draft.photos ? `/api/reviews/${r.id}/video` : null,
        photoUrls: r.state === "pending" && r.draft.photos ? r.draft.photos.items.map((_, i) => `/api/reviews/${r.id}/photos/${i}`) : null,
        notes: extras.notes,
        coverUrl: extras.coverPath ? `/api/reviews/${r.id}/cover` : null,
      };
    }),
    recent: reviews.reviews.recent(10).filter((r) => r.state !== "preparing" && r.state !== "pending").map((r) => reviews.view(r)),
    /** redos an agent should be making that no agent has read yet: the window tells the user */
    unpicked: reviews.unpicked().map(({ review: r, message }) => ({ id: r.id, message })),
  }));

  app.get<{ Params: { id: string } }>("/api/reviews/:id/video", async (req, reply) => {
    const path = reviews.reviews.get(Number(req.params.id))?.masterPath;
    if (!path || !existsSync(path)) return reply.code(404).send({ error: "the review's video isn't ready" });
    return sendVideo(req, reply, path);
  });

  // A photo review's images, by their place in the post; only the paths the review itself names.
  app.get<{ Params: { id: string; index: string } }>("/api/reviews/:id/photos/:index", async (req, reply) => {
    const item = reviews.reviews.get(Number(req.params.id))?.draft.photos?.items[Number(req.params.index)];
    if (!item || !existsSync(item.path)) return reply.code(404).send({ error: "no such photo" });
    const mime = resources.get(item.resourceId)?.mime;
    return reply.type(mime?.startsWith("image/") ? mime : "image/jpeg").send(readFileSync(item.path));
  });

  // Serves only the cover saved on an edit-subject review's edit, while its file exists; never a path from the request.
  app.get<{ Params: { id: string } }>("/api/reviews/:id/cover", async (req, reply) => {
    const r = reviews.reviews.get(Number(req.params.id));
    const path = r ? reviews.editExtras(r).coverPath : null;
    if (!path) return reply.code(404).send({ error: "this review has no cover" });
    return reply.type("image/jpeg").send(readFileSync(path));
  });

  type DecisionBody = { Params: { id: string }; Body: { reason?: unknown; note?: unknown; atSec?: unknown } };
  const decisionFrom = (body: DecisionBody["Body"] | undefined) => ({
    via: "window" as const,
    reason: isReason(body?.reason) ? body.reason : null,
    note: typeof body?.note === "string" && body.note.trim() ? body.note.trim().slice(0, 2000) : null,
    atSec: typeof body?.atSec === "number" && Number.isFinite(body.atSec) && body.atSec >= 0 ? body.atSec : null,
  });
  const decided = (reply: FastifyReply, outcome: { ok: boolean; message: string; review?: any }) =>
    outcome.ok ? { ok: true, message: outcome.message, review: outcome.review && reviews.view(outcome.review) } : reply.code(409).send({ error: outcome.message });

  app.post<DecisionBody>("/api/reviews/:id/approve", async (req, reply) => decided(reply, await reviews.approve(Number(req.params.id), { via: "window" })));
  app.post<DecisionBody>("/api/reviews/:id/reject", async (req, reply) => decided(reply, await reviews.reject(Number(req.params.id), decisionFrom(req.body))));
  app.post<DecisionBody>("/api/reviews/:id/redo", async (req, reply) => decided(reply, await reviews.redo(Number(req.params.id), decisionFrom(req.body))));

  // ---- productions: previews an agent downloads to show the user (same host check as /mcp) ----

  const productionFile = (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply, pick: "previewPath" | "thumbPath" | "outputPath") => {
    const refused = trustedRequest(req);
    if (refused) { reply.code(403).send({ error: refused }); return null; }
    const path = producer?.productions.get(Number(req.params.id))?.[pick];
    if (!path || !existsSync(path)) { reply.code(404).send({ error: "the production isn't ready" }); return null; }
    return path;
  };
  app.get<{ Params: { id: string } }>("/api/productions/:id/preview.mp4", async (req, reply) => {
    const path = productionFile(req, reply, "previewPath");
    return path ? sendVideo(req, reply, path) : reply;
  });
  app.get<{ Params: { id: string } }>("/api/productions/:id/final.mp4", async (req, reply) => {
    const path = productionFile(req, reply, "outputPath");
    return path ? sendVideo(req, reply, path) : reply;
  });
  app.get<{ Params: { id: string } }>("/api/productions/:id/thumb.jpg", async (req, reply) => {
    const path = productionFile(req, reply, "thumbPath");
    return path ? reply.type("image/jpeg").send(createReadStream(path)) : reply;
  });

  app.put<{ Params: { id: string } }>("/api/edits/:id/approve", async (req, reply) => {
    const edit = store.edit(Number(req.params.id));
    if (!edit) return reply.code(404).send({ error: "no such edit" });
    if (edit.state !== "ready") return reply.code(409).send({ error: "the edit isn't finished yet" });
    store.approveEdit(edit.id);
    return { ok: true };
  });

  app.patch<{ Params: { id: string }; Body: { scheduledAt?: unknown; caption?: unknown; title?: unknown; useOriginal?: unknown } }>("/api/posts/:id", async (req, reply) => {
    const id = Number(req.params.id);
    const post = store.post(id);
    if (!post) return reply.code(404).send({ error: "no such post" });
    const body = req.body ?? {};
    if (body.useOriginal === true) {
      if (post.requireEdit) return reply.code(409).send({ error: "this Drive video posts its edit; to post a Drive video as uploaded, end its name with _RAW" });
      if (!store.setPostEdit(id, null)) return reply.code(409).send({ error: "this post has already started going out" });
      return { ok: true };
    }
    if (body.caption !== undefined || body.title !== undefined) {
      const caption = String(body.caption ?? post.caption);
      const title = String(body.title ?? post.title);
      const mention = captionProblem(caption);
      if (mention) return reply.code(400).send({ error: mention });
      const problems = store.jobsForPost(id).flatMap((j) => {
        const account = store.account(j.accountId);
        const reason = account && publishers[j.platform].validate({ ...post, caption: postedCaption(caption), title }, account);
        return reason ? [`${publishers[j.platform].label} (${account!.name}): ${reason}`] : [];
      });
      if (problems.length) return reply.code(400).send({ error: problems.join("\n") });
      if (!store.updatePostText(id, caption, title)) return reply.code(409).send({ error: "this post has already started going out" });
      return { ok: true };
    }
    let at: number | null;
    try {
      at = parseSchedule(req.body?.scheduledAt);
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
    const moved = store.reschedulePost(id, at);
    if (!moved) return reply.code(409).send({ error: "this post has already started going out" });
    runner.tick();
    return { ok: true, moved };
  });

  app.delete<{ Params: { id: string } }>("/api/posts/:id", async (req, reply) => {
    const id = Number(req.params.id);
    if (!store.post(id)) return reply.code(404).send({ error: "no such post" });
    const { cancelled, orphanedSource } = store.cancelPost(id);
    if (!cancelled) return reply.code(409).send({ error: "this post has already started going out" });
    if (orphanedSource) try { unlinkSync(orphanedSource); } catch {}
    return { ok: true, cancelled };
  });

  app.post<{ Params: { id: string } }>("/api/jobs/:id/retry", async (req, reply) => {
    const refused = store.retryJob(Number(req.params.id));
    if (refused) return reply.code(409).send({ error: refused });
    runner.tick();
    return { ok: true };
  });

  // ---- Google Drive: the watched folder, and what became of each file in it ----

  /** A posted-to Drive video's state from its post's uploads ("failed" shows as Not posted). */
  const driveOutcome = (jobs: Parameters<typeof postOutcome>[0]) => {
    const o = postOutcome(jobs);
    return o === null || o === "scheduled" ? "scheduled" : o;
  };
  const driveView = () => {
    const conn = store.driveConnection();
    const watched = external.watched();
    return {
      configured: isConfigured("youtube"),
      connected: Boolean(conn),
      email: conn?.email ?? null,
      /** whether any External Resources folder row is watched */
      watching: Boolean(conn) && watched.length > 0,
      folderId: watched[0]?.folderId ?? null,
      folderUrl: watched[0]?.link ?? null,
      error: conn?.error ?? null,
      // A scheduled video's status follows its post once that starts going out: Posting…, Posted, Partially Posted, Not posted.
      files: store.driveFiles(500).map((f) => ({
        id: f.driveId, name: f.name, state: f.state === "scheduled" && f.postId !== null ? driveOutcome(store.jobsForPost(f.postId)) : f.state, scheduledAt: f.scheduledAt, note: f.note,
        postId: f.postId, editId: f.editId, reviewId: f.reviewId, title: f.title, caption: f.caption, createdAt: f.createdAt,
        slug: f.externalId ? external.get(f.externalId)?.slug ?? null : null,
      })),
    };
  };

  app.get("/api/drive", async () => driveView());

  app.put<{ Body: { folder?: unknown } }>("/api/drive", async (req, reply) => {
    const body = req.body ?? {};
    if (body.folder !== undefined) {
      if (!store.driveConnection()) return reply.code(400).send({ error: "connect Google Drive first" });
      const folderId = folderIdFrom(String(body.folder ?? ""));
      if (!folderId) return reply.code(400).send({ error: "paste the folder's link, like https://drive.google.com/drive/folders/…" });
      // The folder is the External Resources row defaultgoogledrive, watched.
      const link = `https://drive.google.com/drive/folders/${folderId}`;
      const had = external.bySlug(DEFAULT_DRIVE_SLUG);
      const row = had ? external.update(had.id, { type: "folder", link }) : external.add({ type: "folder", slug: DEFAULT_DRIVE_SLUG, link });
      if (typeof row === "string") return reply.code(400).send({ error: row });
      const on = external.update(row.id, { watch: true });
      if (typeof on === "string") return reply.code(400).send({ error: on });
    }
    if (body.folder !== undefined) void drive?.poll().catch((err) => console.error(`drive poll: ${(err as Error).message}`));
    return driveView();
  });

  app.delete("/api/drive", async () => {
    store.deleteDriveConnection();
    return { ok: true };
  });

  app.post("/api/drive/sync", async (_req, reply) => {
    if (!drive) return reply.code(503).send({ error: "Drive isn't running" });
    if (!store.driveConnection() || !external.watched().length) return reply.code(400).send({ error: "connect Google Drive and watch a folder in External Resources first" });
    try {
      const result = await drive.sync();
      if (!result) return reply.code(502).send({ error: store.driveConnection()?.error ?? "FreePoster couldn't read the Drive folder; try again in a moment" });
      return { ...result, view: driveView() };
    } catch (err) {
      return reply.code(502).send({ error: `couldn't reach Google Drive: ${(err as Error).message}` });
    }
  });

  app.post<{ Params: { id: string } }>("/api/drive/files/:id/retry-edit", async (req, reply) => {
    if (store.driveFile(req.params.id)?.state !== "edit_failed") return reply.code(409).send({ error: "only files whose edit failed can be retried" });
    void drive?.intake.retryEdit(req.params.id);
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>("/api/drive/files/:id/review-again", async (req, reply) => {
    if (store.driveFile(req.params.id)?.state !== "unreviewed") return reply.code(409).send({ error: "only files whose review ended without a decision can be sent again" });
    void drive?.intake.reviewAgain(req.params.id);
    return { ok: true };
  });

  registerAnalyticsRoutes(app, store);
  registerCampaignRoutes(app, store, campaigns);
  registerPluginRoutes(app, store, runner.pluginBusy);
  // The server is stateless, so the agent's name for the Autorun log is the latest one an agent gave (MCP initialize, or the API's x-freeposter-agent header).
  let agentName = "agent";
  const setAgent = (n: string) => { agentName = n; };
  const tools = mcpTools(store, runner, publishers, reviews, producer, reviewChannel, campaigns, () => agentName);
  registerMcp(app, tools, setAgent);
  registerAgentApi(app, tools, setAgent);

  return app;
}
