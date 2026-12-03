// Applies the SQL migrations in drizzle/ to the SQLite database.
// Run with: pnpm db:migrate
// The server and `pnpm replay` also do this on start, so this is only needed
// to migrate without starting anything.
import { DEFAULT_DATABASE_PATH, loadDotEnv } from "../settings.js";
import { openDb } from "./client.js";

loadDotEnv();
const path = process.env.DATABASE_PATH || DEFAULT_DATABASE_PATH;

try {
  const { client } = await openDb(path);
  client.close();
  console.log(`Migrations applied to ${path}.`);
} catch (error) {
  console.error("Migration failed:", error);
  process.exitCode = 1;
}
