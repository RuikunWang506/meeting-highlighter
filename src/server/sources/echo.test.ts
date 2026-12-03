import { describe, expect, it } from "vitest";
import { EchoFilter, type EchoLine, normalizedWords, sharedWordShare } from "./echo.js";

function line(overrides: Partial<EchoLine>): EchoLine {
  return { stream: "mic", key: "mic-1", text: "", startSec: 0, endSec: 1, ...overrides };
}

const system = line({
  stream: "system",
  key: "system-1",
  text: "So for the public API, what is the current rate limit per key?",
  startSec: 10,
  endSec: 14,
});

describe("normalizedWords and sharedWordShare", () => {
  it("lower-cases and drops punctuation", () => {
    expect(normalizedWords("Rate-limit, OK? It's 120.")).toEqual([
      "rate",
      "limit",
      "ok",
      "it's",
      "120",
    ]);
  });

  it("matches each word once", () => {
    expect(sharedWordShare(["the", "the", "key"], ["the", "key"])).toBeCloseTo(2 / 3);
    expect(sharedWordShare([], ["a"])).toBe(0);
  });
});

describe("EchoFilter", () => {
  it("never drops system-audio lines", () => {
    expect(new EchoFilter().isEcho(system)).toBe(false);
  });

  it("drops a mic line that repeats system audio from the same time", () => {
    const filter = new EchoFilter();
    filter.isEcho(system);
    // The mic heard the speakers, with a few words wrong.
    const echo = line({
      text: "for the public API what's the current rate limit per key",
      startSec: 10.2,
      endSec: 14.1,
    });
    expect(filter.isEcho(echo)).toBe(true);
  });

  it("keeps a mic line with different words", () => {
    const filter = new EchoFilter();
    filter.isEcho(system);
    const reply = line({
      text: "I think it's 120 requests per minute",
      startSec: 14.5,
      endSec: 17,
    });
    expect(filter.isEcho(reply)).toBe(false);
  });

  it("keeps a repeat that is far away in time", () => {
    const filter = new EchoFilter();
    filter.isEcho(system);
    const later = line({
      text: "what is the current rate limit per key",
      startSec: 40,
      endSec: 43,
    });
    expect(filter.isEcho(later)).toBe(false);
  });

  it("compares with the latest text of a growing system line", () => {
    const filter = new EchoFilter();
    filter.isEcho({ ...system, text: "So for the" });
    const echo = line({ text: "public API what is the current rate", startSec: 11, endSec: 13 });
    expect(filter.isEcho(echo)).toBe(false);
    filter.isEcho(system);
    expect(filter.isEcho(echo)).toBe(true);
  });

  it("needs a full match for short mic lines", () => {
    const filter = new EchoFilter();
    filter.isEcho(
      line({ stream: "system", key: "s", text: "Yes, exactly.", startSec: 5, endSec: 6 }),
    );
    expect(filter.isEcho(line({ text: "Yes.", startSec: 5.1, endSec: 5.6 }))).toBe(true);
    expect(filter.isEcho(line({ text: "Yes please", startSec: 5.1, endSec: 5.9 }))).toBe(false);
  });

  it("forgets old system lines", () => {
    // With a huge time window, the old line would match if it were still kept.
    const wide = new EchoFilter({ windowSec: 1000, keepSec: 30 });
    wide.isEcho(system);
    wide.isEcho(
      line({ stream: "system", key: "s2", text: "Next topic", startSec: 60, endSec: 61 }),
    );
    expect(
      wide.isEcho(
        line({ text: "what is the current rate limit per key", startSec: 62, endSec: 64 }),
      ),
    ).toBe(false);
  });
});
