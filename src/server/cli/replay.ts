// pnpm replay <file.jsonl> [--speed 4] [--wait 5] [--offline]
//
// Replays a saved transcript (a recording from recordings/, or the sample in
// fixtures/sample/) into a new meeting, with no live audio and no cost.
// Lines go through the same ingest path as live capture.
//
// If the server is running (`pnpm dev`), the replay goes through it: it prints
// the panel link, and you can watch the lines arrive live. Otherwise (or with
// --offline) it writes straight to the SQLite database.
import { randomBytes } from "node:crypto";
import { basename } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { count, eq } from "drizzle-orm";
import type { CreateMeetingResponse } from "../../shared/messages.js";
import type { TranscriptLine } from "../../shared/transcript.js";
import { openDb } from "../db/client.js";
import { meetings, utterances } from "../db/schema.js";
import { createIngest, type IngestResult } from "../ingest.js";
import { loadDotEnv, loadSettings } from "../settings.js";
import { type ReplayOptions, readTranscriptFile, replayTranscript } from "../sources/replay.js";

const USAGE = `Usage: pnpm replay <file.jsonl> [--speed <n>] [--wait <seconds>] [--offline]

  --speed    1 = real speed (default), 4 = four times faster, 0 = no waiting
  --wait     with the server running: seconds to wait after printing the panel
             link, so you can open it first (default 5)
  --offline  write straight to the database even if the server is running

Example: pnpm replay fixtures/sample/standup.jsonl --speed 4`;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    speed: { type: "string", default: "1" },
    wait: { type: "string", default: "5" },
    offline: { type: "boolean", default: false },
    help: { type: "boolean", short: "h" },
  },
});

const filePath = positionals[0];
if (values.help || !filePath) fail(USAGE);

const speed = Number(values.speed);
if (!Number.isFinite(speed) || speed < 0) fail(`--speed must be a number >= 0\n\n${USAGE}`);
const waitSec = Number(values.wait);
if (!Number.isFinite(waitSec) || waitSec < 0) fail(`--wait must be a number >= 0\n\n${USAGE}`);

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

const title = `Replay of ${basename(filePath)}`;
const serverUrl = `http://127.0.0.1:${settings.PORT}`;

/** Prints one line of progress, e.g. "   4.6s  stored    Others  So for the public API…" */
const printLine: ReplayOptions["onLine"] = ({ line, atMs, outcome }) => {
  const at = `${(atMs / 1000).toFixed(1)}s`.padStart(7);
  const text = line.text.length > 50 ? `${line.text.slice(0, 49)}…` : line.text;
  console.log(`${at}  ${outcome.result.padEnd(9)} ${line.speaker.padEnd(7)} ${text}`);
};

function printPlan() {
  const lastSec = Math.max(...lines.map((line) => line.endSec));
  const seconds = speed === 0 ? 0 : lastSec / speed;
  console.log(
    `Replaying ${lines.length} lines from ${filePath} at speed ${speed} (about ${seconds.toFixed(0)} s)`,
  );
}

async function serverIsUp(): Promise<boolean> {
  try {
    const response = await fetch(`${serverUrl}/health`, { signal: AbortSignal.timeout(1000) });
    return response.ok;
  } catch {
    return false;
  }
}

/** Replay through the running server, so open panels show it live. */
async function replayThroughServer() {
  const created = await fetch(`${serverUrl}/meetings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title }),
  });
  if (!created.ok) fail(`The server refused to create a meeting (${created.status})`);
  const meeting = (await created.json()) as CreateMeetingResponse;
  const headers = { "content-type": "application/json", "x-panel-token": meeting.panelToken };

  printPlan();
  console.log(`\nOpen the panel: ${meeting.panelUrl}`);
  if (waitSec > 0) {
    console.log(`Starting in ${waitSec} s…\n`);
    await sleep(waitSec * 1000);
  }

  const ingest = async (_meetingId: string, line: unknown): Promise<IngestResult> => {
    const response = await fetch(`${serverUrl}/meetings/${meeting.id}/lines`, {
      method: "POST",
      headers,
      body: JSON.stringify(line as TranscriptLine),
    });
    if (!response.ok) return { result: "invalid", reason: `server said ${response.status}` };
    const body = (await response.json()) as { results: IngestResult[] };
    return body.results[0] ?? { result: "invalid", reason: "no result" };
  };
  const summary = await replayTranscript(lines, {
    ingest: { ingest },
    meetingId: meeting.id,
    speed,
    onLine: printLine,
  });
  // No body, so no content-type: Fastify refuses an empty body labelled as JSON.
  const ended = await fetch(`${serverUrl}/meetings/${meeting.id}/end`, {
    method: "POST",
    headers: { "x-panel-token": meeting.panelToken },
  });

  console.log("\nResults:", summary);
  if (ended.ok)
    console.log(`The meeting has ended; the panel link still shows it: ${meeting.panelUrl}`);
  else console.error(`Could not end the meeting (the server said ${ended.status})`);
  if (summary.invalid) process.exitCode = 1;
}

/** Replay straight into the database, without the server. */
async function replayOffline() {
  const { db, client } = await openDb(settings.DATABASE_PATH);
  try {
    // Each replay is a new meeting, so replays never collide with each other.
    const [meeting] = await db
      .insert(meetings)
      .values({ title, status: "live", panelToken: randomBytes(24).toString("base64url") })
      .returning({ id: meetings.id });
    if (!meeting) fail("Could not create the replay meeting");

    printPlan();
    console.log(`Meeting ${meeting.id} (offline: the server isn't running)\n`);

    const ingest = createIngest(db, { recordingsDir: settings.RECORDINGS_DIR });
    const summary = await replayTranscript(lines, {
      ingest,
      meetingId: meeting.id,
      speed,
      onLine: printLine,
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
}

if (!values.offline && (await serverIsUp())) await replayThroughServer();
else await replayOffline();
