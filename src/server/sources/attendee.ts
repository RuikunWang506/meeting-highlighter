// The "attendee" transcript source: Attendee (attendee.dev, open source,
// self-hostable meeting bot). Its bot joins Zoom, Meet or Teams and transcribes.
//
// Checked against docs.attendee.dev on 3 Dec 2026:
// - GET /api/v1/bots/{bot_id}/transcript with "Authorization: Token <key>"
//   returns the transcript so far: an array of utterances,
//   { speaker_name, speaker_uuid, speaker_user_uuid, speaker_is_host,
//     timestamp_ms, duration_ms, transcription }.
// - The "transcript.update" webhook sends one utterance in `data`, in an
//   envelope { idempotency_key, bot_id, bot_metadata, trigger, data }, signed
//   with HMAC-SHA256 (base64) in the X-Webhook-Signature header.
//
// Not settled by the docs, so handled both ways:
// - `transcription` is an object { transcript, words } in the webhook guide
//   and a plain string in the README's example.
// - timestamp_ms is "in milliseconds", but from when isn't said. The examples
//   (e.g. 1079) look relative to the bot joining; an epoch value is converted
//   using the meeting's start.
// - Utterances have no id and no "final" flag: each one is a finished line,
//   keyed by speaker and start time.
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { TranscriptLine } from "../../shared/transcript.js";
import { getJson } from "./poll.js";

export const ATTENDEE_DEFAULT_URL = "https://app.attendee.dev";

const utteranceSchema = z.object({
  speaker_name: z.string().nullish(),
  speaker_uuid: z.string().nullish(),
  timestamp_ms: z.number(),
  duration_ms: z.number().nullish(),
  transcription: z
    .union([z.string(), z.object({ transcript: z.string().nullish() }).loose()])
    .nullish(),
});
export type AttendeeUtterance = z.infer<typeof utteranceSchema>;

const webhookSchema = z.object({
  bot_id: z.string(),
  trigger: z.string(),
  data: z.unknown(),
});

/** Epoch milliseconds are above this (it's 1973); offsets within a meeting are far below. */
const EPOCH_MS_THRESHOLD = 1e11;

function text(utterance: AttendeeUtterance): string {
  const t = utterance.transcription;
  return (typeof t === "string" ? t : (t?.transcript ?? "")).trim();
}

/** One Attendee utterance as a TranscriptLine, or null when it has no text. */
export function attendeeUtteranceToLine(
  raw: unknown,
  options: { meetingStartedAtMs: number },
): TranscriptLine | null {
  const utterance = utteranceSchema.parse(raw);
  const words = text(utterance);
  if (!words) return null;
  const startMs =
    utterance.timestamp_ms > EPOCH_MS_THRESHOLD
      ? utterance.timestamp_ms - options.meetingStartedAtMs
      : utterance.timestamp_ms;
  const startSec = Math.max(0, startMs / 1000);
  const speakerId = utterance.speaker_uuid || utterance.speaker_name || "unknown";
  return {
    source: "attendee",
    sourceKey: `attendee:${speakerId}:${utterance.timestamp_ms}`,
    speaker: utterance.speaker_name?.trim() || "Unknown",
    text: words,
    startSec,
    endSec: startSec + Math.max(0, utterance.duration_ms ?? 0) / 1000,
    isFinal: true,
  };
}

/** The line in a "transcript.update" webhook, or null for any other trigger. */
export function attendeeWebhookToLine(
  body: unknown,
  options: { meetingStartedAtMs: number },
): TranscriptLine | null {
  const event = webhookSchema.parse(body);
  if (event.trigger !== "transcript.update") return null;
  return attendeeUtteranceToLine(event.data, options);
}

/** JSON with keys sorted at every level and no spaces: what Attendee signs. */
function sortedJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(sortedJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${sortedJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * Checks a webhook's X-Webhook-Signature. Attendee's own examples sign the
 * parsed body re-serialized with sorted keys, with the base64-decoded secret.
 */
export function verifyAttendeeSignature(
  body: unknown,
  signature: string | undefined,
  secretBase64: string,
): boolean {
  if (!signature) return false;
  const expected = createHmac("sha256", Buffer.from(secretBase64, "base64"))
    .update(sortedJson(body))
    .digest("base64");
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Fetches a bot's transcript so far, as TranscriptLines. */
export async function fetchAttendeeLines(options: {
  baseUrl?: string;
  apiKey: string;
  botId: string;
  meetingStartedAtMs: number;
  fetchFn?: typeof fetch;
}): Promise<TranscriptLine[]> {
  const base = (options.baseUrl ?? ATTENDEE_DEFAULT_URL).replace(/\/$/, "");
  const url = `${base}/api/v1/bots/${encodeURIComponent(options.botId)}/transcript`;
  const body = await getJson(url, { Authorization: `Token ${options.apiKey}` }, options.fetchFn);
  const utterances = z.array(z.unknown()).parse(body);
  return utterances
    .map((u) => attendeeUtteranceToLine(u, options))
    .filter((line): line is TranscriptLine => line !== null);
}
