// The "mac" transcript source: runs the Swift helper (capture/mac, mh-capture)
// as a child process and turns its JSON events into transcript lines.
//
// The helper prints one JSON object per line on stdout (see
// capture/mac/Sources/CaptureCore/Events.swift; keep the schema below in sync)
// and logs on stderr. It stops on SIGINT, or when its stdin closes, so it
// never outlives the server.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { z } from "zod";
import { type LineUpdate, wordLatenciesMs } from "../../shared/latency.js";
import type { CaptureStatus } from "../../shared/messages.js";
import type { TranscriptLine } from "../../shared/transcript.js";
import type { Ingest } from "../ingest.js";
import { EchoFilter } from "./echo.js";

const helperEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("status"), state: z.string(), message: z.string() }),
  z.object({
    type: z.literal("ready"),
    // Every line's times are seconds after this moment (ms since 1970).
    startedAtMs: z.number(),
    streams: z.array(z.string()),
    locale: z.string(),
  }),
  z.object({
    type: z.literal("line"),
    stream: z.enum(["system", "mic"]),
    key: z.string(),
    text: z.string(),
    startSec: z.number(),
    endSec: z.number(),
    wordEndsSec: z.array(z.number()).optional(),
    isFinal: z.boolean(),
    emittedAtMs: z.number(),
  }),
  z.object({
    type: z.literal("error"),
    code: z.string(),
    message: z.string(),
    permission: z.string().optional(),
    fix: z.string().optional(),
  }),
  // Capture goes on, but something may be wrong (e.g. only silence from system audio).
  z.object({
    type: z.literal("warning"),
    code: z.string(),
    message: z.string(),
    fix: z.string().optional(),
  }),
  z.object({ type: z.literal("stopped") }),
]);
export type HelperEvent = z.infer<typeof helperEventSchema>;

/** Speaker names for the two streams. */
const SPEAKERS = { system: "Others", mic: "Me" } as const;

export type MacCaptureOptions = {
  /** The helper binary, plus any extra arguments (e.g. --system-file for tests). */
  command: string;
  args?: string[];
  meetingId: string;
  /** When the meeting started (ms since 1970). Line times are moved to count from here. */
  meetingStartedAtMs: number;
  ingest: Pick<Ingest, "ingest">;
  onStatus: (status: CaptureStatus) => void;
  /** Capture continues, but the user should check something (message, and what to do). */
  onWarning: (message: string, fix?: string) => void;
  /** A line was dropped as an echo; panels should remove its partial. */
  onDropped: (sourceKey: string) => void;
  /** Per-word latency of one final line: when the helper printed it, and when the server had passed it on. */
  onLatency: (stage: "helper" | "server", sourceKey: string, latenciesMs: number[]) => void;
  log: (message: string) => void;
};

export type MacCapture = {
  /** Ask the helper to stop (it prints its last lines first). Resolves once it has exited. */
  stop: () => Promise<void>;
  /** Resolves when the helper has exited, for any reason. */
  exited: Promise<void>;
};

/** Rounds to milliseconds, so times don't carry float noise like 3.2500000001. */
const roundMs = (seconds: number) => Math.round(seconds * 1000) / 1000;

