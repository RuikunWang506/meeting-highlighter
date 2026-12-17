// Keeps track of the panels connected to each meeting, who they are
// (presence), and sends them messages.
import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import type {
  CaptureStatus,
  MeetingView,
  PresenceView,
  ServerMessage,
  UtteranceView,
} from "../shared/messages.js";
import type { Meeting, Utterance } from "./db/schema.js";
import type { Ingest } from "./ingest.js";

export function toMeetingView(meeting: Meeting): MeetingView {
  return {
    id: meeting.id,
    title: meeting.title,
    status: meeting.status,
    startedAtMs: meeting.startedAt.getTime(),
    spendCents: meeting.spendCents,
    spendCapCents: meeting.spendCapCents,
    shareUrl: meeting.shareUrl,
    runningSummary: meeting.runningSummary,
  };
}

export function toUtteranceView(utterance: Utterance, wordEndsSec?: number[]): UtteranceView {
  return {
    id: utterance.id,
    sourceKey: utterance.sourceKey,
    speaker: utterance.speaker,
    text: utterance.text,
    startSec: utterance.startSec,
    endSec: utterance.endSec,
    // Spread only when present, so the message has no "wordEndsSec: undefined".
    ...(wordEndsSec ? { wordEndsSec } : {}),
  };
}

/**
 * What a guest gets of a message: capture problems and warnings name local
 * paths, settings and permissions on the owner's computer, so guests only see
 * whether capture is running. Null: not sent to guests.
 */
function guestView(message: ServerMessage): ServerMessage | null {
  if (message.type === "error") return null;
  if (message.type === "capture_status") {
    return { type: "capture_status", status: { state: message.status.state } };
  }
  return message;
}

/** What the hub knows about one open panel. */
type Panel = {
  id: string;
  isOwner: boolean;
  /** Set once the panel says who it is (a presence message). */
  name: string | null;
  selecting: boolean;
};

export class MeetingHub {
  /** Open WebSockets per meeting id, with who is behind each. */
  private readonly sockets = new Map<string, Map<WebSocket, Panel>>();
  /** The latest capture status per meeting id, for panels that connect later. */
  private readonly captureStatuses = new Map<string, CaptureStatus>();
  /** Presence updates waiting to be sent, per meeting (sent at most every 250 ms). */
  private readonly presenceTimers = new Map<string, NodeJS.Timeout>();

  constructor(private readonly presenceDelayMs = 250) {}

  join(meetingId: string, socket: WebSocket, { isOwner }: { isOwner: boolean }) {
    let panels = this.sockets.get(meetingId);
    if (!panels) {
      panels = new Map();
      this.sockets.set(meetingId, panels);
    }
    panels.set(socket, { id: randomUUID(), isOwner, name: null, selecting: false });
    socket.on("close", () => {
      const named = panels.get(socket)?.name !== null;
      panels.delete(socket);
      if (panels.size === 0) this.sockets.delete(meetingId);
      else if (named) this.broadcastPresence(meetingId);
    });
  }

  /** Everyone who has said who they are, owner first. */
  presence(meetingId: string): PresenceView[] {
    const people: PresenceView[] = [];
    for (const panel of this.sockets.get(meetingId)?.values() ?? []) {
      if (panel.name !== null) {
        people.push({
          id: panel.id,
          name: panel.name,
          selecting: panel.selecting,
          isOwner: panel.isOwner,
        });
      }
    }
    return people.sort((a, b) => Number(b.isOwner) - Number(a.isOwner));
  }

  /** A panel told us its name and whether it is selecting lines. */
  setPresence(meetingId: string, socket: WebSocket, name: string, selecting: boolean) {
    const panel = this.sockets.get(meetingId)?.get(socket);
    if (!panel || (panel.name === name && panel.selecting === selecting)) return;
    panel.name = name;
    panel.selecting = selecting;
    this.broadcastPresence(meetingId);
  }

  /**
   * Sends the meeting's presence list soon. Many changes in a short time (someone
   * clicking through lines, or a client sending presence in a loop) become one message.
   */
  private broadcastPresence(meetingId: string) {
    if (this.presenceTimers.has(meetingId)) return;
    const timer = setTimeout(() => {
      this.presenceTimers.delete(meetingId);
      this.broadcast(meetingId, { type: "presence", people: this.presence(meetingId) });
    }, this.presenceDelayMs);
    timer.unref();
    this.presenceTimers.set(meetingId, timer);
  }

  /** Open panels of guests (not the owner) in a meeting. */
  guestCount(meetingId: string): number {
    let count = 0;
    for (const panel of this.sockets.get(meetingId)?.values() ?? []) if (!panel.isOwner) count += 1;
    return count;
  }

  /** Disconnects everyone but the owner (when sharing stops or the meeting ends). */
  closeGuests(meetingId: string) {
    for (const [socket, panel] of this.sockets.get(meetingId) ?? []) {
      // 4403: an application close code meaning "no longer allowed".
      if (!panel.isOwner) socket.close(4403, "Sharing has ended");
    }
  }

  panelCount(meetingId: string): number {
    return this.sockets.get(meetingId)?.size ?? 0;
  }

  send(socket: WebSocket, message: ServerMessage) {
    // 1 is WebSocket.OPEN: skip sockets that are still connecting or already closing.
    if (socket.readyState === 1) socket.send(JSON.stringify(message));
  }

  broadcast(meetingId: string, message: ServerMessage) {
    const forGuests = guestView(message);
    for (const [socket, panel] of this.sockets.get(meetingId) ?? []) {
      const toSend = panel.isOwner ? message : forGuests;
      if (toSend) this.send(socket, toSend);
    }
  }

  captureStatus(meetingId: string): CaptureStatus {
    return this.captureStatuses.get(meetingId) ?? { state: "idle" };
  }

  setCaptureStatus(meetingId: string, status: CaptureStatus) {
    this.captureStatuses.set(meetingId, status);
    this.broadcast(meetingId, { type: "capture_status", status });
  }

  /** Pass every new transcript line from ingest to the meeting's panels. */
  listenTo(ingest: Pick<Ingest, "onEvent">): () => void {
    return ingest.onEvent((event) => {
      if (event.type === "utterance") {
        this.broadcast(event.meetingId, {
          type: "utterance",
          utterance: toUtteranceView(event.utterance, event.line.wordEndsSec),
        });
      } else {
        const { sourceKey, speaker, text, startSec, endSec } = event.line;
        this.broadcast(event.meetingId, {
          type: "utterance_partial",
          line: { sourceKey, speaker, text, startSec, endSec },
        });
      }
    });
  }
}
