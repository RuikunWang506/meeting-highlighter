// Every AI call goes through here. Two clients share one small interface:
//
// - createAnthropicClient: the real API through @anthropic-ai/sdk. With
//   AI_BASE_URL empty it talks to Anthropic; with AI_BASE_URL set it talks to an
//   Anthropic-compatible API such as DeepSeek (https://api.deepseek.com/anthropic).
//   AI_PROVIDER=ollama uses a local Ollama (its Anthropic-compatible /v1/messages
//   at http://localhost:11434): fully private, nothing leaves the computer.
// - createFakeAiClient: canned answers, no network, no cost (AI_PROVIDER=fake, tests).
//
// Prompt caching: the system prompt and the meeting's project context come
// first and are marked with cache_control, so repeated flags in a meeting reuse
// them at a fraction of the price. DeepSeek ignores cache_control but caches
// repeated prompt beginnings on its own.
import Anthropic from "@anthropic-ai/sdk";
import type { Settings } from "./settings.js";

/** What the call is for. Each has its own model, effort and output length. */
export type AiTask = "answer" | "do" | "summary";

export type AiRequest = {
  task: AiTask;
  model: string;
  /** Instructions that are the same for every call. Cached. */
  system: string;
  /** The meeting's project context (repo, goals, glossary). Cached, since it stays the same all meeting. */
  projectContext: string | null;
  /** This call's own content: the transcript, the note and what to do. */
  user: string;
};

export type AiUsage = {
  /** Input tokens that were neither read from nor written to the cache. */
  inputTokens: number;
  outputTokens: number;
  /** Input tokens read from the cache (cheap). */
  cacheReadTokens: number;
  /** Input tokens written to the cache (a little more than normal input). */
  cacheWriteTokens: number;
  /** Web searches the model ran (AI_WEB_SEARCH), charged per search. */
  webSearches?: number;
};

export type AiResult = {
  text: string;
  usage: AiUsage;
  /** The model that answered. Can differ from the one asked for after a server-side fallback. */
  model: string;
};

export interface AiClient {
  /**
   * Runs one request, calling `onText` with each new piece of text as it streams in.
   * Resolves with the whole text and the token usage; rejects on any failure.
   */
  stream(
    request: AiRequest,
    onText: (text: string) => void,
    signal?: AbortSignal,
  ): Promise<AiResult>;
}

/** The model declined to answer (stop_reason "refusal"). */
export class AiRefusalError extends Error {
  constructor() {
    super("The model declined to answer this one.");
    this.name = "AiRefusalError";
  }
}

// Per task: how much the model may write (thinking included) and how hard it
// should think. Answers should be quick, drafts thorough.
export const MAX_TOKENS: Record<AiTask, number> = { answer: 4096, do: 16_000, summary: 2048 };

/** A generous token count for text (about 3 characters a token), for worst-case cost. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3);
}
const EFFORT: Record<AiTask, "low" | "high"> = { answer: "low", do: "high", summary: "low" };

/** At most this many web searches per flag (AI_WEB_SEARCH). */
const WEB_SEARCH_MAX_USES = 3;
/** A paused turn (long server-side tool use) is continued at most this many times. */
const MAX_CONTINUATIONS = 3;

// The beta Messages API is used for Anthropic because it takes `fallbacks` (below).
type StreamParams = Parameters<Anthropic["beta"]["messages"]["stream"]>[0];

/**
 * Which API we talk to, which decides the fields we may send:
 * - "anthropic": everything (caching, effort, refusal fallback),
 * - "compatible": another provider's Anthropic-compatible API (DeepSeek): standard fields,
 * - "ollama": a local Ollama: standard fields without cache_control (not supported).
 */
export type ApiFlavor = "anthropic" | "compatible" | "ollama";

/**
 * The request body for one call. Exported so tests can check it without calling an API.
 */
