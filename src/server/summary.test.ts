import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { ServerMessage } from "../shared/messages.js";
import { type AiRequest, createFakeAiClient } from "./ai.js";
import { type Db, openDb } from "./db/client.js";
import { meetings } from "./db/schema.js";
import { createIngest, type Ingest } from "./ingest.js";
import { SummaryService } from "./summary.js";

let db: Db;
let ingest: Ingest;
let requests: AiRequest[];
let sent: ServerMessage[];
let nowMs: number;

beforeEach(async () => {
  ({ db } = await openDb(":memory:"));
  ingest = createIngest(db);
  requests = [];
  sent = [];
  nowMs = Date.now();
});

function service(options: Partial<ConstructorParameters<typeof SummaryService>[0]> = {}) {
  return new SummaryService({
    db,
    hub: { broadcast: (_id, message) => sent.push(message) },
    ai: createFakeAiClient({ delayMs: 0, onRequest: (r) => requests.push(r) }),
    model: "claude-haiku-5-5",
    log: () => {},
    now: () => nowMs,
    ...options,
  });
}

async function liveMeeting() {
  const [meeting] = await db
    .insert(meetings)
    .values({ panelToken: "t", status: "live", startedAt: new Date(nowMs) })
    .returning();
  if (!meeting) throw new Error("no meeting");
  return meeting;
}

async function say(meetingId: string, n: number, startSec: number) {
  for (let i = 0; i < n; i++) {
    await ingest.ingest(meetingId, {
      source: "replay",
      sourceKey: `line-${startSec}-${i}`,
      speaker: "Others",
      text: `Point ${startSec + i}.`,
      startSec: startSec + i,
      endSec: startSec + i + 1,
      isFinal: true,
    });
  }
}

const current = async (id: string) =>
  (await db.select().from(meetings).where(eq(meetings.id, id)))[0];

describe("SummaryService", () => {
  it("summarizes every few minutes from the new lines only", async () => {
    const meeting = await liveMeeting();
    const summary = service({ everyMs: 180_000 });
    await say(meeting.id, 4, 0);

    // Not due yet: the first summary comes 3 minutes in.
    await summary.tick();
    expect(requests).toHaveLength(0);

    nowMs += 180_000;
    await summary.tick();
    expect(requests).toHaveLength(1);
    expect(requests[0]?.task).toBe("summary");
    expect(requests[0]?.model).toBe("claude-haiku-5-5");
    expect(requests[0]?.user).toContain("(none yet");
    expect(requests[0]?.user).toContain("[0:03] Others: Point 3.");
    let row = await current(meeting.id);
    expect(row?.runningSummary).toContain("fake summary");
    expect(sent.at(-1)).toMatchObject({
      type: "meeting",
      meeting: { runningSummary: row?.runningSummary },
    });

    // Next round: only the lines since, plus the summary so far.
    await say(meeting.id, 3, 100);
    nowMs += 180_000;
    await summary.tick();
    expect(requests).toHaveLength(2);
    expect(requests[1]?.user).toContain(row?.runningSummary ?? "?");
    const newPart = requests[1]?.user.split("<new_transcript>")[1] ?? "";
    expect(newPart).not.toContain("Point 3.");
    expect(newPart).toContain("Point 100.");
    row = await current(meeting.id);
    expect(row?.summaryUntilId).toBe(7);
  });

  it("waits for enough new lines, unless forced at the end", async () => {
    const meeting = await liveMeeting();
    const summary = service();
    await say(meeting.id, 2, 0);
    nowMs += 600_000;
    await summary.tick();
    expect(requests).toHaveLength(0);
    await summary.update(meeting.id, { force: true });
    expect(requests).toHaveLength(1);
  });

  it("makes no AI call once the spend cap is reached", async () => {
    const meeting = await liveMeeting();
    await db.update(meetings).set({ spendCents: 500 }).where(eq(meetings.id, meeting.id));
    await say(meeting.id, 5, 0);
    await service().update(meeting.id, { force: true });
    expect(requests).toHaveLength(0);
  });
});
