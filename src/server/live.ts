// Keeps track of the panels connected to each meeting and sends them messages.
import type { WebSocket } from "ws";
import type {
  CaptureStatus,
  MeetingView,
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

export class MeetingHub {
  /** Open WebSockets per meeting id. */
  private readonly sockets = new Map<string, Set<WebSocket>>();
  /** The latest capture status per meeting id, for panels that connect later. */
  private readonly captureStatuses = new Map<string, CaptureStatus>();

  join(meetingId: string, socket: WebSocket) {
    let set = this.sockets.get(meetingId);
    if (!set) {
      set = new Set();
      this.sockets.set(meetingId, set);
    }
    set.add(socket);
    socket.on("close", () => {
      set.delete(socket);
      if (set.size === 0) this.sockets.delete(meetingId);
    });
  }

  panelCount(meetingId: string): number {
    return this.sockets.get(meetingId)?.size ?? 0;
  }

  send(socket: WebSocket, message: ServerMessage) {
    // 1 is WebSocket.OPEN: skip sockets that are still connecting or already closing.
    if (socket.readyState === 1) socket.send(JSON.stringify(message));
  }

  broadcast(meetingId: string, message: ServerMessage) {
    for (const socket of this.sockets.get(meetingId) ?? []) this.send(socket, message);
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
