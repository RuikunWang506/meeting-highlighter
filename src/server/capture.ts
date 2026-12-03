// Starts and stops the Mac capture helper for meetings. Only one meeting can
// capture at a time: there is one system audio output and one microphone.

import type { Ingest } from "./ingest.js";
import type { LatencyLog } from "./latency.js";
import type { MeetingHub } from "./live.js";
import { type MacCapture, startMacCapture } from "./sources/mac.js";

export class CaptureBusyError extends Error {}

export type CaptureControllerOptions = {
  /** The helper binary and any extra arguments (from MAC_CAPTURE_BIN / MAC_CAPTURE_ARGS). */
  command: string;
  args?: string[];
  hub: MeetingHub;
  ingest: Pick<Ingest, "ingest">;
  latency: LatencyLog;
  log: (message: string) => void;
};

export class CaptureController {
  private active: { meetingId: string; capture: MacCapture } | null = null;

  constructor(private readonly options: CaptureControllerOptions) {}

  activeMeetingId(): string | null {
    return this.active?.meetingId ?? null;
  }

  /** Start capture for a meeting. Does nothing if it is already capturing. */
  start(meeting: { id: string; startedAt: Date }) {
    if (this.active?.meetingId === meeting.id) return;
    if (this.active) {
      throw new CaptureBusyError(
        "Another meeting is capturing. Stop its capture first (one meeting at a time).",
      );
    }
    const { hub, latency, log } = this.options;
    const capture = startMacCapture({
      command: this.options.command,
      args: this.options.args,
      meetingId: meeting.id,
      meetingStartedAtMs: meeting.startedAt.getTime(),
      ingest: this.options.ingest,
      onStatus: (status) => hub.setCaptureStatus(meeting.id, status),
      onWarning: (message, fix) => hub.broadcast(meeting.id, { type: "error", message, fix }),
      onDropped: (sourceKey) =>
        hub.broadcast(meeting.id, { type: "utterance_dropped", sourceKey, reason: "echo" }),
      onLatency: (stage, sourceKey, values) => latency.add(meeting.id, stage, sourceKey, values),
      log,
    });
    const entry = { meetingId: meeting.id, capture };
    this.active = entry;
    // When the helper exits (stopped, failed or crashed), the slot is free again.
    capture.exited.then(() => {
      if (this.active === entry) this.active = null;
      const summary = latency.summary(meeting.id).stages;
      log(
        `Latency for meeting ${meeting.id} (per word, ms): ` +
          Object.entries(summary)
            .map(([stage, s]) => `${stage} median ${s.medianMs} p90 ${s.p90Ms} (n=${s.n})`)
            .join("; "),
      );
    });
  }

  /** Stop capture for a meeting, if it is capturing. Resolves once the helper has exited. */
  async stop(meetingId: string) {
    if (this.active?.meetingId === meetingId) await this.active.capture.stop();
  }

  async stopAll() {
    if (this.active) await this.active.capture.stop();
  }
}
