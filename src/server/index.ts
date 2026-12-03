import { dirname, join } from "node:path";
import { createAiClient, DEFAULT_PRICES } from "./ai.js";
import { buildApp } from "./app.js";
import { CaptureController } from "./capture.js";
import { openDb } from "./db/client.js";
import { FlagService } from "./flags.js";
import { createIngest } from "./ingest.js";
import { LatencyLog } from "./latency.js";
import { MeetingHub } from "./live.js";
import { loadDotEnv, loadSettings, panelUrl } from "./settings.js";

loadDotEnv();
const settings = loadSettings();
// Creates the SQLite file on first start and applies pending migrations.
const { db, client } = await openDb(settings.DATABASE_PATH);

// The pieces of a live meeting: lines come in through ingest, the hub sends
// them to panels, the capture controller runs the Mac helper.
const ingest = createIngest(db, { recordingsDir: settings.RECORDINGS_DIR });
const hub = new MeetingHub();
hub.listenTo(ingest);
// Next to the database: data/latency.jsonl
const latency = new LatencyLog(join(dirname(settings.DATABASE_PATH), "latency.jsonl"));

// The logger is created by Fastify, so the capture controller logs through a
// function that is connected once the app exists.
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
const flags = new FlagService({
  db,
  hub,
  ai: createAiClient(settings),
  models: { answer: settings.AI_MODEL_ANSWER, do: settings.AI_MODEL_DO },
  prices: { ...DEFAULT_PRICES, ...settings.AI_PRICES },
  latency,
  log: (message) => log(message),
});
flags.listenTo(ingest);

const app = await buildApp({
  checkDb: async () => {
    await client.execute("select 1");
    return true;
  },
  panelDir: settings.NODE_ENV === "production" ? "dist/panel" : undefined,
  logger: { level: settings.NODE_ENV === "production" ? "info" : "debug" },
  meetings: {
    db,
    ingest,
    hub,
    capture,
    latency,
    flags,
    panelUrl: panelUrl(settings),
    defaultSpendCapCents: settings.DEFAULT_SPEND_CAP_CENTS,
  },
});
log = (message) => app.log.info(message);
if (settings.AI_PROVIDER === "fake")
  app.log.warn("AI_PROVIDER=fake: flags get canned answers, no AI is called");
// Flags left unfinished when the server last stopped.
await flags.resumePending();

// Stop capture, close the server and the database cleanly on Ctrl+C or a stop signal.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    await capture.stopAll();
    await app.close();
    client.close();
    process.exit(0);
  });
}

await app.listen({ host: settings.HOST, port: settings.PORT });
app.log.info(`Panel: ${panelUrl(settings)}`);
