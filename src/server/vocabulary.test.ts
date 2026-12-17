import { describe, expect, it } from "vitest";
import { correctTerms, termsFromContext } from "./vocabulary.js";

const terms = termsFromContext(
  "We run webhooks for billing. Stack: SQLite, Drizzle, Kubernetes ingress. Docs in Notion. Header: Retry-After.",
);

describe("vocabulary", () => {
  it("keeps 6+ character terms from the project context, as written", () => {
    const written = terms.map((t) => t.written);
    expect(written).toEqual(
      expect.arrayContaining(["webhooks", "SQLite", "Kubernetes", "Retry-After"]),
    );
    expect(written).not.toContain("Docs");
    expect(written).not.toContain("Stack");
  });

  it("joins a term the recognizer split into words", () => {
    expect(correctTerms("Does billing retry failed wet hooks?", terms)).toBe(
      "Does billing retry failed webhooks?",
    );
    expect(correctTerms("retries failed web books today", terms)).toBe(
      "retries failed webhooks today",
    );
    expect(correctTerms("add a retry after header", terms)).toBe("add a Retry-After header");
  });

  it("leaves text alone when nothing is close enough", () => {
    for (const text of [
      "The drizzle migrations run on SQ light.", // sqlight vs sqlite: two letters off, and SQLite is short
      "I'll draft that spec and share it.",
      "The Cubanit Singress uses NGINX.",
      "We went home.",
    ]) {
      expect(correctTerms(text, terms)).toBe(text);
    }
  });

  it("never joins across punctuation", () => {
    expect(correctTerms("It was wet. Hooks came later.", terms)).toBe(
      "It was wet. Hooks came later.",
    );
  });

  it("does nothing without a project context", () => {
    expect(termsFromContext(null)).toEqual([]);
    expect(correctTerms("failed wet hooks", [])).toBe("failed wet hooks");
  });
});
