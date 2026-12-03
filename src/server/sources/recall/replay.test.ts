// Replays fixtures/sample/standup.jsonl over real HTTP into the webhook,
// first with the in-memory store, then (if Postgres is running) with the database.
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { createDb } from "../db/client.js";
import { meetings, utterances } from "../db/schema.js";
import { DEFAULT_DATABASE_URL } from "../settings.js";
import { type FixtureLine, REPLAY_BOT_PREFIX, readFixture } from "./fixtures.js";
import { replayFixture, rewriteForReplay, sendOffsetsMs } from "./replay.js";
import { createDbWebhookStore, createMemoryWebhookStore, type WebhookStore } from "./store.js";
import { generateWebhookSecret } from "./verify.js";

const sample = await readFixture("fixtures/sample/standup.jsonl");
const secret = generateWebhookSecret();

// What the sample should produce (see fixtures/sample/README.md).
const EXPECTED_SUMMARY = { status_updated: 4, ignored: 4, stored: 6, duplicate: 1 };
const EXPECTED_LINES = [
  ["Alice Chen", "So for the public API, what's the current rate limit per key?", 4.1, 7.8],
  [
    "Bob Okafor",
    "I think it's 120 requests per minute, but that was before the last change.",
    8.6,
    13.2,
  ],
  ["Unknown speaker", "Sorry, can you repeat that?", 14, 15.6],
  [
    "Carol Diaz",
    "Can someone draft a ticket to raise the limit for enterprise keys and add a Retry-After header?",
    17,
    21.58, // last word's end is null, so its start is used
  ],
  ["Alice Chen", "Let's also check whether the docs mention the burst limit.", 23.5, 27],
  ["Bob Okafor", "I'll look into it after the call.", 28, 30.1],
];

/** Starts the app on a random free port and replays the sample into it. */
async function replaySample(store: WebhookStore, botId: string, meetingId: string) {
  const app = await buildApp({
    checkDb: async () => true,
    recallWebhook: { secret, store, fixturesDir: undefined },
  });
  const url = await app.listen({ host: "127.0.0.1", port: 0 });
  try {
    return await replayFixture(sample, { url, secret, speed: 0, botId, meetingId });
  } finally {
    await app.close();
  }
}

describe("replay helpers", () => {
  it("rewrites the bot id and meeting id, without changing the original", () => {
    const original = sample[3]?.body;
    const rewritten = rewriteForReplay(original, "replay-x", "m-x") as {
      data: { bot: { id: string; metadata: Record<string, string> } };
    };
    expect(rewritten.data.bot).toEqual({ id: "replay-x", metadata: { meeting_id: "m-x" } });
    expect(JSON.stringify(original)).toContain("00000000-0000-4000-8000-00000000b071");
    expect(rewriteForReplay("not json", "b", "m")).toBe("not json");
  });

  it("spaces events by their saved times, divided by speed", () => {
    const at = (iso: string): FixtureLine => ({ received_at: iso, body: {} });
    const lines = [
      at("2026-12-03T10:00:00.000Z"),
      at("2026-12-03T10:00:02.000Z"),
      at("2026-12-03T10:00:10.000Z"),
    ];
    expect(sendOffsetsMs(lines, 1)).toEqual([0, 2000, 10000]);
    expect(sendOffsetsMs(lines, 4)).toEqual([0, 500, 2500]);
    expect(sendOffsetsMs(lines, 0)).toEqual([0, 0, 0]);
  });
});

describe("replaying the sample fixture (in-memory store)", () => {
  it("stores the expected lines once each and ends the meeting", async () => {
    const memory = createMemoryWebhookStore();
    memory.addMeeting("meeting-1", "replay-1");
    const summary = await replaySample(memory.store, "replay-1", "meeting-1");

    expect(summary).toEqual(EXPECTED_SUMMARY);
    expect(memory.utterances().map((u) => [u.speaker, u.text, u.startTs, u.endTs])).toEqual(
      EXPECTED_LINES,
    );
    expect(memory.status("meeting-1")).toBe("ended");
  });
});

// The same replay against Postgres (docker compose). Skipped if it isn't running.
const { db, pool } = createDb(process.env.DATABASE_URL || DEFAULT_DATABASE_URL);
const dbUp = await db.execute(sql`select 1`).then(
  () => true,
  () => false,
);

describe.skipIf(!dbUp)("replaying the sample fixture (Postgres)", () => {
  const botId = `${REPLAY_BOT_PREFIX}test-${randomUUID()}`;
  let meetingId = "";

  afterAll(async () => {
    // Deleting the meeting also deletes its lines (ON DELETE CASCADE).
    if (meetingId) await db.delete(meetings).where(eq(meetings.id, meetingId));
  });

  it("stores the expected lines, dedupes the retry, and a second replay adds nothing", async () => {
    const [meeting] = await db
      .insert(meetings)
      .values({ meetingUrl: "test:replay", recallBotId: botId, panelToken: "test" })
      .returning({ id: meetings.id });
    meetingId = meeting?.id ?? "";

    const store = createDbWebhookStore(db);
    expect(await replaySample(store, botId, meetingId)).toEqual(EXPECTED_SUMMARY);

    const rows = await db
      .select()
      .from(utterances)
      .where(eq(utterances.meetingId, meetingId))
      .orderBy(utterances.startTs);
    expect(rows.map((u) => [u.speaker, u.text, u.startTs, u.endTs])).toEqual(EXPECTED_LINES);
    expect(rows[0]?.recallUtteranceKey).toBe(`${botId}:100:4.1`);

    const [after] = await db.select().from(meetings).where(eq(meetings.id, meetingId));
    expect(after?.status).toBe("ended");
    expect(after?.endedAt).toBeInstanceOf(Date);

    // Recall could redeliver everything; nothing new should be stored.
    const again = await replaySample(store, botId, meetingId);
    expect(again.stored).toBeUndefined();
    expect(again.duplicate).toBe(7);
  });
});

afterAll(async () => {
  await pool.end();
});
