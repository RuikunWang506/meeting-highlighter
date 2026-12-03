// The panel's view of a meeting, updated by each message from the server.
// Kept free of React so it can be tested on its own.
import type {
  CaptureStatus,
  FlagView,
  MeetingView,
  PartialView,
  PresenceView,
  ServerMessage,
  UtteranceView,
} from "../shared/messages.js";

export type TranscriptState = {
  meeting: MeetingView | null;
  isOwner: boolean;
  capture: CaptureStatus;
  /** Final lines, in spoken order. */
  utterances: UtteranceView[];
  /** Lines still being spoken, by sourceKey, with when they last changed. */
  partials: Record<string, PartialView & { updatedAtMs: number }>;
  error: { message: string; fix?: string } | null;
  /** Every flag in the meeting, oldest first. */
  flags: FlagView[];
  /** Why this panel's last flag was refused, until the next flag works. */
  flagRefused: string | null;
  /** Who has the panel open. */
  presence: PresenceView[];
  /** "owner/name" when the owner can send Do drafts to GitHub. */
  githubRepo: string | null;
};

export const initialState: TranscriptState = {
  meeting: null,
  isOwner: false,
  capture: { state: "idle" },
  utterances: [],
  partials: {},
  error: null,
  flags: [],
  flagRefused: null,
  presence: [],
  githubRepo: null,
};

/** A row to draw: a final line or a partial one. */
export type Row = (UtteranceView | PartialView) & { isFinal: boolean };

/** Returns `record` without `key` (the original isn't changed). */
function without<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record;
  const copy = { ...record };
  delete copy[key];
  return copy;
}

/** Replace the flag with the same id, or add it at the end. */
function upsertFlag(list: FlagView[], flag: FlagView): FlagView[] {
  const index = list.findIndex((f) => f.id === flag.id);
  if (index === -1) return [...list, flag];
  const copy = [...list];
  copy[index] = flag;
  return copy;
}

/** Insert in spoken order (by start time, then id). Most lines arrive in order, so this is cheap. */
function insertInOrder(list: UtteranceView[], utterance: UtteranceView): UtteranceView[] {
  if (list.some((u) => u.sourceKey === utterance.sourceKey)) return list;
  const copy = [...list];
  let index = copy.length;
  while (index > 0) {
    const before = copy[index - 1];
    if (!before || before.startSec <= utterance.startSec) break;
    index--;
  }
  copy.splice(index, 0, utterance);
  return copy;
}

/** The new state after one message. `nowMs` is passed in so tests can control time. */
export function applyMessage(
  state: TranscriptState,
  message: ServerMessage,
  nowMs: number,
): TranscriptState {
  switch (message.type) {
    case "snapshot":
      return {
        ...state,
        meeting: message.meeting,
        isOwner: message.isOwner,
        capture: message.capture,
        utterances: message.utterances,
        partials: {},
        flags: message.flags,
        presence: message.presence,
        githubRepo: message.githubRepo,
      };
    case "utterance":
      return {
        ...state,
        utterances: insertInOrder(state.utterances, message.utterance),
        // The final line replaces the partial with the same key.
        partials: without(state.partials, message.utterance.sourceKey),
      };
    case "utterance_partial": {
      // A late partial for a line that is already final is ignored.
      if (state.utterances.some((u) => u.sourceKey === message.line.sourceKey)) return state;
      return {
        ...state,
        partials: {
          ...state.partials,
          [message.line.sourceKey]: { ...message.line, updatedAtMs: nowMs },
        },
      };
    }
    case "utterance_dropped":
      return { ...state, partials: without(state.partials, message.sourceKey) };
    case "meeting":
      return { ...state, meeting: message.meeting };
    case "capture_status": {
      const finished = message.status.state === "stopped" || message.status.state === "failed";
      return {
        ...state,
        capture: message.status,
        // After capture stops, no partial will ever become final, so clear them.
        partials: finished ? {} : state.partials,
        // A new start clears warnings from the previous run.
        error: message.status.state === "starting" ? null : state.error,
      };
    }
    case "error":
      return { ...state, error: { message: message.message, fix: message.fix } };
    case "flag_created":
      // Anyone's new flag clears this panel's last refusal message; it is old news.
      return { ...state, flags: upsertFlag(state.flags, message.flag), flagRefused: null };
    case "flag_status":
      return { ...state, flags: upsertFlag(state.flags, message.flag) };
    case "answer_token":
      return {
        ...state,
        flags: state.flags.map((flag) =>
          flag.id === message.flagId
            ? { ...flag, result: (flag.result ?? "") + message.text }
            : flag,
        ),
      };
    case "flag_refused":
      return { ...state, flagRefused: message.message };
    case "presence":
      return { ...state, presence: message.people };
  }
}

/**
 * Removes partials that haven't changed for `maxAgeMs`. The helper normally
 * finalizes every line; this only cleans up if a final line never comes.
 */
export function dropStalePartials(
  state: TranscriptState,
  nowMs: number,
  maxAgeMs = 15_000,
): TranscriptState {
  const stale = Object.values(state.partials).filter((p) => nowMs - p.updatedAtMs > maxAgeMs);
  if (stale.length === 0) return state;
  let partials = state.partials;
  for (const partial of stale) partials = without(partials, partial.sourceKey);
  return { ...state, partials };
}

/** Final and partial lines together, in spoken order. */
export function rows(state: TranscriptState): Row[] {
  const finals: Row[] = state.utterances.map((u) => ({ ...u, isFinal: true }));
  const partials: Row[] = Object.values(state.partials)
    .map(({ updatedAtMs: _updatedAtMs, ...line }) => ({ ...line, isFinal: false }))
    .sort((a, b) => a.startSec - b.startSec);
  // Partials are the newest speech, so they normally go last; merge by time to be safe.
  return [...finals, ...partials].sort((a, b) => a.startSec - b.startSec);
}
