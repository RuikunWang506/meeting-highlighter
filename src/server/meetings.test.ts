import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { WebSocket } from "ws";
import type { CreateMeetingResponse, ServerMessage } from "../shared/messages.js";
import { createFakeAiClient } from "./ai.js";
import { buildApp } from "./app.js";
import { CaptureController } from "./capture.js";
import { openDb } from "./db/client.js";
import { FlagService } from "./flags.js";
import { createIngest } from "./ingest.js";
import { LatencyLog } from "./latency.js";
import { MeetingHub } from "./live.js";
import { tokenMatches } from "./meetings.js";

const FAKE_HELPER = fileURLToPath(
  new URL("./sources/testdata/fake-mh-capture.mjs", import.meta.url),
);

let app: Awaited<ReturnType<typeof buildApp>>;
let capture: CaptureController;
let flags: FlagService;

beforeEach(async () => {
  const { db } = await openDb(":memory:");
  const ingest = createIngest(db);
  const hub = new MeetingHub();
  hub.listenTo(ingest);
  const latency = new LatencyLog();
  capture = new CaptureController({
    command: process.execPath,
    args: [FAKE_HELPER],
    hub,
    ingest,
    latency,
    log: () => {},
  });
  flags = new FlagService({
    db,
    hub,
    ai: createFakeAiClient({ delayMs: 1 }),
    models: { answer: "claude-sonnet-5-5", do: "claude-opus-5-5" },
    latency,
    log: () => {},
  });
  flags.listenTo(ingest);
  app = await buildApp({
    checkDb: async () => true,
    meetings: {
      db,
      ingest,
      hub,
      capture,
      latency,
      flags,
      panelUrl: "http://localhost:5173",
      defaultSpendCapCents: 500,
    },
  });
  await app.ready();
});

afterEach(async () => {
  await capture.stopAll();
  await flags.idle();
  await app.close();
});

async function createMeeting(): Promise<CreateMeetingResponse> {
  const response = await app.inject({
    method: "POST",
    url: "/meetings",
    payload: { title: "Standup" },
  });
  expect(response.statusCode).toBe(201);
  return response.json();
}

/** Opens the panel WebSocket and collects every message it receives. */
async function connect(path: string) {
  const messages: ServerMessage[] = [];
  // The second argument fakes the parts of the request we read: a local connection.
  const socket: WebSocket = await app.injectWS(
    path,
    { socket: { remoteAddress: "127.0.0.1" } } as never,
    {
      onInit: (ws) => ws.on("message", (data) => messages.push(JSON.parse(String(data)))),
    },
  );
  return { socket, messages };
}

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

const finalLine = {
  source: "replay",
  sourceKey: "others-1",
  speaker: "Others",
  text: "What is the rate limit?",
  startSec: 1,
  endSec: 2.5,
  isFinal: true,
};

describe("tokenMatches", () => {
  it("accepts only the exact token", () => {
    expect(tokenMatches("abc", "abc")).toBe(true);
    expect(tokenMatches("abd", "abc")).toBe(false);
    expect(tokenMatches("abcd", "abc")).toBe(false);
    expect(tokenMatches(undefined, "abc")).toBe(false);
  });
});

describe("POST /meetings", () => {
  it("creates a meeting and returns the panel link", async () => {
    const meeting = await createMeeting();
    expect(meeting.panelPath).toBe(`/m/${meeting.id}?t=${meeting.panelToken}`);
    expect(meeting.panelUrl).toBe(`http://localhost:5173${meeting.panelPath}`);
    expect(meeting.panelToken.length).toBeGreaterThanOrEqual(32);
  });

  it("is refused from another computer or through a tunnel", async () => {
    const remote = await app.inject({
      method: "POST",
      url: "/meetings",
      remoteAddress: "203.0.113.5",
    });
    expect(remote.statusCode).toBe(403);
    const tunnel = await app.inject({
      method: "POST",
      url: "/meetings",
      headers: { "x-forwarded-for": "203.0.113.5" },
    });
    expect(tunnel.statusCode).toBe(403);
  });
});

