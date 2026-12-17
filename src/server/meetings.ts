// Meeting endpoints and the panel's WebSocket.
//
// Access:
// - The owner (a request from this computer, not through a tunnel) can do
//   everything: create meetings, start or stop capture, share, send lines, end.
// - Anyone else needs the meeting's panel token AND the meeting must be shared
//   right now. They can watch and flag only. Stopping sharing (or ending the
//   meeting) disconnects them and refuses them from then on.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { and, asc, eq, inArray, isNotNull } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  type ClientMessage,
  type CreateMeetingResponse,
  clientMessageSchema,
  createMeetingBodySchema,
  type ShareResponse,
} from "../shared/messages.js";
import { CaptureBusyError, type CaptureController } from "./capture.js";
import type { Db } from "./db/client.js";
import { flags as flagsTable, type Meeting, meetings, utterances } from "./db/schema.js";
import type { FlagService } from "./flags.js";
import { buildDraftPost, type GitHubClient, GitHubError } from "./github.js";
import type { Ingest } from "./ingest.js";
import type { LatencyLog } from "./latency.js";
import { type MeetingHub, toMeetingView, toUtteranceView } from "./live.js";
import { recapFor, writeRecap } from "./recap.js";
import type { SummaryService } from "./summary.js";
import { type Tunnel, TunnelError } from "./tunnel.js";

/** Guests' open panels per meeting. */
export const MAX_GUEST_PANELS = 20;
/** Messages a panel may send per second before it is disconnected. */
export const MAX_MESSAGES_PER_SECOND = 20;

export type MeetingRoutesOptions = {
  db: Db;
  ingest: Ingest;
  hub: MeetingHub;
  capture: CaptureController;
  latency: LatencyLog;
  flags: FlagService;
  /** The Share tunnel; only in production. Without it, Share explains where it works. */
  tunnel?: Tunnel;
  /** The running summary, updated one last time when the meeting ends. */
  summary?: SummaryService;
  /** Folder to write <meeting id>.recap.md into when a meeting ends (none: don't write). */
  recapDir?: string;
  /** Sends approved Do drafts to GitHub (GITHUB_TOKEN and GITHUB_REPO set). */
  github?: GitHubClient;
  /** Where the panel is served, e.g. http://localhost:5173 in development. */
  panelUrl: string;
  defaultSpendCapCents: number;
};

/** What Share answers when it's off (in development: `pnpm dev`). */
export const SHARE_ONLY_IN_PRODUCTION =
  "Share works only in the desktop app or the production build (pnpm build && pnpm start). " +
  "It's off in development (pnpm dev), because the tunnel would expose the development server, " +
  "which serves source files, to the internet.";

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/** The host name from a Host header, without the port: "localhost:5173" → "localhost", "[::1]:3000" → "::1". */
export function hostName(host: string | undefined): string {
  if (!host) return "";
  if (host.startsWith("[")) return host.slice(1, host.indexOf("]"));
  return host.split(":")[0] ?? "";
}

/**
 * True for a request from a browser or script on this computer. Three checks,
 * because the share tunnel (ngrok) also connects from 127.0.0.1:
 * - the connection comes from this computer,
 * - there is no X-Forwarded-For header (ngrok adds one with the real address),
 * - the Host header names this computer (through the tunnel it is the public
 *   ngrok name, and Vite's dev proxy passes the Host header on unchanged).
 */
export function isLocalRequest(request: FastifyRequest): boolean {
  const host = hostName(request.headers.host);
  const localHost = host === "localhost" || host.endsWith(".localhost") || LOOPBACK.has(host);
  return (
    LOOPBACK.has(request.ip ?? "") && request.headers["x-forwarded-for"] === undefined && localHost
  );
}

/** Compares tokens in constant time, so response timing reveals nothing about the secret. */
export function tokenMatches(
  given: string | undefined,
  expected: string | null | undefined,
): boolean {
  if (!given || !expected) return false;
  // Hashing first gives both sides the same length, which timingSafeEqual needs.
  const hash = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(hash(given), hash(expected));
}

