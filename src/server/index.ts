import { sql } from "drizzle-orm";
import { buildApp } from "./app.js";
import { createDb } from "./db/client.js";
import { loadDotEnv, loadSettings } from "./settings.js";

loadDotEnv();
const settings = loadSettings();
const { db, pool } = createDb(settings.DATABASE_URL);

const app = await buildApp({
  checkDb: async () => {
    await db.execute(sql`select 1`);
    return true;
  },
  panelDir: settings.NODE_ENV === "production" ? "dist/panel" : undefined,
  logger: { level: settings.NODE_ENV === "production" ? "info" : "debug" },
});

// Close the server and the database pool cleanly on Ctrl+C or a stop signal.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    await app.close();
    await pool.end();
    process.exit(0);
  });
}

await app.listen({ host: settings.HOST, port: settings.PORT });
