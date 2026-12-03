import { describe, expect, it } from "vitest";
import { summarizeLatencies, wordCount, wordLatenciesMs } from "./latency.js";

describe("wordLatenciesMs", () => {
  it("times each word from the first update that shows it", () => {
    const updates = [
      { text: "So for", atMs: 1_500 },
      { text: "So for the public", atMs: 2_400 },
      { text: "So for the public API.", atMs: 3_100 },
    ];
    // The five words ended at 1.0, 1.2, 1.6, 2.0 and 2.5 s.
    const wordEnds = [1_000, 1_200, 1_600, 2_000, 2_500];
    expect(wordLatenciesMs(updates, wordEnds)).toEqual([500, 300, 800, 400, 600]);
  });

  it("skips words no update ever showed", () => {
    expect(wordLatenciesMs([{ text: "hi", atMs: 900 }], [500, 700])).toEqual([400]);
  });

  it("counts words split on any whitespace", () => {
    expect(wordCount("  a  b\tc ")).toBe(3);
    expect(wordCount("")).toBe(0);
  });
});

describe("summarizeLatencies", () => {
  it("gives the median and 90th percentile", () => {
    const values = [100, 900, 200, 800, 300, 700, 400, 600, 500, 1000];
    expect(summarizeLatencies(values)).toEqual({ n: 10, medianMs: 500, p90Ms: 900 });
  });

  it("handles no values", () => {
    expect(summarizeLatencies([])).toEqual({ n: 0, medianMs: null, p90Ms: null });
  });
});
