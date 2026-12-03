// The "replay" transcript source: feeds a saved transcript (one TranscriptLine
// per line, as written to recordings/) through ingest, at real speed or faster.
// The CLI around this is src/server/cli/replay.ts (`pnpm replay`).
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { type TranscriptLine, transcriptLineSchema } from "../../shared/transcript.js";
import type { Ingest, IngestResult } from "../ingest.js";

/** Parse a transcript file. Errors name the line number. Blank lines are skipped. */
export function parseTranscriptFile(text: string): TranscriptLine[] {
  const lines: TranscriptLine[] = [];
  text.split("\n").forEach((raw, index) => {
    if (raw.trim() === "") return;
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      throw new Error(`Line ${index + 1} is not valid JSON`);
    }
    const result = transcriptLineSchema.safeParse(json);
    if (!result.success) {
      const issue = result.error.issues[0];
      throw new Error(`Line ${index + 1}: ${issue?.path.join(".")}: ${issue?.message}`);
    }
    lines.push(result.data);
  });
  return lines;
}

export async function readTranscriptFile(path: string): Promise<TranscriptLine[]> {
  return parseTranscriptFile(await readFile(path, "utf8"));
}

/**
 * When to send each line, in ms after the replay starts. A line is sent when
 * its speech ended (endSec), divided by speed. Speed 0 means no waiting.
 */
export function sendTimesMs(lines: TranscriptLine[], speed: number): number[] {
  return lines.map((line) => (speed === 0 ? 0 : (line.endSec * 1000) / speed));
}

export type ReplayOptions = {
  // Only the ingest function is needed, so the CLI can pass one that posts to the server.
  ingest: Pick<Ingest, "ingest">;
  meetingId: string;
  /** 1 = real speed, 4 = four times faster, 0 = no waiting at all. */
  speed: number;
  onLine?: (info: { line: TranscriptLine; atMs: number; outcome: IngestResult }) => void;
};

/** Counts of each outcome, e.g. { stored: 6, duplicate: 1, partial: 3 }. */
export type ReplaySummary = Partial<Record<IngestResult["result"], number>>;

export async function replayTranscript(
  lines: TranscriptLine[],
  options: ReplayOptions,
): Promise<ReplaySummary> {
  const summary: ReplaySummary = {};
  const times = sendTimesMs(lines, options.speed);
  const startedAt = performance.now();

  for (const [index, original] of lines.entries()) {
    const atMs = times[index] ?? 0;
    // Wait until this line's time, measured from the start, so slow steps
    // don't add up and make the replay drift. A line out of order goes at once.
    const waitMs = atMs - (performance.now() - startedAt);
    if (waitMs > 0) await sleep(waitMs);

    // Whatever source recorded it, it now comes from a replay.
    const line: TranscriptLine = { ...original, source: "replay" };
    const outcome = await options.ingest.ingest(options.meetingId, line);
    summary[outcome.result] = (summary[outcome.result] ?? 0) + 1;
    options.onLine?.({ line, atMs, outcome });
  }
  return summary;
}
