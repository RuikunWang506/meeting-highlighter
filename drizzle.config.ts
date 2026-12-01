import { defineConfig } from "drizzle-kit";
import { DEFAULT_DATABASE_URL, loadDotEnv } from "./src/server/settings.js";

loadDotEnv();

// Only the database URL is needed here, so we don't validate the full settings
// (that would require AI_API_KEY just to run a migration).
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/server/db/schema.ts",
  out: "./drizzle",
  dbCredentials: { url: process.env.DATABASE_URL || DEFAULT_DATABASE_URL },
  strict: true,
});
