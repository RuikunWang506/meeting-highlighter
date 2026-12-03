import { describe, expect, it } from "vitest";
import {
  BOT_AUDIO_PARTICIPANT_ID,
  botIdOf,
  eventName,
  meetingStatusForBotEvent,
  type TranscriptEvent,
  toUtterance,
  transcriptEventSchema,
} from "./events.js";

// Builds a transcript.data body in the shape from docs/recall-notes.md §4.
function transcriptEvent(
  words: { text: string; start: number; end: number | null }[],
  participant: { id: number; name: string | null } = { id: 100, name: "Alice Chen" },
): TranscriptEvent {
  return transcriptEventSchema.parse({
    event: "transcript.data",
    data: {
      data: {
        words: words.map((w) => ({
          text: w.text,
          start_timestamp: { relative: w.start },
          end_timestamp: w.end === null ? null : { relative: w.end },
        })),
        language_code: "en",
        participant: { ...participant, is_host: true, platform: "desktop", extra_data: null },
      },
      realtime_endpoint: { id: "re-1", metadata: {} },
      transcript: { id: "tr-1", metadata: {} },
      recording: { id: "rec-1", metadata: {} },
      bot: { id: "bot-1", metadata: { meeting_id: "m-1" } },
    },
  });
}

describe("toUtterance", () => {
  it("joins words, keys on bot, participant and start time", () => {
    const utterance = toUtterance(
      transcriptEvent([
        { text: "what's the", start: 12.34, end: 12.9 },
        { text: "rate limit", start: 12.9, end: 13.5 },
      ]),
    );
    expect(utterance).toEqual({
      recallUtteranceKey: "bot-1:100:12.34",
      speaker: "Alice Chen",
      text: "what's the rate limit",
      startTs: 12.34,
      endTs: 13.5,
    });
  });

  it("uses the last word's start when its end time is null", () => {
    const utterance = toUtterance(
      transcriptEvent([
        { text: "hello", start: 1, end: 1.4 },
        { text: "there", start: 1.5, end: null },
      ]),
    );
    expect(utterance?.endTs).toBe(1.5);
  });

  it("labels a null speaker name as Unknown speaker", () => {
    const utterance = toUtterance(
      transcriptEvent([{ text: "hi", start: 0.2, end: 0.5 }], { id: 7, name: null }),
    );
    expect(utterance?.speaker).toBe("Unknown speaker");
  });

  it("drops the bot's own audio and events without words", () => {
    const botAudio = transcriptEvent([{ text: "beep", start: 1, end: 2 }], {
      id: BOT_AUDIO_PARTICIPANT_ID,
      name: "Meeting Highlighter",
    });
    expect(toUtterance(botAudio)).toBeNull();
    expect(toUtterance(transcriptEvent([]))).toBeNull();
    expect(toUtterance(transcriptEvent([{ text: "  ", start: 1, end: 2 }]))).toBeNull();
  });
});

describe("event helpers", () => {
  it("reads the event name and bot id, or undefined", () => {
    const body = { event: "bot.done", data: { data: { code: "done" }, bot: { id: "bot-9" } } };
    expect(eventName(body)).toBe("bot.done");
    expect(botIdOf(body)).toBe("bot-9");
    expect(eventName("not an object")).toBeUndefined();
    expect(botIdOf({ event: "x", data: {} })).toBeUndefined();
  });

  it("maps bot status events to meeting statuses", () => {
    expect(meetingStatusForBotEvent("bot.in_call_recording")).toBe("live");
    expect(meetingStatusForBotEvent("bot.done")).toBe("ended");
    expect(meetingStatusForBotEvent("bot.fatal")).toBe("failed");
    expect(meetingStatusForBotEvent("bot.recording_permission_denied")).toBeUndefined();
  });
});
