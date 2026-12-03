import { z } from "zod";

// The SQLite database file, in the app's data folder. Created on first start.
export const DEFAULT_DATABASE_PATH = "data/meeting-highlighter.sqlite";
export const DEFAULT_MAC_CAPTURE_BIN = "capture/mac/.build/release/mh-capture";

// In .env, "KEY=" gives an empty string. Treat that the same as "not set".
const optionalString = z
  .string()
  .trim()
  .transform((value) => (value === "" ? undefined : value))
  .optional();

// Prices are per million tokens, in US dollars, per model name.
// Example: {"claude-sonnet-5-5":{"input":3,"cached_input":0.3,"output":15}}
const modelPriceSchema = z.object({
  input: z.number().nonnegative(),
  cached_input: z.number().nonnegative(),
  output: z.number().nonnegative(),
});

const aiPricesSchema = z
  .string()
  .trim()
  .optional()
  .transform((raw, ctx) => {
    if (raw === undefined || raw === "") return {};
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      ctx.addIssue({ code: "custom", message: "must be valid JSON" });
      return z.NEVER;
    }
  })
  .pipe(z.record(z.string(), modelPriceSchema));

const settingsFields = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  HOST: z.string().default("127.0.0.1"),
  // z.coerce turns the string "3000" from the environment into a number.
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_PATH: optionalString.transform((v) => v ?? DEFAULT_DATABASE_PATH),
  // Every live meeting's transcript lines are also written to
  // <RECORDINGS_DIR>/<meeting id>.jsonl, so it can be replayed later.
  RECORDINGS_DIR: optionalString.transform((v) => v ?? "recordings"),
  // Where the panel is opened, for the links the server prints and returns.
  // Default: Vite's dev server in development, this server in production.
  PANEL_URL: optionalString.pipe(z.url().optional()),

  // The Mac capture helper (build it with `pnpm capture:build`).
  MAC_CAPTURE_BIN: optionalString.transform((v) => v ?? DEFAULT_MAC_CAPTURE_BIN),
  // Extra arguments for the helper, separated by spaces. For testing without
  // permissions, e.g. "--system-file /path/to/others.aiff --mic-file /path/to/me.aiff".
  MAC_CAPTURE_ARGS: optionalString.transform((v) => (v ? v.split(/\s+/) : [])),

  // The ngrok agent for the Share link (install: brew install ngrok, then
  // ngrok config add-authtoken <token>).
  NGROK_BIN: optionalString.transform((v) => v ?? "ngrok"),

  // "anthropic": a real API (Anthropic, or DeepSeek through AI_BASE_URL).
  // "fake": canned answers with no API call and no cost, for trying the app and for tests.
  // "ollama": a local Ollama model (fully private, free); set AI_MODEL_* to Ollama model names.
  AI_PROVIDER: z.enum(["anthropic", "ollama", "fake"]).default("anthropic"),
  // Empty AI_BASE_URL means the Anthropic API.
  AI_BASE_URL: optionalString.pipe(z.url().optional()),
  // Required for AI_PROVIDER=anthropic (checked below).
  AI_API_KEY: optionalString,
  AI_MODEL_ANSWER: optionalString.transform((v) => v ?? "claude-sonnet-5-5"),
  AI_MODEL_DO: optionalString.transform((v) => v ?? "claude-opus-5-5"),
  AI_MODEL_SUMMARY: optionalString.transform((v) => v ?? "claude-haiku-5-5"),
  AI_PRICES: aiPricesSchema,
  // Let Answer and Do flags search the web (Anthropic only; $10 per 1,000 searches,
  // at most 3 per flag). Search queries are made from the flagged text.
  AI_WEB_SEARCH: z
    .enum(["true", "false", ""])
    .default("false")
    .transform((value) => value === "true"),

  // Sending approved Do drafts to GitHub (both needed). A fine-grained token
  // with access to this one repo: Issues, Contents and Pull requests read/write.
  GITHUB_TOKEN: optionalString,
  GITHUB_REPO: optionalString.pipe(
    z
      .string()
      .regex(/^[\w.-]+\/[\w.-]+$/, "must look like owner/name")
      .optional(),
  ),

  DEFAULT_SPEND_CAP_CENTS: z.coerce.number().int().positive().default(500),
  TRANSCRIPT_RETENTION_DAYS: z.coerce.number().int().positive().default(30),
});

// Checks that need more than one field.
const settingsSchema = settingsFields.superRefine((settings, ctx) => {
  if (settings.AI_PROVIDER === "anthropic" && !settings.AI_API_KEY) {
    ctx.addIssue({
      code: "custom",
      path: ["AI_API_KEY"],
      message: "is required (or set AI_PROVIDER=fake to try the app without an API)",
    });
  }
  // Ollama can't run Claude models: the model names must be changed too.
  if (settings.AI_PROVIDER === "ollama") {
    for (const key of ["AI_MODEL_ANSWER", "AI_MODEL_DO", "AI_MODEL_SUMMARY"] as const) {
      if (settings[key].startsWith("claude-")) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message:
            "must be an Ollama model with AI_PROVIDER=ollama (e.g. llama3.2; see `ollama list`)",
        });
      }
    }
  }
});

// z.infer derives the TypeScript type from the schema, so the two never drift.
export type Settings = z.infer<typeof settingsSchema>;

/** The panel's address: PANEL_URL, or the default for development or production. */
export function panelUrl(settings: Settings): string {
  if (settings.PANEL_URL) return settings.PANEL_URL.replace(/\/$/, "");
  return settings.NODE_ENV === "production"
    ? `http://localhost:${settings.PORT}`
    : "http://localhost:5173";
}

/**
 * Validate environment variables and return typed settings.
 * Throws an error that names bad variables but never prints their values,
 * so secrets don't end up in logs.
 */
export function loadSettings(env: NodeJS.ProcessEnv = process.env): Settings {
  const result = settingsSchema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues
      .map((issue) => `  - ${issue.path.join(".")}: ${issue.message}`)
      .join("\n");
    throw new Error(`Invalid settings (check .env):\n${problems}`);
  }
  return result.data;
}

/** Load .env into process.env if the file exists (Node's built-in loader). */
export function loadDotEnv(path = ".env"): void {
  try {
    process.loadEnvFile(path);
  } catch (error) {
    // A missing .env is fine (e.g. when variables come from the host).
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
