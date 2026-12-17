// The one path every transcript source uses to deliver lines:
//   1. validate the line with zod,
//   2. write it to recordings/<meeting id>.jsonl (so the meeting can be replayed),
//   3. store final lines, once each (dedupe on the meeting + sourceKey),
//   4. tell listeners (src/server/live.ts sends these to the meeting's panels).
// Between 2 and 3, split-up terms from the meeting's project context are joined
// back (src/server/vocabulary.ts). The recording keeps the text as it came in.
import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { type TranscriptLine, transcriptLineSchema } from "../shared/transcript.js";
import type { Db } from "./db/client.js";
import { meetings, type Utterance, utterances } from "./db/schema.js";
import { correctTerms, type Term, termsFromContext } from "./vocabulary.js";

/** What happened to one line. */
export type IngestResult =
  | { result: "stored"; utterance: Utterance }
  | { result: "duplicate" }
  | { result: "partial" }
  | { result: "invalid"; reason: string };

/** Sent to listeners (src/server/live.ts passes them on to the meeting's panels). */
export type IngestEvent =
  // `line` is the line as the source sent it (it may carry wordEndsSec, which isn't stored).
  | { type: "utterance"; meetingId: string; utterance: Utterance; line: TranscriptLine }
  | { type: "utterance_partial"; meetingId: string; line: TranscriptLine };

export type IngestOptions = {
  /** Folder for recordings, or undefined to not record (e.g. in tests). */
  recordingsDir?: string;
  /** Where to report problems that don't stop ingest. Defaults to console.error. */
  logError?: (message: string, error: unknown) => void;
};

/** recordings/<meetingId>.jsonl. Unusual characters are replaced so the id can't escape the folder. */
export function recordingPath(dir: string, meetingId: string): string {
  return join(dir, `${meetingId.replace(/[^A-Za-z0-9_-]/g, "_")}.jsonl`);
}

export function createIngest(db: Db, options: IngestOptions = {}) {
  const listeners = new Set<(event: IngestEvent) => void>();
  const logError = options.logError ?? ((message, error) => console.error(message, error));

  // Terms per project context, so they're worked out once, not for every line.
  const termCache = new Map<string, Term[]>();
  function termsFor(context: string | null): Term[] {
    if (!context) return [];
    let terms = termCache.get(context);
    if (!terms) {
      terms = termsFromContext(context);
      if (termCache.size > 100) termCache.clear();
      termCache.set(context, terms);
    }
    return terms;
  }

  function emit(event: IngestEvent) {
    for (const listener of listeners) listener(event);
  }

  async function record(meetingId: string, line: TranscriptLine) {
    // Replayed lines are already in a file; recording them again would only make copies.
    if (!options.recordingsDir || line.source === "replay") return;
    try {
      await mkdir(options.recordingsDir, { recursive: true });
      await appendFile(
        recordingPath(options.recordingsDir, meetingId),
        `${JSON.stringify(line)}\n`,
      );
    } catch (error) {
      // A missing recording line must not lose the transcript line.
      logError("Could not write the recording", error);
    }
  }

  return {
    /** Subscribe to new lines. Returns a function that unsubscribes. */
    onEvent(listener: (event: IngestEvent) => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    /** Validate, record, store and announce one line from a source. */
    async ingest(meetingId: string, input: unknown): Promise<IngestResult> {
      const parsed = transcriptLineSchema.safeParse(input);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        return { result: "invalid", reason: `${issue?.path.join(".")}: ${issue?.message}` };
      }
      const incoming = parsed.data;

      const [meeting] = await db
        .select({ id: meetings.id, projectContext: meetings.projectContext })
        .from(meetings)
        .where(eq(meetings.id, meetingId));
      if (!meeting) return { result: "invalid", reason: "unknown meeting" };

      await record(meetingId, incoming);
      const text = correctTerms(incoming.text, termsFor(meeting.projectContext));
      const line = text === incoming.text ? incoming : { ...incoming, text };

      if (!line.isFinal) {
        emit({ type: "utterance_partial", meetingId, line });
        return { result: "partial" };
      }

      // The unique index on (meeting_id, source_key) makes a repeated line insert
      // nothing, and then no row comes back.
      const [utterance] = await db
        .insert(utterances)
        .values({
          meetingId,
          source: line.source,
          sourceKey: line.sourceKey,
          speaker: line.speaker,
          text: line.text,
          startSec: line.startSec,
          endSec: line.endSec,
        })
        .onConflictDoNothing({ target: [utterances.meetingId, utterances.sourceKey] })
        .returning();
      if (!utterance) return { result: "duplicate" };

      emit({ type: "utterance", meetingId, utterance, line });
      return { result: "stored", utterance };
    },
  };
}

// ReturnType<...> names the type of whatever createIngest returns.
export type Ingest = ReturnType<typeof createIngest>;
