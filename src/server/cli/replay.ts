// pnpm replay <file.jsonl> [--speed 4]
//
// Replays a saved transcript (a recording from recordings/, or the sample in
// fixtures/sample/) into a new meeting, with no live audio and no cost.
// Lines go through the same ingest path as live capture.
//
// For now this runs on its own, writing straight to the SQLite database; it
// doesn't need the server. M2 connects replays to the live panel.
import { randomBytes } from "node:crypto";
import { basename } from "node:path";
import { parseArgs } from "node:util";
import { count, eq } from "drizzle-orm";
import { openDb } from "../db/client.js";
import { meetings, utterances } from "../db/schema.js";
import { createIngest } from "../ingest.js";
import { loadDotEnv, loadSettings } from "../settings.js";
import { readTranscriptFile, replayTranscript } from "../sources/replay.js";

const USAGE = `Usage: pnpm replay <file.jsonl> [--speed <n>]

  --speed  1 = real speed (default), 4 = four times faster, 0 = no waiting

Example: pnpm replay fixtures/sample/standup.jsonl --speed 4`;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    speed: { type: "string", default: "1" },
    help: { type: "boolean", short: "h" },
  },
});

const filePath = positionals[0];
if (values.help || !filePath) fail(USAGE);

const speed = Number(values.speed);
if (!Number.isFinite(speed) || speed < 0) fail(`--speed must be a number >= 0\n\n${USAGE}`);

loadDotEnv();
let settings: ReturnType<typeof loadSettings>;
try {
  settings = loadSettings();
} catch (error) {
  fail((error as Error).message);
}

const lines = await readTranscriptFile(filePath).catch((error: Error) =>
  fail(`Could not read ${filePath}: ${error.message}`),
);
if (lines.length === 0) fail(`${filePath} has no lines`);

const { db, client } = await openDb(settings.DATABASE_PATH);
try {
  // Each replay is a new meeting, so replays never collide with each other.
  const [meeting] = await db
    .insert(meetings)
    .values({
      title: `Replay of ${basename(filePath)}`,
      status: "live",
      panelToken: randomBytes(24).toString("base64url"),
    })
    .returning({ id: meetings.id });
  if (!meeting) fail("Could not create the replay meeting");

  const lastSec = Math.max(...lines.map((line) => line.endSec));
  const seconds = speed === 0 ? 0 : lastSec / speed;
  console.log(
    `Replaying ${lines.length} lines from ${filePath} at speed ${speed} (about ${seconds.toFixed(0)} s)`,
  );
  console.log(`Meeting ${meeting.id}\n`);

  const ingest = createIngest(db, { recordingsDir: settings.RECORDINGS_DIR });
  const summary = await replayTranscript(lines, {
    ingest,
    meetingId: meeting.id,
    speed,
    onLine: ({ line, atMs, outcome }) => {
      const at = `${(atMs / 1000).toFixed(1)}s`.padStart(7);
      const text = line.text.length > 50 ? `${line.text.slice(0, 49)}…` : line.text;
      console.log(`${at}  ${outcome.result.padEnd(9)} ${line.speaker.padEnd(7)} ${text}`);
    },
  });

  await db
    .update(meetings)
    .set({ status: "ended", endedAt: new Date() })
    .where(eq(meetings.id, meeting.id));
  const [stored] = await db
    .select({ lines: count() })
    .from(utterances)
    .where(eq(utterances.meetingId, meeting.id));

  console.log("\nResults:", summary);
  console.log(`Lines stored for this meeting: ${stored?.lines ?? 0}`);
  if (summary.invalid) process.exitCode = 1;
} finally {
  client.close();
}
