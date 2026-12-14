// Setup's Pure Gameplay voice block: VoiceStudio's state, KittenTTS's voices, which ones may be used, a preview of
// each, and installing the KittenTTS model when it's missing.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { trustedRequest } from "../../api/guard.ts";
import type { Store } from "../../db.ts";
import { allowedVoices, setAllowedVoices } from "./voices.ts";
import { cliPath, KITTEN_MODEL, kittenPresets, kittenReady, runCli, speakLine, vsStatus, type RunCli } from "./voicestudio.ts";

export interface VoiceStudioDeps {
  /** the VoiceStudio CLI (fixtures in tests); default: the one at cliPath */
  run?: RunCli;
  speak?: typeof speakLine;
}

export const PREVIEW_LINE = "Tap to play. Download it free today.";
const CLI_PATH_PREF = "gameplay.cliPath";

export function registerGameplayRoutes(app: FastifyInstance, store: Store, deps: VoiceStudioDeps = {}) {
  const run = (): RunCli => deps.run ?? runCli(cliPath(store));
  const speak = deps.speak ?? speakLine;

  app.get("/api/gameplay/voice", async () => {
    const r = run();
    const status = await vsStatus(r);
    const ready = "url" in status ? await kittenReady(r) : { ok: false, problem: status.problem };
    let presets: string[] = [];
    try { presets = "url" in status ? await kittenPresets(r) : []; } catch {}
    return { cliPath: cliPath(store), status, ready, presets, ...allowedVoices(store) };
  });

  app.put<{ Body: { voices?: unknown; defaultVoice?: unknown; cliPath?: unknown } }>("/api/gameplay/voice", async (req, reply) => {
    const refused = trustedRequest(req);
    if (refused) return reply.code(403).send({ error: refused });
    const body = req.body ?? {};
    if (body.cliPath !== undefined) {
      if (typeof body.cliPath !== "string") return reply.code(400).send({ error: "cliPath must be text" });
      store.setPref(CLI_PATH_PREF, body.cliPath.trim() || null);
    }
    if (body.voices !== undefined) {
      let presets: string[];
      try { presets = await kittenPresets(run()); } catch (err) { return reply.code(400).send({ error: (err as Error).message }); }
      const problem = setAllowedVoices(store, presets, { voices: body.voices, defaultVoice: body.defaultVoice });
      if (problem) return reply.code(400).send({ error: problem });
    }
    return { ok: true, cliPath: cliPath(store), ...allowedVoices(store) };
  });

  app.post<{ Body: { voice?: unknown } }>("/api/gameplay/voice/preview", async (req, reply) => {
    const refused = trustedRequest(req);
    if (refused) return reply.code(403).send({ error: refused });
    const voice = req.body?.voice;
    if (typeof voice !== "string" || !voice) return reply.code(400).send({ error: "voice is required" });
    const status = await vsStatus(run(), { start: true });
    if (!("url" in status)) return reply.code(503).send({ error: status.problem });
    const dir = mkdtempSync(join(tmpdir(), "freeposter-voice-"));
    try {
      const { path } = await speak(status.url, PREVIEW_LINE, voice, join(dir, "preview.wav"));
      return reply.type("audio/wav").send(readFileSync(path));
    } catch (err) {
      return reply.code(502).send({ error: (err as Error).message });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  app.post("/api/gameplay/voice/install", async (req, reply) => {
    const refused = trustedRequest(req);
    if (refused) return reply.code(403).send({ error: refused });
    try {
      // The Setup button names the model's Apache-2.0 license: pressing it is the user's acceptance.
      return { ok: true, result: JSON.parse(await run()(["models", "install", "--accept-license", KITTEN_MODEL])) };
    } catch (err) {
      return reply.code(502).send({ error: (err as Error).message });
    }
  });
}
