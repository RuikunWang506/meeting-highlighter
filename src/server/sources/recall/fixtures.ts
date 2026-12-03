// Fixture files: every verified Recall webhook body, one JSON object per line
// (JSONL), in the order received. `pnpm replay` reads the same format.
//
//   {"received_at":"2026-12-03T10:00:01.234Z","webhook_id":"msg_...","body":{...}}
//
// `body` is the parsed JSON payload, or the raw text if it wasn't valid JSON.
// Signature headers aren't kept: replay signs each body again.
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";

export const fixtureLineSchema = z.object({
  received_at: z.iso.datetime(),
  webhook_id: z.string().optional(),
  body: z.unknown(),
});
export type FixtureLine = z.infer<typeof fixtureLineSchema>;

/** Bot ids made by `pnpm replay` start with this. Their events aren't saved again. */
export const REPLAY_BOT_PREFIX = "replay-";

/** fixtures/<botId>.jsonl, with anything unusual in the id replaced so it can't escape the folder. */
export function fixturePathForBot(dir: string, botId: string | undefined): string {
  const safeId = (botId ?? "unknown-bot").replace(/[^A-Za-z0-9_-]/g, "_");
  return join(dir, `${safeId}.jsonl`);
}

export async function appendFixtureLine(path: string, line: FixtureLine): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${JSON.stringify(line)}\n`);
}

/** Parse a fixture file. Errors name the line number. Blank lines are skipped. */
export function parseFixture(text: string): FixtureLine[] {
  const lines: FixtureLine[] = [];
  text.split("\n").forEach((raw, index) => {
    if (raw.trim() === "") return;
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      throw new Error(`Fixture line ${index + 1} is not valid JSON`);
    }
    const result = fixtureLineSchema.safeParse(json);
    if (!result.success) {
      throw new Error(`Fixture line ${index + 1}: ${result.error.issues[0]?.message}`);
    }
    lines.push(result.data);
  });
  return lines;
}

export async function readFixture(path: string): Promise<FixtureLine[]> {
  return parseFixture(await readFile(path, "utf8"));
}
