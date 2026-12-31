// Setup → Plugins. Adding a plugin lets its program run, so only this app's own window may (as with settings).
import type { FastifyInstance, FastifyReply } from "fastify";
import { trustedRequest } from "../api/guard.ts";
import { CampaignStore } from "../campaigns/store.ts";
import type { Store } from "../db.ts";
import { PluginRegistry } from "./registry.ts";
import { checkPlugin } from "./run.ts";

export function registerPluginRoutes(root: FastifyInstance, store: Store, busy: ReadonlySet<string>) {
  void root.register(async (app) => {
    app.addHook("onRequest", async (req, reply) => {
      if (req.method === "GET" || req.method === "HEAD") return;
      const refused = trustedRequest(req);
      if (refused) return reply.code(403).send({ error: refused });
    });
    const registry = new PluginRegistry(store);
    const campaigns = new CampaignStore(store);

    const view = () => {
      const using = campaigns.campaigns();
      return {
        plugins: registry.list().map((p) => ({
          id: p.id, name: p.name, dir: p.dir, enabled: p.enabled, problem: p.problem,
          version: p.manifest?.version ?? null, description: p.manifest?.description ?? "", platforms: p.manifest?.posting.platforms ?? {},
          usedBy: using.filter((c) => c.pluginId === p.id).map((c) => c.name),
        })),
      };
    };
    const find = (params: unknown, reply: FastifyReply) => {
      const { id } = params as { id: string };
      const p = registry.list().find((x) => x.id === id);
      if (!p) void reply.code(404).send({ error: `no plugin ${id}` });
      return p;
    };

    app.get("/api/plugins", async () => view());

    app.post<{ Body: { dir?: unknown } }>("/api/plugins", async (req, reply) => {
      const dir = req.body?.dir;
      try { registry.add(typeof dir === "string" ? dir : ""); } catch (err) { return reply.code(400).send({ error: (err as Error).message }); }
      return view();
    });

    app.put<{ Body: { enabled?: unknown } }>("/api/plugins/:id", async (req, reply) => {
      const p = find(req.params, reply);
      if (!p) return reply;
      if (typeof req.body?.enabled !== "boolean") return reply.code(400).send({ error: "enabled must be true or false" });
      registry.setEnabled(p.id, req.body.enabled);
      return view();
    });

    app.delete("/api/plugins/:id", async (req, reply) => {
      const p = find(req.params, reply);
      if (!p) return reply;
      registry.remove(p.id);
      return view();
    });

    app.post("/api/plugins/:id/check", async (req, reply) => {
      const p = find(req.params, reply);
      if (!p) return reply;
      const usable = registry.usable(p.id);
      if (!usable) return reply.code(400).send({ error: p.problem ?? `${p.name} is turned off` });
      // A check drives the same phone or program: never while a post is on it.
      if (busy.has(p.id)) return { ok: true, checks: [{ level: "ok", text: `${p.name} is posting right now` }] };
      return checkPlugin(usable);
    });
  });
}
