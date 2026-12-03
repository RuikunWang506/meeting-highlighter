import { readFileSync } from "node:fs";
import { asc } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { openDb } from "../../db/client.js";
import { meetings, utterances } from "../../db/schema.js";
import { createIngest } from "../../ingest.js";
import { recallEventToLine } from "./lines.js";

// The synthetic Recall-shaped fixture: one saved webhook delivery per line.
const SAMPLE = new URL("./sample/standup.jsonl", import.meta.url);
const deliveries = readFileSync(SAMPLE, "utf8")
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line) as { body: unknown });

describe("recallEventToLine", () => {
  it("turns the sample's transcript events into lines and skips the rest", () => {
    const lines = deliveries.map((d) => recallEventToLine(d.body)).filter((l) => l !== null);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line.source).toBe("recall");
      expect(line.speaker).not.toBe("");
      expect(line.endSec).toBeGreaterThanOrEqual(line.startSec);
    }
    // Bot status events carry no line.
    expect(recallEventToLine(deliveries[0]?.body)).toBeNull();
    expect(recallEventToLine({ nonsense: true })).toBeNull();
  });

  it("feeds the sample through ingest like any other source", async () => {
    const { db } = await openDb(":memory:");
    const [meeting] = await db.insert(meetings).values({ panelToken: "t" }).returning();
    const ingest = createIngest(db);
    const results = [];
    for (const delivery of deliveries) {
      const line = recallEventToLine(delivery.body);
      if (line && meeting) results.push((await ingest.ingest(meeting.id, line)).result);
    }
    expect(results).not.toContain("invalid");
    const stored = await db.select().from(utterances).orderBy(asc(utterances.startSec));
    expect(stored.length).toBe(results.filter((r) => r === "stored").length);
    expect(stored.every((u) => u.source === "recall")).toBe(true);
    // A repeated delivery of the same final event is stored once.
    const firstFinal = deliveries.map((d) => recallEventToLine(d.body)).find((l) => l?.isFinal);
    if (meeting && firstFinal) {
      expect((await ingest.ingest(meeting.id, firstFinal)).result).toBe("duplicate");
    }
  });
});
