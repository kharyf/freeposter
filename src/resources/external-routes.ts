// The External Resources table in Setup: list, add, change and delete rows.
import type { FastifyInstance } from "fastify";
import type { Store } from "../db.ts";
import type { ExternalStore, ExternalType } from "./external.ts";

type Fields = { type?: unknown; slug?: unknown; link?: unknown };

const str = (v: unknown) => (typeof v === "string" ? v : undefined);

export function registerExternalRoutes(app: FastifyInstance, store: Store, ext: ExternalStore): void {
  app.get("/api/external-resources", async () => ({ rows: ext.list() }));

  app.post<{ Body: Fields }>("/api/external-resources", async (req, reply) => {
    const b = req.body ?? {};
    const made = ext.add({ type: (str(b.type) ?? "") as ExternalType, slug: str(b.slug) ?? "", link: str(b.link) ?? "" });
    return typeof made === "string" ? reply.code(400).send({ error: made }) : made;
  });

  app.patch<{ Params: { id: string }; Body: Fields }>("/api/external-resources/:id", async (req, reply) => {
    const b = req.body ?? {};
    for (const k of ["type", "slug", "link"] as const) {
      if (b[k] !== undefined && typeof b[k] !== "string") return reply.code(400).send({ error: `${k} must be text` });
    }
    const done = ext.update(Number(req.params.id), { type: str(b.type) as ExternalType | undefined, slug: str(b.slug), link: str(b.link) });
    return typeof done === "string" ? reply.code(400).send({ error: done }) : done;
  });

  app.delete<{ Params: { id: string } }>("/api/external-resources/:id", async (req) => {
    ext.remove(Number(req.params.id));
    return { ok: true };
  });
}
