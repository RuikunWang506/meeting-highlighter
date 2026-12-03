import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { CaptureStatus } from "../../shared/messages.js";
import type { TranscriptLine } from "../../shared/transcript.js";
import { startMacCapture } from "./mac.js";

const FAKE_HELPER = fileURLToPath(new URL("./testdata/fake-mh-capture.mjs", import.meta.url));

/** Runs the fake helper through startMacCapture and records everything it reports. */
function run(scenario: string, meetingStartedAtMs = Date.now() - 10_000) {
  const lines: TranscriptLine[] = [];
  const statuses: CaptureStatus[] = [];
  const dropped: string[] = [];
  const latency: { stage: string; values: number[] }[] = [];
  const logs: string[] = [];
  const warnings: { message: string; fix?: string }[] = [];
  const capture = startMacCapture({
    command: process.execPath, // node
    args: [FAKE_HELPER, "--scenario", scenario],
    meetingId: "meeting-1",
    meetingStartedAtMs,
    ingest: {
      ingest: async (_meetingId, line) => {
        lines.push(line as TranscriptLine);
        return { result: "partial" };
      },
    },
    onStatus: (status) => statuses.push(status),
    onWarning: (message, fix) => warnings.push({ message, fix }),
    onDropped: (key) => dropped.push(key),
    onLatency: (stage, _key, values) => latency.push({ stage, values }),
    log: (message) => logs.push(message),
  });
  return { capture, lines, statuses, dropped, latency, logs, warnings };
}

/** Waits until `check` passes, or fails after 5 s. */
async function eventually(check: () => void) {
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      return check();
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
}

describe("startMacCapture", () => {
  it("turns helper lines into transcript lines, drops echoes, and stops cleanly", async () => {
    const result = run("normal");
    await eventually(() => expect(result.lines).toHaveLength(3));
    expect(result.statuses.map((s) => s.state)).toEqual(["starting", "preparing", "live"]);
    // A warning doesn't change the state; it is passed on with its fix.
    expect(result.warnings).toEqual([
      { message: "No sound from other apps so far.", fix: "Check System Audio Recording." },
    ]);

    const [partial, final, mine] = result.lines;
    expect(partial).toMatchObject({
      source: "mac",
      speaker: "Others",
      text: "What is the",
      isFinal: false,
    });
    expect(final?.sourceKey).toBe(partial?.sourceKey);
    expect(final?.sourceKey).toMatch(/^mac-\d+-system-1$/);
    // Times move from "since the helper started" to "since the meeting started" (~10 s earlier).
    expect(final?.startSec).toBeGreaterThan(9.5);
    expect(final?.startSec).toBeLessThan(11);
    expect(final?.wordEndsSec).toHaveLength(5);
    expect(mine).toMatchObject({ speaker: "Me", text: "I think", isFinal: false });

    // The mic's copy of "what is the rate limit" was an echo.
    expect(result.dropped).toHaveLength(1);
    expect(result.dropped[0]).toMatch(/-mic-1$/);

    // Latency was measured for the final line, for the helper and the server.
    expect(result.latency.map((l) => l.stage)).toEqual(["helper", "server"]);
    expect(result.latency[0]?.values).toHaveLength(5);

    await result.capture.stop();
    // On stop, the helper printed its last final line.
    expect(result.lines.at(-1)).toMatchObject({
      text: "I think it is 120 per minute.",
      isFinal: true,
    });
    expect(result.statuses.map((s) => s.state).slice(-2)).toEqual(["stopping", "stopped"]);
    expect(result.logs).toContain("mh-capture: capturing system + mic");
  });

  it("reports a missing permission with its fix", async () => {
    const result = run("permission");
    await result.capture.exited;
    expect(result.statuses.at(-1)).toMatchObject({
      state: "failed",
      permission: "system_audio_recording",
      fix: expect.stringContaining("System Settings"),
    });
  });

  it("reports a crash", async () => {
    const result = run("crash");
    await result.capture.exited;
    expect(result.statuses.at(-1)).toMatchObject({
      state: "failed",
      message: expect.stringContaining("exit code 4"),
    });
  });

  it("says how to build the helper when it is missing", async () => {
    const statuses: CaptureStatus[] = [];
    const capture = startMacCapture({
      command: "/no/such/mh-capture",
      meetingId: "m",
      meetingStartedAtMs: Date.now(),
      ingest: { ingest: async () => ({ result: "partial" }) },
      onStatus: (status) => statuses.push(status),
      onWarning: () => {},
      onDropped: () => {},
      onLatency: () => {},
      log: () => {},
    });
    await capture.exited;
    expect(statuses.at(-1)).toMatchObject({
      state: "failed",
      message: expect.stringContaining("pnpm capture:build"),
    });
  });
});
