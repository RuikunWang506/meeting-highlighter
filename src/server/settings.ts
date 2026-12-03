import { z } from "zod";

// The SQLite database file, in the app's data folder. Created on first start.
export const DEFAULT_DATABASE_PATH = "data/meeting-highlighter.sqlite";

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

const settingsSchema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  HOST: z.string().default("127.0.0.1"),
  // z.coerce turns the string "3000" from the environment into a number.
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_PATH: optionalString.transform((v) => v ?? DEFAULT_DATABASE_PATH),
  // Every live meeting's transcript lines are also written to
  // <RECORDINGS_DIR>/<meeting id>.jsonl, so it can be replayed later.
  RECORDINGS_DIR: optionalString.transform((v) => v ?? "recordings"),

  // AI provider. Empty AI_BASE_URL means the Anthropic API.
  AI_BASE_URL: optionalString.pipe(z.url().optional()),
  AI_API_KEY: z.string().trim().min(1, "is required"),
  AI_MODEL_ANSWER: optionalString.transform((v) => v ?? "claude-sonnet-5-5"),
  AI_MODEL_DO: optionalString.transform((v) => v ?? "claude-opus-5-5"),
  AI_MODEL_SUMMARY: optionalString.transform((v) => v ?? "claude-haiku-5-5"),
  AI_PRICES: aiPricesSchema,

  DEFAULT_SPEND_CAP_CENTS: z.coerce.number().int().positive().default(500),
  TRANSCRIPT_RETENTION_DAYS: z.coerce.number().int().positive().default(30),
});

// z.infer derives the TypeScript type from the schema, so the two never drift.
export type Settings = z.infer<typeof settingsSchema>;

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
