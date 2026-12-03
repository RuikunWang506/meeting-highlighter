// Replays a fixture against a running server: each saved body is signed again
// and POSTed to /webhooks/recall with the original timing (divided by speed).
// The CLI around this is src/server/cli/replay.ts (`pnpm replay`).
import { setTimeout as sleep } from "node:timers/promises";
import type { FixtureLine } from "./fixtures.js";
import { signRecallPayload } from "./verify.js";
import type { WebhookResult } from "./webhook.js";

export type ReplayOptions = {
  /** Server base URL, e.g. http://127.0.0.1:3000 */
  url: string;
  secret: string;
  /** 1 = real speed, 4 = four times faster, 0 = no waiting at all. */
  speed: number;
  /** Every event is rewritten to this bot and meeting, so each replay is a fresh meeting. */
  botId: string;
  meetingId: string;
  onEvent?: (info: { index: number; offsetMs: number; event: string; outcome: string }) => void;
};

/** "stored", "duplicate", "ignored", ..., or "http 401" for a failed request. */
export type ReplaySummary = Record<string, number>;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Copy of the body with data.bot.id and data.bot.metadata.meeting_id replaced. */
export function rewriteForReplay(body: unknown, botId: string, meetingId: string): unknown {
  const copy = structuredClone(body);
  const data = isObject(copy) ? copy.data : undefined;
  const bot = isObject(data) ? data.bot : undefined;
  if (isObject(bot)) {
    bot.id = botId;
    bot.metadata = { ...(isObject(bot.metadata) ? bot.metadata : {}), meeting_id: meetingId };
  }
  return copy;
}

/** When to send each line, in ms after the first one. */
export function sendOffsetsMs(lines: FixtureLine[], speed: number): number[] {
  const first = lines[0] ? Date.parse(lines[0].received_at) : 0;
  return lines.map((line) => {
    if (speed === 0) return 0;
    // Math.max guards against a line saved with an earlier time than the first.
    return Math.max(0, (Date.parse(line.received_at) - first) / speed);
  });
}

export async function replayFixture(
  lines: FixtureLine[],
  options: ReplayOptions,
): Promise<ReplaySummary> {
  const summary: ReplaySummary = {};
  const offsets = sendOffsetsMs(lines, options.speed);
  const startedAt = performance.now();

  for (const [index, line] of lines.entries()) {
    const offsetMs = offsets[index] ?? 0;
    // Wait until this line's time, measured from the start, so slow requests
    // don't add up and make the replay drift.
    const waitMs = offsetMs - (performance.now() - startedAt);
    if (waitMs > 0) await sleep(waitMs);

    const body = rewriteForReplay(line.body, options.botId, options.meetingId);
    const raw = typeof body === "string" ? body : JSON.stringify(body);
    // Keep the saved webhook-id, so a retried delivery is replayed as a retry.
    const headers = signRecallPayload(options.secret, raw, { id: line.webhook_id });

    const response = await fetch(new URL("/webhooks/recall", options.url), {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: raw,
    });
    let outcome = `http ${response.status}`;
    if (response.ok) {
      const result = (await response.json().catch(() => undefined)) as WebhookResult | undefined;
      outcome = result?.result ?? outcome;
    }
    summary[outcome] = (summary[outcome] ?? 0) + 1;

    const event = isObject(line.body) ? String(line.body.event) : "(not JSON)";
    options.onEvent?.({ index, offsetMs, event, outcome });
  }
  return summary;
}
