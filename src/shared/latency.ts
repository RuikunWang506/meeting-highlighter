// Speech-to-screen latency, measured per word.
//
// A line arrives as a series of updates: partial texts that grow while someone
// talks, then the final text. A word counts as "shown" in the first update
// that has at least that many words. Its latency is the time of that update
// minus the moment the word finished being spoken (from the final line's word
// times). Used by the server (helper and server stages) and the panel.

/** One update of a line: its text, and when it was emitted, received or shown (ms since 1970). */
export type LineUpdate = { text: string; atMs: number };

export function wordCount(text: string): number {
  return text.split(/\s+/).filter((word) => word !== "").length;
}

/**
 * Latency in ms for each word of a final line.
 * - `updates`: the line's updates in the order they happened, the final one included.
 * - `wordEndsMs`: when each word of the final text ended, in ms since 1970.
 * Words that never show up in an update are skipped.
 */
export function wordLatenciesMs(updates: LineUpdate[], wordEndsMs: number[]): number[] {
  const counts = updates.map((update) => wordCount(update.text));
  const latencies: number[] = [];
  wordEndsMs.forEach((spokenAtMs, index) => {
    const first = counts.findIndex((count) => count >= index + 1);
    const update = updates[first];
    if (update) latencies.push(Math.round(update.atMs - spokenAtMs));
  });
  return latencies;
}

export type LatencySummary = { n: number; medianMs: number | null; p90Ms: number | null };

/** The value below which `fraction` of the values fall (nearest rank). */
function percentile(sorted: number[], fraction: number): number | null {
  if (sorted.length === 0) return null;
  const rank = Math.ceil(fraction * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1] ?? null;
}

export function summarizeLatencies(values: number[]): LatencySummary {
  const sorted = [...values].sort((a, b) => a - b);
  return { n: sorted.length, medianMs: percentile(sorted, 0.5), p90Ms: percentile(sorted, 0.9) };
}
