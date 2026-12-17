import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import * as schema from "./schema.js";

// The drizzle/ folder at the repo root, found relative to this file so it
// works from any working directory.
const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../../drizzle", import.meta.url));

/**
 * Open the SQLite database (creating the file and folder if needed) and apply
 * any pending migrations. Pass ":memory:" for a throwaway database in tests.
 * The packaged desktop app passes its own migrationsFolder (inside the app bundle).
 */
export async function openDb(path: string, options: { migrationsFolder?: string } = {}) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const client = createClient({ url: path === ":memory:" ? ":memory:" : `file:${path}` });

  // WAL lets the server read while another process (e.g. `pnpm replay`) writes.
  // busy_timeout makes a writer wait up to 5 s for the other one instead of failing.
  // foreign_keys makes ON DELETE CASCADE work (SQLite has it off by default).
  if (path !== ":memory:") await client.execute("PRAGMA journal_mode = WAL");
  await client.execute("PRAGMA busy_timeout = 5000");
  await client.execute("PRAGMA foreign_keys = ON");
  // Deleted transcripts are overwritten in the file, not just marked free.
  await client.execute("PRAGMA secure_delete = ON");

  const db = drizzle(client, { schema });
  await migrate(db, { migrationsFolder: options.migrationsFolder ?? MIGRATIONS_FOLDER });
  return { db, client };
}

// Awaited<ReturnType<...>> names the type that openDb's promise resolves to.
export type Db = Awaited<ReturnType<typeof openDb>>["db"];
