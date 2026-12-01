import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema.js";

export function createDb(databaseUrl: string) {
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    // Fail fast instead of hanging when Postgres is down.
    connectionTimeoutMillis: 3000,
  });
  // If Postgres restarts, idle connections emit "error". Without a listener,
  // Node treats that as an uncaught error and the whole server crashes.
  // The pool drops the broken connection and opens a new one on the next query.
  pool.on("error", (error) => {
    console.error("Postgres connection lost:", error.message);
  });
  const db = drizzle(pool, { schema });
  return { db, pool };
}

// ReturnType<...> names the type of whatever createDb returns.
export type Db = ReturnType<typeof createDb>["db"];
