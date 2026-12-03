// One transcript line, the same for every source (Mac capture, replay, and the
// meeting-bot adapters: Recall, Attendee, Vexa, Zoom RTMS). Each source turns
// its own events into these and sends them through src/server/ingest.ts.
import { z } from "zod";

export const TRANSCRIPT_SOURCES = [
  "mac",
  "replay",
  "recall",
  "attendee",
  "vexa",
  "zoom_rtms",
] as const;
export type TranscriptSource = (typeof TRANSCRIPT_SOURCES)[number];

export const transcriptLineSchema = z
  .object({
    source: z.enum(TRANSCRIPT_SOURCES),
    // Unique per line within a meeting, for dedupe. A partial line and the
    // final line it becomes share the same key.
    sourceKey: z.string().trim().min(1),
    // "Me", "Others", or a name when the source knows it.
    speaker: z.string().trim().min(1),
    text: z.string().trim().min(1),
    // Seconds since the meeting started.
    startSec: z.number().nonnegative(),
    endSec: z.number().nonnegative(),
    // Partial lines update the live view only and are never stored.
    isFinal: z.boolean(),
    // Optional, final lines only: when each word (split on spaces) ended, in
    // seconds since the meeting started. Used only to measure latency; not stored.
    wordEndsSec: z.array(z.number()).optional(),
  })
  .refine((line) => line.endSec >= line.startSec, {
    message: "endSec must not be before startSec",
    path: ["endSec"],
  });

// z.infer derives the TypeScript type from the schema, so the two never drift.
export type TranscriptLine = z.infer<typeof transcriptLineSchema>;
