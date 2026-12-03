// Echo filter for Mac capture.
//
// Without headphones the microphone also hears the speakers, so the other
// people's words come in twice: once from system audio ("Others") and again,
// a little worse, from the mic ("Me"). This drops mic lines that mostly repeat
// a system-audio line from about the same time, and keeps the system-audio one.

export type EchoLine = {
  stream: "system" | "mic";
  key: string;
  text: string;
  startSec: number;
  endSec: number;
};

export type EchoOptions = {
  /** How far apart in time (seconds) two lines may be and still count as the same speech. */
  windowSec?: number;
  /** Share of the mic line's words that must appear in a system line (0 to 1). */
  minShare?: number;
  /** Forget system lines that ended this many seconds before the newest one. */
  keepSec?: number;
};

/** Lower-case words without punctuation: "Rate-limit, OK?" → ["rate", "limit", "ok"]. */
export function normalizedWords(text: string): string[] {
  // \p{L} is any letter and \p{N} any digit, in any language.
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}']+/u)
    .filter((word) => word !== "");
}

/** Share of `words` found in `other`. Each word in `other` can be matched once. */
export function sharedWordShare(words: string[], other: string[]): number {
  if (words.length === 0) return 0;
  // A count of each word in `other`, e.g. { the: 2, limit: 1 }.
  const remaining = new Map<string, number>();
  for (const word of other) remaining.set(word, (remaining.get(word) ?? 0) + 1);
  let matched = 0;
  for (const word of words) {
    const left = remaining.get(word) ?? 0;
    if (left > 0) {
      matched++;
      remaining.set(word, left - 1);
    }
  }
  return matched / words.length;
}

export class EchoFilter {
  private readonly windowSec: number;
  private readonly minShare: number;
  private readonly keepSec: number;
  /** Recent system-audio lines by key; partial lines are replaced as they grow. */
  private readonly system = new Map<string, EchoLine & { words: string[] }>();

  constructor(options: EchoOptions = {}) {
    this.windowSec = options.windowSec ?? 2;
    this.minShare = options.minShare ?? 0.6;
    this.keepSec = options.keepSec ?? 30;
  }

  /**
   * Call for every line, partial or final, from either stream, in the order they arrive.
   * Returns true when a mic line is an echo of system audio and should be dropped.
   * System-audio lines are never dropped.
   */
  isEcho(line: EchoLine): boolean {
    if (line.stream === "system") {
      this.system.set(line.key, { ...line, words: normalizedWords(line.text) });
      this.forgetOldLines(line.endSec);
      return false;
    }

    const words = normalizedWords(line.text);
    if (words.length === 0) return false;
    // Short lines ("yes", "okay then") must match completely, so a real short
    // reply isn't dropped just because someone else used the same word.
    const needed = words.length < 3 ? 1 : this.minShare;
    for (const other of this.system.values()) {
      const closeInTime =
        line.startSec <= other.endSec + this.windowSec &&
        line.endSec >= other.startSec - this.windowSec;
      if (closeInTime && sharedWordShare(words, other.words) >= needed) return true;
    }
    return false;
  }

  private forgetOldLines(newestEndSec: number) {
    for (const [key, other] of this.system) {
      if (other.endSec < newestEndSec - this.keepSec) this.system.delete(key);
    }
  }
}
