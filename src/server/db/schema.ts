import {
  bigint,
  doublePrecision,
  index,
  integer,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { FLAG_KINDS, FLAG_STATUSES, MEETING_STATUSES } from "../../shared/types.js";

// Transcript times (start_ts, end_ts, window_*_ts) are seconds since the bot
// started recording, as floats. They make "the last 30 s" easy to compute and
// replays independent of the wall clock. Revisit in M1 against Recall's payload.

export const meetingStatus = pgEnum("meeting_status", MEETING_STATUSES);
export const flagKind = pgEnum("flag_kind", FLAG_KINDS);
export const flagStatus = pgEnum("flag_status", FLAG_STATUSES);

export const meetings = pgTable("meetings", {
  id: uuid("id").primaryKey().defaultRandom(),
  meetingUrl: text("meeting_url").notNull(),
  recallBotId: text("recall_bot_id").unique(),
  panelToken: text("panel_token").notNull(),
  status: meetingStatus("status").notNull().default("created"),
  projectContext: text("project_context"),
  runningSummary: text("running_summary"),
  // Float, because one flag can cost a fraction of a cent.
  spendCents: doublePrecision("spend_cents").notNull().default(0),
  spendCapCents: integer("spend_cap_cents").notNull().default(500),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  endedAt: timestamp("ended_at", { withTimezone: true }),
});

export const utterances = pgTable(
  "utterances",
  {
    // mode: "number" returns a JS number instead of a string. Safe up to 2^53.
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    meetingId: uuid("meeting_id")
      .notNull()
      .references(() => meetings.id, { onDelete: "cascade" }),
    // Unique, so a repeated webhook delivery can't insert the same line twice.
    recallUtteranceKey: text("recall_utterance_key").notNull().unique(),
    speaker: text("speaker").notNull(),
    text: text("text").notNull(),
    startTs: doublePrecision("start_ts").notNull(),
    endTs: doublePrecision("end_ts").notNull(),
  },
  (table) => [index("utterances_meeting_time_idx").on(table.meetingId, table.startTs)],
);

export const flags = pgTable(
  "flags",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    meetingId: uuid("meeting_id")
      .notNull()
      .references(() => meetings.id, { onDelete: "cascade" }),
    utteranceIds: bigint("utterance_ids", { mode: "number" }).array().notNull().default([]),
    windowStartTs: doublePrecision("window_start_ts"),
    windowEndTs: doublePrecision("window_end_ts"),
    createdBy: text("created_by").notNull(),
    kind: flagKind("kind").notNull(),
    note: text("note"),
    status: flagStatus("status").notNull().default("queued"),
    result: text("result"),
    model: text("model"),
    tokensIn: integer("tokens_in"),
    tokensOut: integer("tokens_out"),
    cachedTokens: integer("cached_tokens"),
    latencyFirstTokenMs: integer("latency_first_token_ms"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("flags_meeting_created_idx").on(table.meetingId, table.createdAt),
    // Used on startup to resume flags left "queued" or "running".
    index("flags_status_idx").on(table.status),
  ],
);

// Row types inferred from the tables, e.g. for function parameters.
export type Meeting = typeof meetings.$inferSelect;
export type Utterance = typeof utterances.$inferSelect;
export type Flag = typeof flags.$inferSelect;
