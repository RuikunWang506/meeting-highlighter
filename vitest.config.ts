import { configDefaults, defineConfig } from "vitest/config";

// Separate from vite.config.ts, whose root is src/panel.
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    // Parked Recall code (old Postgres design) isn't tested; events.ts and
    // lines.ts, which map Recall events to TranscriptLines, are.
    exclude: [
      ...configDefaults.exclude,
      "src/server/sources/recall/replay.test.ts",
      "src/server/sources/recall/verify.test.ts",
      "src/server/sources/recall/webhook.test.ts",
    ],
    environment: "node",
  },
});