describe("meeting routes", () => {
  it("needs the right token", async () => {
    const meeting = await createMeeting();
    const wrong = await app.inject({
      method: "POST",
      url: `/meetings/${meeting.id}/lines?t=nope`,
      payload: finalLine,
    });
    expect(wrong.statusCode).toBe(404);
    const right = await app.inject({
      method: "POST",
      url: `/meetings/${meeting.id}/lines`,
      headers: { "x-panel-token": meeting.panelToken },
      payload: finalLine,
    });
    expect(right.statusCode).toBe(200);
    expect(right.json().results).toEqual([expect.objectContaining({ result: "stored" })]);
  });

  it("lets only the owner send lines, even with the token", async () => {
    const meeting = await createMeeting();
    const response = await app.inject({
      method: "POST",
      url: `/meetings/${meeting.id}/lines?t=${meeting.panelToken}`,
      headers: { "x-forwarded-for": "203.0.113.5" },
      payload: finalLine,
    });
    expect(response.statusCode).toBe(403);
  });

  it("ends a meeting and then refuses new lines", async () => {
    const meeting = await createMeeting();
    const ended = await app.inject({
      method: "POST",
      url: `/meetings/${meeting.id}/end?t=${meeting.panelToken}`,
    });
    expect(ended.json().meeting.status).toBe("ended");
    const late = await app.inject({
      method: "POST",
      url: `/meetings/${meeting.id}/lines?t=${meeting.panelToken}`,
      payload: finalLine,
    });
    expect(late.statusCode).toBe(409);
  });
});

