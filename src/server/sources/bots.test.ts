import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { transcriptLineSchema } from "../../shared/transcript.js";
import { openDb } from "../db/client.js";
import { meetings } from "../db/schema.js";
import { createIngest } from "../ingest.js";
import {
  attendeeUtteranceToLine,
  attendeeWebhookToLine,
  fetchAttendeeLines,
  verifyAttendeeSignature,
} from "./attendee.js";
import { LinePoller } from "./poll.js";
import { fetchVexaLines, vexaSegmentToLine } from "./vexa.js";
import {
  rtmsTimeToSec,
  rtmsTranscriptToLine,
  verifyZoomWebhook,
  zoomUrlValidation,
} from "./zoomRtms.js";

const startedAtMs = Date.UTC(2026, 11, 3, 10, 0, 0);

/** A fetch that answers every request with this JSON, and records the request. */
function fakeFetch(body: unknown, status = 200) {
  return vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
    Response.json(body, { status }),
  ) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
}

describe("Attendee", () => {
  // The README's example (transcription as a string) and the webhook guide's shape (an object).
  const readmeUtterance = {
    speaker_name: "Noah Duncan",
    speaker_uuid: "16778240",
    speaker_user_uuid: "AAB6E21A-6B36-EA95-58EC-5AF42CD48AF8",
    timestamp_ms: 1079,
    duration_ms: 7710,
    transcription: "You can totally record this.",
  };

  it("maps an utterance in either documented shape", () => {
    const line = attendeeUtteranceToLine(readmeUtterance, { meetingStartedAtMs: startedAtMs });
    expect(line).toEqual({
      source: "attendee",
      sourceKey: "attendee:16778240:1079",
      speaker: "Noah Duncan",
      text: "You can totally record this.",
      startSec: 1.079,
      endSec: 8.789,
      isFinal: true,
    });
    expect(transcriptLineSchema.safeParse(line).success).toBe(true);
    const asObject = attendeeUtteranceToLine(
      { ...readmeUtterance, transcription: { transcript: "Hello", words: [] } },
      { meetingStartedAtMs: startedAtMs },
    );
    expect(asObject?.text).toBe("Hello");
  });

  it("converts epoch timestamps and skips empty utterances", () => {
    const line = attendeeUtteranceToLine(
      { ...readmeUtterance, timestamp_ms: startedAtMs + 65_000, duration_ms: 2000 },
      { meetingStartedAtMs: startedAtMs },
    );
    expect(line?.startSec).toBe(65);
    expect(line?.endSec).toBe(67);
    expect(
      attendeeUtteranceToLine(
        { ...readmeUtterance, transcription: null },
        { meetingStartedAtMs: startedAtMs },
      ),
    ).toBeNull();
  });

  it("reads transcript.update webhooks and ignores other triggers", () => {
    const envelope = { idempotency_key: "k", bot_id: "bot_1", bot_metadata: null };
    const options = { meetingStartedAtMs: startedAtMs };
    expect(
      attendeeWebhookToLine(
        { ...envelope, trigger: "transcript.update", data: readmeUtterance },
        options,
      )?.speaker,
    ).toBe("Noah Duncan");
    expect(
      attendeeWebhookToLine({ ...envelope, trigger: "bot.state_change", data: {} }, options),
    ).toBeNull();
  });

  it("checks the webhook signature over the key-sorted body", () => {
    const secret = Buffer.from("project secret").toString("base64");
    const body = { trigger: "transcript.update", bot_id: "bot_1", data: { b: 1, a: [2, "x"] } };
    const signed = '{"bot_id":"bot_1","data":{"a":[2,"x"],"b":1},"trigger":"transcript.update"}';
    const signature = createHmac("sha256", Buffer.from(secret, "base64"))
      .update(signed)
      .digest("base64");
    expect(verifyAttendeeSignature(body, signature, secret)).toBe(true);
    expect(verifyAttendeeSignature({ ...body, bot_id: "other" }, signature, secret)).toBe(false);
    expect(verifyAttendeeSignature(body, undefined, secret)).toBe(false);
  });

  it("fetches a bot's transcript with the API key", async () => {
    const fetchFn = fakeFetch([readmeUtterance]);
    const lines = await fetchAttendeeLines({
      apiKey: "key",
      botId: "bot_1",
      meetingStartedAtMs: startedAtMs,
      fetchFn,
    });
    expect(lines).toHaveLength(1);
    const [url, init] = fetchFn.mock.calls[0] ?? [];
    expect(url).toBe("https://app.attendee.dev/api/v1/bots/bot_1/transcript");
    expect(init?.headers).toEqual({ Authorization: "Token key" });
    await expect(
      fetchAttendeeLines({
        apiKey: "bad",
        botId: "bot_1",
        meetingStartedAtMs: startedAtMs,
        fetchFn: fakeFetch({}, 401),
      }),
    ).rejects.toThrow(/refused the API key/);
  });
});

