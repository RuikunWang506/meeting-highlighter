import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildApp } from "./app.js";

describe("GET /health", () => {
  it("returns 200 when the database is up", async () => {
    const app = await buildApp({ checkDb: async () => true });
    const response = await app.inject({ method: "GET", url: "/health" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true, db: "up" });
  });

  it("returns 503 when the database check fails", async () => {
    const app = await buildApp({
      checkDb: async () => {
        throw new Error("connection refused");
      },
    });
    const response = await app.inject({ method: "GET", url: "/health" });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ ok: false, db: "down" });
  });
});

describe("built panel", () => {
  it("serves index.html for /m/:id when a panel folder exists", async () => {
    const dir = mkdtempSync(join(tmpdir(), "panel-"));
    writeFileSync(join(dir, "index.html"), "<html>panel</html>");
    const app = await buildApp({ checkDb: async () => true, panelDir: dir });
    const response = await app.inject({ method: "GET", url: "/m/abc?t=token" });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain("panel");
  });
});
