// The end-of-meeting recap, as Markdown: the summary, then every flag with
// the lines it was about, its note, and its answer or draft and status.
// It is built from the database whenever it is asked for (GET /meetings/:id/recap),
// and written to recordings/<meeting id>.recap.md when the meeting ends.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { asc, eq } from "drizzle-orm";
import type { Db } from "./db/client.js";
import {
  type Flag,
  flags,
  type Meeting,
  meetings,
  type Utterance,
  utterances,
} from "./db/schema.js";
import { formatTime } from "./prompt.js";
import { neutralizeMarkdown } from "./untrusted.js";

const STATUS: Record<Flag["status"], string> = {
  queued: "not run yet",
  running: "still running",
  done: "done",
  failed: "failed",
};

/** "> " in front of every line, so text shows as a quote in Markdown. */
const quote = (text: string) =>
  text
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");

export function buildRecap(meeting: Meeting, flagRows: Flag[], lines: Utterance[]): string {
  const byId = new Map(lines.map((line) => [line.id, line]));
  const started = meeting.startedAt;
  const lastLineSec = lines.reduce((latest, line) => Math.max(latest, line.endSec), 0);
  const out: string[] = [];

  out.push(`# Recap: ${meeting.title || "Meeting"}`);
  out.push(
    [
      `- Started: ${started.toISOString().slice(0, 16).replace("T", " ")} UTC`,
      `- Length of transcript: ${formatTime(lastLineSec)} (${lines.length} lines)`,
      `- Flags: ${flagRows.length}`,
      `- AI cost: $${(meeting.spendCents / 100).toFixed(2)}`,
    ].join("\n"),
  );

  out.push("## Summary");
  out.push(meeting.runningSummary?.trim() || "_No summary yet._");

  out.push("## Flags");
  if (flagRows.length === 0) out.push("_No flags._");
  flagRows.forEach((flag, index) => {
    const kind = flag.kind === "answer" ? "Answer" : "Do";
    const window =
      flag.windowStartSec !== null && flag.windowEndSec !== null
        ? `${formatTime(flag.windowStartSec)}–${formatTime(flag.windowEndSec)}`
        : "";
    out.push(
      `### ${index + 1}. ${kind}${window ? ` · ${window}` : ""} · by ${flag.createdBy} · ${STATUS[flag.status]}`,
    );
    const flagged = flag.utteranceIds
      .map((id) => byId.get(id))
      .filter((line): line is Utterance => line !== undefined)
      .map((line) => `[${formatTime(line.startSec)}] ${line.speaker}: ${line.text}`);
    if (flagged.length > 0) out.push(quote(flagged.join("\n")));
    if (flag.note) out.push(`**Note:** ${flag.note}`);
    if (flag.result) out.push(flag.result.trim());
    if (flag.error) out.push(`**Failed:** ${flag.error}`);
    if (flag.githubUrl) out.push(`**Sent to GitHub:** ${flag.githubUrl}`);
  });

  // Meeting text and AI replies may hold images or HTML that a Markdown viewer would load.
  return `${neutralizeMarkdown(out.join("\n\n"), { mentions: false })}\n`;
}

/** Loads a meeting's data and builds its recap. Undefined if there is no such meeting. */
export async function recapFor(db: Db, meetingId: string): Promise<string | undefined> {
  const [meeting] = await db.select().from(meetings).where(eq(meetings.id, meetingId));
  if (!meeting) return undefined;
  const flagRows = await db
    .select()
    .from(flags)
    .where(eq(flags.meetingId, meetingId))
    .orderBy(asc(flags.createdAt));
  const lines = await db
    .select()
    .from(utterances)
    .where(eq(utterances.meetingId, meetingId))
    .orderBy(asc(utterances.startSec));
  return buildRecap(meeting, flagRows, lines);
}

/** recordings/<meeting id>.recap.md (same naming rule as the transcript recording). */
export function recapPath(dir: string, meetingId: string): string {
  return join(dir, `${meetingId.replace(/[^A-Za-z0-9_-]/g, "_")}.recap.md`);
}

export async function writeRecap(db: Db, dir: string, meetingId: string): Promise<string | null> {
  const recap = await recapFor(db, meetingId);
  if (recap === undefined) return null;
  const path = recapPath(dir, meetingId);
  await mkdir(dir, { recursive: true });
  await writeFile(path, recap);
  return path;
}
