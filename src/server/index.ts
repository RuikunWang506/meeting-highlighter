// The server for `pnpm dev` and `pnpm start`. Settings come from .env.
import { loadDotEnv, loadSettings } from "./settings.js";
import { startServer } from "./start.js";

loadDotEnv();
const settings = loadSettings();
const server = await startServer(settings, {
  panelDir: settings.NODE_ENV === "production" ? "dist/panel" : undefined,
});

// Stop capture, close the server and the database cleanly on Ctrl+C or a stop signal.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    await server.close();
    process.exit(0);
  });
}
