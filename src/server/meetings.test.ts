import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { WebSocket } from "ws";
import type { CreateMeetingResponse, ServerMessage } from "../shared/messages.js";
import { createFakeAiClient } from "./ai.js";
import { buildApp } from "./app.js";
import { CaptureController } from "./capture.js";
import { type Db, openDb } from "./db/client.js";
import { flags as flagsTable, meetings as meetingsTable } from "./db/schema.js";
import { FlagService } from "./flags.js";
import { GitHubClient } from "./github.js";
import { createIngest } from "./ingest.js";
import { LatencyLog } from "./latency.js";
import { MeetingHub } from "./live.js";
import {
  hostName,
  type MeetingRoutesOptions,
  SHARE_ONLY_IN_PRODUCTION,
  tokenMatches,
} from "./meetings.js";
import { Tunnel } from "./tunnel.js";

const FAKE_HELPER = fileURLToPath(
  new URL("./sources/testdata/fake-mh-capture.mjs", import.meta.url),
);
const FAKE_NGROK = fileURLToPath(new URL("./sources/testdata/fake-ngrok.mjs", import.meta.url));

let app: Awaited<ReturnType<typeof buildApp>>;
let capture: CaptureController;
let flags: FlagService;
let tunnel: Tunnel;
let db: Db;
/** What the app was built with, so a test can build another app without some part. */
let meetingOptions: MeetingRoutesOptions;
/** What the fake GitHub API was asked. */
let githubCalls: string[];

beforeEach(async () => {
  ({ db } = await openDb(":memory:"));
  githubCalls = [];
  const github = new GitHubClient({
    token: "tok",
    repo: "me/notes",
    fetchFn: (async (url: string, init: RequestInit) => {
      githubCalls.push(`${init.method} ${url}`);
      return Response.json({ html_url: "https://github.com/me/notes/issues/7" }, { status: 201 });
    }) as unknown as typeof fetch,
  });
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
  tunnel = new Tunnel({ command: process.execPath, args: [FAKE_NGROK], port: 5173, log: () => {} });
  meetingOptions = {
    db,
    ingest,
    hub,
    capture,
    latency,
    flags,
    tunnel,
    github,
    panelUrl: "http://localhost:5173",
    defaultSpendCapCents: 500,
  };
  app = await buildApp({ checkDb: async () => true, meetings: meetingOptions });
  await app.ready();
});