describe("panel WebSocket", () => {
  it("closes the connection without the right token", async () => {
    const meeting = await createMeeting();
    const { socket } = await connect(`/m/${meeting.id}/ws?t=wrong`);
    const code = await new Promise((resolve) =>
      socket.on("close", (closeCode) => resolve(closeCode)),
    );
    expect(code).toBe(4404);
  });

  it("sends a snapshot, then new lines as they arrive", async () => {
    const meeting = await createMeeting();
    await app.inject({
      method: "POST",
      url: `/meetings/${meeting.id}/lines?t=${meeting.panelToken}`,
      payload: finalLine,
    });

    const { socket, messages } = await connect(`/m/${meeting.id}/ws?t=${meeting.panelToken}`);
    await eventually(() => expect(messages[0]?.type).toBe("snapshot"));
    const snapshot = messages[0] as Extract<ServerMessage, { type: "snapshot" }>;
    expect(snapshot.meeting.status).toBe("live");
    expect(snapshot.utterances.map((u) => u.text)).toEqual(["What is the rate limit?"]);
    expect(snapshot.capture).toEqual({ state: "idle" });
    expect(snapshot.isOwner).toBe(true);
    expect(snapshot.flags).toEqual([]);

    await app.inject({
      method: "POST",
      url: `/meetings/${meeting.id}/lines?t=${meeting.panelToken}`,
      payload: [
        {
          ...finalLine,
          sourceKey: "me-1",
          speaker: "Me",
          text: "About",
          startSec: 3,
          endSec: 3.4,
          isFinal: false,
        },
        {
          ...finalLine,
          sourceKey: "me-1",
          speaker: "Me",
          text: "About 120 a minute.",
          startSec: 3,
          endSec: 5,
        },
      ],
    });
    await eventually(() => expect(messages).toHaveLength(3));
    expect(messages[1]).toEqual({
      type: "utterance_partial",
      line: { sourceKey: "me-1", speaker: "Me", text: "About", startSec: 3, endSec: 3.4 },
    });
    expect(messages[2]).toMatchObject({
      type: "utterance",
      utterance: { sourceKey: "me-1", text: "About 120 a minute." },
    });
    socket.terminate();
  });

  it("runs the capture helper and streams its lines and status", async () => {
    const meeting = await createMeeting();
    const { socket, messages } = await connect(`/m/${meeting.id}/ws?t=${meeting.panelToken}`);
    const start = await app.inject({
      method: "POST",
      url: `/meetings/${meeting.id}/capture/start?t=${meeting.panelToken}`,
    });
    expect(start.statusCode).toBe(200);

    await eventually(() =>
      expect(messages).toContainEqual(
        expect.objectContaining({ type: "utterance_dropped", reason: "echo" }),
      ),
    );
    expect(messages).toContainEqual({
      type: "capture_status",
      status: expect.objectContaining({ state: "live" }),
    });
    expect(messages).toContainEqual(
      expect.objectContaining({
        type: "utterance",
        utterance: expect.objectContaining({ speaker: "Others", text: "What is the rate limit?" }),
      }),
    );

    // A second meeting can't capture at the same time.
    const other = await createMeeting();
    const busy = await app.inject({
      method: "POST",
      url: `/meetings/${other.id}/capture/start?t=${other.panelToken}`,
    });
    expect(busy.statusCode).toBe(409);

    // Latency from the panel is accepted from the owner.
    const key = (
      messages.find((m) => m.type === "utterance") as Extract<ServerMessage, { type: "utterance" }>
    ).utterance.sourceKey;
    socket.send(
      JSON.stringify({ type: "latency_sample", sourceKey: key, latenciesMs: [800, 900] }),
    );

    const stop = await app.inject({
      method: "POST",
      url: `/meetings/${meeting.id}/capture/stop?t=${meeting.panelToken}`,
    });
    expect(stop.json().capture.state).toBe("stopped");

    const latency = await app.inject({
      method: "GET",
      url: `/meetings/${meeting.id}/latency?t=${meeting.panelToken}`,
    });
    const stages = latency.json().stages;
    expect(stages.panel).toEqual({ n: 2, medianMs: 800, p90Ms: 900 });
    // The fake helper's two final lines carry 5 and 7 word times.
    expect(stages.helper.n).toBe(12);
    socket.terminate();
  });

  it("creates a flag, streams its answer to every panel, and refuses bad flags", async () => {
    const meeting = await createMeeting();
    const owner = await connect(`/m/${meeting.id}/ws?t=${meeting.panelToken}`);
    const guest = await connect(`/m/${meeting.id}/ws?t=${meeting.panelToken}`);
    await eventually(() => expect(guest.messages[0]?.type).toBe("snapshot"));

    // Nothing has been said yet: only the sender hears why the flag was refused.
    const flag = { type: "create_flag", kind: "answer", mode: "last_30s", display_name: "Ana" };
    owner.socket.send(JSON.stringify(flag));
    await eventually(() =>
      expect(owner.messages).toContainEqual({
        type: "flag_refused",
        message: "Nothing has been said yet.",
      }),
    );
    expect(guest.messages.some((m) => m.type === "flag_refused")).toBe(false);

    await app.inject({
      method: "POST",
      url: `/meetings/${meeting.id}/lines?t=${meeting.panelToken}`,
      payload: finalLine,
    });
    owner.socket.send(JSON.stringify({ ...flag, note: "per key?" }));
    await eventually(() =>
      expect(guest.messages).toContainEqual({
        type: "flag_status",
        flag: expect.objectContaining({ status: "done", createdBy: "Ana", note: "per key?" }),
      }),
    );
    const streamed = guest.messages
      .filter((m) => m.type === "answer_token")
      .map((m) => (m.type === "answer_token" ? m.text : ""))
      .join("");
    expect(streamed).toContain("What is the rate limit?");

    // A panel that connects later gets the finished flag in its snapshot.
    const late = await connect(`/m/${meeting.id}/ws?t=${meeting.panelToken}`);
    await eventually(() => expect(late.messages[0]?.type).toBe("snapshot"));
    const snapshot = late.messages[0] as Extract<ServerMessage, { type: "snapshot" }>;
    expect(snapshot.flags).toEqual([expect.objectContaining({ status: "done", result: streamed })]);

    // The answer latency is part of the meeting's latency summary.
    const latency = await app.inject({
      method: "GET",
      url: `/meetings/${meeting.id}/latency?t=${meeting.panelToken}`,
    });
    expect(latency.json().stages.answer.n).toBe(1);

    // Bad input is refused by the schema.
    owner.socket.send(JSON.stringify({ ...flag, kind: "maybe" }));
    await eventually(() =>
      expect(owner.messages).toContainEqual(expect.objectContaining({ type: "error" })),
    );
    for (const panel of [owner, guest, late]) panel.socket.terminate();
  });
});
