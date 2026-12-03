import { describe, expect, it } from "vitest";
import { DEFAULT_DATABASE_PATH, loadSettings } from "./settings.js";

describe("loadSettings", () => {
  it("applies defaults when only the API key is set", () => {
    const settings = loadSettings({ AI_API_KEY: "test-key" });
    expect(settings.PORT).toBe(3000);
    expect(settings.DATABASE_PATH).toBe(DEFAULT_DATABASE_PATH);
    expect(settings.RECORDINGS_DIR).toBe("recordings");
    expect(settings.AI_MODEL_ANSWER).toBe("claude-sonnet-5-5");
    expect(settings.AI_MODEL_DO).toBe("claude-opus-5-5");
    expect(settings.AI_MODEL_SUMMARY).toBe("claude-haiku-5-5");
    expect(settings.AI_PRICES).toEqual({});
    expect(settings.DEFAULT_SPEND_CAP_CENTS).toBe(500);
    expect(settings.AI_WEB_SEARCH).toBe(false);
    expect(loadSettings({ AI_API_KEY: "k", AI_WEB_SEARCH: "true" }).AI_WEB_SEARCH).toBe(true);
  });

  it("checks the GitHub repo name", () => {
    const base = { AI_PROVIDER: "fake", GITHUB_TOKEN: "t" };
    expect(loadSettings({ ...base, GITHUB_REPO: "me/notes" }).GITHUB_REPO).toBe("me/notes");
    expect(loadSettings({ ...base, GITHUB_REPO: "" }).GITHUB_REPO).toBeUndefined();
    expect(() => loadSettings({ ...base, GITHUB_REPO: "https://github.com/me/notes" })).toThrow(
      /GITHUB_REPO: must look like owner\/name/,
    );
  });

  it("treats empty values from .env as not set", () => {
    const settings = loadSettings({
      AI_API_KEY: "test-key",
      AI_BASE_URL: "",
      DATABASE_PATH: "",
    });
    expect(settings.AI_BASE_URL).toBeUndefined();
    expect(settings.DATABASE_PATH).toBe(DEFAULT_DATABASE_PATH);
  });

  it("parses numbers and AI_PRICES JSON", () => {
    const settings = loadSettings({
      AI_API_KEY: "test-key",
      PORT: "4000",
      AI_BASE_URL: "https://api.deepseek.com/anthropic",
      AI_PRICES: '{"m":{"input":1,"cached_input":0.1,"output":2}}',
    });
    expect(settings.PORT).toBe(4000);
    expect(settings.AI_BASE_URL).toBe("https://api.deepseek.com/anthropic");
    expect(settings.AI_PRICES.m?.output).toBe(2);
  });

  it("rejects a missing API key and bad values, naming the variables", () => {
    expect(() => loadSettings({})).toThrow(/AI_API_KEY/);
    expect(() => loadSettings({ AI_API_KEY: "k", AI_BASE_URL: "not a url" })).toThrow(
      /AI_BASE_URL/,
    );
    expect(() => loadSettings({ AI_API_KEY: "k", AI_PRICES: "{oops" })).toThrow(/AI_PRICES/);
  });

  it("needs no API key with the fake AI provider", () => {
    const settings = loadSettings({ AI_PROVIDER: "fake" });
    expect(settings.AI_PROVIDER).toBe("fake");
    expect(settings.AI_API_KEY).toBeUndefined();
    expect(() => loadSettings({ AI_PROVIDER: "openai" })).toThrow(/AI_PROVIDER/);
  });

  it("needs Ollama model names with the Ollama provider", () => {
    expect(() => loadSettings({ AI_PROVIDER: "ollama" })).toThrow(/AI_MODEL_ANSWER/);
    const settings = loadSettings({
      AI_PROVIDER: "ollama",
      AI_MODEL_ANSWER: "llama3.2",
      AI_MODEL_DO: "qwen2.5-coder:7b",
      AI_MODEL_SUMMARY: "llama3.2",
    });
    expect(settings.AI_API_KEY).toBeUndefined();
  });

  it("never includes secret values in the error message", () => {
    const secret = "sk-super-secret-value";
    try {
      loadSettings({ AI_API_KEY: secret, PORT: "not-a-number" });
      expect.unreachable();
    } catch (error) {
      expect(String(error)).toMatch(/PORT/);
      expect(String(error)).not.toContain(secret);
    }
  });
});
