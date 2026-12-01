import { defineConfig } from "vitest/config";

// Separate from vite.config.ts, whose root is src/panel.
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    environment: "node",
  },
});
