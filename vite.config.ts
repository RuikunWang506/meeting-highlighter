import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const repo = (path: string) => fileURLToPath(new URL(path, import.meta.url));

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
    // Share is off in development (src/server/start.ts), so no tunnel reaches this
    // server and Vite keeps answering only localhost names (its default).
    fs: {
      // Still, serve only the panel's source and its packages, never data/ (the
      // database), recordings/ or .env, in case something else exposes this port.
      allow: [repo("./src"), repo("./node_modules")],
      deny: [
        ".env",
        ".env.*",
        "*.{crt,pem,key,p12,pfx,cer,der}",
        ".npmrc",
        "**/.git/**",
        "**/*.sqlite*",
        "**/data/**",
        "**/recordings/**",
      ],
    },
    // Send API calls to Fastify. The panel page itself (/m/:id) stays on Vite.
    proxy: {
      "/health": server,
      "/meetings": server,
      // The panel's WebSocket (M2): /m/:id/ws
      "^/m/[^/]+/ws": { target: server, ws: true },
    },
  },
});
