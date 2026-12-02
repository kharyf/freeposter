// The overlay building blocks over HTTP, for the browser editor: the shared image library, fonts, the built-in
// presets, and a one-frame exact preview (the same ffmpeg drawing that burns layers into a real edit).
// The library is one for the whole app, so nothing here is keyed by account set.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { randomUUID } from "node:crypto";
import { readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codeDir } from "../../config.ts";
import type { Store } from "../../db.ts";
import { DEFAULT_EDIT } from "../settings.ts";
import { addFont, deleteFont, listFonts, MAX_FONT_BYTES, fontsDir } from "./fonts.ts";
import type { Fetcher } from "./emoji.ts";
import { parseLayers, parseOverlayText } from "./layers.ts";
import { addAsset, assetPath, deleteAsset, listAssets, MAX_ASSET_BYTES } from "./library.ts";
import { renderPreviewFrame } from "./render.ts";

// In the installed app templates are unpacked beside app.asar, like the Fancy ones.
const presetsFile = () => join(codeDir.replace(/app\.asar$/, "app.asar.unpacked"), "templates", "overlays", "presets.json");

/** The first uploaded file and the text fields beside it. Stops reading once the file passes `limit` bytes. */
async function readUpload(req: FastifyRequest, limit: number, what: string): Promise<{ bytes: Buffer; filename: string; fields: Record<string, string> }> {
  const fields: Record<string, string> = {};
  let bytes: Buffer | null = null;
  let filename = "";
  for await (const part of req.parts()) {
    if (part.type === "file") {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of part.file) {
        size += chunk.length;
        if (size > limit) throw new Error(`${what} is bigger than ${limit / 1024 / 1024} MB`);
        chunks.push(chunk);
      }
      if (!bytes) { bytes = Buffer.concat(chunks); filename = part.filename; }
    } else {
      fields[part.fieldname] = String(part.value);
    }
  }
  if (!bytes?.length) throw new Error(`choose ${what} to upload`);
  return { bytes, filename, fields };
}

/** `fetcher` replaces the emoji download, so a test can make one fail. */
export function registerOverlayRoutes(app: FastifyInstance, store: Store, o: { fetcher?: Fetcher } = {}): void {
  // A deleted image drops out of the list but keeps its file, and the file is served still: it is named by its
  // content, so edits and styles that already use it keep their previews.
  const livePath = (sha: unknown) => (typeof sha === "string" ? assetPath(sha) : null);
  const fail = (reply: FastifyReply, err: unknown) => reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });

  app.get("/api/overlays/assets", async () => ({
    assets: listAssets(store).map((a) => ({ ...a, url: `/api/overlays/assets/${a.sha256}` })),
  }));

  app.post("/api/overlays/assets", async (req, reply) => {
    try {
      const { bytes, filename, fields } = await readUpload(req, MAX_ASSET_BYTES, "the image");
      const made = await addAsset(store, fields.name?.trim() || filename, bytes);
      if (typeof made === "string") throw new Error(made);
      return made;
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get<{ Params: { sha: string } }>("/api/overlays/assets/:sha", async (req, reply) => {
    const path = livePath(req.params.sha);
    if (!path) return reply.code(404).send({ error: "no such image" });
    // Named by its content hash, so a given URL never changes.
    return reply.type(path.endsWith(".webp") ? "image/webp" : "image/png").header("cache-control", "public, max-age=31536000, immutable").send(readFileSync(path));
  });

  app.delete<{ Params: { sha: string } }>("/api/overlays/assets/:sha", async (req, reply) => {
    if (!deleteAsset(store, req.params.sha)) return reply.code(404).send({ error: "no such image" });
    return { ok: true };
  });

  app.get("/api/overlays/fonts", async () => ({
    fonts: listFonts().map((f) => ({ ...f, url: `/api/overlays/fonts/${encodeURIComponent(f.file)}` })),
  }));

  app.post("/api/overlays/fonts", async (req, reply) => {
    try {
      const { bytes, filename, fields } = await readUpload(req, MAX_FONT_BYTES, "the font");
      const made = addFont(fields.name?.trim() || filename, bytes);
      if (typeof made === "string") throw new Error(made);
      return made;
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get<{ Params: { file: string } }>("/api/overlays/fonts/:file", async (req, reply) => {
    // Only what listFonts lists, so no name can reach outside the fonts folder.
    const font = listFonts().find((f) => f.file === req.params.file);
    if (!font) return reply.code(404).send({ error: "no such font" });
    return reply.type(/\.otf$/i.test(font.file) ? "font/otf" : "font/ttf").header("cache-control", "public, max-age=3600").send(readFileSync(join(fontsDir(), font.file)));
  });

  app.delete<{ Params: { file: string } }>("/api/overlays/fonts/:file", async (req, reply) => {
    if (!deleteFont(req.params.file)) return reply.code(404).send({ error: "no such font, or it ships with FreePoster" });
    return { ok: true };
  });

  // Served as written: the frame-png preset has an empty asset on purpose, which the editor fills from the library.
  app.get("/api/overlays/presets", async (_req, reply) => reply.type("application/json").send(readFileSync(presetsFile(), "utf8")));

  // One preview at a time: each is an ffmpeg run, and a burst of them (or a stuck one) shouldn't pile up on the machine.
  let previewing = false;
  app.post<{ Body: { layers?: unknown; overlayText?: unknown; t?: unknown; background?: { assetSha?: unknown } } }>("/api/overlays/preview", async (req, reply) => {
    if (previewing) return reply.code(429).send({ error: "a preview is already being made; try again in a moment" });
    previewing = true;
    const body = req.body ?? {};
    let out: string | null = null;
    try {
      const layers = parseLayers(body.layers ?? []);
      const overlayText = body.overlayText === undefined ? undefined : parseOverlayText(body.overlayText);
      const asked = body.t === undefined ? 0 : Number(body.t);
      if (!Number.isFinite(asked) || asked < 0) throw new Error("t must be seconds, 0 or more");
      // The background is always a still, so the frame is built by running the looped pictures up to t: the cost
      // grows with t. Nothing is drawn past the last layer's end (3 s for a layer with no end, as the renderer
      // assumes), so t is held to just after that, and to 10 minutes whatever the layers say.
      const lastShown = Math.max(0, ...layers.map((l) => l.end ?? l.start + 3));
      const t = Math.min(asked, lastShown + 3, 600);
      let background: string | null = null;
      const sha = body.background?.assetSha;
      if (sha !== undefined) {
        background = livePath(sha);
        if (!background) throw new Error("background.assetSha is not an image in the library");
      }
      out = join(tmpdir(), `overlay-preview-${randomUUID()}.png`);
      const { notes } = await renderPreviewFrame({ ...DEFAULT_EDIT, layers, ...(overlayText ? { overlayText } : {}) }, background, t, out, o);
      // Notes can hold emoji, which an HTTP header can't carry as is: the header is encodeURIComponent(JSON.stringify(notes)),
      // so a client reads it with JSON.parse(decodeURIComponent(value)).
      return reply.type("image/png").header("x-overlay-notes", encodeURIComponent(JSON.stringify(notes))).header("cache-control", "no-store").send(readFileSync(out));
    } catch (err) {
      return fail(reply, err);
    } finally {
      if (out) try { unlinkSync(out); } catch { /* none was written */ }
      previewing = false;
    }
  });
}
