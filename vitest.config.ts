import { configDefaults, defineConfig } from "vitest/config";

// Separate from vite.config.ts, whose root is src/panel.
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    // The parked Recall source isn't tested until it's revived in M5.
    exclude: [...configDefaults.exclude, "src/server/sources/recall/**"],
    environment: "node",
  },
});
