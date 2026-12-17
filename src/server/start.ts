// Starts everything the server runs: the database, capture, flags, summaries,
// the Share tunnel and the HTTP/WebSocket app. Used by `pnpm dev` / `pnpm start`
// (src/server/index.ts) and by the desktop app (src/desktop/main.ts).
import { dirname, join } from "node:path";
import { createAiClient, DEFAULT_PRICES } from "./ai.js";
import { buildApp } from "./app.js";
import { CaptureController } from "./capture.js";
import { openDb } from "./db/client.js";
import { meetings } from "./db/schema.js";
import { FlagService } from "./flags.js";
import { GitHubClient } from "./github.js";
import { createIngest } from "./ingest.js";
import { LatencyLog } from "./latency.js";
import { MeetingHub } from "./live.js";
import { deleteOldMeetings } from "./retention.js";
import { panelUrl, type Settings } from "./settings.js";
import { SummaryService } from "./summary.js";
import { Tunnel } from "./tunnel.js";

export type StartOptions = {
  /** Folder with the built panel (production). Left out in development, where Vite serves it. */
  panelDir?: string;
  /** The drizzle/ migrations folder, when it isn't next to the source (the packaged app). */
  migrationsFolder?: string;
  /** Write the server log to this file instead of the terminal (the desktop app has no terminal). */
  logFile?: string;
};

export type RunningServer = {
  /** Where to open the panel. */
  url: string;
  /** Stops capture, summaries, the tunnel, the server and the database. */
  close: () => Promise<void>;
};

export async function startServer(
  settings: Settings,
  options: StartOptions = {},
): Promise<RunningServer> {
  // Creates the SQLite file on first start and applies pending migrations.
  const { db, client } = await openDb(settings.DATABASE_PATH, {
    migrationsFolder: options.migrationsFolder,
  });

  // The pieces of a live meeting: lines come in through ingest, the hub sends
  // them to panels, the capture controller runs the Mac helper.
  const ingest = createIngest(db, { recordingsDir: settings.RECORDINGS_DIR });
  const hub = new MeetingHub();
  hub.listenTo(ingest);
  // Next to the database: data/latency.jsonl
  const latency = new LatencyLog(join(dirname(settings.DATABASE_PATH), "latency.jsonl"));

  // The logger is created by Fastify, so the services log through a function
  // that is connected once the app exists.
  let log: (message: string) => void = console.log;
  const capture = new CaptureController({
    command: settings.MAC_CAPTURE_BIN,
    args: settings.MAC_CAPTURE_ARGS,
    hub,
    ingest,
    latency,
    log: (message) => log(message),
  });

  // Flags and their AI calls. AI_PRICES in .env adds to or overrides the built-in prices.
  const ai = createAiClient(settings);
  // A local Ollama model costs nothing (AI_PRICES can still say otherwise).
  const localModels =
    settings.AI_PROVIDER === "ollama"
      ? Object.fromEntries(
          [settings.AI_MODEL_ANSWER, settings.AI_MODEL_DO, settings.AI_MODEL_SUMMARY].map(
            (model) => [model, { input: 0, cached_input: 0, output: 0 }],
          ),
        )
      : {};
  const prices = { ...DEFAULT_PRICES, ...localModels, ...settings.AI_PRICES };
  const flags = new FlagService({
    db,
    hub,
    ai,
    models: { answer: settings.AI_MODEL_ANSWER, do: settings.AI_MODEL_DO },
    prices,
    latency,
    log: (message) => log(message),
  });
  flags.listenTo(ingest);

  // The running summary of each live meeting, every ~3 minutes.
  const summary = new SummaryService({
    db,
    hub,
    ai,
    model: settings.AI_MODEL_SUMMARY,
    prices,
    log: (message) => log(message),
  });

  // Share works only in production (the desktop app, or `pnpm build && pnpm start`),
  // where this server serves just the built panel. In development the tunnel would
  // have to point at Vite's dev server, which serves source files, so it's off.
  const tunnel =
    settings.NODE_ENV === "production"
      ? new Tunnel({
          command: settings.NGROK_BIN,
          // The port this server listens on (PANEL_URL may name another address).
          port: settings.PORT,
          log: (message) => log(message),
        })
      : undefined;
  // No tunnel survives a restart, so no meeting is shared after one.
  await db.update(meetings).set({ shareUrl: null, guestToken: null });

  const app = await buildApp({
    checkDb: async () => {
      await client.execute("select 1");
      return true;
    },
    panelDir: options.panelDir,
    logger: {
      level: settings.NODE_ENV === "production" ? "info" : "debug",
      ...(options.logFile ? { file: options.logFile } : {}),
    },
    meetings: {
      db,
      ingest,
      hub,
      capture,
      latency,
      flags,
      tunnel,
      summary,
      recapDir: settings.RECORDINGS_DIR,
      // Only when both are set; otherwise the panel shows no "Send to GitHub".
      github:
        settings.GITHUB_TOKEN && settings.GITHUB_REPO
          ? new GitHubClient({ token: settings.GITHUB_TOKEN, repo: settings.GITHUB_REPO })
          : undefined,
      panelUrl: panelUrl(settings),
      defaultSpendCapCents: settings.DEFAULT_SPEND_CAP_CENTS,
    },
  });
  log = (message) => app.log.info(message);
  if (settings.AI_PROVIDER === "fake")
    app.log.warn("AI_PROVIDER=fake: flags get canned answers, no AI is called");
  // Flags left unfinished when the server last stopped.
  await flags.resumePending();
  summary.start();

  // Delete meetings older than TRANSCRIPT_RETENTION_DAYS now and once a day.
  async function applyRetention() {
    const count = await deleteOldMeetings(db, {
      days: settings.TRANSCRIPT_RETENTION_DAYS,
      recordingsDir: settings.RECORDINGS_DIR,
      latencyFile: join(dirname(settings.DATABASE_PATH), "latency.jsonl"),
    });
    if (count > 0) {
      log(`Deleted ${count} meeting(s) older than ${settings.TRANSCRIPT_RETENTION_DAYS} days`);
    }
  }
  await applyRetention();
  const retentionTimer = setInterval(
    () => applyRetention().catch((error) => log(`Retention failed: ${error}`)),
    24 * 60 * 60 * 1000,
  );
  retentionTimer.unref();

  await app.listen({ host: settings.HOST, port: settings.PORT });
  const url = panelUrl(settings);
  app.log.info(`Panel: ${url}`);

  return {
    url,
    close: async () => {
      clearInterval(retentionTimer);
      await capture.stopAll();
      summary.stop();
      await tunnel?.close();
      await app.close();
      client.close();
    },
  };
}
