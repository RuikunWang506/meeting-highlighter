// The "vexa" transcript source: Vexa (vexa.ai, open source, self-hostable
// meeting bot for Google Meet, Zoom, Teams and Jitsi).
//
// Checked against docs.vexa.ai on 3 Dec 2026:
// - GET /transcripts/{platform}/{native_meeting_id} with "X-API-Key: <key>"
//   returns { segments: [{ segment_id, speaker, text, start, end, language,
//   completed, ... }] }. start and end are seconds from the session start.
// - "Live drafts arrive as completed: false and are replaced by completed: true
//   confirmations." Drafts become partial lines; confirmed ones are final.
// - speaker is "" when Vexa can't tell who spoke.
//
// Not settled by the docs: whether a draft and its confirmation share a
// segment_id. If they don't, the draft's partial line is simply replaced in the
// panel when its final line arrives at the same time.
import { z } from "zod";
import type { TranscriptLine } from "../../shared/transcript.js";
import { getJson } from "./poll.js";

export const VEXA_DEFAULT_URL = "https://api.cloud.vexa.ai";
export const VEXA_PLATFORMS = ["google_meet", "zoom", "teams", "jitsi"] as const;

const segmentSchema = z.object({
  segment_id: z.string().nullish(),
  speaker: z.string().nullish(),
  text: z.string().nullish(),
  start: z.number(),
  end: z.number().nullish(),
  completed: z.boolean().nullish(),
  // Jitsi chat messages also come as segments, with source "chat".
  source: z.string().nullish(),
});

/** One Vexa segment as a TranscriptLine, or null when it has no text or is a chat message. */
export function vexaSegmentToLine(raw: unknown): TranscriptLine | null {
  const segment = segmentSchema.parse(raw);
  const text = segment.text?.trim();
  if (!text || segment.source === "chat") return null;
  const startSec = Math.max(0, segment.start);
  const speaker = segment.speaker?.trim() || "Unknown";
  return {
    source: "vexa",
    sourceKey: `vexa:${segment.segment_id || `${speaker}:${segment.start}`}`,
    speaker,
    text,
    startSec,
    endSec: Math.max(startSec, segment.end ?? startSec),
    // Older Vexa versions have no `completed`; treat their segments as final.
    isFinal: segment.completed !== false,
  };
}

/** Fetches a meeting's transcript so far, as TranscriptLines. */
export async function fetchVexaLines(options: {
  baseUrl?: string;
  apiKey: string;
  platform: (typeof VEXA_PLATFORMS)[number];
  nativeMeetingId: string;
  fetchFn?: typeof fetch;
}): Promise<TranscriptLine[]> {
  const base = (options.baseUrl ?? VEXA_DEFAULT_URL).replace(/\/$/, "");
  const url = `${base}/transcripts/${options.platform}/${encodeURIComponent(options.nativeMeetingId)}`;
  const body = await getJson(url, { "X-API-Key": options.apiKey }, options.fetchFn);
  const { segments } = z.object({ segments: z.array(z.unknown()) }).parse(body);
  return segments.map(vexaSegmentToLine).filter((line): line is TranscriptLine => line !== null);
}