/**
 * The owner's token. Only from the X-Owner-Token header for HTTP: a web page on
 * another site can't send a custom header to this server without a CORS
 * preflight, which this server never approves. Browsers can't set headers on a
 * WebSocket, so the owner's panel sends it there as ?o=, and the upgrade is
 * checked with originAllowed.
 */
function ownerTokenFrom(request: FastifyRequest, { websocket = false } = {}): string | undefined {
  const header = request.headers["x-owner-token"];
  if (typeof header === "string") return header;
  if (!websocket) return undefined;
  const query = request.query as { o?: unknown } | undefined;
  return typeof query?.o === "string" ? query.o : undefined;
}

/** The guest token: ?g= from the share link, or the X-Guest-Token header. */
function guestTokenFrom(request: FastifyRequest): string | undefined {
  const header = request.headers["x-guest-token"];
  if (typeof header === "string") return header;
  const query = request.query as { g?: unknown } | undefined;
  return typeof query?.g === "string" ? query.g : undefined;
}

/**
 * False for a request that a web page on another site made through the browser.
 * Browsers send Origin (and Sec-Fetch-Site) on cross-site requests and WebSocket
 * upgrades; scripts and command-line tools (pnpm replay, pnpm bot) send neither.
 * Allowed: no Origin, the page's own origin (the Host it asked for), or the panel's.
 */
export function originAllowed(request: FastifyRequest, panelUrl: string): boolean {
  if (request.headers["sec-fetch-site"] === "cross-site") return false;
  const origin = request.headers.origin;
  if (origin === undefined) return true;
  const allowed = new Set<string>([new URL(panelUrl).origin]);
  const host = request.headers.host;
  if (host) {
    allowed.add(`http://${host}`);
    allowed.add(`https://${host}`);
  }
  return allowed.has(origin);
}

/** True when the request body is declared as JSON (owner POSTs must be, so they always need a preflight). */
function isJsonRequest(request: FastifyRequest): boolean {
  return (request.headers["content-type"] ?? "").toLowerCase().startsWith("application/json");
}

const githubBodySchema = z.object({
  target: z.enum(["issue", "pr"]),
  /** Also post the flagged lines and the note (other people's words). Off unless the owner ticks it. */
  includeContext: z.boolean().default(false),
  /** Only build what would be sent, so the owner can read it first. */
  preview: z.boolean().default(false),
});

// One line, or up to 1000 in an array (each line is checked by ingest).
const linesBodySchema = z.union([
  z.array(z.unknown()).max(1000),
  z.record(z.string(), z.unknown()),
]);