export function buildParams(
  request: AiRequest,
  flavor: ApiFlavor,
  { webSearch = false }: { webSearch?: boolean } = {},
): StreamParams {
  // Ollama has no prompt caching, so it gets no cache_control marks.
  const cache = flavor === "ollama" ? {} : { cache_control: { type: "ephemeral" as const } };
  // A cache_control mark caches everything up to and including that block. Two
  // marks: the system prompt alone (same in every meeting), and the system prompt
  // plus this meeting's context.
  const system: Anthropic.Beta.BetaTextBlockParam[] = [
    { type: "text", text: request.system, ...cache },
  ];
  if (request.projectContext?.trim()) {
    system.push({
      type: "text",
      text: `Project context from the meeting owner:\n\n${request.projectContext.trim()}`,
      ...cache,
    });
  }
  const params: StreamParams = {
    model: request.model,
    max_tokens: MAX_TOKENS[request.task],
    system,
    messages: [{ role: "user", content: request.user }],
  };

  // Ollama: the model's own defaults. The fields below are Anthropic-only.
  if (flavor === "ollama") return params;
  if (flavor === "compatible") {
    // DeepSeek: turn thinking off for quick answers (CLAUDE.md).
    if (request.task === "answer") params.thinking = { type: "disabled" };
    return params;
  }

  // Anthropic. The current models think adaptively and can't turn thinking off
  // for a plain request, so speed is set with effort instead.
  params.output_config = { effort: EFFORT[request.task] };
  // If the model declines for policy reasons, let the server retry on its
  // default fallback model instead of failing the flag.
  params.betas = ["server-side-fallback-2026-07-01"];
  params.fallbacks = "default";
  // AI_WEB_SEARCH: Answer and Do flags may search the web (run by Anthropic; a few
  // searches at most, each costs extra). The summary never searches.
  if (webSearch && request.task !== "summary") {
    params.tools = [
      { type: "web_search_20260209", name: "web_search", max_uses: WEB_SEARCH_MAX_USES },
    ];
  }
  return params;
}

/** Ollama's address when AI_BASE_URL isn't set. */
export const OLLAMA_DEFAULT_URL = "http://localhost:11434";

export function createAnthropicClient(
  settings: Pick<Settings, "AI_API_KEY" | "AI_BASE_URL" | "AI_PROVIDER"> & {
    AI_WEB_SEARCH?: boolean;
  },
): AiClient {
  const ollama = settings.AI_PROVIDER === "ollama";
  const client = new Anthropic({
    // A local Ollama ignores the key, but the SDK wants one.
    apiKey: settings.AI_API_KEY ?? (ollama ? "ollama" : undefined),
    // undefined means the SDK's default, the Anthropic API.
    baseURL: settings.AI_BASE_URL || (ollama ? OLLAMA_DEFAULT_URL : undefined),
  });
  const flavor: ApiFlavor = ollama ? "ollama" : settings.AI_BASE_URL ? "compatible" : "anthropic";

  return {
    async stream(request, onText, signal) {
      const webSearch = flavor === "anthropic" && Boolean(settings.AI_WEB_SEARCH);
      const params = buildParams(request, flavor, { webSearch });
      let text = "";
      let model = request.model;
      const usage: Required<AiUsage> = {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        webSearches: 0,
      };
      // Usually one round. With web search, a long server-side turn can stop with
      // "pause_turn"; sending the reply so far back makes the server continue it.
      for (let round = 0; round <= MAX_CONTINUATIONS; round++) {
        const stream = client.beta.messages.stream(params, { signal });
        // Text arrives as content_block_delta events with a text_delta. Thinking
        // and search results have their own block types and are not shown.
        for await (const event of stream) {
          if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
            onText(event.delta.text);
          }
        }
        const message = await stream.finalMessage();
        if (message.stop_reason === "refusal") throw new AiRefusalError();
        text += message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
        model = message.model;
        usage.inputTokens += message.usage.input_tokens;
        usage.outputTokens += message.usage.output_tokens;
        usage.cacheReadTokens += message.usage.cache_read_input_tokens ?? 0;
        usage.cacheWriteTokens += message.usage.cache_creation_input_tokens ?? 0;
        usage.webSearches += message.usage.server_tool_use?.web_search_requests ?? 0;
        if (message.stop_reason !== "pause_turn") break;
        // Continue: the same user message, then the paused assistant turn.
        params.messages = [
          { role: "user", content: request.user },
          { role: "assistant", content: message.content },
        ];
      }
      return { text, model, usage };
    },
  };
}

export type FakeAiOptions = {
  /** Pause between streamed words, in ms. Default 30. */
  delayMs?: number;
  /** Make every call fail with this message (to test failures). */
  failWith?: string;
  /** Called with each request (tests use it to look at prompts). */
  onRequest?: (request: AiRequest) => void;
};

/** A rough token count for the fake client: about 4 characters per token. */
const roughTokens = (text: string) => Math.ceil(text.length / 4);

/**
 * Answers without calling any API. The reply quotes the flagged lines, so you
 * can see the whole flow work. It costs nothing ("fake" is priced at 0).
 */
