// Meeting endpoints and the panel's WebSocket.
//
// Access:
// - Anyone with the meeting's panel token can watch and flag.
// - Only the owner (a request from this computer, not through a tunnel) can
//   create meetings, start or stop capture, send lines and end the meeting.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  type ClientMessage,
  type CreateMeetingResponse,
  clientMessageSchema,
  createMeetingBodySchema,
} from "../shared/messages.js";
import { CaptureBusyError, type CaptureController } from "./capture.js";
import type { Db } from "./db/client.js";
import { type Meeting, meetings, utterances } from "./db/schema.js";
import type { FlagService } from "./flags.js";
import type { Ingest } from "./ingest.js";
import type { LatencyLog } from "./latency.js";
import { type MeetingHub, toMeetingView, toUtteranceView } from "./live.js";

export type MeetingRoutesOptions = {
  db: Db;
  ingest: Ingest;
  hub: MeetingHub;
  capture: CaptureController;
  latency: LatencyLog;
  flags: FlagService;
  /** Where the panel is served, e.g. http://localhost:5173 in development. */
  panelUrl: string;
  defaultSpendCapCents: number;
};

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/**
 * True for a request from a browser or script on this computer.
 * A tunnel (ngrok, M4) also connects from 127.0.0.1, but adds an
 * X-Forwarded-For header, so requests with that header are never the owner.
 * M4 must keep this true for the tunnel it uses.
 */
export function isLocalRequest(request: FastifyRequest): boolean {
  return LOOPBACK.has(request.ip ?? "") && request.headers["x-forwarded-for"] === undefined;
}

/**
 * Who is flagging, for the rate limit: their address (the real one behind a
 * tunnel, from X-Forwarded-For) plus the display name they chose.
 */
function participantKey(request: FastifyRequest, displayName: string): string {
  const forwarded = request.headers["x-forwarded-for"];
  const address =
    (typeof forwarded === "string" ? forwarded.split(",")[0]?.trim() : undefined) || request.ip;
  return `${address}|${displayName.toLowerCase()}`;
}

/** Compares tokens in constant time, so response timing reveals nothing about the secret. */
export function tokenMatches(given: string | undefined, expected: string): boolean {
  if (!given) return false;
  // Hashing first gives both sides the same length, which timingSafeEqual needs.
  const hash = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(hash(given), hash(expected));
}

/** The token from the X-Panel-Token header or the ?t= query parameter. */
function requestToken(request: FastifyRequest): string | undefined {
  const header = request.headers["x-panel-token"];
  if (typeof header === "string") return header;
  const query = request.query as { t?: unknown } | undefined;
  return typeof query?.t === "string" ? query.t : undefined;
}

const linesBodySchema = z.union([z.unknown(), z.array(z.unknown()).max(1000)]);

