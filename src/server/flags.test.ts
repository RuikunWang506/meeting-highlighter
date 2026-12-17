import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { CreateFlag, ServerMessage } from "../shared/messages.js";
import { type AiClient, type AiRequest, createFakeAiClient, DEFAULT_PRICES } from "./ai.js";
import { type Db, openDb } from "./db/client.js";
import { flags, meetings } from "./db/schema.js";
import { FlagService } from "./flags.js";
import { createIngest, type Ingest } from "./ingest.js";

let db: Db;
let ingest: Ingest;
let sent: { meetingId: string; message: ServerMessage }[];
let requests: AiRequest[];
let latency: { stage: string; values: number[] }[];

const hub = {
  broadcast: (meetingId: string, message: ServerMessage) => sent.push({ meetingId, message }),
};

beforeEach(async () => {
  ({ db } = await openDb(":memory:"));
  ingest = createIngest(db);
  sent = [];
  requests = [];
  latency = [];
});

function service(options: Partial<ConstructorParameters<typeof FlagService>[0]> = {}) {
  const flagService = new FlagService({
    db,
    hub,
    ai: createFakeAiClient({ delayMs: 0, onRequest: (r) => requests.push(r) }),
    models: { answer: "claude-sonnet-5-5", do: "claude-opus-5-5" },
    latency: { add: (_m, stage, _k, values) => latency.push({ stage, values }) },
    log: () => {},
    ...options,
  });
  flagService.listenTo(ingest);
  return flagService;
}

async function meeting(values: Partial<typeof meetings.$inferInsert> = {}) {
  const [row] = await db
    .insert(meetings)
    .values({ panelToken: "t", status: "live", ...values })
    .returning();
  if (!row) throw new Error("no meeting");
  return row;
}

/** Stores a final line (or a partial one) through ingest, like a source would. */
async function say(meetingId: string, key: string, text: string, startSec: number, isFinal = true) {
  const result = await ingest.ingest(meetingId, {
    source: "replay",
    sourceKey: key,
    speaker: key.startsWith("me") ? "Me" : "Others",
    text,
    startSec,
    endSec: startSec + 4,
    isFinal,
  });
  return result.result === "stored" ? result.utterance.id : null;
}

const answerLast30: CreateFlag = {
  type: "create_flag",
  kind: "answer",
  mode: "last_30s",
  display_name: "Ana",
};

