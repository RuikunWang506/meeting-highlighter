import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { TranscriptLine } from "../shared/transcript.js";
import { type Db, openDb } from "./db/client.js";
import { meetings, utterances } from "./db/schema.js";
import { createIngest, type IngestEvent, recordingPath } from "./ingest.js";

function line(overrides: Partial<TranscriptLine> = {}): TranscriptLine {
  return {
    source: "mac",
    sourceKey: "others-1",
    speaker: "Others",
    text: "What's the current rate limit?",
    startSec: 1.5,
    endSec: 3.25,
    isFinal: true,
    ...overrides,
  };
}

let db: Db;
let meetingId: string;

async function newMeeting() {
  const [meeting] = await db.insert(meetings).values({ panelToken: "test-token" }).returning();
  if (!meeting) throw new Error("meeting not created");
  return meeting.id;
}

beforeEach(async () => {
  // A fresh in-memory database with all migrations, for every test.
  ({ db } = await openDb(":memory:"));
  meetingId = await newMeeting();
});

describe("ingest", () => {
  it("stores a final line and announces it", async () => {
    const ingest = createIngest(db);
    const events: IngestEvent[] = [];
    ingest.onEvent((event) => events.push(event));

    const outcome = await ingest.ingest(meetingId, line());
    expect(outcome.result).toBe("stored");

    const rows = await db.select().from(utterances);
    expect(rows).toEqual([
      {
        id: 1,
        meetingId,
        source: "mac",
        sourceKey: "others-1",
        speaker: "Others",
        text: "What's the current rate limit?",
        startSec: 1.5,
        endSec: 3.25,
      },
    ]);
    expect(events).toEqual([{ type: "utterance", meetingId, utterance: rows[0], line: line() }]);
  });

  it("stores a repeated sourceKey once per meeting, but again in another meeting", async () => {
    const ingest = createIngest(db);
    expect((await ingest.ingest(meetingId, line())).result).toBe("stored");
    expect((await ingest.ingest(meetingId, line({ text: "changed" }))).result).toBe("duplicate");

    const otherMeeting = await newMeeting();
    expect((await ingest.ingest(otherMeeting, line())).result).toBe("stored");

    const rows = await db.select().from(utterances).where(eq(utterances.meetingId, meetingId));
    expect(rows.map((row) => row.text)).toEqual(["What's the current rate limit?"]);
  });

  it("announces partial lines but never stores them", async () => {
    const ingest = createIngest(db);
    const events: IngestEvent[] = [];
    ingest.onEvent((event) => events.push(event));

    const partial = line({ isFinal: false, text: "What's the" });
    expect(await ingest.ingest(meetingId, partial)).toEqual({ result: "partial" });
    expect(await db.select().from(utterances)).toEqual([]);
    expect(events).toEqual([{ type: "utterance_partial", meetingId, line: partial }]);
  });

  it("rejects invalid lines and unknown meetings without storing anything", async () => {
    const ingest = createIngest(db);
    const cases: [unknown, RegExp][] = [
      [{ text: "no other fields" }, /source/],
      [line({ text: "   " }), /text/],
      [line({ startSec: 5, endSec: 4 }), /endSec/],
      [{ ...line(), source: "zoom_app" }, /source/],
      [{ ...line(), isFinal: "yes" }, /isFinal/],
    ];
    for (const [input, reason] of cases) {
      const outcome = await ingest.ingest(meetingId, input);
      expect(outcome.result).toBe("invalid");
      expect(outcome.result === "invalid" && outcome.reason).toMatch(reason);
    }
    expect(await ingest.ingest("no-such-meeting", line())).toEqual({
      result: "invalid",
      reason: "unknown meeting",
    });
    expect(await db.select().from(utterances)).toEqual([]);
  });

  it("records every valid line (partials too) to recordings/<meeting>.jsonl, except replayed ones", async () => {
    const dir = mkdtempSync(join(tmpdir(), "recordings-"));
    const ingest = createIngest(db, { recordingsDir: dir });

    await ingest.ingest(meetingId, line({ isFinal: false, text: "What's" }));
    await ingest.ingest(meetingId, line());
    await ingest.ingest(meetingId, line()); // duplicate: recorded as received
    await ingest.ingest(meetingId, { text: "invalid" });
    await ingest.ingest(meetingId, line({ source: "replay", sourceKey: "r-1" }));

    const recorded = readFileSync(recordingPath(dir, meetingId), "utf8")
      .trim()
      .split("\n")
      .map((json) => JSON.parse(json));
    expect(recorded).toEqual([line({ isFinal: false, text: "What's" }), line(), line()]);
  });

  it("keeps storing lines when the recording can't be written", async () => {
    const errors: string[] = [];
    // A path inside a file can't be a folder, so writing there fails.
    const blocked = join(mkdtempSync(join(tmpdir(), "rec-")), "file");
    writeFileSync(blocked, "");
    const ingest = createIngest(db, {
      recordingsDir: join(blocked, "sub"),
      logError: (message) => errors.push(message),
    });
    expect((await ingest.ingest(meetingId, line())).result).toBe("stored");
    expect(errors).toEqual(["Could not write the recording"]);
  });

  it("deletes a meeting's lines with the meeting (foreign keys are on)", async () => {
    const ingest = createIngest(db);
    await ingest.ingest(meetingId, line());
    await db.delete(meetings).where(eq(meetings.id, meetingId));
    expect(await db.select().from(utterances)).toEqual([]);
  });
});

describe("ingest: project vocabulary", () => {
  it("joins split-up project terms in stored and announced lines, and records the original", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mh-vocab-"));
    const ingest = createIngest(db, { recordingsDir: dir });
    await db
      .update(meetings)
      .set({ projectContext: "Billing sends webhooks." })
      .where(eq(meetings.id, meetingId));
    const events: IngestEvent[] = [];
    ingest.onEvent((e) => events.push(e));

    const result = await ingest.ingest(meetingId, line({ text: "Did the wet hooks fail?" }));

    expect(result.result).toBe("stored");
    const [row] = await db.select().from(utterances).where(eq(utterances.meetingId, meetingId));
    expect(row?.text).toBe("Did the webhooks fail?");
    expect(events[0]?.type === "utterance" && events[0].line.text).toBe("Did the webhooks fail?");
    expect(readFileSync(recordingPath(dir, meetingId), "utf8")).toContain(
      "Did the wet hooks fail?",
    );
  });
});
