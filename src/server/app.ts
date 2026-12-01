import { existsSync } from "node:fs";
import { resolve } from "node:path";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyServerOptions } from "fastify";
import type { HealthResponse } from "../shared/types.js";

export type AppOptions = {
  /** Resolves true if the database answers. Passed in so tests can fake it. */
  checkDb: () => Promise<boolean>;
  /** Folder with the built panel. Served only if it exists (after `pnpm build`). */
  panelDir?: string;
  logger?: FastifyServerOptions["logger"];
};

export async function buildApp(options: AppOptions) {
  const app = Fastify({ logger: options.logger ?? false });

  app.get("/health", async (_request, reply): Promise<HealthResponse> => {
    const dbUp = await options.checkDb().catch(() => false);
    reply.code(dbUp ? 200 : 503);
    return { ok: dbUp, db: dbUp ? "up" : "down" };
  });

  // In development Vite serves the panel and proxies API calls here.
  // In production Fastify serves the built files itself.
  const panelDir = options.panelDir && resolve(options.panelDir);
  if (panelDir && existsSync(panelDir)) {
    await app.register(fastifyStatic, { root: panelDir });
    // The panel is a single-page app: /m/:id should load index.html.
    app.get("/m/*", (_request, reply) => reply.sendFile("index.html"));
  }

  return app;
}