export function createFakeAiClient(options: FakeAiOptions = {}): AiClient {
  const delayMs = options.delayMs ?? 30;
  return {
    async stream(request, onText, signal) {
      options.onRequest?.(request);
      if (options.failWith) throw new Error(options.failWith);
      // The prompt marks the lines it is about with <flagged> (prompt.ts) or
      // <new_transcript> (summary.ts).
      const flagged =
        /<(?:flagged|new_transcript)>\n?([\s\S]*?)<\/(?:flagged|new_transcript)>/
          .exec(request.user)?.[1]
          ?.trim() ?? "";
      const label = { answer: "answer", do: "draft", summary: "summary" }[request.task];
      const text = `This is a fake ${label} (AI_PROVIDER=fake, no AI was called). It was asked about:\n\n${flagged || "(no lines)"}`;
      const words = text.split(/(?<=\s)/); // keep the spaces with the words
      for (const word of words) {
        if (signal?.aborted) throw new Error("Aborted");
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
        onText(word);
      }
      return {
        text,
        model: "fake",
        usage: {
          inputTokens: roughTokens(request.system + (request.projectContext ?? "") + request.user),
          outputTokens: roughTokens(text),
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
      };
    },
  };
}

/** The client chosen by AI_PROVIDER. */
export function createAiClient(settings: Settings): AiClient {
  // The fake client never searches; createAnthropicClient uses AI_WEB_SEARCH for Anthropic only.
  return settings.AI_PROVIDER === "fake" ? createFakeAiClient() : createAnthropicClient(settings);
}

// Prices in US dollars per million tokens, the same shape as AI_PRICES in .env.
export type ModelPrice = { input: number; cached_input: number; output: number };

/**
 * Built-in prices (from Anthropic's pricing for these models). AI_PRICES in
 * .env adds models (e.g. DeepSeek's) or overrides these.
 */
export const DEFAULT_PRICES: Record<string, ModelPrice> = {
  "claude-opus-5-5": { input: 4, cached_input: 0.2, output: 20 },
  "claude-sonnet-5-5": { input: 2, cached_input: 0.1, output: 10 },
  "claude-haiku-5-5": { input: 0.1, cached_input: 0.01, output: 0.5 },
  fake: { input: 0, cached_input: 0, output: 0 },
};

/** Writing to the cache costs 25% more than normal input (5-minute cache). */
const CACHE_WRITE_FACTOR = 1.25;
/** Web search costs $10 per 1,000 searches: 1 cent each. */
const WEB_SEARCH_CENTS = 1;

/**
 * What one call cost, in US cents. A model with no known price is charged at
 * the most expensive known price, so the spend cap errs on the safe side.
 */
export function costCents(
  usage: AiUsage,
  model: string,
  prices: Record<string, ModelPrice> = DEFAULT_PRICES,
): number {
  const price =
    prices[model] ??
    Object.values(prices).reduce(
      (most, p) => (p.input + p.output > most.input + most.output ? p : most),
      { input: 0, cached_input: 0, output: 0 },
    );
  const dollars =
    (usage.inputTokens * price.input +
      usage.cacheWriteTokens * price.input * CACHE_WRITE_FACTOR +
      usage.cacheReadTokens * price.cached_input +
      usage.outputTokens * price.output) /
    1_000_000;
  return dollars * 100 + (usage.webSearches ?? 0) * WEB_SEARCH_CENTS;
}

/** A short message for the panel that says what went wrong and what to do. */
export function describeAiError(error: unknown): string {
  if (error instanceof AiRefusalError) return error.message;
  if (error instanceof Anthropic.AuthenticationError) {
    return "The AI provider rejected the API key. Check AI_API_KEY in .env.";
  }
  if (error instanceof Anthropic.RateLimitError) {
    return "The AI provider is limiting requests right now. Try again in a moment.";
  }
  if (error instanceof Anthropic.APIConnectionError) {
    return "Could not reach the AI provider. Check the internet connection (and AI_BASE_URL).";
  }
  if (error instanceof Anthropic.APIError) {
    if (/credit balance/i.test(error.message)) {
      return "The AI account has no credit left. Add credit, or set AI_PROVIDER=fake to try the app.";
    }
    if (error.status && error.status >= 500) {
      return "The AI provider had a problem or is overloaded. Try again in a moment.";
    }
    return `The AI provider refused the request: ${error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}
