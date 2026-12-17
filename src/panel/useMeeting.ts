// Connects to a meeting's WebSocket, keeps the transcript state up to date,
// reconnects if the connection drops, and measures latency on the owner's panel.

import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import {
  type LatencySummary,
  type LineUpdate,
  summarizeLatencies,
  wordLatenciesMs,
} from "../shared/latency.js";
import type { ClientMessage, ServerMessage } from "../shared/messages.js";
import { ownerHeaders, type PanelAuth } from "./auth.js";
import {
  applyMessage,
  dropStalePartials,
  initialState,
  type TranscriptState,
} from "./transcriptState.js";

export type Connection =
  | "connecting"
  | "open"
  | "reconnecting"
  | "not_found"
  | "sharing_ended"
  | "full";

// useReducer takes actions; ours are server messages, plus a timer "tick".
type Action =
  | { kind: "message"; message: ServerMessage; nowMs: number }
  | { kind: "tick"; nowMs: number };

function reducer(state: TranscriptState, action: Action): TranscriptState {
  return action.kind === "message"
    ? applyMessage(state, action.message, action.nowMs)
    : dropStalePartials(state, action.nowMs);
}

/** Runs `callback` just after the browser has drawn the next frame, i.e. once the text is on screen. */
function afterNextPaint(callback: () => void) {
  // requestAnimationFrame runs right before a paint; the timeout runs right after it.
  requestAnimationFrame(() => setTimeout(callback, 0));
}

export function useMeeting(meetingId: string, auth: PanelAuth) {
  const [state, dispatch] = useReducer(reducer, initialState);
  const [connection, setConnection] = useState<Connection>("connecting");
  const [latency, setLatency] = useState<LatencySummary>(summarizeLatencies([]));
  const socketRef = useRef<WebSocket | null>(null);
  // Latency bookkeeping lives in refs: it changes often and needs no re-render.
  const updatesRef = useRef(new Map<string, LineUpdate[]>());
  const latenciesRef = useRef<number[]>([]);
  const meetingStartRef = useRef<number | null>(null);
  const isOwnerRef = useRef(false);

  const send = useCallback((message: ClientMessage) => {
    const socket = socketRef.current;
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  }, []);

  /** Note when a line's new text reached the screen; for a final line with word times, report the latency. */
  const measure = useCallback(
    (message: ServerMessage) => {
      if (message.type !== "utterance_partial" && message.type !== "utterance") return;
      const line = message.type === "utterance" ? message.utterance : message.line;
      const wordEndsSec = message.type === "utterance" ? message.utterance.wordEndsSec : undefined;
      afterNextPaint(() => {
        const updates = updatesRef.current.get(line.sourceKey) ?? [];
        updates.push({ text: line.text, atMs: Date.now() });
        updatesRef.current.set(line.sourceKey, updates);
        if (message.type !== "utterance") return;
        updatesRef.current.delete(line.sourceKey);
        const startedAtMs = meetingStartRef.current;
        // Only the owner's panel runs on the same clock as the capture helper.
        if (!wordEndsSec || startedAtMs === null || !isOwnerRef.current) return;
        const values = wordLatenciesMs(
          updates,
          wordEndsSec.map((sec) => startedAtMs + sec * 1000),
        );
        if (values.length === 0) return;
        send({ type: "latency_sample", sourceKey: line.sourceKey, latenciesMs: values });
        latenciesRef.current.push(...values);
        setLatency(summarizeLatencies(latenciesRef.current));
      });
    },
    [send],
  );

  useEffect(() => {
    let closedByUs = false;
    let retryMs = 1000;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;

    function connect() {
      const protocol = window.location.protocol === "https:" ? "wss" : "ws";
      // Browsers can't send headers on a WebSocket, so the key goes in the URL: ?o= for the
      // owner, ?g= for a guest. The server checks the Origin of the upgrade as well.
      const param = auth.role === "owner" ? "o" : "g";
      const url = `${protocol}://${window.location.host}/m/${encodeURIComponent(meetingId)}/ws?${param}=${encodeURIComponent(auth.token)}`;
      const socket = new WebSocket(url);
      socketRef.current = socket;

      socket.onopen = () => {
        setConnection("open");
        retryMs = 1000;
      };
      socket.onmessage = (event) => {
        const message = JSON.parse(String(event.data)) as ServerMessage;
        if (message.type === "snapshot") {
          meetingStartRef.current = message.meeting.startedAtMs;
          isOwnerRef.current = message.isOwner;
        }
        dispatch({ kind: "message", message, nowMs: Date.now() });
        measure(message);
      };
      socket.onclose = (event) => {
        if (closedByUs) return;
        // 4404: wrong meeting id or token. Retrying won't help.
        if (event.code === 4404) return setConnection("not_found");
        // 4403: the owner stopped sharing or ended the meeting.
        if (event.code === 4403) return setConnection("sharing_ended");
        // 4429: the meeting already has as many guests as it allows.
        if (event.code === 4429) return setConnection("full");
        setConnection("reconnecting");
        retryTimer = setTimeout(connect, retryMs);
        retryMs = Math.min(retryMs * 2, 10_000);
      };
    }

    connect();
    const tick = setInterval(() => dispatch({ kind: "tick", nowMs: Date.now() }), 5000);
    // Runs when the page leaves this meeting (and twice in development, by React's StrictMode).
    return () => {
      closedByUs = true;
      clearTimeout(retryTimer);
      clearInterval(tick);
      socketRef.current?.close();
    };
  }, [meetingId, auth.role, auth.token, measure]);

  return { state, connection, latency, send };
}

