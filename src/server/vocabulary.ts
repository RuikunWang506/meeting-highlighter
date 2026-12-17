// Fixes one common speech-recognition mistake with the meeting's own words.
//
// Apple's on-device recognizer often splits a technical term it doesn't know
// into ordinary words: "webhooks" becomes "wet hooks" or "web books". Apple's
// custom-vocabulary option only works with its older dictation recognizer,
// which was clearly less accurate overall when we compared them (docs/progress.md),
// so instead we correct afterwards, conservatively:
//
//   2 or 3 neighbouring words, joined, that spell a long term from the meeting's
//   project context (exactly, or with one letter different for terms of 7+ letters)
//   are replaced by that term as written in the project context.
//
// Nothing else is changed: no single-word fixes, no case changes, and never
// across punctuation. The AI prompt separately asks Claude to read past
// recognition mistakes, so a miss here costs little, and a wrong fix is avoided.

/** Letters and digits only, lower case: "Retry-After" → "retryafter". */
function key(word: string): string {
  return word.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

export type Term = { written: string; key: string };

/** Terms worth correcting to: words of 6+ letters/digits from the project context. */
export function termsFromContext(context: string | null | undefined): Term[] {
  if (!context) return [];
  const seen = new Map<string, Term>();
  for (const match of context.matchAll(/[\p{L}\p{N}][\p{L}\p{N}'’.-]*[\p{L}\p{N}]/gu)) {
    const written = match[0];
    const k = key(written);
    if (k.length >= 6 && !seen.has(k)) seen.set(k, { written, key: k });
  }
  return [...seen.values()];
}

/** Edit distance, stopping early once it is above `max`. */
function within(a: string, b: string, max: number): boolean {
  if (Math.abs(a.length - b.length) > max) return false;
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const value = Math.min(
        (previous[j] ?? 0) + 1,
        (current[j - 1] ?? 0) + 1,
        (previous[j - 1] ?? 0) + cost,
      );
      current.push(value);
      rowMin = Math.min(rowMin, value);
    }
    if (rowMin > max) return false;
    previous = current;
  }
  return (previous[b.length] ?? max + 1) <= max;
}

function matches(joined: string, term: Term): boolean {
  if (joined === term.key) return true;
  return term.key.length >= 7 && joined[0] === term.key[0] && within(joined, term.key, 1);
}

/** The text with split-up project terms joined back. Returns the same string when nothing applies. */
export function correctTerms(text: string, terms: Term[]): string {
  if (terms.length === 0) return text;
  const words = [...text.matchAll(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu)].map((m) => ({
    start: m.index ?? 0,
    end: (m.index ?? 0) + m[0].length,
    key: key(m[0]),
  }));
  let out = "";
  let copiedTo = 0;
  for (let i = 0; i < words.length; i++) {
    let replaced = false;
    // Longer spans first, so "S Q Lite" isn't half-fixed.
    for (const n of [3, 2]) {
      const span = words.slice(i, i + n);
      if (span.length < n) continue;
      // Only words separated by plain spaces: never across punctuation.
      const gapsAreSpaces = span.every(
        (w, j) => j === 0 || /^ +$/.test(text.slice(span[j - 1]?.end, w.start)),
      );
      if (!gapsAreSpaces) continue;
      const joined = span.map((w) => w.key).join("");
      const term = terms.find((t) => matches(joined, t));
      if (!term) continue;
      const first = span[0];
      const last = span[n - 1];
      if (!first || !last) continue;
      out += text.slice(copiedTo, first.start) + term.written;
      copiedTo = last.end;
      i += n - 1;
      replaced = true;
      break;
    }
    if (replaced) continue;
  }
  return copiedTo === 0 ? text : out + text.slice(copiedTo);
}
