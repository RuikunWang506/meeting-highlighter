// Database access used by the Recall webhook. It's an interface so tests can
// use the in-memory version below instead of Postgres.
import { and, eq, notInArray } from "drizzle-orm";
import type { MeetingStatus } from "../../shared/types.js";
import type { Db } from "../db/client.js";
import { meetings, utterances } from "../db/schema.js";
import type { UtteranceFields } from "./events.js";

// Once a meeting has ended or failed, later (or out-of-order) bot events
// must not bring it back to "live".
const FINAL_STATUSES: MeetingStatus[] = ["ended", "failed"];

export type WebhookStore = {
  findMeetingIdByBotId(botId: string): Promise<string | undefined>;
  /** Returns true if inserted, false if a line with the same key already exists. */
  insertUtterance(meetingId: string, utterance: UtteranceFields): Promise<boolean>;
  updateMeetingStatus(meetingId: string, status: MeetingStatus): Promise<void>;
};

export function createDbWebhookStore(db: Db): WebhookStore {
  return {
    async findMeetingIdByBotId(botId) {
      const rows = await db
        .select({ id: meetings.id })
        .from(meetings)
        .where(eq(meetings.recallBotId, botId))
        .limit(1);
      return rows[0]?.id;
    },

    async insertUtterance(meetingId, utterance) {
      // ON CONFLICT DO NOTHING on the unique key: a repeated delivery inserts
      // nothing and returns no row.
      const inserted = await db
        .insert(utterances)
        .values({ meetingId, ...utterance })
        .onConflictDoNothing({ target: utterances.recallUtteranceKey })
        .returning({ id: utterances.id });
      return inserted.length > 0;
    },

    async updateMeetingStatus(meetingId, status) {
      const isFinal = FINAL_STATUSES.includes(status);
      await db
        .update(meetings)
        // The "..." adds endedAt only when the meeting is over.
        .set({ status, ...(isFinal ? { endedAt: new Date() } : {}) })
        .where(and(eq(meetings.id, meetingId), notInArray(meetings.status, FINAL_STATUSES)));
    },
  };
}

/** In-memory store for tests. Same rules as the database version. */
export function createMemoryWebhookStore() {
  const meetingsByBotId = new Map<string, string>();
  const statuses = new Map<string, MeetingStatus>();
  const lines = new Map<string, UtteranceFields & { meetingId: string }>();

  const store: WebhookStore = {
    async findMeetingIdByBotId(botId) {
      return meetingsByBotId.get(botId);
    },
    async insertUtterance(meetingId, utterance) {
      if (lines.has(utterance.recallUtteranceKey)) return false;
      lines.set(utterance.recallUtteranceKey, { meetingId, ...utterance });
      return true;
    },
    async updateMeetingStatus(meetingId, status) {
      const current = statuses.get(meetingId);
      if (current && FINAL_STATUSES.includes(current)) return;
      statuses.set(meetingId, status);
    },
  };

  return {
    store,
    addMeeting(meetingId: string, botId: string) {
      meetingsByBotId.set(botId, meetingId);
      statuses.set(meetingId, "created");
    },
    utterances: () => [...lines.values()],
    status: (meetingId: string) => statuses.get(meetingId),
  };
}
