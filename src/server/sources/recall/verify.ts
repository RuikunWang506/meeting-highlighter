// Recall.ai webhook signatures (see docs/recall-notes.md §5).
// Recall signs `${webhook-id}.${webhook-timestamp}.${rawBody}` with HMAC-SHA256,
// keyed by the base64 part of the workspace secret "whsec_<base64>".
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

// Fastify gives headers with lower-case keys. A header can repeat, so a value
// may be an array.
type Headers = Record<string, string | string[] | undefined>;

/** Our own replay guard. Recall's docs don't give a tolerance. */
export const DEFAULT_TOLERANCE_SEC = 5 * 60;

function header(headers: Headers, name: string): string | undefined {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function computeSignature(secret: string, id: string, timestamp: string, rawBody: string | Buffer) {
  const key = Buffer.from(secret.slice("whsec_".length), "base64");
  return createHmac("sha256", key).update(`${id}.${timestamp}.`).update(rawBody).digest();
}

/**
 * True if the request carries a valid Recall signature.
 * `rawBody` must be the exact bytes received, before JSON parsing.
 * Accepts both "webhook-*" headers and the older "svix-*" ones.
 */
export function verifyRecallSignature(
  secret: string,
  headers: Headers,
  rawBody: string | Buffer,
  options: { toleranceSec?: number; nowMs?: number } = {},
): boolean {
  const id = header(headers, "webhook-id") ?? header(headers, "svix-id");
  const timestamp = header(headers, "webhook-timestamp") ?? header(headers, "svix-timestamp");
  const signatures = header(headers, "webhook-signature") ?? header(headers, "svix-signature");
  if (!secret.startsWith("whsec_") || !id || !timestamp || !signatures) return false;

  // The timestamp is unix seconds (assumed; see recall-notes open questions).
  const nowSec = (options.nowMs ?? Date.now()) / 1000;
  const age = Math.abs(nowSec - Number(timestamp));
  if (!Number.isFinite(age) || age > (options.toleranceSec ?? DEFAULT_TOLERANCE_SEC)) {
    return false;
  }

  const expected = computeSignature(secret, id, timestamp, rawBody);

  // The header holds space-separated "v1,<base64>" entries. There can be
  // several while a secret is being rotated; any one match is enough.
  return signatures.split(" ").some((entry) => {
    const [version, signature] = entry.split(",");
    if (version !== "v1" || !signature) return false;
    const given = Buffer.from(signature, "base64");
    // timingSafeEqual throws when lengths differ, so check that first.
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

/**
 * Build the headers Recall would send for this body. Used by `pnpm replay`
 * and tests, so replayed events go through the same verification as real ones.
 */
export function signRecallPayload(
  secret: string,
  rawBody: string,
  options: { id?: string; nowMs?: number } = {},
): Record<string, string> {
  const id = options.id ?? `msg_${randomBytes(12).toString("hex")}`;
  const timestamp = String(Math.floor((options.nowMs ?? Date.now()) / 1000));
  const signature = computeSignature(secret, id, timestamp, rawBody).toString("base64");
  return {
    "webhook-id": id,
    "webhook-timestamp": timestamp,
    "webhook-signature": `v1,${signature}`,
  };
}

/** A new random secret in Recall's format, for tests and local replays. */
export function generateWebhookSecret(): string {
  return `whsec_${randomBytes(24).toString("base64")}`;
}
