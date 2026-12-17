// Deletes old meetings, as the TRANSCRIPT_RETENTION_DAYS setting says
// (default 30 days): the meeting, its transcript lines and flags (the database
// deletes those with it), and its files in recordings/ (transcript and recap).
import { readFile, rm, writeFile } from "node:fs/promises";
import { lt, sql } from "drizzle-orm";
import type { Db } from "./db/client.js";
import { meetings } from "./db/schema.js";
import { recordingPath } from "./ingest.js";
import { recapPath } from "./recap.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Deletes meetings that started more than `days` days ago. Returns how many. */
export async function deleteOldMeetings(
  db: Db,
  {
    days,
    recordingsDir,
    latencyFile,
    nowMs = Date.now(),
  }: { days: number; recordingsDir?: string; latencyFile?: string; nowMs?: number },
): Promise<number> {
  const cutoff = new Date(nowMs - days * DAY_MS);
  // ON DELETE CASCADE removes their utterances and flags too.
  const deleted = await db
    .delete(meetings)
    .where(lt(meetings.startedAt, cutoff))
    .returning({ id: meetings.id });
  if (recordingsDir) {
    for (const { id } of deleted) {
      // force: no error if the file isn't there (e.g. a replayed meeting has no recording).
      await rm(recordingPath(recordingsDir, id), { force: true });
      await rm(recapPath(recordingsDir, id), { force: true });
    }
  }
  if (deleted.length > 0) {
    // Move what's in the write-ahead log into the database file (where secure_delete
    // overwrote the deleted rows) and empty the log, so no old copy stays behind.
    await db.run(sql`PRAGMA wal_checkpoint(TRUNCATE)`);
  }
  if (latencyFile) await pruneLatencyFile(latencyFile, cutoff.getTime());
  return deleted.length;
}

/** Keeps only latency samples newer than `cutoffMs` (they name meetings). */
async function pruneLatencyFile(path: string, cutoffMs: number) {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return; // no file yet
  }
  const kept = text.split("\n").filter((line) => {
    if (!line.trim()) return false;
    try {
      const atMs = (JSON.parse(line) as { atMs?: unknown }).atMs;
      return typeof atMs === "number" && atMs >= cutoffMs;
    } catch {
      return false;
    }
  });
  const next = kept.length > 0 ? `${kept.join("\n")}\n` : "";
  if (next !== text) await writeFile(path, next);
}
