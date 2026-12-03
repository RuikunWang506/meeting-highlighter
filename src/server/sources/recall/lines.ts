// The Recall adapter's core: Recall transcript webhook events become
// TranscriptLines (src/shared/transcript.ts), which go through the same ingest
// path as every other source. Recall knows participants' names, so speakers
// are names here instead of "Me" / "Others".
//
// Not wired into the server yet: receiving Recall's webhooks needs a public
// URL, a Recall account and its webhook secret (see README.md in this folder).
import type { TranscriptLine } from "../../../shared/transcript.js";
import { toUtterance, transcriptEventSchema } from "./events.js";

/**
 * One webhook body → one transcript line, or null for events that carry no
 * line (bot status events, the bot's own audio, empty transcripts).
 * `transcript.partial_data` gives a partial line, `transcript.data` a final one.
 */
export function recallEventToLine(body: unknown): TranscriptLine | null {
  const parsed = transcriptEventSchema.safeParse(body);
  if (!parsed.success) return null;
  const utterance = toUtterance(parsed.data);
  if (!utterance) return null;
  return {
    source: "recall",
    sourceKey: utterance.recallUtteranceKey,
    speaker: utterance.speaker,
    text: utterance.text,
    // Recall's "relative" times are seconds since the bot started recording.
    startSec: utterance.startTs,
    endSec: utterance.endTs,
    isFinal: parsed.data.event === "transcript.data",
  };
}
