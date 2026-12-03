// Shapes of the Recall webhook events we use (docs/recall-notes.md §4 and §7).
// zod drops fields we don't list, so these schemas only describe what we read.
// The full raw payload is still saved to fixtures/.
import { z } from "zod";

// The meeting statuses of the old Recall-bot design (before local capture). The
// current meetings table has only created/live/ended; mapping these onto it is
// left for when the bot adapter is wired in.
type BotMeetingStatus = "joining" | "live" | "ended" | "failed";

/** Participant id Recall uses for the bot's own output audio. Never stored. */
export const BOT_AUDIO_PARTICIPANT_ID = 2147483647;
export const UNKNOWN_SPEAKER = "Unknown speaker";

// Every event has an "event" name and, for the events we handle, data.bot.id.
const envelopeSchema = z.object({ event: z.string() });
const botRefSchema = z.object({ data: z.object({ bot: z.object({ id: z.string().min(1) }) }) });

const timestampSchema = z.object({ relative: z.number() });

const wordSchema = z.object({
  text: z.string(),
  start_timestamp: timestampSchema,
  // The last word of an event often has no end time yet.
  end_timestamp: timestampSchema.nullable().optional(),
});

export const transcriptEventSchema = z.object({
  event: z.enum(["transcript.data", "transcript.partial_data"]),
  data: z.object({
    data: z.object({
      words: z.array(wordSchema),
      participant: z.object({
        id: z.number().int(),
        name: z.string().nullable().optional(),
      }),
    }),
    bot: z.object({ id: z.string().min(1) }),
  }),
});
export type TranscriptEvent = z.infer<typeof transcriptEventSchema>;

/** The event name, or undefined if the body isn't a Recall event at all. */
export function eventName(body: unknown): string | undefined {
  const result = envelopeSchema.safeParse(body);
  return result.success ? result.data.event : undefined;
}

/** data.bot.id, which every transcript and bot status event carries. */
export function botIdOf(body: unknown): string | undefined {
  const result = botRefSchema.safeParse(body);
  return result.success ? result.data.data.bot.id : undefined;
}

/** A transcript line ready to insert, minus the meeting id. */
export type UtteranceFields = {
  recallUtteranceKey: string;
  speaker: string;
  text: string;
  startTs: number;
  endTs: number;
};

/**
 * Turn a transcript event into one line for the panel and the database.
 * Returns null when there is nothing to keep (the bot's own audio, or no words).
 */
export function toUtterance(event: TranscriptEvent): UtteranceFields | null {
  const { participant, words } = event.data.data;
  if (participant.id === BOT_AUDIO_PARTICIPANT_ID) return null;

  const spoken = words.filter((word) => word.text.trim() !== "");
  const first = spoken[0];
  if (!first) return null;

  const startTs = first.start_timestamp.relative;
  // Use the latest time we have: a word's end, or its start when the end is missing.
  const endTs = Math.max(
    ...spoken.map((word) => word.end_timestamp?.relative ?? word.start_timestamp.relative),
  );

  return {
    // Recall gives no utterance id. A final line has a fixed speaker and start
    // time, so a retried delivery of the same event produces the same key.
    // This is our inference, not confirmed by Recall (see recall-notes §4).
    recallUtteranceKey: `${event.data.bot.id}:${participant.id}:${startTs}`,
    speaker: participant.name?.trim() || UNKNOWN_SPEAKER,
    text: spoken.map((word) => word.text.trim()).join(" "),
    startTs,
    endTs,
  };
}

// Bot status events arrive through the dashboard (Svix) webhook. We go by the
// event name, because the values of data.data.code aren't confirmed.
// Events not listed here (e.g. recording_permission_denied) don't change the status.
const MEETING_STATUS_BY_BOT_EVENT: Record<string, BotMeetingStatus> = {
  "bot.joining_call": "joining",
  "bot.in_waiting_room": "joining",
  "bot.in_call_not_recording": "joining",
  "bot.recording_permission_allowed": "joining",
  "bot.in_call_recording": "live",
  "bot.call_ended": "ended",
  "bot.done": "ended",
  "bot.fatal": "failed",
};

export function meetingStatusForBotEvent(event: string): BotMeetingStatus | undefined {
  return MEETING_STATUS_BY_BOT_EVENT[event];
}
