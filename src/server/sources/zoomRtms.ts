// The "zoom_rtms" transcript source: Zoom Realtime Media Streams. A Zoom app
// gets a webhook when RTMS starts in a meeting, then joins the stream (with
// Zoom's @zoom/rtms SDK) and receives transcript text from Zoom itself, with
// real speaker names, no bot in the call and no audio leaving Zoom.
//
// This file has the parts the docs settle (checked on 3 Dec 2026):
// - Webhook checks (developers.zoom.us/docs/api/webhooks): x-zm-signature is
//   "v0=" + hex HMAC-SHA256 of "v0:{x-zm-request-timestamp}:{raw body}" with
//   the app's Secret Token; the "endpoint.url_validation" challenge is answered
//   with { plainToken, encryptedToken: hex HMAC-SHA256 of plainToken }.
// - The SDK's transcript callback, onTranscriptData(data, size, timestamp,
//   metadata), with metadata { userId, userName, startTs, endTs }.
//
// Not settled by the docs: the unit of timestamp/startTs/endTs, and whether
// lines can be interim. rtmsTimeToSec guesses the unit from the size of the
// number; check it against a real meeting before relying on line times.
//
// Joining the stream needs a Zoom app with RTMS enabled and the @zoom/rtms SDK
// (darwin-arm64 and linux-x64 only); that wiring comes with a real account.
import { createHmac, timingSafeEqual } from "node:crypto";
import type { TranscriptLine } from "../../shared/transcript.js";

/** Webhooks older than this are refused (replays of old requests). */
const MAX_WEBHOOK_AGE_SEC = 300;

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Checks a Zoom webhook. rawBody must be the exact bytes Zoom sent, not re-serialized JSON. */
export function verifyZoomWebhook(options: {
  rawBody: string;
  timestamp: string | undefined;
  signature: string | undefined;
  secretToken: string;
  nowMs?: number;
}): boolean {
  const { rawBody, timestamp, signature, secretToken } = options;
  if (!timestamp || !signature) return false;
  const ageSec = Math.abs((options.nowMs ?? Date.now()) / 1000 - Number(timestamp));
  if (!Number.isFinite(ageSec) || ageSec > MAX_WEBHOOK_AGE_SEC) return false;
  const hash = createHmac("sha256", secretToken).update(`v0:${timestamp}:${rawBody}`).digest("hex");
  return safeEqual(`v0=${hash}`, signature);
}

/** The answer to Zoom's "endpoint.url_validation" challenge. */
export function zoomUrlValidation(plainToken: string, secretToken: string) {
  return {
    plainToken,
    encryptedToken: createHmac("sha256", secretToken).update(plainToken).digest("hex"),
  };
}

/**
 * Seconds since the meeting started, from an RTMS time whose unit isn't
 * documented: microseconds or milliseconds since 1970 (told apart by size),
 * or else milliseconds since the stream started.
 */
export function rtmsTimeToSec(value: number, meetingStartedAtMs: number): number {
  let ms = value;
  if (value > 1e14) ms = value / 1000; // microseconds since 1970
  if (ms > 1e11) return Math.max(0, (ms - meetingStartedAtMs) / 1000); // ms since 1970
  return Math.max(0, ms / 1000);
}

export type RtmsTranscriptMetadata = {
  userId?: number | string;
  userName?: string;
  startTs?: number;
  endTs?: number;
};

/** One onTranscriptData callback as a TranscriptLine, or null when it has no text. */
export function rtmsTranscriptToLine(
  data: Buffer | string,
  timestamp: number,
  metadata: RtmsTranscriptMetadata,
  options: { meetingStartedAtMs: number },
): TranscriptLine | null {
  const text = (typeof data === "string" ? data : data.toString("utf8")).trim();
  if (!text) return null;
  const startRaw = metadata.startTs ?? timestamp;
  const startSec = rtmsTimeToSec(startRaw, options.meetingStartedAtMs);
  const endSec =
    metadata.endTs !== undefined
      ? Math.max(startSec, rtmsTimeToSec(metadata.endTs, options.meetingStartedAtMs))
      : startSec;
  const speaker =
    metadata.userName?.trim() || (metadata.userId ? `User ${metadata.userId}` : "Unknown");
  return {
    source: "zoom_rtms",
    sourceKey: `zoom:${metadata.userId ?? speaker}:${startRaw}`,
    speaker,
    text,
    startSec,
    endSec,
    // The docs describe utterances with a start and an end, not interim results.
    isFinal: true,
  };
}
