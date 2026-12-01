import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const server = `http://127.0.0.1:${process.env.PORT || 3000}`;

export default defineConfig({
  root: "src/panel",
  plugins: [react(), tailwindcss()],
  build: {
    outDir: "../../dist/panel",
    emptyOutDir: true,
  },
  server: {
    port: 5173,
    // Send API calls to Fastify. The panel page itself (/m/:id) stays on Vite.
    proxy: {
      "/health": server,
      "/meetings": server,
      "/webhooks": server,
      // The panel's WebSocket (M2): /m/:id/ws
      "^/m/[^/]+/ws": { target: server, ws: true },
    },
  },
});