export function startMacCapture(options: MacCaptureOptions): MacCapture {
  const args = [...(options.args ?? []), "--meeting-id", options.meetingId];
  options.onStatus({ state: "starting", message: "Starting the capture helper" });
  // stdin is a pipe we never write to: when the server exits, it closes, and the helper stops.
  const child = spawn(options.command, args, { stdio: ["pipe", "pipe", "pipe"] });

  const echo = new EchoFilter();
  // The updates of each line so far, for measuring latency when its final version arrives.
  const updates = new Map<string, { helper: LineUpdate[]; server: LineUpdate[] }>();
  let run: { startedAtMs: number; offsetSec: number } | null = null;
  let lastError: CaptureStatus | null = null;
  let stopping = false;

  async function handleLine(event: Extract<HelperEvent, { type: "line" }>) {
    if (!run) return options.log("mh-capture sent a line before it was ready; ignored");
    // Keys restart at system-1 / mic-1 in every helper run, so prefix them with the run.
    const sourceKey = `mac-${run.startedAtMs}-${event.key}`;
    const startSec = Math.max(0, roundMs(event.startSec + run.offsetSec));
    const endSec = Math.max(startSec, roundMs(event.endSec + run.offsetSec));

    if (echo.isEcho({ stream: event.stream, key: sourceKey, text: event.text, startSec, endSec })) {
      options.onDropped(sourceKey);
      updates.delete(sourceKey);
      return;
    }

    const line: TranscriptLine = {
      source: "mac",
      sourceKey,
      speaker: SPEAKERS[event.stream],
      text: event.text,
      startSec,
      endSec,
      isFinal: event.isFinal,
      wordEndsSec: event.wordEndsSec?.map((sec) => roundMs(sec + (run?.offsetSec ?? 0))),
    };
    const outcome = await options.ingest.ingest(options.meetingId, line);
    if (outcome.result === "invalid") options.log(`mh-capture line rejected: ${outcome.reason}`);

    const history = updates.get(sourceKey) ?? { helper: [], server: [] };
    history.helper.push({ text: event.text, atMs: event.emittedAtMs });
    history.server.push({ text: event.text, atMs: Date.now() });
    updates.set(sourceKey, history);
    if (event.isFinal) {
      updates.delete(sourceKey);
      if (event.wordEndsSec) {
        const startedAtMs = run.startedAtMs;
        const wordEndsMs = event.wordEndsSec.map((sec) => startedAtMs + sec * 1000);
        options.onLatency("helper", sourceKey, wordLatenciesMs(history.helper, wordEndsMs));
        options.onLatency("server", sourceKey, wordLatenciesMs(history.server, wordEndsMs));
      }
    }
  }

  async function handleEvent(event: HelperEvent) {
    switch (event.type) {
      case "status":
        options.onStatus({ state: "preparing", message: event.message });
        break;
      case "ready":
        run = {
          startedAtMs: event.startedAtMs,
          offsetSec: (event.startedAtMs - options.meetingStartedAtMs) / 1000,
        };
        options.onStatus({
          state: "live",
          message: `Transcribing ${event.streams.map((s) => (s === "system" ? "others (system audio)" : "you (microphone)")).join(" and ")}`,
        });
        break;
      case "line":
        await handleLine(event);
        break;
      case "error":
        options.log(`mh-capture error ${event.code}: ${event.message}`);
        lastError = {
          state: "failed",
          message: event.message,
          permission: event.permission,
          fix: event.fix,
        };
        break;
      case "warning":
        options.log(`mh-capture warning ${event.code}: ${event.message}`);
        options.onWarning(event.message, event.fix);
        break;
      case "stopped":
        break;
    }
  }

  // Lines are handled one at a time, in order: each waits for the one before.
  let queue = Promise.resolve();
  createInterface({ input: child.stdout }).on("line", (raw) => {
    let event: HelperEvent;
    try {
      event = helperEventSchema.parse(JSON.parse(raw));
    } catch {
      options.log(`mh-capture printed something unexpected: ${raw.slice(0, 200)}`);
      return;
    }
    queue = queue
      .then(() => handleEvent(event))
      .catch((error) => options.log(`Handling an mh-capture event failed: ${String(error)}`));
  });
  createInterface({ input: child.stderr }).on("line", (raw) => options.log(raw));

  const exited = new Promise<void>((resolve) => {
    // "error" fires when the binary can't be started at all (e.g. not built yet).
    child.on("error", (error: NodeJS.ErrnoException) => {
      lastError = {
        state: "failed",
        message:
          error.code === "ENOENT"
            ? `The capture helper was not found at ${options.command}. Build it with: pnpm capture:build`
            : `Could not start the capture helper: ${error.message}`,
      };
    });
    // "close" fires after the process has exited and its output has been read.
    child.on("close", async (code, signal) => {
      await queue;
      if (lastError) options.onStatus(lastError);
      else if (code === 0 || stopping)
        options.onStatus({ state: "stopped", message: "Capture stopped" });
      else
        options.onStatus({
          state: "failed",
          message: `The capture helper stopped unexpectedly (${signal ?? `exit code ${code}`})`,
        });
      resolve();
    });
  });

  return {
    exited,
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return exited;
      if (!stopping) {
        stopping = true;
        options.onStatus({ state: "stopping", message: "Finishing the last lines" });
        child.kill("SIGINT");
        // If it hasn't finished in 15 s, force it.
        const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
        exited.finally(() => clearTimeout(timer));
      }
      return exited;
    },
  };
}
