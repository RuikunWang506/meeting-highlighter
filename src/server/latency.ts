// Records speech-to-panel latency, per word, in three stages:
//   helper: the helper printed the line (on-device transcription done),
//   server: the server had stored it and sent it to the panels,
//   panel:  the owner's panel had drawn it (reported back by the panel).
// "panel" is the MVP target: a median of about 2 s.
// A fourth stage, "answer", holds one value per Answer flag: ms from the flag
// reaching the server to the first answer text (MVP target: median under 3 s).
//
// Samples are kept in memory for GET /meetings/:id/latency and appended to a
// JSON-lines file (data/latency.jsonl), which `pnpm latency` summarizes.
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { summarizeLatencies } from "../shared/latency.js";
import type { LatencyResponse } from "../shared/messages.js";

export const LATENCY_STAGES = ["helper", "server", "panel", "answer"] as const;
export type LatencyStage = (typeof LATENCY_STAGES)[number];

export type LatencySample = {
  meetingId: string;
  stage: LatencyStage;
  sourceKey: string;
  latenciesMs: number[];
  atMs: number;
};

export function summarizeSamples(meetingId: string, samples: LatencySample[]): LatencyResponse {
  const stages = {} as LatencyResponse["stages"];
  for (const stage of LATENCY_STAGES) {
    const values = samples
      .filter((sample) => sample.meetingId === meetingId && sample.stage === stage)
      .flatMap((sample) => sample.latenciesMs);
    stages[stage] = summarizeLatencies(values);
  }
  return { meetingId, stages };
}

export class LatencyLog {
  private readonly samples: LatencySample[] = [];

  /** `filePath` undefined: keep samples in memory only (tests). */
  constructor(
    private readonly filePath?: string,
    private readonly logError: (message: string, error: unknown) => void = console.error,
  ) {}

  add(meetingId: string, stage: LatencyStage, sourceKey: string, latenciesMs: number[]) {
    if (latenciesMs.length === 0) return;
    const sample = { meetingId, stage, sourceKey, latenciesMs, atMs: Date.now() };
    this.samples.push(sample);
    if (this.filePath) {
      const path = this.filePath;
      mkdir(dirname(path), { recursive: true })
        .then(() => appendFile(path, `${JSON.stringify(sample)}\n`))
        .catch((error) => this.logError("Could not write the latency log", error));
    }
  }

  summary(meetingId: string): LatencyResponse {
    return summarizeSamples(meetingId, this.samples);
  }
}

/** Read a latency file written by LatencyLog. Unreadable lines are skipped. */
export async function readLatencyFile(path: string): Promise<LatencySample[]> {
  const text = await readFile(path, "utf8");
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as LatencySample];
      } catch {
        return [];
      }
    });
}