describe("Vexa", () => {
  // The example from docs.vexa.ai/api/meetings.
  const segment = {
    segment_id: "sess_9c2a:spk1:12400",
    speaker: "Jane Liu",
    text: "Let's lock the renewal pricing by July 1.",
    start: 12.4,
    end: 15.1,
    language: "en",
    completed: true,
    confidence: 0.93,
  };

  it("maps confirmed segments to final lines and drafts to partial ones", () => {
    expect(vexaSegmentToLine(segment)).toEqual({
      source: "vexa",
      sourceKey: "vexa:sess_9c2a:spk1:12400",
      speaker: "Jane Liu",
      text: "Let's lock the renewal pricing by July 1.",
      startSec: 12.4,
      endSec: 15.1,
      isFinal: true,
    });
    expect(vexaSegmentToLine({ ...segment, completed: false })?.isFinal).toBe(false);
    expect(vexaSegmentToLine({ ...segment, speaker: "" })?.speaker).toBe("Unknown");
    expect(vexaSegmentToLine({ ...segment, source: "chat" })).toBeNull();
    expect(vexaSegmentToLine({ ...segment, text: "  " })).toBeNull();
  });

  it("fetches a meeting's segments with the API key", async () => {
    const fetchFn = fakeFetch({ segments: [segment] });
    const lines = await fetchVexaLines({
      apiKey: "vxa_key",
      platform: "google_meet",
      nativeMeetingId: "abc-defg-hij",
      fetchFn,
    });
    expect(lines.map((l) => l.speaker)).toEqual(["Jane Liu"]);
    const [url, init] = fetchFn.mock.calls[0] ?? [];
    expect(url).toBe("https://api.cloud.vexa.ai/transcripts/google_meet/abc-defg-hij");
    expect(init?.headers).toEqual({ "X-API-Key": "vxa_key" });
  });
});

describe("Zoom RTMS", () => {
  it("checks webhook signatures and refuses old ones", () => {
    const secretToken = "zoom secret";
    const rawBody = '{"event":"meeting.rtms_started","payload":{}}';
    const timestamp = "1796292000";
    const nowMs = Number(timestamp) * 1000 + 10_000;
    const signature = `v0=${createHmac("sha256", secretToken).update(`v0:${timestamp}:${rawBody}`).digest("hex")}`;
    expect(verifyZoomWebhook({ rawBody, timestamp, signature, secretToken, nowMs })).toBe(true);
    expect(
      verifyZoomWebhook({ rawBody: `${rawBody} `, timestamp, signature, secretToken, nowMs }),
    ).toBe(false);
    expect(
      verifyZoomWebhook({ rawBody, timestamp, signature, secretToken, nowMs: nowMs + 600_000 }),
    ).toBe(false);
  });

  it("answers the URL validation challenge", () => {
    const answer = zoomUrlValidation("qgg8vlvZRS6UYooatFL8Aw", "secret");
    expect(answer.plainToken).toBe("qgg8vlvZRS6UYooatFL8Aw");
    expect(answer.encryptedToken).toBe(
      createHmac("sha256", "secret").update("qgg8vlvZRS6UYooatFL8Aw").digest("hex"),
    );
  });

  it("turns RTMS times into seconds since the meeting started, whatever the unit", () => {
    expect(rtmsTimeToSec(startedAtMs + 5000, startedAtMs)).toBe(5); // ms since 1970
    expect(rtmsTimeToSec((startedAtMs + 5000) * 1000, startedAtMs)).toBe(5); // µs since 1970
    expect(rtmsTimeToSec(5000, startedAtMs)).toBe(5); // ms since the stream started
  });

  it("maps a transcript callback to a line", () => {
    const line = rtmsTranscriptToLine(
      Buffer.from("Ship it on Friday."),
      startedAtMs + 9000,
      { userId: 16778240, userName: "Ana", startTs: startedAtMs + 7000, endTs: startedAtMs + 9000 },
      { meetingStartedAtMs: startedAtMs },
    );
    expect(line).toMatchObject({
      source: "zoom_rtms",
      speaker: "Ana",
      text: "Ship it on Friday.",
      startSec: 7,
      endSec: 9,
      isFinal: true,
    });
    expect(transcriptLineSchema.safeParse(line).success).toBe(true);
  });
});

describe("LinePoller", () => {
  it("sends new and changed lines only, and they reach ingest", async () => {
    const { db } = await openDb(":memory:");
    const [meeting] = await db.insert(meetings).values({ panelToken: "t" }).returning();
    if (!meeting) throw new Error("no meeting");
    const ingest = createIngest(db);
    let segments: unknown[] = [
      { segment_id: "s1", speaker: "Jane", text: "Let's", start: 1, end: 2, completed: false },
    ];
    const sent: string[] = [];
    const poller = new LinePoller({
      fetchLines: async () => segments.map(vexaSegmentToLine).filter(Boolean) as never,
      send: async (lines) => {
        for (const line of lines) {
          sent.push(`${line.isFinal ? "final" : "partial"} ${line.text}`);
          await ingest.ingest(meeting.id, line);
        }
      },
      log: () => {},
    });

    expect(await poller.tick()).toBe(1);
    expect(await poller.tick()).toBe(0); // nothing changed
    segments = [
      {
        segment_id: "s1",
        speaker: "Jane",
        text: "Let's ship it.",
        start: 1,
        end: 3,
        completed: true,
      },
      { segment_id: "s2", speaker: "Ben", text: "Agreed.", start: 4, end: 5, completed: true },
    ];
    expect(await poller.tick()).toBe(2);
    expect(await poller.tick()).toBe(0);
    expect(sent).toEqual(["partial Let's", "final Let's ship it.", "final Agreed."]);
  });
});
