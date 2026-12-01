// Applies the SQL migrations in drizzle/ to the database.
// Run with: pnpm db:migrate
// (We use drizzle-orm's migrator instead of `drizzle-kit migrate`, which exits
// with code 1 and no message on this setup even when migrations succeed.)
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { DEFAULT_DATABASE_URL, loadDotEnv } from "../settings.js";
import { createDb } from "./client.js";

loadDotEnv();
const { db, pool } = createDb(process.env.DATABASE_URL || DEFAULT_DATABASE_URL);

try {
  await migrate(db, { migrationsFolder: "drizzle" });
  console.log("Migrations applied.");
} catch (error) {
  console.error("Migration failed:", error);
  process.exitCode = 1;
} finally {
  await pool.end();
}
