// POST /webhooks/recall: receives Recall real-time events (transcript lines)
// and bot status events. See docs/recall-notes.md §4, §5 and §7.
//
// Recall sends real-time events one at a time, in order, and retries any
// non-2xx response (60 times, 1 s apart) before giving up on the endpoint for
// that bot. So:
// - Reply fast. Never call Claude from here.
// - Reply 2xx to anything a retry can't fix (unknown event, bad payload,
//   unknown bot). Reply 5xx only when a retry can help (database down).
import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import {
  botIdOf,
  eventName,
  meetingStatusForBotEvent,
  toUtterance,
  transcriptEventSchema,
} from "./events.js";
import { appendFixtureLine, fixturePathForBot, REPLAY_BOT_PREFIX } from "./fixtures.js";
import type { WebhookStore } from "./store.js";
import { verifyRecallSignature } from "./verify.js";

/** What happened to one webhook. Recall ignores the reply body; replay and tests read it. */
export type WebhookResult = {
  result: "stored" | "duplicate" | "status_updated" | "ignored" | "error";
  reason?: string;
};

export type RecallWebhookOptions = {
  /** RECALL_WEBHOOK_SECRET. Without it every request is refused (never accept unsigned events). */
  secret: string | undefined;
  store: WebhookStore;
  /** Folder to save raw payloads into, or undefined to not save them. */
  fixturesDir: string | undefined;
};

export const recallWebhookRoutes: FastifyPluginAsync<RecallWebhookOptions> = async (
  app: FastifyInstance,
  options,
) => {
  // The signature covers the exact bytes Recall sent, so we need the raw body
  // instead of Fastify's parsed JSON. This only applies inside this plugin.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("*", { parseAs: "buffer" }, (_request, body, done) => {
    done(null, body);
  });

  app.post("/webhooks/recall", async (request, reply): Promise<WebhookResult> => {
    if (!options.secret) {
      request.log.error("RECALL_WEBHOOK_SECRET is not set; refusing Recall webhook");
      reply.code(503);
      return { result: "error", reason: "webhook secret not configured" };
    }

    // With parseAs "buffer", the body is a Buffer (or undefined when empty).
    const rawBody = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
    if (!verifyRecallSignature(options.secret, request.headers, rawBody)) {
      request.log.warn("Recall webhook with a missing or invalid signature");
      reply.code(401);
      return { result: "error", reason: "invalid signature" };
    }

    let body: unknown;
    try {
      body = JSON.parse(rawBody.toString("utf8"));
    } catch {
      body = rawBody.toString("utf8");
    }
    const event = eventName(body);
    const botId = botIdOf(body);

    // Save every verified payload, before we interpret it, so a payload we
    // don't understand yet can still be studied and replayed later.
    if (options.fixturesDir && !botId?.startsWith(REPLAY_BOT_PREFIX)) {
      const webhookId = request.headers["webhook-id"] ?? request.headers["svix-id"];
      await appendFixtureLine(fixturePathForBot(options.fixturesDir, botId), {
        received_at: new Date().toISOString(),
        webhook_id: typeof webhookId === "string" ? webhookId : undefined,
        body,
      }).catch((error: unknown) => {
        // Losing a fixture line must not lose the transcript line.
        request.log.error({ err: error }, "could not save webhook payload to fixtures");
      });
    }

    if (event === undefined) {
      request.log.warn("Recall webhook body is not an event");
      return { result: "ignored", reason: "not an event" };
    }

    if (event === "transcript.data" || event === "transcript.partial_data") {
      const parsed = transcriptEventSchema.safeParse(body);
      if (!parsed.success) {
        request.log.warn({ event, issues: parsed.error.issues }, "unexpected transcript payload");
        return { result: "ignored", reason: "unexpected payload shape" };
      }
      if (event === "transcript.partial_data") {
        // Partial lines are never stored. M2 sends them to open panels.
        return { result: "ignored", reason: "partial line" };
      }

      const utterance = toUtterance(parsed.data);
      if (!utterance) return { result: "ignored", reason: "no words or bot audio" };

      const meetingId = await options.store.findMeetingIdByBotId(parsed.data.data.bot.id);
      if (!meetingId) {
        request.log.warn({ botId }, "transcript for an unknown bot");
        return { result: "ignored", reason: "unknown bot" };
      }

      // A database error throws here, Fastify replies 500, and Recall retries.
      const inserted = await options.store.insertUtterance(meetingId, utterance);
      // M2: broadcast newly inserted lines to the meeting's panels here.
      return { result: inserted ? "stored" : "duplicate" };
    }

    if (event.startsWith("bot.")) {
      const status = meetingStatusForBotEvent(event);
      if (!status || !botId) return { result: "ignored", reason: "bot event without a status" };
      const meetingId = await options.store.findMeetingIdByBotId(botId);
      if (!meetingId) {
        request.log.warn({ botId, event }, "status event for an unknown bot");
        return { result: "ignored", reason: "unknown bot" };
      }
      await options.store.updateMeetingStatus(meetingId, status);
      // M4: write the recap when the meeting ends without POST /meetings/:id/end.
      return { result: "status_updated" };
    }

    // participant_events.*, transcript.done, transcript.failed, ...
    return { result: "ignored", reason: "event not handled" };
  });
};