export async function registerMeetingRoutes(app: FastifyInstance, options: MeetingRoutesOptions) {
  const { db, ingest, hub, capture, latency, flags } = options;

  async function findMeeting(id: string): Promise<Meeting | undefined> {
    const [meeting] = await db.select().from(meetings).where(eq(meetings.id, id));
    return meeting;
  }

  /**
   * Loads the meeting named in the URL and checks the token (and, for owner-only
   * routes, that the request is local). Sends an error reply and returns null if not allowed.
   */
  async function authorize(
    request: FastifyRequest,
    reply: FastifyReply,
    { ownerOnly }: { ownerOnly: boolean },
  ): Promise<Meeting | null> {
    const { id } = request.params as { id: string };
    const meeting = await findMeeting(id);
    // The same answer for "no such meeting" and "wrong token", so ids can't be probed.
    if (!meeting || !tokenMatches(requestToken(request), meeting.panelToken)) {
      reply.code(404).send({ error: "Meeting not found" });
      return null;
    }
    if (ownerOnly && !isLocalRequest(request)) {
      reply.code(403).send({ error: "Only the meeting owner can do this" });
      return null;
    }
    return meeting;
  }

  async function setStatus(meeting: Meeting, status: Meeting["status"]) {
    const [updated] = await db
      .update(meetings)
      .set({ status, ...(status === "ended" ? { endedAt: new Date() } : {}) })
      .where(eq(meetings.id, meeting.id))
      .returning();
    if (updated) hub.broadcast(meeting.id, { type: "meeting", meeting: toMeetingView(updated) });
    return updated ?? meeting;
  }

  app.post("/meetings", async (request, reply) => {
    if (!isLocalRequest(request)) return reply.code(403).send({ error: "Owner only" });
    const parsed = createMeetingBodySchema.safeParse(request.body ?? undefined);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message });
    const body = parsed.data ?? {};
    const [meeting] = await db
      .insert(meetings)
      .values({
        title: body.title || null,
        projectContext: body.projectContext ?? null,
        spendCapCents: body.spendCapCents ?? options.defaultSpendCapCents,
        panelToken: randomBytes(24).toString("base64url"),
      })
      .returning();
    if (!meeting) throw new Error("Meeting was not created");
    const panelPath = `/m/${meeting.id}?t=${meeting.panelToken}`;
    const response: CreateMeetingResponse = {
      id: meeting.id,
      panelToken: meeting.panelToken,
      panelPath,
      panelUrl: `${options.panelUrl}${panelPath}`,
    };
    return reply.code(201).send(response);
  });

  app.post("/meetings/:id/capture/start", async (request, reply) => {
    const meeting = await authorize(request, reply, { ownerOnly: true });
    if (!meeting) return;
    if (meeting.status === "ended") return reply.code(409).send({ error: "The meeting has ended" });
    try {
      capture.start(meeting);
    } catch (error) {
      if (error instanceof CaptureBusyError) return reply.code(409).send({ error: error.message });
      throw error;
    }
    if (meeting.status === "created") await setStatus(meeting, "live");
    return { capture: hub.captureStatus(meeting.id) };
  });

  app.post("/meetings/:id/capture/stop", async (request, reply) => {
    const meeting = await authorize(request, reply, { ownerOnly: true });
    if (!meeting) return;
    await capture.stop(meeting.id);
    return { capture: hub.captureStatus(meeting.id) };
  });

  app.post("/meetings/:id/end", async (request, reply) => {
    const meeting = await authorize(request, reply, { ownerOnly: true });
    if (!meeting) return;
    await capture.stop(meeting.id);
    // The recap is written here from M4.
    const ended = meeting.status === "ended" ? meeting : await setStatus(meeting, "ended");
    return { meeting: toMeetingView(ended) };
  });

  // Transcript lines from a local source that runs outside the server
  // (`pnpm replay` while the server is up). Accepts one line or an array.
  app.post("/meetings/:id/lines", async (request, reply) => {
    const meeting = await authorize(request, reply, { ownerOnly: true });
    if (!meeting) return;
    if (meeting.status === "ended") return reply.code(409).send({ error: "The meeting has ended" });
    const body = linesBodySchema.parse(request.body);
    const lines = Array.isArray(body) ? body : [body];
    if (meeting.status === "created") await setStatus(meeting, "live");
    const results = [];
    for (const line of lines) results.push(await ingest.ingest(meeting.id, line));
    return { results };
  });

  app.get("/meetings/:id/latency", async (request, reply) => {
    const meeting = await authorize(request, reply, { ownerOnly: true });
    if (!meeting) return;
    return latency.summary(meeting.id);
  });

  // The panel's live connection: /m/:id/ws?t=<panel token>
  app.get("/m/:id/ws", { websocket: true }, async (socket, request) => {
    const { id } = request.params as { id: string };
    const meeting = await findMeeting(id);
    if (!meeting || !tokenMatches(requestToken(request), meeting.panelToken)) {
      // 4000-4999 are close codes applications may define. 4404: not found.
      socket.close(4404, "Meeting not found");
      return;
    }
    const isOwner = isLocalRequest(request);

    socket.on("message", (data) => {
      let message: ClientMessage;
      try {
        message = clientMessageSchema.parse(JSON.parse(String(data)));
      } catch {
        hub.send(socket, { type: "error", message: "The server did not understand a message" });
        return;
      }
      // Latency is measured on the owner's panel only: it shares the computer's clock.
      if (message.type === "latency_sample" && isOwner) {
        latency.add(meeting.id, "panel", message.sourceKey, message.latenciesMs);
      }
      if (message.type === "create_flag") {
        flags
          .create(meeting.id, message, participantKey(request, message.display_name))
          .then((result) => {
            // Everyone gets flag_created from the service; only a refusal needs a reply here.
            if (!result.ok) hub.send(socket, { type: "flag_refused", message: result.message });
          })
          .catch((error) => {
            request.log.error(error, "create_flag failed");
            hub.send(socket, { type: "flag_refused", message: "The flag could not be saved." });
          });
      }
    });

    hub.join(meeting.id, socket);
    const stored = await db
      .select()
      .from(utterances)
      .where(eq(utterances.meetingId, meeting.id))
      .orderBy(asc(utterances.startSec), asc(utterances.id));
    hub.send(socket, {
      type: "snapshot",
      meeting: toMeetingView(meeting),
      utterances: stored.map((utterance) => toUtteranceView(utterance)),
      capture: hub.captureStatus(meeting.id),
      isOwner,
      flags: await flags.list(meeting.id),
    });
  });
}
