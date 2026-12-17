// Flags: people mark a moment in the transcript as Answer (a question for AI)
// or Do (a task). This file creates flags, runs them through the AI client,
// streams the answer to every panel, and records tokens, cost and latency.
//
// Limits (CLAUDE.md, "Safety, privacy and cost"):
// - at most 10 flags per participant (one open panel) per minute,
// - at most 30 flags per minute from all guests of a meeting together, so
//   opening more panels doesn't buy more flags,
// - at most 20 flags waiting or running per meeting,
// - at most 3 AI calls running at once per meeting (more wait their turn, "queued"),
// - a spend cap per meeting: once reached, new flags are refused.
//
// Flag status lives in the database, so flags left "queued" or "running" when
// the server stopped are picked up again on start (resumePending).
import { and, asc, eq, gt, gte, inArray, lt, lte, max, sql } from "drizzle-orm";
import pLimit, { type LimitFunction } from "p-limit";
import type { CreateFlag, FlagView } from "../shared/messages.js";
import type { TranscriptLine } from "../shared/transcript.js";
import {
  type AiClient,
  costCents,
  DEFAULT_PRICES,
  describeAiError,
  estimateTokens,
  MAX_TOKENS,
  type ModelPrice,
} from "./ai.js";
import type { Db } from "./db/client.js";
import {
  type Flag,
  flags as flagsTable,
  type Meeting,
  meetings,
  type Utterance,
  utterances,
} from "./db/schema.js";
import type { Ingest } from "./ingest.js";
import type { LatencyLog } from "./latency.js";
import { type MeetingHub, toMeetingView } from "./live.js";
import {
  buildFlagPrompt,
  CONTEXT_BEFORE_SEC,
  DO_CONTEXT_AFTER_SEC,
  type PromptLine,
  SYSTEM_PROMPT,
} from "./prompt.js";

/** "Flag the last 30 s" covers this many seconds, ending at the latest thing said. */
export const LAST_WINDOW_SEC = 30;
/** A partial line older than this (wall clock) is ignored: it was probably dropped as an echo. */
const PARTIAL_FRESH_MS = 10_000;

export type FlagServiceOptions = {
  db: Db;
  hub: Pick<MeetingHub, "broadcast">;
  ai: AiClient;
  models: { answer: string; do: string };
  /** Prices per model; DEFAULT_PRICES plus AI_PRICES from .env. */
  prices?: Record<string, ModelPrice>;
  latency?: Pick<LatencyLog, "add">;
  log?: (message: string) => void;
  maxRunningPerMeeting?: number;
  maxFlagsPerMinute?: number;
  /** All guests of a meeting together, per minute. Default 30. */
  maxGuestFlagsPerMinute?: number;
  /** Flags waiting or running per meeting. Default 20. */
  maxOpenFlags?: number;
  /**
   * How long a Do flag waits before it runs, so Claude also gets the rest of
   * the request (people keep talking after they flag). Default 30 s.
   */
  doWaitMs?: number;
  /** The clock, in ms. Tests pass their own. */
  now?: () => number;
};

export type CreateResult = { ok: true; flag: FlagView } | { ok: false; message: string };

export function toFlagView(flag: Flag, streamingText?: string, waitingUntilMs?: number): FlagView {
  return {
    id: flag.id,
    kind: flag.kind,
    mode: flag.mode,
    status: flag.status,
    createdBy: flag.createdBy,
    note: flag.note,
    utteranceIds: flag.utteranceIds,
    windowStartSec: flag.windowStartSec,
    windowEndSec: flag.windowEndSec,
    // While running, the answer so far lives in memory, not yet in the database.
    result: streamingText ?? flag.result,
    error: flag.error,
    model: flag.model,
    latencyFirstTokenMs: flag.latencyFirstTokenMs,
    costCents: flag.costCents,
    createdAtMs: flag.createdAt.getTime(),
    waitingUntilMs: waitingUntilMs ?? null,
    githubUrl: flag.githubUrl,
  };
}

const toPromptLine = (u: Utterance): PromptLine => ({
  speaker: u.speaker,
  text: u.text,
  startSec: u.startSec,
});

