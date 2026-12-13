import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseEnv } from "node:util";
import type { Platform } from "./types.ts";

/** True in the installed desktop app; `electron build/app` during development sets process.defaultApp. */
export const packaged = Boolean(process.versions.electron) && !(process as { defaultApp?: boolean }).defaultApp;

/**
 * Where public/ lives. Running from source that's the checkout; the desktop app runs a bundle
 * (no import.meta there) with public/ copied next to it.
 */
export const codeDir = import.meta.dirname ? resolve(import.meta.dirname, "..") : __dirname;

/**
 * Two editions live side by side on one computer, each with its own settings, data, port and window:
 * - the installed app (the one you use): %APPDATA%\FreePoster, port 4400;
 * - a source checkout (`npm start`, `npm run desktop`, tests): %APPDATA%\FreePoster-dev, port 4401.
 * So developing never touches the accounts, posts and key the installed app runs on. `npm run dev:copy-home`
 * makes the development folder a copy of the installed one when real data is needed, on purpose.
 */
export const edition = packaged ? "installed" : "dev";
export const DEFAULT_PORT = packaged ? 4400 : 4401;
/** "FreePoster", or "FreePoster (dev)" for a source checkout: window titles, the tray and dialogs. */
export const appLabel = packaged ? "FreePoster" : "FreePoster (dev)";

/** The settings-and-data folder for an edition. FREEPOSTER_HOME overrides it (tests use it to keep theirs apart). */
export function homeFor(installed: boolean, env: NodeJS.Dict<string> = process.env): string {
  return env.FREEPOSTER_HOME?.trim() || join(env.APPDATA || homedir(), installed ? "FreePoster" : "FreePoster-dev");
}

const root = homeFor(packaged);

export const envFile = join(root, ".env");
export const dataDir = join(root, "data");
mkdirSync(join(dataDir, "uploads"), { recursive: true });
mkdirSync(join(dataDir, "renders"), { recursive: true });
mkdirSync(join(dataDir, "edits"), { recursive: true });
mkdirSync(join(dataDir, "models"), { recursive: true });
mkdirSync(join(dataDir, "productions"), { recursive: true });
mkdirSync(join(dataDir, "sfx"), { recursive: true });
mkdirSync(join(dataDir, "reviews"), { recursive: true });

/** Every key the setup screen may write to .env. Secrets are never sent back to the browser. */
export const SETTINGS = {
  PORT: { secret: false },
  BASE_URL: { secret: false },
  REDIRECT_PAGE_URL: { secret: false },
  SITE_OWNER_NAME: { secret: false },
  SITE_CONTACT_EMAIL: { secret: false },
  SITE_GOVERNING_LAW: { secret: false },
  APP_PASSWORD: { secret: true },
  FFMPEG_PATH: { secret: false },
  FFPROBE_PATH: { secret: false },
  WHISPER_MODEL_PATH: { secret: false },
  CLAUDE_CODE_PATH: { secret: false },
  YOUTUBE_CLIENT_ID: { secret: false },
  YOUTUBE_CLIENT_SECRET: { secret: true },
  TIKTOK_CLIENT_KEY: { secret: false },
  TIKTOK_CLIENT_SECRET: { secret: true },
  FACEBOOK_APP_ID: { secret: false },
  FACEBOOK_APP_SECRET: { secret: true },
  X_CLIENT_ID: { secret: false },
  X_CLIENT_SECRET: { secret: true },
  META_GRAPH_VERSION: { secret: false },
  DAILY_CAP_YOUTUBE: { secret: false },
  DAILY_CAP_TIKTOK: { secret: false },
  DAILY_CAP_INSTAGRAM: { secret: false },
  DAILY_CAP_FACEBOOK: { secret: false },
  DAILY_CAP_X: { secret: false },
  X_MAX_CHARS: { secret: false },
  X_MAX_VIDEO_SECONDS: { secret: false },
  // Productions (HyperFrames, WanGP, Blender) and the agent's webhook. Agents never approve: the user does, on a review.
  NOTIFY_WEBHOOK_URL: { secret: false },
  NOTIFY_WEBHOOK_SECRET: { secret: true },
  HYPERFRAMES_CMD: { secret: false },
  WANGP_DIR: { secret: false },
  WANGP_MODEL: { secret: false },
  WANGP_SPEECH_MODEL: { secret: false },
  WANGP_AUDIO_MODEL: { secret: false },
  WANGP_PRESENTER_MODEL: { secret: false },
  WANGP_IMAGE_EDIT_MODEL: { secret: false },
  WANGP_IMAGE_MODEL: { secret: false },
  WANGP_TIMEOUT_MIN: { secret: false },
  BLENDER_PATH: { secret: false },
  CPU_LANE_CONCURRENCY: { secret: false },
  SHOT_RETENTION_DAYS: { secret: false },
  // The user's own sound library: the folder whose audio files New Post's and the campaigns' Sound pickers offer.
  SOUNDS_DIR: { secret: false },
  // Photo posts: the user's Cloudflare R2 bucket, served on a custom domain TikTok has verified.
  R2_ACCOUNT_ID: { secret: false },
  R2_ACCESS_KEY_ID: { secret: false },
  R2_SECRET_ACCESS_KEY: { secret: true },
  R2_BUCKET: { secret: false },
  R2_PUBLIC_URL: { secret: false },
  // PhonePoster: the folder of the sibling app that posts through a USB-connected phone (campaigns with Use PhonePoster on).
  PHONEPOSTER_DIR: { secret: false },
} as const;
export type SettingKey = keyof typeof SETTINGS;