afterEach(async () => {
  await capture.stopAll();
  await flags.idle();
  await tunnel.close();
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

/**
 * Opens the panel WebSocket and collects every message it receives.
 * As the owner by default; `guest` connects like someone coming through the
 * share tunnel (from 127.0.0.1, but with the tunnel's headers).
 */
async function connect(path: string, { guest = false } = {}) {
  const messages: ServerMessage[] = [];
  // The second argument fakes the parts of the request we read.
  const headers = guest
    ? { host: "fake-share.ngrok-free.app", "x-forwarded-for": "203.0.113.9" }
    : { host: "localhost:5173" };
  const socket: WebSocket = await app.injectWS(
    path,
    { socket: { remoteAddress: "127.0.0.1" }, headers } as never,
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

describe("hostName", () => {
  it("drops the port", () => {
    expect(hostName("localhost:5173")).toBe("localhost");
    expect(hostName("[::1]:3000")).toBe("::1");
    expect(hostName("abc.ngrok-free.app")).toBe("abc.ngrok-free.app");
    expect(hostName(undefined)).toBe("");
  });
});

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
    const forwarded = await app.inject({
      method: "POST",
      url: "/meetings",
      headers: { "x-forwarded-for": "203.0.113.5" },
    });
    expect(forwarded.statusCode).toBe(403);
    // Even without X-Forwarded-For, a request for the tunnel's host name is not the owner.
    const publicHost = await app.inject({
      method: "POST",
      url: "/meetings",
      headers: { host: "fake-share.ngrok-free.app" },
    });
    expect(publicHost.statusCode).toBe(403);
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

  it("shares a meeting with guests, shows who is here, and stops sharing", async () => {
    const meeting = await createMeeting();
    await app.inject({
      method: "POST",
      url: `/meetings/${meeting.id}/lines?t=${meeting.panelToken}`,
      payload: finalLine,
    });
    const panelPath = `/m/${meeting.id}/ws?t=${meeting.panelToken}`;

    // Not shared yet: a guest with the right token is still refused.
    const early = await connect(panelPath, { guest: true });
    const earlyCode = await new Promise((resolve) => early.socket.on("close", resolve));
    expect(earlyCode).toBe(4404);

    const owner = await connect(panelPath);
    const shared = await app.inject({
      method: "POST",
      url: `/meetings/${meeting.id}/share?t=${meeting.panelToken}`,
    });
    expect(shared.json()).toEqual({
      shareUrl: `https://fake-share.ngrok-free.app/m/${meeting.id}?t=${meeting.panelToken}`,
    });
    await eventually(() =>
      expect(owner.messages).toContainEqual({
        type: "meeting",
        meeting: expect.objectContaining({ shareUrl: shared.json().shareUrl }),
      }),
    );

    // A guest can join, say who they are, and flag, but not use owner actions.
    const guest = await connect(panelPath, { guest: true });
    await eventually(() => expect(guest.messages[0]?.type).toBe("snapshot"));
    expect((guest.messages[0] as Extract<ServerMessage, { type: "snapshot" }>).isOwner).toBe(false);
    owner.socket.send(JSON.stringify({ type: "presence", display_name: "Host", selecting: false }));
    guest.socket.send(JSON.stringify({ type: "presence", display_name: "Ana", selecting: true }));
    await eventually(() =>
      expect(owner.messages.filter((m) => m.type === "presence").at(-1)).toEqual({
        type: "presence",
        people: [
          { id: expect.any(String), name: "Host", selecting: false, isOwner: true },
          { id: expect.any(String), name: "Ana", selecting: true, isOwner: false },
        ],
      }),
    );
    guest.socket.send(
      JSON.stringify({
        type: "create_flag",
        kind: "answer",
        mode: "last_30s",
        display_name: "Ana",
      }),
    );
    await eventually(() =>
      expect(owner.messages).toContainEqual({
        type: "flag_created",
        flag: expect.objectContaining({ createdBy: "Ana" }),
      }),
    );
    const guestEnd = await app.inject({
      method: "POST",
      url: `/meetings/${meeting.id}/end?t=${meeting.panelToken}`,
      headers: { host: "fake-share.ngrok-free.app", "x-forwarded-for": "203.0.113.9" },
    });
    expect(guestEnd.statusCode).toBe(403);

    // Stop sharing: the guest is disconnected and can't come back.
    const guestClosed = new Promise((resolve) => guest.socket.on("close", resolve));
    const stopped = await app.inject({
      method: "DELETE",
      url: `/meetings/${meeting.id}/share?t=${meeting.panelToken}`,
    });
    expect(stopped.json()).toEqual({ shareUrl: null });
    expect(await guestClosed).toBe(4403);
    expect(tunnel.url).toBeNull(); // no meeting shared any more, so the tunnel is closed
    const again = await connect(panelPath, { guest: true });
    expect(await new Promise((resolve) => again.socket.on("close", resolve))).toBe(4404);
    owner.socket.terminate();
  });

  it("ends a meeting: runs waiting flags, closes sharing, and serves the recap", async () => {
    const meeting = await createMeeting();
    await app.inject({
      method: "POST",
      url: `/meetings/${meeting.id}/lines?t=${meeting.panelToken}`,
      payload: finalLine,
    });
    await app.inject({
      method: "POST",
      url: `/meetings/${meeting.id}/share?t=${meeting.panelToken}`,
    });
    const owner = await connect(`/m/${meeting.id}/ws?t=${meeting.panelToken}`);
    // A Do flag waits 30 s for the rest of the request...
    owner.socket.send(
      JSON.stringify({ type: "create_flag", kind: "do", mode: "last_30s", display_name: "Host" }),
    );
    await eventually(() =>
      expect(owner.messages).toContainEqual({
        type: "flag_created",
        flag: expect.objectContaining({ kind: "do", waitingUntilMs: expect.any(Number) }),
      }),
    );
    // ...but ending the meeting runs it right away.
    const ended = await app.inject({
      method: "POST",
      url: `/meetings/${meeting.id}/end?t=${meeting.panelToken}`,
    });
    expect(ended.json().meeting).toMatchObject({ status: "ended", shareUrl: null });
    expect(tunnel.url).toBeNull();
    await flags.idle();

    const recap = await app.inject({
      method: "GET",
      url: `/meetings/${meeting.id}/recap?t=${meeting.panelToken}&download=1`,
    });
    expect(recap.headers["content-type"]).toContain("text/markdown");
    expect(recap.headers["content-disposition"]).toContain("attachment");
    expect(recap.body).toContain("# Recap: Standup");
    expect(recap.body).toContain("### 1. Do");
    expect(recap.body).toContain("fake draft");
    owner.socket.terminate();
  });
});

describe("sending a Do draft to GitHub", () => {
  async function doneDraft(meetingId: string, kind: "do" | "answer" = "do") {
    const [flag] = await db
      .insert(flagsTable)
      .values({ meetingId, kind, createdBy: "Ana", status: "done", result: "# Spec\n\nDetails." })
      .returning();
    if (!flag) throw new Error("no flag");
    return flag;
  }

  it("sends once, for the owner only, and tells every panel", async () => {
    const meeting = await createMeeting();
    const flag = await doneDraft(meeting.id);
    const { messages } = await connect(`/m/${meeting.id}/ws?t=${meeting.panelToken}`);
    await eventually(() => expect(messages[0]).toMatchObject({ githubRepo: "me/notes" }));
    const url = `/meetings/${meeting.id}/flags/${flag.id}/github`;
    const headers = { "x-panel-token": meeting.panelToken };

    const fromTunnel = await app.inject({
      method: "POST",
      url,
      headers: { ...headers, "x-forwarded-for": "203.0.113.9" },
      payload: { target: "issue" },
    });
    expect(fromTunnel.statusCode).toBe(403);

    const sent = await app.inject({ method: "POST", url, headers, payload: { target: "issue" } });
    expect(sent.statusCode).toBe(200);
    expect(sent.json()).toEqual({ url: "https://github.com/me/notes/issues/7" });
    expect(githubCalls).toEqual(["POST https://api.github.com/repos/me/notes/issues"]);
    await eventually(() =>
      expect(messages.at(-1)).toMatchObject({
        type: "flag_status",
        flag: { id: flag.id, githubUrl: "https://github.com/me/notes/issues/7" },
      }),
    );

    const again = await app.inject({ method: "POST", url, headers, payload: { target: "issue" } });
    expect(again.statusCode).toBe(409);
    expect(githubCalls).toHaveLength(1);
  });

  it("refuses answers and unknown targets", async () => {
    const meeting = await createMeeting();
    const headers = { "x-panel-token": meeting.panelToken };
    const answer = await doneDraft(meeting.id, "answer");
    const refused = await app.inject({
      method: "POST",
      url: `/meetings/${meeting.id}/flags/${answer.id}/github`,
      headers,
      payload: { target: "issue" },
    });
    expect(refused.statusCode).toBe(409);
    const draft = await doneDraft(meeting.id);
    const badTarget = await app.inject({
      method: "POST",
      url: `/meetings/${meeting.id}/flags/${draft.id}/github`,
      headers,
      payload: { target: "gist" },
    });
    expect(badTarget.statusCode).toBe(400);
    expect(githubCalls).toEqual([]);
  });
});

describe("Share in development", () => {
  it("is off without a tunnel, and says where it works", async () => {
    // In development (pnpm dev) the server is started without a tunnel.
    const devApp = await buildApp({
      checkDb: async () => true,
      meetings: { ...meetingOptions, tunnel: undefined },
    });
    const created = await devApp.inject({ method: "POST", url: "/meetings", payload: {} });
    const meeting = created.json() as CreateMeetingResponse;
    const shared = await devApp.inject({
      method: "POST",
      url: `/meetings/${meeting.id}/share`,
      headers: { "x-panel-token": meeting.panelToken },
    });
    expect(shared.statusCode).toBe(400);
    expect(shared.json()).toEqual({ error: SHARE_ONLY_IN_PRODUCTION });
    expect(SHARE_ONLY_IN_PRODUCTION).toMatch(/desktop app.*pnpm build && pnpm start/);
    await devApp.close();
  });
});

describe("Recap right after End", () => {
  it("waits for the final summary instead of showing none", async () => {
    // A summary that takes a moment, like a real AI call.
    const slowSummary = {
      update: async (id: string) => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        await db
          .update(meetingsTable)
          .set({ runningSummary: "Final summary of the call" })
          .where(eq(meetingsTable.id, id));
      },
    };
    const summaryApp = await buildApp({
      checkDb: async () => true,
      // biome-ignore lint/suspicious/noExplicitAny: a minimal stand-in for SummaryService
      meetings: { ...meetingOptions, summary: slowSummary as any },
    });
    const created = await summaryApp.inject({
      method: "POST",
      url: "/meetings",
      payload: { title: "Standup" },
    });
    const meeting = created.json() as CreateMeetingResponse;
    await summaryApp.inject({
      method: "POST",
      url: `/meetings/${meeting.id}/end?t=${meeting.panelToken}`,
    });
    const recap = await summaryApp.inject({
      method: "GET",
      url: `/meetings/${meeting.id}/recap?t=${meeting.panelToken}`,
    });
    expect(recap.body).toContain("Final summary of the call");
    await summaryApp.close();
  });
});
