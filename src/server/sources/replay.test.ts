import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { TranscriptLine } from "../../shared/transcript.js";
import { type Db, openDb } from "../db/client.js";
import { meetings, utterances } from "../db/schema.js";
import { createIngest } from "../ingest.js";
import {
  parseTranscriptFile,
  readTranscriptFile,
  replayTranscript,
  sendTimesMs,
} from "./replay.js";

const SAMPLE = "fixtures/sample/standup.jsonl";

let db: Db;
let meetingId: string;

beforeEach(async () => {
  ({ db } = await openDb(":memory:"));
  const [meeting] = await db.insert(meetings).values({ panelToken: "t" }).returning();
  meetingId = meeting?.id ?? "";
});

describe("replaying the sample transcript", () => {
  it("stores 6 lines once each, skips the duplicate, and only announces partials", async () => {
    const lines = await readTranscriptFile(SAMPLE);
    const ingest = createIngest(db);
    const partials: string[] = [];
    ingest.onEvent((event) => {
      if (event.type === "utterance_partial") partials.push(event.line.text);
    });

    const summary = await replayTranscript(lines, { ingest, meetingId, speed: 0 });
    expect(summary).toEqual({ partial: 3, stored: 6, duplicate: 1 });
    expect(partials).toEqual(["So for the public", "I think it's", "Also, can someone draft"]);

    const rows = await db.select().from(utterances).orderBy(utterances.startSec);
    expect(rows.map((row) => [row.speaker, row.sourceKey, row.startSec, row.endSec])).toEqual([
      ["Others", "others-1", 0.8, 4.6],
      ["Me", "me-1", 5.2, 10.4],
      ["Others", "others-2", 11, 14.2],
      ["Others", "others-3", 15, 21.5],
      ["Me", "me-2", 22.3, 24.8],
      ["Others", "others-4", 25.6, 28.4],
    ]);
    // Replayed lines are marked as coming from the replay source.
    expect(new Set(rows.map((row) => row.source))).toEqual(new Set(["replay"]));
  });

  it("doesn't write replayed lines to recordings/ again", async () => {
    const dir = mkdtempSync(join(tmpdir(), "recordings-"));
    const lines = await readTranscriptFile(SAMPLE);
    await replayTranscript(lines, {
      ingest: createIngest(db, { recordingsDir: dir }),
      meetingId,
      speed: 0,
    });
    expect(readdirSync(dir)).toEqual([]);
  });

  it("waits for each line's end time, divided by speed", async () => {
    // At speed 100 the 28.4 s sample takes about 284 ms.
    const lines = await readTranscriptFile(SAMPLE);
    const startedAt = performance.now();
    await replayTranscript(lines, { ingest: createIngest(db), meetingId, speed: 100 });
    const elapsed = performance.now() - startedAt;
    expect(elapsed).toBeGreaterThanOrEqual(280);
    expect(elapsed).toBeLessThan(1500);
  });
});

describe("replay helpers", () => {
  const line = (endSec: number): TranscriptLine => ({
    source: "mac",
    sourceKey: `k${endSec}`,
    speaker: "Me",
    text: "hi",
    startSec: 0,
    endSec,
    isFinal: true,
  });

  it("sends each line at its end time divided by speed", () => {
    const lines = [line(2), line(10)];
    expect(sendTimesMs(lines, 1)).toEqual([2000, 10000]);
    expect(sendTimesMs(lines, 4)).toEqual([500, 2500]);
    expect(sendTimesMs(lines, 0)).toEqual([0, 0]);
  });

  it("names the line number when a file has a bad line", () => {
    const good = JSON.stringify(line(1));
    expect(parseTranscriptFile(`${good}\n\n${good}\n`)).toHaveLength(2);
    expect(() => parseTranscriptFile(`${good}\nnot json`)).toThrow(/Line 2 is not valid JSON/);
    expect(() => parseTranscriptFile(`${good}\n{"source":"mac"}`)).toThrow(/Line 2: sourceKey/);
  });
});
