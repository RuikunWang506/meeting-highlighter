// Messages between the server and the panel over the meeting's WebSocket
// (/m/:id/ws?t=<panel_token>), and the bodies of the meeting HTTP endpoints.
// Server-to-panel messages are plain types (the server builds them).
// Panel-to-server messages have zod schemas, because the server must check
// anything a browser sends.
import { z } from "zod";
import type { MeetingStatus } from "./types.js";

export type MeetingView = {
  id: string;
  title: string | null;
  status: MeetingStatus;
  /** When the meeting started, in ms since 1970. Transcript times count from here. */
  startedAtMs: number;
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

export type ServerMessage =
  /** Sent once, right after connecting: everything needed to draw the panel. */
  | {
      type: "snapshot";
      meeting: MeetingView;
      utterances: UtteranceView[];
      capture: CaptureStatus;
      /** True for the meeting owner on this computer, who may start and stop capture. */
      isOwner: boolean;
    }
  | { type: "utterance"; utterance: UtteranceView }
  | { type: "utterance_partial"; line: PartialView }
  /** A line was dropped (e.g. the mic heard the speakers: an echo). Remove its partial. */
  | { type: "utterance_dropped"; sourceKey: string; reason: "echo" }
  | { type: "meeting"; meeting: MeetingView }
  | { type: "capture_status"; status: CaptureStatus }
  | { type: "error"; message: string; fix?: string };

/** Panel to server: per-word latency the panel measured for one line (owner only). */
export const clientMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("latency_sample"),
    sourceKey: z.string().min(1).max(200),
    latenciesMs: z.array(z.number().finite()).max(500),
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
  /** /m/<id>?t=<token>, the panel link without the host. */
  panelPath: string;
  /** The full panel link to open in a browser. */
  panelUrl: string;
};

export type LatencyResponse = {
  meetingId: string;
  /** Per-word latency by stage. "panel" is speech to text on screen, the MVP target. */
  stages: Record<
    "helper" | "server" | "panel",
    { n: number; medianMs: number | null; p90Ms: number | null }
  >;
};