export class FlagService {
  private readonly db: Db;
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private readonly prices: Record<string, ModelPrice>;
  /** One concurrency limiter per meeting. */
  private readonly limiters = new Map<string, LimitFunction>();
  /** When each participant flagged recently, for the rate limit. */
  private readonly recentFlags = new Map<string, number[]>();
  /** Lines still being spoken, per meeting, so a flag can include what's being said right now. */
  private readonly partials = new Map<
    string,
    Map<string, { line: TranscriptLine; atMs: number }>
  >();
  /** The answer text so far for running flags. */
  private readonly streaming = new Map<string, string>();
  /** Do flags waiting for the rest of the request: when they will run, and how to run them sooner. */
  private readonly waiting = new Map<
    string,
    { meetingId: string; untilMs: number; runNow: () => void }
  >();
  /** Worst-case cost of the AI calls running now, per meeting, so parallel calls can't pass the cap. */
  private readonly reservedCents = new Map<string, number>();
  /** Work in progress, so tests and shutdown can wait for it. */
  private readonly pending = new Set<Promise<void>>();

  constructor(private readonly options: FlagServiceOptions) {
    this.db = options.db;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? console.log;
    this.prices = options.prices ?? DEFAULT_PRICES;
  }

  /** Track partial lines from ingest (stored final lines are read from the database). */
  listenTo(ingest: Pick<Ingest, "onEvent">): () => void {
    return ingest.onEvent((event) => {
      let forMeeting = this.partials.get(event.meetingId);
      if (!forMeeting) {
        forMeeting = new Map();
        this.partials.set(event.meetingId, forMeeting);
      }
      if (event.type === "utterance_partial") {
        forMeeting.set(event.line.sourceKey, { line: event.line, atMs: this.now() });
      } else {
        forMeeting.delete(event.line.sourceKey);
      }
    });
  }

  /** Partial lines that changed in the last few seconds. */
  private freshPartials(meetingId: string): TranscriptLine[] {
    const forMeeting = this.partials.get(meetingId);
    if (!forMeeting) return [];
    const fresh: TranscriptLine[] = [];
    for (const [key, entry] of forMeeting) {
      if (this.now() - entry.atMs > PARTIAL_FRESH_MS) forMeeting.delete(key);
      else fresh.push(entry.line);
    }
    return fresh;
  }

  /** Flag times in the last minute for a key, with older ones (and empty keys) dropped. */
  private recentFor(key: string): number[] {
    const since = this.now() - 60_000;
    const recent = (this.recentFlags.get(key) ?? []).filter((at) => at > since);
    if (recent.length === 0) this.recentFlags.delete(key);
    else this.recentFlags.set(key, recent);
    return recent;
  }

  /**
   * True if this participant (and, for a guest, the meeting's guests together)
   * may flag again now; records the flag if so.
   */
  private takeRateLimit(meetingId: string, participantKey: string, guest: boolean): boolean {
    // Keep the map small: forget keys with nothing in the last minute.
    if (this.recentFlags.size > 200)
      for (const key of [...this.recentFlags.keys()]) this.recentFor(key);
    const keys = [participantKey];
    const limits = [this.options.maxFlagsPerMinute ?? 10];
    if (guest) {
      keys.push(`guests|${meetingId}`);
      limits.push(this.options.maxGuestFlagsPerMinute ?? 30);
    }
    const recents = keys.map((key) => this.recentFor(key));
    if (recents.some((recent, i) => recent.length >= (limits[i] ?? 0))) return false;
    keys.forEach((key, i) => {
      this.recentFlags.set(key, [...(recents[i] ?? []), this.now()]);
    });
    return true;
  }

  /** Forget a participant's rate-limit history (their panel closed). */
  forgetParticipant(participantKey: string) {
    this.recentFlags.delete(participantKey);
  }

  private async findMeeting(id: string): Promise<Meeting | undefined> {
    const [meeting] = await this.db.select().from(meetings).where(eq(meetings.id, id));
    return meeting;
  }

