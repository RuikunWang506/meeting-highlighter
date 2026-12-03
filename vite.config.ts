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
    // The Share link reaches this dev server through an ngrok tunnel. Vite only
    // answers host names it knows (against DNS rebinding), so allow ngrok's.
    allowedHosts: [".ngrok-free.app", ".ngrok-free.dev", ".ngrok.app", ".ngrok.dev", ".ngrok.io"],
    fs: {
      // Through the tunnel anyone with the address can ask this server for files.
      // Serve only the panel's source and its packages, never data/ (the
      // database), recordings/ or .env.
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
