import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import {
  AiRefusalError,
  type AiRequest,
  buildParams,
  costCents,
  createFakeAiClient,
  DEFAULT_PRICES,
  describeAiError,
} from "./ai.js";

const request: AiRequest = {
  task: "answer",
  model: "claude-sonnet-5-5",
  system: "You help in meetings.",
  projectContext: "Repo: api-gateway",
  user: "<flagged>\n[0:01] Others: What is the rate limit?\n</flagged>\n\nTask: answer.",
};

describe("buildParams", () => {
  it("caches the system prompt and project context, and sets effort and fallbacks for Anthropic", () => {
    const params = buildParams(request, "anthropic");
    expect(params.system).toEqual([
      { type: "text", text: "You help in meetings.", cache_control: { type: "ephemeral" } },
      {
        type: "text",
        text: "Project context from the meeting owner:\n\nRepo: api-gateway",
        cache_control: { type: "ephemeral" },
      },
    ]);
    expect(params.messages).toEqual([{ role: "user", content: request.user }]);
    expect(params.output_config).toEqual({ effort: "low" });
    expect(params.fallbacks).toBe("default");
    expect(params.betas).toEqual(["server-side-fallback-2026-07-01"]);
    expect(params.thinking).toBeUndefined();
  });

  it("uses more effort and room for Do drafts", () => {
    const params = buildParams({ ...request, task: "do", model: "claude-opus-5-5" }, "anthropic");
    expect(params.output_config).toEqual({ effort: "high" });
    expect(params.max_tokens).toBeGreaterThan(buildParams(request, "anthropic").max_tokens);
  });

  it("leaves out the project context block when there is none", () => {
    const params = buildParams({ ...request, projectContext: "  " }, "anthropic");
    expect(params.system).toHaveLength(1);
  });

  it("sends only standard fields to a compatible API, with thinking off for answers", () => {
    const answer = buildParams(request, "compatible");
    expect(answer.thinking).toEqual({ type: "disabled" });
    expect(answer.output_config).toBeUndefined();
    expect(answer.fallbacks).toBeUndefined();
    expect(answer.betas).toBeUndefined();
    expect(buildParams({ ...request, task: "do" }, "compatible").thinking).toBeUndefined();
  });
});

describe("buildParams with web search", () => {
  it("adds the web search tool for Answer and Do on Anthropic only", () => {
    const tool = { type: "web_search_20260209", name: "web_search", max_uses: 3 };
    expect(buildParams(request, "anthropic", { webSearch: true }).tools).toEqual([tool]);
    expect(buildParams({ ...request, task: "do" }, "anthropic", { webSearch: true }).tools).toEqual(
      [tool],
    );
    expect(
      buildParams({ ...request, task: "summary" }, "anthropic", { webSearch: true }).tools,
    ).toBeUndefined();
    expect(buildParams(request, "compatible", { webSearch: true }).tools).toBeUndefined();
    expect(buildParams(request, "anthropic").tools).toBeUndefined();
  });

  it("charges 1 cent per search", () => {
    const base = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    expect(costCents({ ...base, webSearches: 2 }, "claude-sonnet-5-5")).toBe(2);
  });
});

describe("buildParams for Ollama", () => {
  it("sends standard fields only, without cache marks", () => {
    const params = buildParams(request, "ollama");
    expect(params.system).toEqual([
      { type: "text", text: "You help in meetings." },
      { type: "text", text: "Project context from the meeting owner:\n\nRepo: api-gateway" },
    ]);
    expect(params.thinking).toBeUndefined();
    expect(params.output_config).toBeUndefined();
    expect(params.fallbacks).toBeUndefined();
  });
});

describe("costCents", () => {
  const usage = {
    inputTokens: 1000,
    outputTokens: 500,
    cacheReadTokens: 10_000,
    cacheWriteTokens: 2000,
  };

  it("prices input, cache reads, cache writes and output", () => {
    // Sonnet 5.5: $2 in, $0.10 cached, $10 out per million tokens; cache writes are 1.25 × input.
    const dollars = (1000 * 2 + 2000 * 2 * 1.25 + 10_000 * 0.1 + 500 * 10) / 1_000_000;
    expect(costCents(usage, "claude-sonnet-5-5")).toBeCloseTo(dollars * 100, 10);
  });

  it("charges an unknown model at the most expensive known price", () => {
    expect(costCents(usage, "mystery-model")).toBeCloseTo(costCents(usage, "claude-opus-5-5"), 10);
  });

  it("uses prices from AI_PRICES, and the fake model is free", () => {
    const prices = {
      ...DEFAULT_PRICES,
      "deepseek-chat": { input: 0.5, cached_input: 0.05, output: 1 },
    };
    expect(
      costCents({ ...usage, cacheReadTokens: 0, cacheWriteTokens: 0 }, "deepseek-chat", prices),
    ).toBeCloseTo(((1000 * 0.5 + 500 * 1) / 1_000_000) * 100, 10);
    expect(costCents(usage, "fake")).toBe(0);
  });
});

describe("createFakeAiClient", () => {
  it("streams a reply that quotes the flagged lines", async () => {
    const pieces: string[] = [];
    const result = await createFakeAiClient({ delayMs: 0 }).stream(request, (text) =>
      pieces.push(text),
    );
    expect(pieces.length).toBeGreaterThan(5);
    expect(pieces.join("")).toBe(result.text);
    expect(result.text).toContain("What is the rate limit?");
    expect(result.model).toBe("fake");
    expect(result.usage.inputTokens).toBeGreaterThan(0);
  });

  it("can fail on purpose", async () => {
    await expect(
      createFakeAiClient({ failWith: "boom" }).stream(request, () => {}),
    ).rejects.toThrow("boom");
  });
});

describe("describeAiError", () => {
  it("explains common failures", () => {
    expect(describeAiError(new AiRefusalError())).toMatch(/declined/);
    const noCredit = new Anthropic.BadRequestError(
      400,
      {
        type: "error",
        error: { type: "invalid_request_error", message: "Your credit balance is too low" },
      },
      "Your credit balance is too low",
      new Headers(),
    );
    expect(describeAiError(noCredit)).toMatch(/no credit/);
    expect(describeAiError(new Error("something else"))).toBe("something else");
  });
});
