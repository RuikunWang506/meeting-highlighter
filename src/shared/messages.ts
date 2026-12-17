// Messages between the server and the panel over the meeting's WebSocket
// (/m/:id/ws?o=<owner token> or ?g=<guest token>), and the bodies of the meeting HTTP endpoints.
// Server-to-panel messages are plain types (the server builds them).
// Panel-to-server messages have zod schemas, because the server must check
// anything a browser sends.
import { z } from "zod";
import {
  FLAG_KINDS,
  FLAG_MODES,
  type FlagKind,
  type FlagMode,
  type FlagStatus,
  type MeetingStatus,
} from "./types.js";

export type MeetingView = {
  id: string;
  title: string | null;
  status: MeetingStatus;
  /** When the meeting started, in ms since 1970. Transcript times count from here. */
  startedAtMs: number;
  /** AI spend so far and the cap, in US cents. New flags are refused at the cap. */
  spendCents: number;
  spendCapCents: number;
  /** The share link (through the tunnel) while sharing is on, else null. */
  shareUrl: string | null;
  /** A short summary of the meeting so far, updated every few minutes. */
  runningSummary: string | null;
};

/** Someone with the panel open. */
export type PresenceView = {
  /** One per open panel (a person with two tabs shows twice). */
  id: string;
  name: string;
  /** They are picking lines to flag right now. */
  selecting: boolean;
  isOwner: boolean;
};

/** A stored (final) transcript line. */
export type UtteranceView = {
  id: number;
  sourceKey: string;
  speaker: string;
  text: string;
  startSec: number;
  endSec: number;
  /** Only on live lines that carry word times; used to measure latency. */
  wordEndsSec?: number[];
};

/** A line still being spoken. Replaced by later partials, then by the final line with the same sourceKey. */
export type PartialView = {
  sourceKey: string;
  speaker: string;
  text: string;
  startSec: number;
  endSec: number;
};

export const CAPTURE_STATES = [
  "idle", // never started for this meeting
  "starting", // the helper process is starting
  "preparing", // loading (or downloading) the speech model
  "live", // transcribing
  "stopping",
  "stopped",
  "failed", // see message, and permission + fix for a missing permission
] as const;
export type CaptureState = (typeof CAPTURE_STATES)[number];

export type CaptureStatus = {
  state: CaptureState;
  message?: string;
  /** For a missing permission: which one ("system_audio_recording" or "microphone"). */
  permission?: string;
  /** For a missing permission: where to grant it. */
  fix?: string;
};

/** A flag as panels see it. */
export type FlagView = {
  id: string;
  kind: FlagKind;
  mode: FlagMode;
  status: FlagStatus;
  createdBy: string;
  note: string | null;
  utteranceIds: number[];
  windowStartSec: number | null;
  windowEndSec: number | null;
  /** The answer or draft. While "running" it grows with each answer_token. */
  result: string | null;
  /** Why it failed, for a "failed" flag. */
  error: string | null;
  model: string | null;
  /** From the flag reaching the server to the first answer text, in ms. */
  latencyFirstTokenMs: number | null;
  costCents: number | null;
  createdAtMs: number;
  /**
   * Do flags wait for the next 30 s of the meeting (the request often goes on)
   * before they run: until this time, in ms since 1970. Null when not waiting.
   */
  waitingUntilMs: number | null;
  /** The GitHub issue or pull request this Do draft was sent to, once the owner sent it. */
  githubUrl: string | null;
};

export type ServerMessage =
  /** Sent once, right after connecting: everything needed to draw the panel. */
  | {
      type: "snapshot";
      meeting: MeetingView;
      utterances: UtteranceView[];
      capture: CaptureStatus;
      /** True for the meeting owner on this computer, who may start and stop capture. */
      isOwner: boolean;
      flags: FlagView[];
      presence: PresenceView[];
      /** "owner/name" when Do drafts can be sent to GitHub (owner only; null for guests). */
      githubRepo: string | null;
    }
  | { type: "utterance"; utterance: UtteranceView }
  | { type: "utterance_partial"; line: PartialView }
  /** A line was dropped (e.g. the mic heard the speakers: an echo). Remove its partial. */
  | { type: "utterance_dropped"; sourceKey: string; reason: "echo" }
  | { type: "meeting"; meeting: MeetingView }
  | { type: "capture_status"; status: CaptureStatus }
  | { type: "error"; message: string; fix?: string }
  | { type: "flag_created"; flag: FlagView }
  /** The flag's status, result, cost or error changed. Replaces the panel's copy. */
  | { type: "flag_status"; flag: FlagView }
  /** More answer text for a running flag: append it to the flag's result. */
  | { type: "answer_token"; flagId: string; text: string }
  /** A create_flag from this panel was refused (rate limit, spend cap, no lines…). */
  | { type: "flag_refused"; message: string }
  /** Who has the panel open. Sent whenever someone joins, leaves or changes. */
  | { type: "presence"; people: PresenceView[] };

/** What a panel sends to create a flag. */
export const createFlagSchema = z.object({
  type: z.literal("create_flag"),
  kind: z.enum(FLAG_KINDS),
  mode: z.enum(FLAG_MODES),
  /** For mode "lines": the ids of the selected final lines. */
  utterance_ids: z.array(z.number().int().positive()).min(1).max(200).optional(),
  note: z.string().trim().max(1000).optional(),
  display_name: z.string().trim().min(1).max(40),
});
export type CreateFlag = z.infer<typeof createFlagSchema>;

/** Panel to server messages. */
export const clientMessageSchema = z.discriminatedUnion("type", [
  // Per-word latency the panel measured for one line (owner only).
  z.object({
    type: z.literal("latency_sample"),
    sourceKey: z.string().min(1).max(200),
    latenciesMs: z.array(z.number().finite()).max(500),
  }),
  createFlagSchema,
  // "Send now" on a Do flag that is still waiting for the rest of the request.
  z.object({ type: z.literal("run_flag_now"), flag_id: z.string().min(1).max(100) }),
  // Your name and whether you are picking lines, shown to everyone.
  z.object({
    type: z.literal("presence"),
    display_name: z.string().trim().min(1).max(40),
    selecting: z.boolean(),
  }),
]);
export type ClientMessage = z.infer<typeof clientMessageSchema>;

// HTTP bodies.

export const createMeetingBodySchema = z
  .object({
    title: z.string().trim().max(200).optional(),
    projectContext: z.string().max(20_000).optional(),
    spendCapCents: z.number().int().positive().optional(),
  })
  .optional();

export type CreateMeetingResponse = {
  id: string;
  panelToken: string;
  /** /m/<id>#o=<owner token>, the owner's panel link without the host. */
  panelPath: string;
  /** The full panel link to open in a browser. */
  panelUrl: string;
};

export type ShareResponse = {
  /** The link to give the other participants, or null after sharing was turned off. */
  shareUrl: string | null;
};

export type LatencyResponse = {
  meetingId: string;
  /**
   * Latency by stage. helper/server/panel: per word, speech to that point ("panel",
   * speech to text on screen, is the MVP target). answer: per Answer flag, from the
   * flag reaching the server to the first answer text.
   */
  stages: Record<
    "helper" | "server" | "panel" | "answer",
    { n: number; medianMs: number | null; p90Ms: number | null }
  >;
};
