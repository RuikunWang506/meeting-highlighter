import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { Tunnel, TunnelError } from "./tunnel.js";

const FAKE_NGROK = fileURLToPath(new URL("./sources/testdata/fake-ngrok.mjs", import.meta.url));

function fakeTunnel(scenario: string) {
  const logs: string[] = [];
  const tunnel = new Tunnel({
    command: process.execPath, // node, running the fake ngrok script
    args: [FAKE_NGROK, "--scenario", scenario],
    port: 5173,
    log: (message) => logs.push(message),
    timeoutMs: 5000,
  });
  return { tunnel, logs };
}

describe("Tunnel", () => {
  it("opens once, reads the public URL from ngrok's log, and closes", async () => {
    const { tunnel, logs } = fakeTunnel("ok");
    const [first, second] = await Promise.all([tunnel.open(), tunnel.open()]);
    expect(first).toBe("https://fake-share.ngrok-free.app");
    expect(second).toBe(first);
    expect(tunnel.url).toBe(first);
    expect(logs[0]).toContain("localhost:5173");
    await tunnel.close();
    expect(tunnel.url).toBeNull();
  });

  it("explains a missing authtoken", async () => {
    const { tunnel } = fakeTunnel("authtoken");
    const error = await tunnel.open().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TunnelError);
    expect(String(error)).toContain("ngrok config add-authtoken");
  });

  it("says how to install ngrok when it is missing", async () => {
    const tunnel = new Tunnel({ command: "/no/such/ngrok", port: 5173, log: () => {} });
    await expect(tunnel.open()).rejects.toThrow(/brew install ngrok/);
  });
});
