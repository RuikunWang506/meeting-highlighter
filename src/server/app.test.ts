import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildApp, redactTokens } from "./app.js";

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
    const response = await app.inject({ method: "GET", url: "/m/abc?g=token" });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain("panel");
  });
});

describe("redactTokens", () => {
  it("keeps tokens out of logged URLs", () => {
    expect(redactTokens("/m/abc/ws?o=SECRET")).toBe("/m/abc/ws?o=[redacted]");
    expect(redactTokens("/m/abc?g=SECRET&x=1")).toBe("/m/abc?g=[redacted]&x=1");
    expect(redactTokens("/meetings/abc/recap?t=OLD")).toBe("/meetings/abc/recap?t=[redacted]");
    expect(redactTokens("/health")).toBe("/health");
  });
});