/** Calls an owner-only endpoint of this meeting. Returns an error message, or null if it worked. */
export async function ownerAction(
  meetingId: string,
  token: string,
  action: "capture/start" | "capture/stop" | "end",
): Promise<string | null> {
  try {
    const response = await fetch(`/meetings/${encodeURIComponent(meetingId)}/${action}`, {
      method: "POST",
      headers: ownerHeaders(token),
      body: "{}",
    });
    if (response.ok) return null;
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    return body.error ?? `The server said ${response.status}`;
  } catch {
    return "The server can't be reached";
  }
}

/** Turns sharing on (POST) or off (DELETE). Returns the share link, or an error message. */
export async function shareAction(
  meetingId: string,
  token: string,
  method: "POST" | "DELETE",
): Promise<{ shareUrl: string | null } | { error: string }> {
  try {
    const response = await fetch(`/meetings/${encodeURIComponent(meetingId)}/share`, {
      method,
      headers: ownerHeaders(token),
      ...(method === "POST" ? { body: "{}" } : {}),
    });
    const body = (await response.json().catch(() => ({}))) as {
      shareUrl?: string | null;
      error?: string;
    };
    if (response.ok) return { shareUrl: body.shareUrl ?? null };
    return { error: body.error ?? `The server said ${response.status}` };
  } catch {
    return { error: "The server can't be reached" };
  }
}

/** Sends a finished Do draft to GitHub (owner only). Resolves with an error message, or null. */
/** What Send to GitHub would post (from the server, so the preview is exactly what is sent). */
export type GitHubPreview = {
  post: { title: string; body: string; draft: string; branch: string; path: string };
  repo: string;
  /** True if anyone can read the repo; null if GitHub didn't say. */
  repoPublic: boolean | null;
};

/**
 * Asks the server for the GitHub post (`preview`), or sends it. Resolves with the
 * preview, null once sent, or an error message.
 */
export async function draftToGitHub(
  meetingId: string,
  token: string,
  flagId: string,
  options: { target: "issue" | "pr"; includeContext: boolean; preview: boolean },
): Promise<GitHubPreview | null | { error: string }> {
  try {
    const response = await fetch(
      `/meetings/${encodeURIComponent(meetingId)}/flags/${encodeURIComponent(flagId)}/github`,
      { method: "POST", headers: ownerHeaders(token), body: JSON.stringify(options) },
    );
    const body = (await response.json().catch(() => ({}))) as GitHubPreview & { error?: string };
    if (!response.ok) return { error: body.error ?? `The server said ${response.status}` };
    return options.preview ? body : null;
  } catch {
    return { error: "The server can't be reached" };
  }
}
