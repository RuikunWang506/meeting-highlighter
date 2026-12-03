import { defineConfig } from "drizzle-kit";

// `drizzle-kit generate` only compares the schema with earlier migrations, so it
// needs no database. Migrations are applied by src/server/db/migrate.ts.
export default defineConfig({
  dialect: "sqlite",
  schema: "./src/server/db/schema.ts",
  out: "./drizzle",
  strict: true,
});
