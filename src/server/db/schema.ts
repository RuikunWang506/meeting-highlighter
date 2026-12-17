import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { index, integer, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { TRANSCRIPT_SOURCES } from "../../shared/transcript.js";
import { FLAG_KINDS, FLAG_MODES, FLAG_STATUSES, MEETING_STATUSES } from "../../shared/types.js";

// Notes on SQLite:
// - Times in the transcript (start_sec, end_sec, window_*_sec) are seconds since
//   the meeting started, stored as REAL (a float).
// - Dates (started_at, created_at) are stored as milliseconds since 1970 in an
//   INTEGER. mode: "timestamp_ms" makes Drizzle give us JavaScript Date objects.
// - SQLite has no enum type. { enum: [...] } only narrows the TypeScript type;
//   zod checks values before they reach the database.

// Current time in ms, computed by SQLite, as the column default.
const nowMs = sql`(cast(unixepoch('subsec') * 1000 as integer))`;

export const meetings = sqliteTable("meetings", {
  // $defaultFn runs in JavaScript when Drizzle inserts a row without an id.
  id: text("id")
    .primaryKey()
    .$defaultFn(() => randomUUID()),
  title: text("title"),
  status: text("status", { enum: MEETING_STATUSES }).notNull().default("created"),
  // The owner's secret. Never in a share link: the owner's panel sends it in the
  // X-Owner-Token header (and as ?o= on its own WebSocket).
  panelToken: text("panel_token").notNull(),
  // The guests' secret, in the share link (?g=). New on every Share, null when not shared.
  guestToken: text("guest_token"),
  shareUrl: text("share_url"),
  projectContext: text("project_context"),
  runningSummary: text("running_summary"),
  // The last utterance id the running summary covers; only newer lines are summarized next time.
  summaryUntilId: integer("summary_until_id"),
  // A float, because one flag can cost a fraction of a cent.
  spendCents: real("spend_cents").notNull().default(0),
  spendCapCents: integer("spend_cap_cents").notNull().default(500),
  startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull().default(nowMs),
  endedAt: integer("ended_at", { mode: "timestamp_ms" }),
});

export const utterances = sqliteTable(
  "utterances",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    meetingId: text("meeting_id")
      .notNull()
      .references(() => meetings.id, { onDelete: "cascade" }),
    source: text("source", { enum: TRANSCRIPT_SOURCES }).notNull(),
    sourceKey: text("source_key").notNull(),
    speaker: text("speaker").notNull(),
    text: text("text").notNull(),
    startSec: real("start_sec").notNull(),
    endSec: real("end_sec").notNull(),
  },
  (table) => [
    // A line with the same key in the same meeting is stored only once.
    uniqueIndex("utterances_meeting_source_key_idx").on(table.meetingId, table.sourceKey),
    index("utterances_meeting_time_idx").on(table.meetingId, table.startSec),
  ],
);

export const flags = sqliteTable(
  "flags",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => randomUUID()),
    meetingId: text("meeting_id")
      .notNull()
      .references(() => meetings.id, { onDelete: "cascade" }),
    // Stored as JSON text, e.g. "[12,13,14]". $type tells TypeScript what's inside.
    utteranceIds: text("utterance_ids", { mode: "json" })
      .$type<number[]>()
      .notNull()
      .default(sql`'[]'`),
    windowStartSec: real("window_start_sec"),
    windowEndSec: real("window_end_sec"),
    createdBy: text("created_by").notNull(),
    kind: text("kind", { enum: FLAG_KINDS }).notNull(),
    // How the lines were chosen. "last_30s" flags re-read their window when they
    // run, to include lines that became final just after the flag.
    mode: text("mode", { enum: FLAG_MODES }).notNull().default("last_30s"),
    note: text("note"),
    status: text("status", { enum: FLAG_STATUSES }).notNull().default("queued"),
    result: text("result"),
    model: text("model"),
    tokensIn: integer("tokens_in"),
    tokensOut: integer("tokens_out"),
    cachedTokens: integer("cached_tokens"),
    latencyFirstTokenMs: integer("latency_first_token_ms"),
    // What went wrong, for a "failed" flag (shown in the panel).
    error: text("error"),
    // What this flag cost, from its token usage. Added to the meeting's spend_cents.
    costCents: real("cost_cents"),
    // Where an approved Do draft went on GitHub (the issue or pull request page).
    githubUrl: text("github_url"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().default(nowMs),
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
