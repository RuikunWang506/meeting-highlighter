// pnpm bot attendee --bot <bot id>
// pnpm bot vexa --platform google_meet --meeting <meeting code>
//
// Follows a meeting bot's live transcript (Attendee or Vexa) into a new meeting
// on the running server (`pnpm dev` or the desktop app), so the panel, flags and
// answers work the same as with Mac capture. Start the bot with the service's
// own API or dashboard first; this only reads its transcript.
//
// It polls the service every 2 s, so no public URL or webhook is needed.
// Ctrl+C stops following and ends the meeting (which writes the recap).
//
// Keys come from .env: ATTENDEE_API_KEY (and ATTENDEE_BASE_URL when
// self-hosted), or VEXA_API_KEY (and VEXA_BASE_URL when self-hosted).
import { parseArgs } from "node:util";
import type { CreateMeetingResponse } from "../../shared/messages.js";
import type { TranscriptLine } from "../../shared/transcript.js";
import { loadDotEnv } from "../settings.js";
import { fetchAttendeeLines } from "../sources/attendee.js";
import { LinePoller } from "../sources/poll.js";
import { fetchVexaLines, VEXA_PLATFORMS } from "../sources/vexa.js";

const USAGE = `Usage:
  pnpm bot attendee --bot <bot id> [--title <title>]
  pnpm bot vexa --platform <${VEXA_PLATFORMS.join("|")}> --meeting <meeting id> [--title <title>]

Options:
  --server  the running server (default http://127.0.0.1:$PORT, PORT from .env or 3000;
            the desktop app uses http://127.0.0.1:3917)
  --every   seconds between polls (default 2)`;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

loadDotEnv();
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    bot: { type: "string" },
    platform: { type: "string" },
    meeting: { type: "string" },
    title: { type: "string" },
    server: { type: "string" },
    every: { type: "string", default: "2" },
    help: { type: "boolean", short: "h" },
  },
});

const service = positionals[0];
if (values.help || (service !== "attendee" && service !== "vexa")) fail(USAGE);
const everySec = Number(values.every);
if (!Number.isFinite(everySec) || everySec <= 0) fail(`--every must be a number > 0\n\n${USAGE}`);
const serverUrl = (values.server ?? `http://127.0.0.1:${process.env.PORT || 3000}`).replace(
  /\/$/,
  "",
);

/** Builds the function that fetches the transcript so far, after checking the options. */
function transcriptFetcher(meetingStartedAtMs: number): () => Promise<TranscriptLine[]> {
  if (service === "attendee") {
    const apiKey = process.env.ATTENDEE_API_KEY;
    const botId = values.bot;
    if (!apiKey) fail("Set ATTENDEE_API_KEY in .env");
    if (!botId) fail(`--bot is required\n\n${USAGE}`);
    return () =>
      fetchAttendeeLines({
        baseUrl: process.env.ATTENDEE_BASE_URL || undefined,
        apiKey,
        botId,
        meetingStartedAtMs,
      });
  }
  const apiKey = process.env.VEXA_API_KEY;
  const platform = VEXA_PLATFORMS.find((p) => p === values.platform);
  const nativeMeetingId = values.meeting;
  if (!apiKey) fail("Set VEXA_API_KEY in .env");
  if (!platform) fail(`--platform must be one of ${VEXA_PLATFORMS.join(", ")}\n\n${USAGE}`);
  if (!nativeMeetingId) fail(`--meeting is required\n\n${USAGE}`);
  return () =>
    fetchVexaLines({
      baseUrl: process.env.VEXA_BASE_URL || undefined,
      apiKey,
      platform,
      nativeMeetingId,
    });
}

const fetchLines = transcriptFetcher(Date.now());
// Fail early on a wrong key or id, before creating a meeting.
const first = await fetchLines().catch((error: Error) => fail(error.message));

const health = await fetch(`${serverUrl}/health`).catch(() => null);
if (!health?.ok)
  fail(`No server at ${serverUrl}. Start it with \`pnpm dev\` (or open the desktop app).`);

const created = await fetch(`${serverUrl}/meetings`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ title: values.title ?? `${service} ${values.bot ?? values.meeting}` }),
});
if (!created.ok) fail(`The server refused to create a meeting (${created.status})`);
const meeting = (await created.json()) as CreateMeetingResponse;
const headers = { "content-type": "application/json", "x-panel-token": meeting.panelToken };

const poller = new LinePoller({
  fetchLines,
  intervalMs: everySec * 1000,
  log: (message) => console.error(message),
  send: async (lines) => {
    const response = await fetch(`${serverUrl}/meetings/${meeting.id}/lines`, {
      method: "POST",
      headers,
      body: JSON.stringify(lines),
    });
    if (!response.ok) throw new Error(`the server said ${response.status}`);
    for (const line of lines.filter((l) => l.isFinal)) {
      console.log(`${line.startSec.toFixed(1).padStart(7)}s  ${line.speaker}: ${line.text}`);
    }
  },
});

console.log(`Following the ${service} transcript (${first.length} lines so far).`);
console.log(`Open the panel: ${meeting.panelUrl}`);
console.log("Ctrl+C stops following and ends the meeting.\n");
poller.start();

process.once("SIGINT", async () => {
  poller.stop();
  const ended = await fetch(`${serverUrl}/meetings/${meeting.id}/end`, {
    method: "POST",
    headers: { "x-panel-token": meeting.panelToken },
  }).catch(() => null);
  console.log(
    ended?.ok
      ? "\nThe meeting has ended; the recap is ready in the panel."
      : "\nCould not end the meeting.",
  );
  process.exit(0);
});
