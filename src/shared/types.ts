// Types shared by the server and the panel.
// WebSocket message types arrive in M2.

// "as const" keeps the exact strings, so we can build types and DB enums from
// one list instead of repeating them.
export const MEETING_STATUSES = ["created", "joining", "live", "ended", "failed"] as const;
export const FLAG_KINDS = ["answer", "do"] as const;
export const FLAG_STATUSES = ["queued", "running", "done", "failed"] as const;

// (typeof LIST)[number] means "any one element of LIST", e.g. "answer" | "do".
export type MeetingStatus = (typeof MEETING_STATUSES)[number];
export type FlagKind = (typeof FLAG_KINDS)[number];
export type FlagStatus = (typeof FLAG_STATUSES)[number];

export type HealthResponse = {
  ok: boolean;
  db: "up" | "down";
};
