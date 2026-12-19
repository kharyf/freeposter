// Photo Styles over HTTP: the saved styles, and making slides from a style and a photo.
import type { FastifyInstance, FastifyReply } from "fastify";
import { defaultSetId } from "../accounts.ts";
import { expandTextTags, tagFieldProblem } from "../resources/fields.ts";
import { readFileSync } from "node:fs";
import type { Store } from "../db.ts";
import { wangpImageEditModel } from "../produce/tools.ts";
import { PhotoStyleJobs, type JobDeps, type MakeInput } from "./jobs.ts";
import { addPhotoStyle, deletePhotoStyle, listPhotoStyles, updatePhotoStyle } from "./store.ts";

export function registerPhotoStyleRoutes(app: FastifyInstance, store: Store, deps: JobDeps & { jobs?: PhotoStyleJobs }): void {
  const jobs = deps.jobs ?? new PhotoStyleJobs(deps);
  const fail = (reply: FastifyReply, err: unknown, code = 400) => reply.code(code).send({ error: err instanceof Error ? err.message : String(err) });
  const noJob = (reply: FastifyReply) => reply.code(404).send({ error: "no such job" });

  /** A description shows a text resource's words for its @tag; only text resources can be tagged in it. */
  const shownProblem = (description: unknown) =>
    typeof description === "string" ? tagFieldProblem(store, "shown", description, defaultSetId(store)) : null;
  app.get("/api/photo-styles", async () => ({
    styles: listPhotoStyles(store).map((s) => ({ ...s, description: expandTextTags(store, s.description, defaultSetId(store)) })),
    editModel: wangpImageEditModel(),
  }));

  app.post<{ Body: Parameters<typeof addPhotoStyle>[1] }>("/api/photo-styles", async (req, reply) => {
    const shown = shownProblem(req.body?.description);
    if (shown) return reply.code(400).send({ error: shown });
    try { return addPhotoStyle(store, req.body ?? ({} as never)); } catch (err) { return fail(reply, err); }
  });

  app.put<{ Params: { id: string }; Body: Parameters<typeof updatePhotoStyle>[2] }>("/api/photo-styles/:id", async (req, reply) => {
    const shown = shownProblem(req.body?.description);
    if (shown) return reply.code(400).send({ error: shown });
    try { return updatePhotoStyle(store, req.params.id, req.body ?? {}); } catch (err) {
      return fail(reply, err, err instanceof Error && err.message === "no such Photo Style" ? 404 : 400);
    }
  });

  app.delete<{ Params: { id: string } }>("/api/photo-styles/:id", async (req, reply) => {
    if (!deletePhotoStyle(store, req.params.id)) return reply.code(404).send({ error: "no such Photo Style" });
    return { ok: true };
  });

  app.post<{ Body: MakeInput }>("/api/photo-styles/make", async (req, reply) => {
    try { return jobs.make(req.body ?? ({} as MakeInput)); } catch (err) { return fail(reply, err); }
  });

  app.get<{ Params: { id: string } }>("/api/photo-styles/jobs/:id", async (req, reply) => jobs.get(req.params.id) ?? noJob(reply));

  app.get<{ Params: { id: string; n: string } }>("/api/photo-styles/jobs/:id/slides/:n", async (req, reply) => {
    const path = /^\d+$/.test(req.params.n) ? jobs.slidePath(req.params.id, Number(req.params.n)) : null;
    if (!path) return reply.code(404).send({ error: "no such slide" });
    return reply.type("image/jpeg").header("cache-control", "no-store").send(readFileSync(path));
  });

  app.get<{ Params: { id: string; n: string } }>("/api/photo-styles/jobs/:id/pre/:n", async (req, reply) => {
    const path = /^\d+$/.test(req.params.n) ? jobs.prePath(req.params.id, Number(req.params.n)) : null;
    if (!path) return reply.code(404).send({ error: "no such slide" });
    return reply.type("image/png").header("cache-control", "no-store").send(readFileSync(path));
  });

  app.post<{ Params: { id: string } }>("/api/photo-styles/jobs/:id/cancel", async (req, reply) => {
    if (!jobs.cancel(req.params.id)) return reply.code(404).send({ error: "no such job, or it has finished" });
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>("/api/photo-styles/jobs/:id/use", async (req, reply) => {
    if (!jobs.get(req.params.id)) return noJob(reply);
    try { return { resourceIds: (await jobs.use(req.params.id)).map((r) => r.id) }; } catch (err) { return fail(reply, err); }
  });
}