  /**
   * Creates a flag from a panel's create_flag message and starts its AI call.
   * `participantKey` identifies the person (their open panel) for the rate limit;
   * `guest` adds the meeting-wide guest limit.
   */
  async create(
    meetingId: string,
    input: CreateFlag,
    participantKey: string,
    { guest = false }: { guest?: boolean } = {},
  ): Promise<CreateResult> {
    const meeting = await this.findMeeting(meetingId);
    if (!meeting) return { ok: false, message: "Meeting not found." };
    if (meeting.status === "ended") return { ok: false, message: "The meeting has ended." };
    if (meeting.spendCents >= meeting.spendCapCents) {
      return {
        ok: false,
        message: `This meeting reached its AI spend cap of $${(meeting.spendCapCents / 100).toFixed(2)}, so new flags are turned off.`,
      };
    }

    // Which part of the transcript the flag covers.
    let utteranceIds: number[] = [];
    let windowStartSec: number;
    let windowEndSec: number;
    if (input.mode === "lines") {
      const ids = [...new Set(input.utterance_ids ?? [])];
      if (ids.length === 0) return { ok: false, message: "Select some lines first." };
      const selected = await this.db
        .select()
        .from(utterances)
        .where(and(eq(utterances.meetingId, meetingId), inArray(utterances.id, ids)));
      if (selected.length !== ids.length) {
        return { ok: false, message: "Some selected lines are not in this meeting." };
      }
      utteranceIds = selected.map((u) => u.id).sort((a, b) => a - b);
      windowStartSec = Math.min(...selected.map((u) => u.startSec));
      windowEndSec = Math.max(...selected.map((u) => u.endSec));
    } else {
      // The 30 s up to the latest thing said, final or still being spoken. Using
      // the transcript's own clock (not the wall clock) keeps this right for
      // replays at higher speed, and after a pause it still flags the last words.
      const [latest] = await this.db
        .select({ endSec: max(utterances.endSec) })
        .from(utterances)
        .where(eq(utterances.meetingId, meetingId));
      const ends = [
        latest?.endSec ?? null,
        ...this.freshPartials(meetingId).map((line) => line.endSec),
      ].filter((end): end is number => end !== null);
      if (ends.length === 0) return { ok: false, message: "Nothing has been said yet." };
      windowEndSec = Math.max(...ends);
      windowStartSec = Math.max(0, windowEndSec - LAST_WINDOW_SEC);
      const inWindow = await this.finalLinesInWindow(meetingId, windowStartSec, windowEndSec);
      utteranceIds = inWindow.map((u) => u.id);
    }

    const [open] = await this.db
      .select({ n: sql<number>`count(*)` })
      .from(flagsTable)
      .where(
        and(eq(flagsTable.meetingId, meetingId), inArray(flagsTable.status, ["queued", "running"])),
      );
    const maxOpen = this.options.maxOpenFlags ?? 20;
    if ((open?.n ?? 0) >= maxOpen) {
      return {
        ok: false,
        message: `${maxOpen} flags are already waiting for AI. Wait for some to finish, then flag again.`,
      };
    }

    // Checked last, so a refused request (no lines, wrong ids) doesn't use up the limit.
    if (!this.takeRateLimit(meetingId, participantKey, guest)) {
      return {
        ok: false,
        message: "Too many flags in the last minute. Wait a moment, then flag again.",
      };
    }

    const [flag] = await this.db
      .insert(flagsTable)
      .values({
        meetingId,
        kind: input.kind,
        mode: input.mode,
        utteranceIds,
        windowStartSec,
        windowEndSec,
        createdBy: input.display_name,
        note: input.note || null,
        model: input.kind === "answer" ? this.options.models.answer : this.options.models.do,
      })
      .returning();
    if (!flag) throw new Error("Flag was not created");

    const waitMs = flag.kind === "do" ? (this.options.doWaitMs ?? DO_CONTEXT_AFTER_SEC * 1000) : 0;
    this.schedule(flag, this.now(), waitMs);
    const view = this.view(flag);
    this.options.hub.broadcast(meetingId, { type: "flag_created", flag: view });
    return { ok: true, flag: view };
  }

  /** The meeting's flags, oldest first, with the text so far for running ones. */
  async list(meetingId: string): Promise<FlagView[]> {
    const rows = await this.db
      .select()
      .from(flagsTable)
      .where(eq(flagsTable.meetingId, meetingId))
      .orderBy(asc(flagsTable.createdAt));
    return rows.map((flag) => this.view(flag));
  }