// Values saved in .env win over the shell environment, so what the setup screen saves is what runs.
let fileVars: NodeJS.Dict<string> = {};
export const setting = (name: string, fallback = "") => fileVars[name]?.trim() || process.env[name]?.trim() || fallback;

/** "https://x.pages.dev" → "https://x.pages.dev/", the exact form platforms compare against; "off" = no page. */
function normalizePage(url: string) {
  if (!url || url.toLowerCase() === "off") return "";
  try { return new URL(url).href; } catch { return ""; }
}

/** "https://media.example.com/" → "https://media.example.com". "" for anything but https, and for *.r2.dev (TikTok can't verify it). */
export function normalizeR2Public(url: string): string {
  let u: URL;
  try { u = new URL(url.trim()); } catch { return ""; }
  if (u.protocol !== "https:" || /(^|\.)r2\.dev$/i.test(u.hostname)) return "";
  return u.href.replace(/\/+$/, "");
}

/** A whole number above zero, else the fallback. */
const positive = (raw: string, fallback: number) => {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
};

function build() {
  const port = Number(setting("PORT", String(DEFAULT_PORT)));
  return {
    root,
    port,
    baseUrl: setting("BASE_URL", `http://localhost:${port}`).replace(/\/$/, ""),
    appPassword: setting("APP_PASSWORD"),
    // Each user's own redirect page (made in setup's first step, from redirect-page/). "off" = BASE_URL callbacks.
    redirectPage: normalizePage(setting("REDIRECT_PAGE_URL")),
    redirectOff: setting("REDIRECT_PAGE_URL").toLowerCase() === "off",
    siteOwner: setting("SITE_OWNER_NAME"),
    siteEmail: setting("SITE_CONTACT_EMAIL"),
    // Named in the Terms' governing-law clause, like "the State of California, USA"; blank leaves the clause out.
    siteGoverningLaw: setting("SITE_GOVERNING_LAW"),
    ffmpeg: setting("FFMPEG_PATH", "ffmpeg"),
    ffprobe: setting("FFPROBE_PATH", "ffprobe"),
    whisperModel: setting("WHISPER_MODEL_PATH", join(dataDir, "models", "ggml-base.bin")),
    // Meta's URLs need the "v" ("/v24.0/..."); "24.0" alone gives Facebook's "Request Couldn't be Processed".
    graphVersion: setting("META_GRAPH_VERSION", "v24.0").replace(/^(?=\d)/, "v"),
    credentials: {
      youtube: { id: setting("YOUTUBE_CLIENT_ID"), secret: setting("YOUTUBE_CLIENT_SECRET") },
      tiktok: { id: setting("TIKTOK_CLIENT_KEY"), secret: setting("TIKTOK_CLIENT_SECRET") },
      // Instagram publishing goes through the same Meta app via Facebook Login for Business.
      instagram: { id: setting("FACEBOOK_APP_ID"), secret: setting("FACEBOOK_APP_SECRET") },
      facebook: { id: setting("FACEBOOK_APP_ID"), secret: setting("FACEBOOK_APP_SECRET") },
      x: { id: setting("X_CLIENT_ID"), secret: setting("X_CLIENT_SECRET") },
    } satisfies Record<Platform, { id: string; secret: string }>,
    dailyCap: {
      youtube: Number(setting("DAILY_CAP_YOUTUBE", "6")),
      tiktok: Number(setting("DAILY_CAP_TIKTOK", "15")),
      instagram: Number(setting("DAILY_CAP_INSTAGRAM", "50")),
      facebook: Number(setting("DAILY_CAP_FACEBOOK", "30")),
      x: Number(setting("DAILY_CAP_X", "50")),
    } satisfies Record<Platform, number>,
    r2: {
      accountId: setting("R2_ACCOUNT_ID"),
      accessKeyId: setting("R2_ACCESS_KEY_ID"),
      secretAccessKey: setting("R2_SECRET_ACCESS_KEY"),
      bucket: setting("R2_BUCKET"),
      publicUrl: normalizeR2Public(setting("R2_PUBLIC_URL")),
    },
    /** PhonePoster's folder; default: the PhonePoster checkout beside this one */
    phonePosterDir: setting("PHONEPOSTER_DIR", resolve(codeDir, "..", "PhonePoster")),
    /** the sound library folder chosen in Setup; blank = no sounds to pick from */
    soundsDir: setting("SOUNDS_DIR"),
    xMaxChars: Number(setting("X_MAX_CHARS", "280")),
    xMaxVideoSeconds: Number(setting("X_MAX_VIDEO_SECONDS", "140")),
    produce: {
      webhookUrl: setting("NOTIFY_WEBHOOK_URL"),
      webhookSecret: setting("NOTIFY_WEBHOOK_SECRET"),
      /** empty = FreePoster's own pinned HyperFrames install (tools.ts) */
      hyperframesCmd: setting("HYPERFRAMES_CMD"),
      /** empty = looked for (tools.ts) */
      wangpDir: setting("WANGP_DIR"),
      wangpModel: setting("WANGP_MODEL"),
      /** campaign voiceovers (text to speech), soundtracks and talking presenters; blank = not chosen */
      wangpSpeechModel: setting("WANGP_SPEECH_MODEL"),
      wangpAudioModel: setting("WANGP_AUDIO_MODEL"),
      wangpPresenterModel: setting("WANGP_PRESENTER_MODEL"),
      /** Photo Styles' edits; blank = qwen_image_edit_plus2_20B when WanGP has it (tools.ts) */
      wangpImageEditModel: setting("WANGP_IMAGE_EDIT_MODEL"),
      /** new subjects for campaign rows with a Photo Style (text to image); blank = flux_krea when WanGP has it (tools.ts) */
      wangpImageModel: setting("WANGP_IMAGE_MODEL"),
      wangpTimeoutMin: positive(setting("WANGP_TIMEOUT_MIN"), 30),
      /** empty = the newest blender.exe under Program Files (tools.ts) */
      blenderPath: setting("BLENDER_PATH"),
      cpuLane: positive(setting("CPU_LANE_CONCURRENCY"), 2),
      shotRetentionDays: positive(setting("SHOT_RETENTION_DAYS"), 14),
    },
  };
}