export async function registerMeetingRoutes(app: FastifyInstance, options: MeetingRoutesOptions) {
  const { db, ingest, hub, capture, latency, flags } = options;

  async function findMeeting(id: string): Promise<Meeting | undefined> {
    const [meeting] = await db.select().from(meetings).where(eq(meetings.id, id));
    return meeting;
  }

  /**
   * Loads the meeting named in the URL and decides who is asking:
   * - the owner: the owner token (header only), from this computer, from an allowed origin;
   * - a guest: the current guest token, while the meeting is shared (read-only routes only).
   * Sends an error reply and returns null if not allowed.
   */
  async function authorize(
    request: FastifyRequest,
    reply: FastifyReply,
    { ownerOnly }: { ownerOnly: boolean },
  ): Promise<Meeting | null> {
    const { id } = request.params as { id: string };
    const meeting = await findMeeting(id);
    if (!meeting) {
      reply.code(404).send({ error: "Meeting not found" });
      return null;
    }
    if (!originAllowed(request, options.panelUrl)) {
      reply.code(403).send({ error: "Requests from other websites are not allowed" });
      return null;
    }
    const ownerTokenOk = tokenMatches(ownerTokenFrom(request), meeting.panelToken);
    if (ownerTokenOk && isLocalRequest(request)) {
      if (request.method === "POST" && !isJsonRequest(request)) {
        reply.code(415).send({ error: "Send a JSON body (content-type: application/json)" });
        return null;
      }
      return meeting;
    }
    const guestOk = !!meeting.shareUrl && tokenMatches(guestTokenFrom(request), meeting.guestToken);
    if (ownerOnly) {
      // The same answer for "no such meeting" and "wrong token", so ids can't be probed.
      if (ownerTokenOk || guestOk)
        reply.code(403).send({ error: "Only the meeting owner can do this" });
      else reply.code(404).send({ error: "Meeting not found" });
      return null;
    }
    if (!guestOk) {
      reply.code(404).send({ error: "Meeting not found" });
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
    if (!isLocalRequest(request) || !originAllowed(request, options.panelUrl)) {
      return reply.code(403).send({ error: "Owner only" });
    }
    if (!isJsonRequest(request)) {
      return reply.code(415).send({ error: "Send a JSON body (content-type: application/json)" });
    }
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
    // The owner token goes in the fragment (#o=), which browsers never send to a
    // server, so it stays out of logs; the panel moves it into local storage.
    const panelPath = `/m/${meeting.id}#o=${meeting.panelToken}`;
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

  /** Turns sharing off for a meeting; stops the tunnel when no meeting is shared any more. */
  async function unshare(meeting: Meeting): Promise<Meeting> {
    const [updated] = await db
      .update(meetings)
      .set({ shareUrl: null, guestToken: null })
      .where(eq(meetings.id, meeting.id))
      .returning();
    hub.closeGuests(meeting.id);
    if (updated) hub.broadcast(meeting.id, { type: "meeting", meeting: toMeetingView(updated) });
    const [stillShared] = await db
      .select({ id: meetings.id })
      .from(meetings)
      .where(isNotNull(meetings.shareUrl))
      .limit(1);
    if (!stillShared) await options.tunnel?.close();
    return updated ?? meeting;
  }

  app.post("/meetings/:id/share", async (request, reply) => {
    const meeting = await authorize(request, reply, { ownerOnly: true });
    if (!meeting) return;
    if (meeting.status === "ended") return reply.code(409).send({ error: "The meeting has ended" });
    if (!options.tunnel) return reply.code(400).send({ error: SHARE_ONLY_IN_PRODUCTION });
    let publicUrl: string;
    try {
      publicUrl = await options.tunnel.open();
    } catch (error) {
      if (error instanceof TunnelError) return reply.code(502).send({ error: error.message });
      throw error;
    }
    // A new guest token on every Share, so links from an earlier Share stop working.
    const guestToken = randomBytes(24).toString("base64url");
    const shareUrl = `${publicUrl}/m/${meeting.id}?g=${guestToken}`;
    const [updated] = await db
      .update(meetings)
      .set({ shareUrl, guestToken })
      .where(eq(meetings.id, meeting.id))
      .returning();
    if (updated) hub.broadcast(meeting.id, { type: "meeting", meeting: toMeetingView(updated) });
    const response: ShareResponse = { shareUrl };
    return response;
  });

  app.delete("/meetings/:id/share", async (request, reply) => {
    const meeting = await authorize(request, reply, { ownerOnly: true });
    if (!meeting) return;
    await unshare(meeting);
    const response: ShareResponse = { shareUrl: null };
    return response;
  });

  /**
   * After the meeting ended: one last summary update, wait (up to 2 minutes)
   * for flags still running, then write the recap file.
   */
  // The last summary update of each meeting that is finishing. The recap waits for it
  // (briefly), so a recap asked for right after End already has the final summary.
  const finalSummaries = new Map<string, Promise<unknown>>();

  async function finish(meetingId: string) {
    const summaryDone = Promise.resolve(
      options.summary?.update(meetingId, { force: true }),
    ).finally(() => finalSummaries.delete(meetingId));
    finalSummaries.set(meetingId, summaryDone);
    await summaryDone;
    await Promise.race([flags.idle(), new Promise((resolve) => setTimeout(resolve, 120_000))]);
    if (options.recapDir) {
      const path = await writeRecap(db, options.recapDir, meetingId);
      if (path) app.log.info(`Recap written to ${path}`);
    }
  }

  app.post("/meetings/:id/end", async (request, reply) => {
    const meeting = await authorize(request, reply, { ownerOnly: true });
    if (!meeting) return;
    if (meeting.status === "ended") return { meeting: toMeetingView(meeting) };
    await capture.stop(meeting.id);
    // Nothing more will be said, so Do flags waiting for the rest of the request run now.
    flags.runWaitingNow(meeting.id);
    // Close the share link: guests are disconnected (they could copy answers until now).
    if (meeting.shareUrl) await unshare(meeting);
    const ended = await setStatus(meeting, "ended");
    // The recap is finished in the background; GET /meetings/:id/recap waits for the final
    // summary (up to 15 s) and otherwise shows the latest.
    finish(meeting.id).catch((error) => app.log.error(error, "Finishing the meeting failed"));
    return { meeting: toMeetingView(ended) };
  });

  // The recap as Markdown. ?download=1 saves it as a file.
  app.get("/meetings/:id/recap", async (request, reply) => {
    const meeting = await authorize(request, reply, { ownerOnly: false });
    if (!meeting) return;
    const finalSummary = finalSummaries.get(meeting.id);
    if (finalSummary) {
      await Promise.race([
        finalSummary.catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 15_000)),
      ]);
    }
    const recap = (await recapFor(db, meeting.id)) ?? "";
    reply.type("text/markdown; charset=utf-8");
    // Never run as a page, even if a browser decided to render it.
    reply.header("Content-Security-Policy", "sandbox; frame-ancestors 'none'");
    if ((request.query as { download?: string }).download) {
      reply.header("content-disposition", `attachment; filename="meeting-recap-${meeting.id}.md"`);
    }
    return recap;
  });

  // Transcript lines from a local source that runs outside the server
  // (`pnpm replay` while the server is up). Accepts one line or an array.
  app.post("/meetings/:id/lines", async (request, reply) => {
    const meeting = await authorize(request, reply, { ownerOnly: true });
    if (!meeting) return;
    if (meeting.status === "ended") return reply.code(409).send({ error: "The meeting has ended" });
    const parsedBody = linesBodySchema.safeParse(request.body);
    if (!parsedBody.success) {
      return reply.code(400).send({ error: "Send one line, or an array of at most 1000 lines" });
    }
    const body = parsedBody.data;
    const lines = Array.isArray(body) ? body : [body];
    if (meeting.status === "created") await setStatus(meeting, "live");
    const results = [];
    for (const line of lines) results.push(await ingest.ingest(meeting.id, line));
    return { results };
  });

  // The owner approved sending a finished Do draft to GitHub, as an issue or a
  // draft pull request. Each draft is sent at most once.
  const sendingToGitHub = new Set<string>();
  app.post("/meetings/:id/flags/:flagId/github", async (request, reply) => {
    const meeting = await authorize(request, reply, { ownerOnly: true });
    if (!meeting) return;
    if (!options.github) {
      return reply
        .code(400)
        .send({ error: "Set GITHUB_TOKEN and GITHUB_REPO to send drafts to GitHub" });
    }
    const parsed = githubBodySchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "target must be issue or pr" });
    const { flagId } = request.params as { flagId: string };
    const [flag] = await db
      .select()
      .from(flagsTable)
      .where(and(eq(flagsTable.id, flagId), eq(flagsTable.meetingId, meeting.id)));
    if (!flag) return reply.code(404).send({ error: "Flag not found" });
    if (flag.kind !== "do" || flag.status !== "done" || !flag.result) {
      return reply.code(409).send({ error: "Only a finished Do draft can be sent" });
    }
    if (flag.githubUrl || sendingToGitHub.has(flag.id)) {
      return reply.code(409).send({ error: "This draft was already sent", url: flag.githubUrl });
    }
    const lines = flag.utteranceIds.length
      ? await db
          .select()
          .from(utterances)
          .where(inArray(utterances.id, flag.utteranceIds))
          .orderBy(asc(utterances.startSec))
      : [];
    const post = buildDraftPost(meeting, flag, lines, {
      includeContext: parsed.data.includeContext,
    });
    if (parsed.data.preview) {
      // Exactly what Send would post, and whether everyone can read it there.
      return { post, repo: options.github.repo, repoPublic: await options.github.isPublic() };
    }
    sendingToGitHub.add(flag.id);
    try {
      const url = await options.github.send(parsed.data.target, post);
      await flags.markSentToGitHub(flag.id, url);
      app.log.info(`Sent the draft of flag ${flag.id} to GitHub: ${url}`);
      return { url };
    } catch (error) {
      if (error instanceof GitHubError) return reply.code(502).send({ error: error.message });
      throw error;
    } finally {
      sendingToGitHub.delete(flag.id);
    }
  });

  app.get("/meetings/:id/latency", async (request, reply) => {
    const meeting = await authorize(request, reply, { ownerOnly: true });
    if (!meeting) return;
    return latency.summary(meeting.id);
  });

  // The panel's live connection: /m/:id/ws?o=<owner token> or ?g=<guest token>
  app.get("/m/:id/ws", { websocket: true }, async (socket, request) => {
    const { id } = request.params as { id: string };
    const meeting = await findMeeting(id);
    // 4000-4999 are close codes applications may define. 4404: not found, 4403: not allowed.
    if (!meeting) {
      socket.close(4404, "Meeting not found");
      return;
    }
    // WebSockets aren't covered by the browser's same-origin rules, so check Origin here.
    if (!originAllowed(request, options.panelUrl)) {
      socket.close(4403, "Not allowed from this website");
      return;
    }
    const isOwner =
      tokenMatches(ownerTokenFrom(request, { websocket: true }), meeting.panelToken) &&
      isLocalRequest(request);
    // Guests only with the current guest token, while the meeting is shared.
    const isGuest =
      !isOwner && !!meeting.shareUrl && tokenMatches(guestTokenFrom(request), meeting.guestToken);
    if (!isOwner && !isGuest) {
      socket.close(4404, "Meeting not found");
      return;
    }

    // Guests are capped per meeting, so one link can't open hundreds of panels.
    if (isGuest && hub.guestCount(meeting.id) >= MAX_GUEST_PANELS) {
      socket.close(4429, "Too many people are viewing this meeting");
      return;
    }
    // The rate limit is per open panel, not per chosen name (which anyone can change).
    const participantKey = `${meeting.id}|${randomBytes(9).toString("base64url")}`;
    socket.on("close", () => flags.forgetParticipant(participantKey));
    // A panel sends a few messages a second at most; far more is a misbehaving client.
    let windowStartMs = Date.now();
    let messagesInWindow = 0;

    socket.on("message", (data) => {
      const nowMs = Date.now();
      if (nowMs - windowStartMs >= 1000) {
        windowStartMs = nowMs;
        messagesInWindow = 0;
      }
      messagesInWindow += 1;
      if (messagesInWindow > MAX_MESSAGES_PER_SECOND) {
        // 1008: policy violation.
        socket.close(1008, "Too many messages");
        return;
      }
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
      if (message.type === "presence") {
        hub.setPresence(meeting.id, socket, message.display_name, message.selecting);
      }
      if (message.type === "run_flag_now") {
        flags
          .runNow(meeting.id, message.flag_id)
          .catch((error) => request.log.error(error, "run_flag_now failed"));
      }
      if (message.type === "create_flag") {
        flags
          .create(meeting.id, message, participantKey, { guest: isGuest })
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

    hub.join(meeting.id, socket, { isOwner });
    const stored = await db
      .select()
      .from(utterances)
      .where(eq(utterances.meetingId, meeting.id))
      .orderBy(asc(utterances.startSec), asc(utterances.id));
    hub.send(socket, {
      type: "snapshot",
      meeting: toMeetingView(meeting),
      utterances: stored.map((utterance) => toUtteranceView(utterance)),
      // Guests see whether capture runs, not its details (local paths, permissions).
      capture: isOwner
        ? hub.captureStatus(meeting.id)
        : { state: hub.captureStatus(meeting.id).state },
      isOwner,
      flags: await flags.list(meeting.id),
      presence: hub.presence(meeting.id),
      githubRepo: isOwner ? (options.github?.repo ?? null) : null,
    });
  });
}