  /** Records the GitHub page an approved Do draft was sent to, and tells every panel. */
  async markSentToGitHub(flagId: string, githubUrl: string): Promise<void> {
    const [flag] = await this.db
      .update(flagsTable)
      .set({ githubUrl })
      .where(eq(flagsTable.id, flagId))
      .returning();
    if (flag)
      this.options.hub.broadcast(flag.meetingId, { type: "flag_status", flag: this.view(flag) });
  }

  /** The flag as panels see it, with what only memory knows (streamed text, waiting time). */
  private view(flag: Flag): FlagView {
    return toFlagView(flag, this.streaming.get(flag.id), this.waiting.get(flag.id)?.untilMs);
  }

  /**
   * "Send now": runs one waiting Do flag without the rest of its wait, and tells
   * every panel it stopped waiting. Anyone in the meeting may do this; it only
   * shortens the wait. Returns false if the flag wasn't waiting (any more).
   */
  async runNow(meetingId: string, flagId: string): Promise<boolean> {
    const entry = this.waiting.get(flagId);
    if (!entry || entry.meetingId !== meetingId) return false;
    entry.runNow();
    const [flag] = await this.db.select().from(flagsTable).where(eq(flagsTable.id, flagId));
    // Still "queued" if the meeting's 3 AI calls are busy, but no longer waiting.
    if (flag?.status === "queued") {
      this.options.hub.broadcast(meetingId, { type: "flag_status", flag: this.view(flag) });
    }
    return true;
  }

  /** Runs the meeting's waiting Do flags now (the meeting ended: nothing more will be said). */
  runWaitingNow(meetingId: string) {
    for (const entry of this.waiting.values()) {
      if (entry.meetingId === meetingId) entry.runNow();
    }
  }

  /**
   * After a restart: run flags left "queued" or "running" again, from the start.
   * Returns how many there were.
   */
  async resumePending(): Promise<number> {
    const left = await this.db
      .select()
      .from(flagsTable)
      .where(inArray(flagsTable.status, ["queued", "running"]))
      .orderBy(asc(flagsTable.createdAt));
    for (const flag of left) {
      const [reset] = await this.db
        .update(flagsTable)
        .set({ status: "queued", result: null, error: null })
        .where(eq(flagsTable.id, flag.id))
        .returning();
      // No start time: latency would include the time the server was down.
      if (reset) this.schedule(reset, null);
    }
    if (left.length > 0) this.log(`Resuming ${left.length} unfinished flag(s)`);
    return left.length;
  }

  /** Resolves once every queued and running flag has finished (for tests and shutdown). */
  async idle(): Promise<void> {
    while (this.pending.size > 0) await Promise.all([...this.pending]);
  }

