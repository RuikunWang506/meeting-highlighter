import { buildApp } from "./app.js";
import { openDb } from "./db/client.js";
import { loadDotEnv, loadSettings } from "./settings.js";

loadDotEnv();
const settings = loadSettings();
// Creates the SQLite file on first start and applies pending migrations.
const { client } = await openDb(settings.DATABASE_PATH);

const app = await buildApp({
  checkDb: async () => {
    await client.execute("select 1");
    return true;
  },
  panelDir: settings.NODE_ENV === "production" ? "dist/panel" : undefined,
  logger: { level: settings.NODE_ENV === "production" ? "info" : "debug" },
});

// Close the server and the database cleanly on Ctrl+C or a stop signal.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    await app.close();
    client.close();
    process.exit(0);
  });
}

await app.listen({ host: settings.HOST, port: settings.PORT });
