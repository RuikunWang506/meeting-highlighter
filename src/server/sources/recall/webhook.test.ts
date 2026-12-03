import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { parseFixture } from "./fixtures.js";
import { createMemoryWebhookStore, type WebhookStore } from "./store.js";
import { generateWebhookSecret, signRecallPayload } from "./verify.js";

const secret = generateWebhookSecret();
const BOT_ID = "bot-abc";
const MEETING_ID = "meeting-1";

function finalLine(start: number, text = "what's the rate limit", bot = BOT_ID) {
  return {
    event: "transcript.data",
    data: {
      data: {
        words: [{ text, start_timestamp: { relative: start }, end_timestamp: null }],
        language_code: "en",
        participant: { id: 100, name: "Alice Chen", is_host: true, platform: "desktop" },
      },
      bot: { id: bot, metadata: { meeting_id: MEETING_ID } },
    },
  };
}

async function setup(
  options: { secret?: string; fixturesDir?: string; store?: WebhookStore } = {},
) {
  const memory = createMemoryWebhookStore();
  memory.addMeeting(MEETING_ID, BOT_ID);
  const app = await buildApp({
    checkDb: async () => true,
    recallWebhook: {
      secret: "secret" in options ? options.secret : secret,
      store: options.store ?? memory.store,
      fixturesDir: options.fixturesDir,
    },
  });
  // Sends a body the way Recall does: exact JSON text plus signature headers.
  const send = (body: unknown, headers?: Record<string, string>) => {
    const payload = typeof body === "string" ? body : JSON.stringify(body);
    return app.inject({
      method: "POST",
      url: "/webhooks/recall",
      payload,
      headers: {
        "content-type": "application/json",
        ...(headers ?? signRecallPayload(secret, payload)),
      },
    });
  };
  return { app, memory, send };
}

describe("POST /webhooks/recall", () => {
  it("stores a signed final line and ignores a repeat delivery", async () => {
    const { memory, send } = await setup();
    const first = await send(finalLine(12.34));
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ result: "stored" });

    const again = await send(finalLine(12.34));
    expect(again.json()).toEqual({ result: "duplicate" });

    expect(memory.utterances()).toEqual([
      {
        meetingId: MEETING_ID,
        recallUtteranceKey: "bot-abc:100:12.34",
        speaker: "Alice Chen",
        text: "what's the rate limit",
        startTs: 12.34,
        endTs: 12.34,
      },
    ]);
  });

  it("rejects bad or missing signatures with 401 and stores nothing", async () => {
    const { memory, send } = await setup();
    const body = JSON.stringify(finalLine(1));
    const signedForOtherBody = signRecallPayload(secret, `${body} `);
    expect((await send(body, signedForOtherBody)).statusCode).toBe(401);
    expect((await send(body, {})).statusCode).toBe(401);
    const wrongSecret = signRecallPayload(generateWebhookSecret(), body);
    expect((await send(body, wrongSecret)).statusCode).toBe(401);
    expect(memory.utterances()).toHaveLength(0);
  });

  it("refuses everything with 503 when no webhook secret is configured", async () => {
    const { send } = await setup({ secret: undefined });
    const response = await send(finalLine(1));
    expect(response.statusCode).toBe(503);
  });

  it("replies 200 to events it can't use, so Recall doesn't retry them", async () => {
    const { memory, send } = await setup();
    const cases: [unknown, string][] = [
      [{ event: "participant_events.join", data: {} }, "event not handled"],
      [{ event: "transcript.data", data: { nonsense: true } }, "unexpected payload shape"],
      [finalLine(5, "hello", "some-other-bot"), "unknown bot"],
      ["this is not json", "not an event"],
      [{ ...finalLine(6), event: "transcript.partial_data" }, "partial line"],
    ];
    for (const [body, reason] of cases) {
      const response = await send(body);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ result: "ignored", reason });
    }
    expect(memory.utterances()).toHaveLength(0);
  });

  it("updates the meeting status from bot events and never reopens an ended meeting", async () => {
    const { memory, send } = await setup();
    const botEvent = (event: string) => ({
      event,
      data: { data: { code: event.slice(4), sub_code: null }, bot: { id: BOT_ID } },
    });
    expect((await send(botEvent("bot.in_call_recording"))).json()).toEqual({
      result: "status_updated",
    });
    expect(memory.status(MEETING_ID)).toBe("live");
    await send(botEvent("bot.done"));
    expect(memory.status(MEETING_ID)).toBe("ended");
    await send(botEvent("bot.in_call_recording")); // late, out of order
    expect(memory.status(MEETING_ID)).toBe("ended");
  });

  it("replies 500 when the database fails, so Recall retries", async () => {
    const failing: WebhookStore = {
      findMeetingIdByBotId: async () => MEETING_ID,
      insertUtterance: async () => {
        throw new Error("connection refused");
      },
      updateMeetingStatus: async () => {},
    };
    const { send } = await setup({ store: failing });
    expect((await send(finalLine(1))).statusCode).toBe(500);
  });

  it("saves every verified payload to fixtures/<botId>.jsonl, but not replayed ones", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fixtures-"));
    const { send } = await setup({ fixturesDir: dir });
    const headers = signRecallPayload(secret, JSON.stringify(finalLine(1)), { id: "msg_42" });
    await send(JSON.stringify(finalLine(1)), headers);
    await send({ event: "participant_events.join", data: { bot: { id: BOT_ID } } });
    await send(finalLine(2, "replayed", "replay-123"));
    // An unsigned request is not saved.
    await send(finalLine(3), {});

    const saved = parseFixture(readFileSync(join(dir, `${BOT_ID}.jsonl`), "utf8"));
    expect(saved.map((line) => line.webhook_id?.startsWith("msg_"))).toEqual([true, true]);
    expect(saved[0]?.webhook_id).toBe("msg_42");
    expect(saved[0]?.body).toEqual(finalLine(1));
    expect(() => readFileSync(join(dir, "replay-123.jsonl"))).toThrow();
  });
});