  /** Resolves after `waitMs`, or sooner if runWaitingNow is called for the flag's meeting. */
  private wait(flag: Flag, waitMs: number): Promise<void> {
    if (waitMs <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      const runNow = () => {
        clearTimeout(timer);
        this.waiting.delete(flag.id);
        resolve();
      };
      const timer = setTimeout(runNow, waitMs);
      this.waiting.set(flag.id, {
        meetingId: flag.meetingId,
        untilMs: this.now() + waitMs,
        runNow,
      });
    });
  }

  /**
   * Queue the flag's AI call behind the meeting's concurrency limit, after an
   * optional wait (Do flags). `receivedAtMs` is null for resumed flags.
   */
  private schedule(flag: Flag, receivedAtMs: number | null, waitMs = 0) {
    let limit = this.limiters.get(flag.meetingId);
    if (!limit) {
      limit = pLimit(this.options.maxRunningPerMeeting ?? 3);
      this.limiters.set(flag.meetingId, limit);
    }
    const work = this.wait(flag, waitMs)
      // For a Do flag, time to first text counts from the end of its wait.
      .then(() => {
        const readyAtMs = receivedAtMs === null ? null : Math.max(receivedAtMs, this.now());
        return limit(() => this.run(flag.id, readyAtMs));
      })
      .catch((error) => this.log(`Flag ${flag.id} could not run: ${String(error)}`))
      .finally(() => this.pending.delete(work));
    this.pending.add(work);
  }

  private async finalLinesInWindow(meetingId: string, startSec: number, endSec: number) {
    // A line counts if any part of it falls in the window.
    return this.db
      .select()
      .from(utterances)
      .where(
        and(
          eq(utterances.meetingId, meetingId),
          gt(utterances.endSec, startSec),
          lte(utterances.startSec, endSec),
        ),
      )
      .orderBy(asc(utterances.startSec), asc(utterances.id));
  }

  /** Builds the prompt from the transcript as it is now. Returns the flagged final lines' ids too. */
  private async buildPrompt(flag: Flag, meeting: Meeting) {
    const start = flag.windowStartSec ?? 0;
    const end = flag.windowEndSec ?? start;
    let flaggedFinals: Utterance[];
    const flaggedPartials: PromptLine[] = [];
    if (flag.mode === "lines") {
      flaggedFinals = await this.db
        .select()
        .from(utterances)
        .where(inArray(utterances.id, flag.utteranceIds))
        .orderBy(asc(utterances.startSec), asc(utterances.id));
    } else {
      // last 30 s: read the window again, so lines that became final since the
      // flag are included, plus what is still being spoken in it.
      flaggedFinals = await this.finalLinesInWindow(meeting.id, start, end);
      const finalKeys = new Set(flaggedFinals.map((u) => u.sourceKey));
      for (const line of this.freshPartials(meeting.id)) {
        if (line.endSec > start && !finalKeys.has(line.sourceKey)) {
          flaggedPartials.push({ ...line, partial: true });
        }
      }
    }
    const flaggedIds = new Set(flaggedFinals.map((u) => u.id));

    const before = (
      await this.db
        .select()
        .from(utterances)
        .where(
          and(
            eq(utterances.meetingId, meeting.id),
            gte(utterances.startSec, start - CONTEXT_BEFORE_SEC),
            lt(utterances.startSec, start),
          ),
        )
        .orderBy(asc(utterances.startSec), asc(utterances.id))
    ).filter((u) => !flaggedIds.has(u.id));

    const after =
      flag.kind === "do"
        ? (
            await this.db
              .select()
              .from(utterances)
              .where(
                and(
                  eq(utterances.meetingId, meeting.id),
                  gt(utterances.startSec, end),
                  lte(utterances.startSec, end + DO_CONTEXT_AFTER_SEC),
                ),
              )
              .orderBy(asc(utterances.startSec), asc(utterances.id))
          ).filter((u) => !flaggedIds.has(u.id))
        : [];

    const flagged = [...flaggedFinals.map(toPromptLine), ...flaggedPartials].sort(
      (a, b) => a.startSec - b.startSec,
    );
    const user = buildFlagPrompt({
      kind: flag.kind,
      flagged,
      before: before.map(toPromptLine),
      after: after.map(toPromptLine),
      summary: meeting.runningSummary,
      note: flag.note,
      createdBy: flag.createdBy,
    });
    return { user, flaggedIds: [...flaggedIds] };
  }

  private async update(flagId: string, values: Partial<Flag>): Promise<Flag | undefined> {
    const [flag] = await this.db
      .update(flagsTable)
      .set(values)
      .where(eq(flagsTable.id, flagId))
      .returning();
    return flag;
  }

  /** Runs one flag's AI call. `receivedAtMs` is when the flag arrived, for latency. */
  private async run(flagId: string, receivedAtMs: number | null) {
    const [queued] = await this.db.select().from(flagsTable).where(eq(flagsTable.id, flagId));
    if (!queued) return;
    const meeting = await this.findMeeting(queued.meetingId);
    if (!meeting) return;
    const broadcast = (flag: Flag | undefined) => {
      if (flag) {
        this.options.hub.broadcast(flag.meetingId, {
          type: "flag_status",
          flag: this.view(flag),
        });
      }
    };

    // The cap may have been reached by flags that ran while this one waited.
    if (meeting.spendCents >= meeting.spendCapCents) {
      broadcast(
        await this.update(flagId, {
          status: "failed",
          error: "The meeting reached its AI spend cap before this flag ran.",
        }),
      );
      return;
    }

    const { user, flaggedIds } = await this.buildPrompt(queued, meeting);
    const model = queued.model ?? this.options.models.answer;
    const inputTokens = estimateTokens(SYSTEM_PROMPT + (meeting.projectContext ?? "") + user);

    // Reserve the most this call could cost, so calls running side by side can't
    // together go past the cap.
    const worstCents = costCents(
      {
        inputTokens,
        outputTokens: MAX_TOKENS[queued.kind],
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
      model,
      this.prices,
    );
    const reserved = this.reservedCents.get(meeting.id) ?? 0;
    if (meeting.spendCents + reserved + worstCents > meeting.spendCapCents) {
      broadcast(
        await this.update(flagId, {
          status: "failed",
          error: `Running this flag could take the meeting past its AI spend cap of $${(meeting.spendCapCents / 100).toFixed(2)}, so it was not run.`,
        }),
      );
      return;
    }
    this.reservedCents.set(meeting.id, reserved + worstCents);
    const release = () => {
      const left = (this.reservedCents.get(meeting.id) ?? 0) - worstCents;
      if (left > 1e-9) this.reservedCents.set(meeting.id, left);
      else this.reservedCents.delete(meeting.id);
    };

    broadcast(await this.update(flagId, { status: "running", utteranceIds: flaggedIds }));

    let text = "";
    let firstTokenMs: number | null = null;
    const startedMs = this.now();
    try {
      const result = await this.options.ai.stream(
        {
          task: queued.kind,
          model,
          system: SYSTEM_PROMPT,
          projectContext: meeting.projectContext,
          user,
        },
        (piece) => {
          if (firstTokenMs === null && receivedAtMs !== null) {
            firstTokenMs = this.now() - receivedAtMs;
          }
          text += piece;
          this.streaming.set(flagId, text);
          this.options.hub.broadcast(queued.meetingId, {
            type: "answer_token",
            flagId,
            text: piece,
          });
        },
      );

      const cost = costCents(result.usage, result.model, this.prices);
      const done = await this.update(flagId, {
        status: "done",
        result: result.text,
        model: result.model,
        tokensIn:
          result.usage.inputTokens + result.usage.cacheReadTokens + result.usage.cacheWriteTokens,
        tokensOut: result.usage.outputTokens,
        cachedTokens: result.usage.cacheReadTokens,
        latencyFirstTokenMs: firstTokenMs,
        costCents: cost,
      });
      this.streaming.delete(flagId);
      broadcast(done);

      await this.addSpend(meeting.id, cost);

      if (queued.kind === "answer" && firstTokenMs !== null) {
        this.options.latency?.add(meeting.id, "answer", flagId, [firstTokenMs]);
      }
      this.log(
        `Flag ${flagId} (${queued.kind}) done: first text after ${firstTokenMs ?? "-"} ms, ` +
          `${this.now() - startedMs} ms in all, ${result.usage.cacheReadTokens} cached tokens, ${cost.toFixed(3)}¢`,
      );
    } catch (error) {
      this.streaming.delete(flagId);
      const message = describeAiError(error);
      this.log(`Flag ${flagId} (${queued.kind}) failed: ${message}`);
      // A call that fails after it started may still be billed: count an estimate
      // (the prompt, plus the text that arrived), so the cap stays honest.
      const estimate =
        text.length > 0
          ? costCents(
              {
                inputTokens,
                outputTokens: estimateTokens(text),
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
              },
              model,
              this.prices,
            )
          : 0;
      // Keep any text that arrived before the failure.
      broadcast(
        await this.update(flagId, {
          status: "failed",
          error: message,
          result: text || null,
          latencyFirstTokenMs: firstTokenMs,
          costCents: estimate,
        }),
      );
      if (estimate > 0) await this.addSpend(meeting.id, estimate);
    } finally {
      release();
    }
  }

  /** Adds to the meeting's spend in one statement (parallel flags can't overwrite each other) and tells the panels. */
  private async addSpend(meetingId: string, cents: number) {
    const [updatedMeeting] = await this.db
      .update(meetings)
      .set({ spendCents: sql`${meetings.spendCents} + ${cents}` })
      .where(eq(meetings.id, meetingId))
      .returning();
    if (updatedMeeting) {
      this.options.hub.broadcast(meetingId, {
        type: "meeting",
        meeting: toMeetingView(updatedMeeting),
      });
    }
  }
}
