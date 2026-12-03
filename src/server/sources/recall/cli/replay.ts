// pnpm replay <fixture.jsonl> [--speed 4] [--url http://127.0.0.1:3000]
//
// Replays saved Recall webhook payloads against the local server, with no
// real call and no Recall cost. Each run creates a new meeting in the
// database, so replays never collide with each other or with real meetings.
// The server must be running (`pnpm dev`) with the same RECALL_WEBHOOK_SECRET.
import { randomBytes, randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { count, eq } from "drizzle-orm";
import { createDb } from "../db/client.js";
import { meetings, utterances } from "../db/schema.js";
import { REPLAY_BOT_PREFIX, readFixture } from "../recall/fixtures.js";
import { replayFixture } from "../recall/replay.js";
import { loadDotEnv, loadSettings } from "../settings.js";

const USAGE = `Usage: pnpm replay <fixture.jsonl> [--speed <n>] [--url <server url>]

  --speed  1 = real speed (default), 4 = four times faster, 0 = no waiting
  --url    server to send to (default http://127.0.0.1:<PORT>)

Example: pnpm replay fixtures/sample/standup.jsonl --speed 4`;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    speed: { type: "string", default: "1" },
    url: { type: "string" },
    help: { type: "boolean", short: "h" },
  },
});

const fixturePath = positionals[0];
if (values.help || !fixturePath) fail(USAGE);

const speed = Number(values.speed);
if (!Number.isFinite(speed) || speed < 0) fail(`--speed must be a number >= 0\n\n${USAGE}`);

loadDotEnv();
let settings: ReturnType<typeof loadSettings>;
try {
  settings = loadSettings();
} catch (error) {
  fail((error as Error).message);
}

const secret = settings.RECALL_WEBHOOK_SECRET;
if (!secret) {
  fail(
    [
      "RECALL_WEBHOOK_SECRET is not set. The server refuses unsigned webhooks, and replay signs",
      "each event with the same secret the server uses.",
      "",
      "Until you have the real secret from the Recall dashboard, you can use a local one.",
      "Generate it and put it in .env (replace it later with the real one):",
      "",
      `  node -e "console.log('whsec_'+require('crypto').randomBytes(24).toString('base64'))"`,
      "",
      "Then restart `pnpm dev` so the server picks it up.",
    ].join("\n"),
  );
}

const url = values.url ?? `http://127.0.0.1:${settings.PORT}`;

const lines = await readFixture(fixturePath).catch((error: Error) =>
  fail(`Could not read ${fixturePath}: ${error.message}`),
);
if (lines.length === 0) fail(`${fixturePath} has no events`);

// Check the server is up before creating a meeting for it.
const health = await fetch(new URL("/health", url)).catch(() => undefined);
if (!health) fail(`No server at ${url}. Start it with: pnpm dev`);

const { db, pool } = createDb(settings.DATABASE_URL);
try {
  const botId = `${REPLAY_BOT_PREFIX}${randomUUID()}`;
  const [meeting] = await db
    .insert(meetings)
    .values({
      meetingUrl: `replay:${fixturePath}`,
      recallBotId: botId,
      panelToken: randomBytes(24).toString("base64url"),
    })
    .returning({ id: meetings.id });
  if (!meeting) fail("Could not create the replay meeting");

  const firstMs = Date.parse(lines[0]?.received_at ?? "");
  const lastMs = Date.parse(lines.at(-1)?.received_at ?? "");
  const seconds = speed === 0 ? 0 : (lastMs - firstMs) / 1000 / speed;
  console.log(
    `Replaying ${lines.length} events from ${fixturePath} at speed ${speed} (about ${seconds.toFixed(0)} s)`,
  );
  console.log(`Meeting ${meeting.id}\n`);

  const summary = await replayFixture(lines, {
    url,
    secret,
    speed,
    botId,
    meetingId: meeting.id,
    onEvent: ({ offsetMs, event, outcome }) => {
      const at = `${(offsetMs / 1000).toFixed(1)}s`.padStart(7);
      console.log(`${at}  ${event.padEnd(26)} ${outcome}`);
    },
  });

  const [stored] = await db
    .select({ lines: count() })
    .from(utterances)
    .where(eq(utterances.meetingId, meeting.id));
  const [after] = await db
    .select({ status: meetings.status })
    .from(meetings)
    .where(eq(meetings.id, meeting.id));

  console.log("\nResults:", summary);
  console.log(
    `Lines stored for this meeting: ${stored?.lines ?? 0}. Meeting status: ${after?.status}`,
  );
  const failed = Object.keys(summary).filter((outcome) => outcome.startsWith("http "));
  if (failed.length > 0) {
    console.error(`Some requests failed (${failed.join(", ")}). Check the server log.`);
    process.exitCode = 1;
  }
} finally {
  await pool.end();
}
