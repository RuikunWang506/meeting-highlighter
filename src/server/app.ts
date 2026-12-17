import { existsSync } from "node:fs";
import { resolve } from "node:path";
import fastifyStatic from "@fastify/static";
import fastifyWebsocket from "@fastify/websocket";
import Fastify, { type FastifyServerOptions } from "fastify";
import type { HealthResponse } from "../shared/types.js";
import { type MeetingRoutesOptions, registerMeetingRoutes } from "./meetings.js";

export type AppOptions = {
  /** Resolves true if the database answers. Passed in so tests can fake it. */
  checkDb: () => Promise<boolean>;
  /** Folder with the built panel. Served only if it exists (after `pnpm build`). */
  panelDir?: string;
  logger?: FastifyServerOptions["logger"];
  /** The meeting endpoints and WebSocket. Left out by tests that only need /health. */
  meetings?: MeetingRoutesOptions;
};

/** The URL with secret tokens (?t=, ?o=, ?g=) replaced, for logs. */
export function redactTokens(url: string | undefined): string | undefined {
  return url?.replace(/([?&](?:t|o|g)=)[^&#]*/g, "$1[redacted]");
}

/** Fastify's logger options, with request URLs logged without their tokens. */
function withRedactedUrls(logger: AppOptions["logger"]): AppOptions["logger"] {
  if (!logger) return false;
  const base = logger === true ? {} : logger;
  return {
    ...base,
    serializers: {
      req: (request: {
        method?: string;
        url?: string;
        headers?: Record<string, unknown>;
        ip?: string;
      }) => ({
        method: request.method,
        url: redactTokens(request.url),
        host: typeof request.headers?.host === "string" ? request.headers.host : undefined,
        remoteAddress: request.ip,
      }),
    },
  };
}

export async function buildApp(options: AppOptions) {
  const app = Fastify({ logger: withRedactedUrls(options.logger) });

  // On every response: the panel may not be framed by another site (clickjacking),
  // content types are not guessed, and no Referer leaves with a token in it.
  app.addHook("onSend", async (_request, reply, payload) => {
    reply.header("X-Frame-Options", "DENY");
    if (!reply.getHeader("content-security-policy")) {
      reply.header("Content-Security-Policy", "frame-ancestors 'none'");
    }
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Referrer-Policy", "no-referrer");
    return payload;
  });

  app.get("/health", async (_request, reply): Promise<HealthResponse> => {
    const dbUp = await options.checkDb().catch(() => false);
    reply.code(dbUp ? 200 : 503);
    return { ok: dbUp, db: dbUp ? "up" : "down" };
  });

  if (options.meetings) {
    // Lets routes declared with { websocket: true } accept WebSocket connections.
    // Panel messages are small; 16 KiB is far above the largest valid one.
    await app.register(fastifyWebsocket, { options: { maxPayload: 16 * 1024 } });
    await registerMeetingRoutes(app, options.meetings);
  }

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
