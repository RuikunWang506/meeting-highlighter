import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDb } from "./db/client.js";
import { flags, meetings } from "./db/schema.js";
import { createIngest, recordingPath } from "./ingest.js";
import { recapPath, writeRecap } from "./recap.js";
import { deleteOldMeetings } from "./retention.js";

async function meetingWithFlags() {
  const { db } = await openDb(":memory:");
  const [meeting] = await db
    .insert(meetings)
    .values({
      panelToken: "t",
      title: "API sync",
      status: "ended",
      runningSummary: "- **Topics**: rate limits",
      spendCents: 150,
      startedAt: new Date("2026-12-03T10:00:00Z"),
    })
    .returning();
  if (!meeting) throw new Error("no meeting");
  const ingest = createIngest(db);
  const stored = await ingest.ingest(meeting.id, {
    source: "replay",
    sourceKey: "others-1",
    speaker: "Others",
    text: "What is the rate limit?",
    startSec: 65,
    endSec: 68,
    isFinal: true,
  });
  const lineId = stored.result === "stored" ? stored.utterance.id : 0;
  await db.insert(flags).values([
    {
      meetingId: meeting.id,
      kind: "answer",
      createdBy: "Ana",
      status: "done",
      utteranceIds: [lineId],
      windowStartSec: 65,
      windowEndSec: 68,
      note: "per key?",
      result: "120 requests per minute.",
      createdAt: new Date("2026-12-03T10:01:00Z"),
    },
    {
      meetingId: meeting.id,
      kind: "do",
      createdBy: "Ben",
      status: "failed",
      error: "The AI account has no credit left.",
      githubUrl: "https://github.com/me/notes/issues/7",
      createdAt: new Date("2026-12-03T10:02:00Z"),
    },
  ]);
  return { db, meeting };
}

describe("recap", () => {
  it("lists the summary and every flag with its lines, note, result and status", async () => {
    const { db, meeting } = await meetingWithFlags();
    const dir = mkdtempSync(join(tmpdir(), "recap-"));
    const path = await writeRecap(db, dir, meeting.id);
    expect(path).toBe(recapPath(dir, meeting.id));
    const recap = readFileSync(path ?? "", "utf8");
    expect(recap).toContain("# Recap: API sync");
    expect(recap).toContain("- Started: 2026-12-03 10:00 UTC");
    expect(recap).toContain("- AI cost: $1.50");
    expect(recap).toContain("## Summary\n\n- **Topics**: rate limits");
    expect(recap).toContain("### 1. Answer · 1:05–1:08 · by Ana · done");
    expect(recap).toContain("> [1:05] Others: What is the rate limit?");
    expect(recap).toContain("**Note:** per key?");
    expect(recap).toContain("120 requests per minute.");
    expect(recap).toContain("### 2. Do · by Ben · failed");
    expect(recap).toContain("**Failed:** The AI account has no credit left.");
    expect(recap).toContain("**Sent to GitHub:** https://github.com/me/notes/issues/7");
  });
});

describe("deleteOldMeetings", () => {
  it("deletes meetings older than the retention period, with their lines, flags and files", async () => {
    const { db, meeting } = await meetingWithFlags();
    const [recent] = await db
      .insert(meetings)
      .values({ panelToken: "t2", startedAt: new Date("2027-01-05T00:00:00Z") })
      .returning();
    const dir = mkdtempSync(join(tmpdir(), "retention-"));
    writeFileSync(recordingPath(dir, meeting.id), "{}\n");
    writeFileSync(recapPath(dir, meeting.id), "# Recap\n");

    const nowMs = new Date("2027-01-10T00:00:00Z").getTime(); // 38 days after the old meeting
    expect(await deleteOldMeetings(db, { days: 30, recordingsDir: dir, nowMs })).toBe(1);
    const left = await db.select().from(meetings);
    expect(left.map((m) => m.id)).toEqual([recent?.id]);
    expect(await db.select().from(flags)).toEqual([]);
    expect(existsSync(recordingPath(dir, meeting.id))).toBe(false);
    expect(existsSync(recapPath(dir, meeting.id))).toBe(false);
  });

  it("drops old latency samples, which name meetings (security review L3)", async () => {
    const { db } = await openDb(":memory:");
    const dir = mkdtempSync(join(tmpdir(), "retention-"));
    const file = join(dir, "latency.jsonl");
    const nowMs = new Date("2027-01-10T00:00:00Z").getTime();
    const old = { meetingId: "old", atMs: nowMs - 40 * 86_400_000 };
    const recent = { meetingId: "new", atMs: nowMs - 86_400_000 };
    writeFileSync(file, `${JSON.stringify(old)}\n${JSON.stringify(recent)}\nnot json\n`);
    await deleteOldMeetings(db, { days: 30, latencyFile: file, nowMs });
    expect(readFileSync(file, "utf8")).toBe(`${JSON.stringify(recent)}\n`);
  });
});