export const config = build();

/** Re-reads .env in place; callers keep their reference to `config`. */
export function reloadConfig() {
  fileVars = existsSync(envFile) ? parseEnv(readFileSync(envFile, "utf8")) : {};
  Object.assign(config, build());
}
reloadConfig();

/** Writes the given keys into .env, keeping every other line (and comment) as it was. */
export function saveSettings(values: Partial<Record<SettingKey, string>>) {
  let text = existsSync(envFile) ? readFileSync(envFile, "utf8") : "";
  for (const [key, raw] of Object.entries(values)) {
    const value = String(raw ?? "").replace(/[\r\n]/g, "").trim();
    // .env has no escapes: quote with whichever quote character the value does not contain.
    const quote = /[\s#"'`]/.test(value) ? ["'", '"', "`"].find((q) => !value.includes(q)) : "";
    if (quote === undefined) throw new Error(`${key} cannot contain all three quote characters`);
    const line = `${key}=${quote}${value}${quote}`;
    const re = new RegExp(`^${key}=.*$`, "m");
    text = re.test(text) ? text.replace(re, () => line) : `${text}${text && !text.endsWith("\n") ? "\n" : ""}${line}\n`;
  }
  writeFileSync(envFile, text, { mode: 0o600 });
  reloadConfig();
}

export const isLocalUrl = (url: string) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(url);
/** No redirect page yet, and the tunnel route isn't chosen: accounts can't be connected until setup's first step is done. */
export const needsRedirectPage = () => !config.redirectPage && !config.redirectOff;
export const redirectUri = (platform: Platform) => config.redirectPage || `${config.baseUrl}/callback/${platform}`;
export const isConfigured = (platform: Platform) =>
  Boolean(config.credentials[platform].id && config.credentials[platform].secret);
