// Deletes old meetings, as the TRANSCRIPT_RETENTION_DAYS setting says
// (default 30 days): the meeting, its transcript lines and flags (the database
// deletes those with it), and its files in recordings/ (transcript and recap).
import { rm } from "node:fs/promises";
import { lt } from "drizzle-orm";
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
    nowMs = Date.now(),
  }: { days: number; recordingsDir?: string; nowMs?: number },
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
  return deleted.length;
}