describe("FlagService", () => {
  it("flags the last 30 s of transcript, streams the answer and records cost and latency", async () => {
    const m = await meeting({ projectContext: "Repo: api-gateway" });
    // Listening before anything is said, as on the server.
    const flagService = service({
      ai: createFakeAiClient({ delayMs: 0, onRequest: (r) => requests.push(r) }),
      prices: { ...DEFAULT_PRICES, fake: { input: 1, cached_input: 0.1, output: 5 } },
    });
    await say(m.id, "others-1", "Welcome, let's start.", 0);
    await say(m.id, "others-2", "The public API needs limits.", 40);
    await say(m.id, "others-3", "What is the rate limit per key?", 55);
    await say(m.id, "me-1", "I think it is", 61, false); // still being spoken

    const created = await flagService.create(
      m.id,
      { ...answerLast30, note: "current limit?" },
      "ip|ana",
    );
    expect(created.ok).toBe(true);
    await flagService.idle();

    // The window is the 30 s up to the latest thing said (the partial ends at 65 s).
    const [flag] = await db.select().from(flags);
    expect(flag).toMatchObject({
      status: "done",
      kind: "answer",
      mode: "last_30s",
      windowStartSec: 35,
      windowEndSec: 65,
      createdBy: "Ana",
      note: "current limit?",
      model: "fake",
    });
    expect(flag?.utteranceIds).toHaveLength(2);
    expect(flag?.tokensIn).toBeGreaterThan(0);
    expect(flag?.costCents).toBeGreaterThan(0);
    expect(flag?.latencyFirstTokenMs).toBeGreaterThanOrEqual(0);

    // What the AI saw: the right lines in the right sections, context in the system part.
    const [request] = requests;
    expect(request?.task).toBe("answer");
    expect(request?.model).toBe("claude-sonnet-5-5");
    expect(request?.projectContext).toBe("Repo: api-gateway");
    expect(request?.user).toContain("<transcript_before>\n[0:00] Others: Welcome, let's start.");
    expect(request?.user).toContain(
      "<flagged>\n[0:40] Others: The public API needs limits.\n[0:55] Others: What is the rate limit per key?\n[1:01] Me: I think it is (still being spoken)\n</flagged>",
    );

    // Panels got the flag, its status changes, the streamed text and the new spend.
    const types = sent.map((s) => s.message.type);
    expect(types[0]).toBe("flag_created");
    expect(types).toContain("answer_token");
    const tokens = sent
      .map((s) => s.message)
      .filter((message) => message.type === "answer_token")
      .map((message) => message.text)
      .join("");
    expect(tokens).toBe(flag?.result);
    const statuses = sent
      .map((s) => s.message)
      .filter((message) => message.type === "flag_status")
      .map((message) => message.flag.status);
    expect(statuses).toEqual(["running", "done"]);
    const meetingUpdate = sent.map((s) => s.message).find((message) => message.type === "meeting");
    expect(meetingUpdate?.type === "meeting" && meetingUpdate.meeting.spendCents).toBeCloseTo(
      flag?.costCents ?? 0,
      10,
    );
    expect(latency).toEqual([{ stage: "answer", values: [flag?.latencyFirstTokenMs] }]);
  });

  it("flags exactly the selected lines", async () => {
    const m = await meeting();
    const first = await say(m.id, "others-1", "First point.", 0);
    await say(m.id, "others-2", "Second point.", 10);
    const third = await say(m.id, "others-3", "Third point.", 20);
    const flagService = service();
    const created = await flagService.create(
      m.id,
      { ...answerLast30, mode: "lines", utterance_ids: [third ?? 0, first ?? 0] },
      "ip|ana",
    );
    expect(created).toMatchObject({
      ok: true,
      flag: { mode: "lines", utteranceIds: [first, third], windowStartSec: 0, windowEndSec: 24 },
    });
    await flagService.idle();
    expect(requests[0]?.user).toContain(
      "<flagged>\n[0:00] Others: First point.\n[0:20] Others: Third point.\n</flagged>",
    );
  });

  it("refuses lines from another meeting, an empty meeting and an ended one", async () => {
    const m = await meeting();
    const other = await meeting();
    const otherLine = await say(other.id, "others-1", "Not yours.", 0);
    const flagService = service();
    expect(await flagService.create(m.id, answerLast30, "k")).toEqual({
      ok: false,
      message: "Nothing has been said yet.",
    });
    expect(
      await flagService.create(
        m.id,
        { ...answerLast30, mode: "lines", utterance_ids: [otherLine ?? 0] },
        "k",
      ),
    ).toMatchObject({ ok: false, message: expect.stringContaining("not in this meeting") });
    const ended = await meeting({ status: "ended" });
    expect(await flagService.create(ended.id, answerLast30, "k")).toMatchObject({ ok: false });
    expect(await db.select().from(flags)).toEqual([]);
  });

  it("allows 10 flags per participant per minute", async () => {
    const m = await meeting();
    await say(m.id, "others-1", "Hello.", 0);
    let nowMs = 1_000_000;
    const flagService = service({ now: () => nowMs });
    for (let i = 0; i < 10; i++)
      expect((await flagService.create(m.id, answerLast30, "ana")).ok).toBe(true);
    expect(await flagService.create(m.id, answerLast30, "ana")).toMatchObject({
      ok: false,
      message: expect.stringContaining("Too many flags"),
    });
    // Someone else can still flag, and so can Ana a minute later.
    expect((await flagService.create(m.id, answerLast30, "ben")).ok).toBe(true);
    nowMs += 61_000;
    expect((await flagService.create(m.id, answerLast30, "ana")).ok).toBe(true);
    await flagService.idle();
  });

  it("limits all guests of a meeting together, so more panels don't mean more flags", async () => {
    const m = await meeting();
    await say(m.id, "others-1", "Hello.", 0);
    const flagService = service({ maxGuestFlagsPerMinute: 5, maxOpenFlags: 100 });
    // Five different guest panels, one flag each: the meeting's guest budget is used up.
    for (let i = 0; i < 5; i++)
      expect((await flagService.create(m.id, answerLast30, `g${i}`, { guest: true })).ok).toBe(
        true,
      );
    expect(await flagService.create(m.id, answerLast30, "g-new", { guest: true })).toMatchObject({
      ok: false,
      message: expect.stringContaining("Too many flags"),
    });
    // The owner isn't counted in the guests' budget.
    expect((await flagService.create(m.id, answerLast30, "owner")).ok).toBe(true);
    await flagService.idle();
  });

  it("refuses new flags while too many are waiting for AI", async () => {
    const m = await meeting();
    await say(m.id, "others-1", "Hello.", 0);
    const never: AiClient = { stream: () => new Promise(() => {}) };
    const flagService = service({ ai: never, maxOpenFlags: 4 });
    for (let i = 0; i < 4; i++)
      expect((await flagService.create(m.id, answerLast30, `p${i}`)).ok).toBe(true);
    expect(await flagService.create(m.id, answerLast30, "p9")).toMatchObject({
      ok: false,
      message: expect.stringContaining("4 flags are already waiting"),
    });
  });

  it("refuses new flags once the spend cap is reached", async () => {
    const m = await meeting({ spendCapCents: 1, spendCents: 1 });
    await say(m.id, "others-1", "Hello.", 0);
    const flagService = service();
    expect(await flagService.create(m.id, answerLast30, "ana")).toMatchObject({
      ok: false,
      message: expect.stringContaining("spend cap of $0.01"),
    });
  });

  it("doesn't start a call that could go past the cap with the ones already running", async () => {
    const m = await meeting({ spendCapCents: 0.6 });
    await say(m.id, "others-1", "Hello.", 0);
    // An answer may write 4096 tokens: at $1 per million output tokens, about 0.41 cents.
    const release: (() => void)[] = [];
    const slowAi: AiClient = {
      async stream() {
        await new Promise<void>((resolve) => release.push(resolve));
        return {
          text: "ok",
          model: "fake",
          usage: { inputTokens: 0, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
    };
    const flagService = service({
      ai: slowAi,
      prices: { fake: { input: 0, cached_input: 0, output: 1 } },
    });
    await flagService.create(m.id, answerLast30, "ana");
    await flagService.create(m.id, answerLast30, "ben");
    while (release.length < 1) await new Promise((resolve) => setTimeout(resolve, 5));
    await new Promise((resolve) => setTimeout(resolve, 30));
    for (const done of release) done();
    await flagService.idle();
    const statuses = (await flagService.list(m.id)).map((f) => f.status).sort();
    expect(statuses).toEqual(["done", "failed"]);
    const failed = (await flagService.list(m.id)).find((f) => f.status === "failed");
    expect(failed?.error).toContain("past its AI spend cap");
  });

  it("counts an estimate of a failed call's cost", async () => {
    const m = await meeting();
    await say(m.id, "others-1", "Hello.", 0);
    const failing: AiClient = {
      async stream(_request, onText) {
        onText("partial answer that was already written");
        throw new Error("connection reset");
      },
    };
    const flagService = service({
      ai: failing,
      prices: { fake: { input: 1_000, cached_input: 0, output: 1_000 } },
    });
    await flagService.create(m.id, answerLast30, "ana");
    await flagService.idle();
    const [row] = await db.select().from(meetings);
    expect(row?.spendCents).toBeGreaterThan(0);
  });

  it("runs at most 3 AI calls at once per meeting", async () => {
    const m = await meeting();
    await say(m.id, "others-1", "Hello.", 0);
    let running = 0;
    let mostRunning = 0;
    const release: (() => void)[] = [];
    const slowAi: AiClient = {
      async stream(_request, onText) {
        running++;
        mostRunning = Math.max(mostRunning, running);
        await new Promise<void>((resolve) => release.push(resolve));
        onText("ok");
        running--;
        return {
          text: "ok",
          model: "fake",
          usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
    };
    const flagService = service({ ai: slowAi });
    for (let i = 0; i < 5; i++) await flagService.create(m.id, answerLast30, `p${i}`);
    // Wait until the first three are running, then let calls finish one by one.
    while (release.length < 3) await new Promise((resolve) => setTimeout(resolve, 5));
    const queued = (await flagService.list(m.id)).filter((f) => f.status === "queued");
    expect(queued).toHaveLength(2);
    // Let the calls finish one at a time; queued flags start as slots free up.
    while ((await flagService.list(m.id)).some((f) => f.status !== "done")) {
      release.shift()?.();
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await flagService.idle();
    expect(mostRunning).toBe(3);
    expect((await flagService.list(m.id)).map((f) => f.status)).toEqual(Array(5).fill("done"));
  });

  it("marks a flag failed with a readable reason", async () => {
    const m = await meeting();
    await say(m.id, "others-1", "Hello.", 0);
    const flagService = service({
      ai: createFakeAiClient({ failWith: "The AI account has no credit left." }),
    });
    await flagService.create(m.id, answerLast30, "ana");
    await flagService.idle();
    const [flag] = await flagService.list(m.id);
    expect(flag).toMatchObject({ status: "failed", error: "The AI account has no credit left." });
  });

  it("runs flags left unfinished by a restart again", async () => {
    const m = await meeting();
    await say(m.id, "others-1", "Hello.", 0);
    await db.insert(flags).values([
      {
        meetingId: m.id,
        kind: "answer",
        createdBy: "Ana",
        status: "running",
        windowStartSec: 0,
        windowEndSec: 4,
        result: "half an ans",
      },
      {
        meetingId: m.id,
        kind: "do",
        createdBy: "Ben",
        status: "queued",
        windowStartSec: 0,
        windowEndSec: 4,
      },
      { meetingId: m.id, kind: "answer", createdBy: "Cy", status: "done", result: "finished" },
    ]);
    const flagService = service();
    expect(await flagService.resumePending()).toBe(2);
    await flagService.idle();
    const rows = await db.select().from(flags).where(eq(flags.meetingId, m.id));
    expect(rows.map((f) => [f.createdBy, f.status])).toEqual([
      ["Ana", "done"],
      ["Ben", "done"],
      ["Cy", "done"],
    ]);
    expect(rows.find((f) => f.createdBy === "Ana")?.result).toContain("fake answer");
    expect(rows.find((f) => f.createdBy === "Ben")?.result).toContain("fake draft");
    expect(requests.map((r) => r.task).sort()).toEqual(["answer", "do"]);
  });

  it("lets Do flags wait for the rest of the request, unless the meeting ends", async () => {
    const m = await meeting();
    const flagService = service({ doWaitMs: 60_000 });
    await say(m.id, "others-1", "Can someone draft a ticket", 0);
    const created = await flagService.create(m.id, { ...answerLast30, kind: "do" }, "ana");
    // Panels are told how long it waits.
    expect(created.ok && created.flag.waitingUntilMs).toBeGreaterThan(Date.now() + 50_000);
    // Said after the flag: Claude should see it, as the rest of the request.
    await say(m.id, "others-2", "for raising the enterprise limit.", 10);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(requests).toHaveLength(0);

    flagService.runWaitingNow(m.id);
    await flagService.idle();
    expect(requests[0]?.task).toBe("do");
    expect(requests[0]?.model).toBe("claude-opus-5-5");
    expect(requests[0]?.user).toContain(
      "<transcript_after>\n[0:10] Others: for raising the enterprise limit.\n</transcript_after>",
    );
    const [flag] = await flagService.list(m.id);
    expect(flag).toMatchObject({ status: "done", waitingUntilMs: null });
  });

  it("runs one waiting Do flag at once with Send now", async () => {
    const m = await meeting();
    const flagService = service({ doWaitMs: 60_000 });
    await say(m.id, "others-1", "Can someone draft a ticket", 0);
    const first = await flagService.create(m.id, { ...answerLast30, kind: "do" }, "ana");
    const second = await flagService.create(m.id, { ...answerLast30, kind: "do" }, "ben");
    if (!first.ok || !second.ok) throw new Error("flags not created");

    // Another meeting's id can't run it.
    expect(await flagService.runNow("other-meeting", first.flag.id)).toBe(false);
    expect(await flagService.runNow(m.id, first.flag.id)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(requests).toHaveLength(1);
    // Already running: nothing left to skip.
    expect(await flagService.runNow(m.id, first.flag.id)).toBe(false);

    const views = await flagService.list(m.id);
    expect(views.find((f) => f.id === first.flag.id)).toMatchObject({
      status: "done",
      waitingUntilMs: null,
    });
    // The other Do flag is still waiting.
    expect(views.find((f) => f.id === second.flag.id)?.waitingUntilMs).not.toBeNull();
    flagService.runWaitingNow(m.id);
    await flagService.idle();
  });
});
