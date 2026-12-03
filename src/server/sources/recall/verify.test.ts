import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { generateWebhookSecret, signRecallPayload, verifyRecallSignature } from "./verify.js";

const secret = generateWebhookSecret();
const body = '{"event":"transcript.data","data":{}}';
const now = Date.UTC(2026, 11, 3, 10, 0, 0);

describe("verifyRecallSignature", () => {
  it("accepts a body signed with the same secret", () => {
    const headers = signRecallPayload(secret, body, { nowMs: now });
    expect(verifyRecallSignature(secret, headers, body, { nowMs: now })).toBe(true);
    // Raw bytes as a Buffer work too.
    expect(verifyRecallSignature(secret, headers, Buffer.from(body), { nowMs: now })).toBe(true);
  });

  it("matches the algorithm in docs/recall-notes.md, computed by hand", () => {
    const key = Buffer.from(secret.slice("whsec_".length), "base64");
    const ts = String(now / 1000);
    const sig = createHmac("sha256", key).update(`msg_1.${ts}.${body}`).digest("base64");
    const headers = {
      "webhook-id": "msg_1",
      "webhook-timestamp": ts,
      "webhook-signature": `v1,${sig}`,
    };
    expect(verifyRecallSignature(secret, headers, body, { nowMs: now })).toBe(true);
  });

  it("rejects a changed body, a wrong secret and missing headers", () => {
    const headers = signRecallPayload(secret, body, { nowMs: now });
    expect(verifyRecallSignature(secret, headers, `${body} `, { nowMs: now })).toBe(false);
    expect(verifyRecallSignature(generateWebhookSecret(), headers, body, { nowMs: now })).toBe(
      false,
    );
    const { "webhook-signature": _dropped, ...withoutSignature } = headers;
    expect(verifyRecallSignature(secret, withoutSignature, body, { nowMs: now })).toBe(false);
    expect(verifyRecallSignature("not-a-secret", headers, body, { nowMs: now })).toBe(false);
  });

  it("rejects timestamps more than 5 minutes away", () => {
    const headers = signRecallPayload(secret, body, { nowMs: now });
    const sixMinutes = 6 * 60 * 1000;
    expect(verifyRecallSignature(secret, headers, body, { nowMs: now + sixMinutes })).toBe(false);
    expect(verifyRecallSignature(secret, headers, body, { nowMs: now - sixMinutes })).toBe(false);
    expect(verifyRecallSignature(secret, headers, body, { nowMs: now + 60_000 })).toBe(true);
  });

  it("accepts any matching entry when several signatures are sent (secret rotation)", () => {
    const headers = signRecallPayload(secret, body, { nowMs: now });
    headers["webhook-signature"] = `v1,AAAA ${headers["webhook-signature"]}`;
    expect(verifyRecallSignature(secret, headers, body, { nowMs: now })).toBe(true);
  });

  it("accepts the older svix-* header names", () => {
    const signed = signRecallPayload(secret, body, { nowMs: now });
    const headers = {
      "svix-id": signed["webhook-id"],
      "svix-timestamp": signed["webhook-timestamp"],
      "svix-signature": signed["webhook-signature"],
    };
    expect(verifyRecallSignature(secret, headers, body, { nowMs: now })).toBe(true);
  });
});
