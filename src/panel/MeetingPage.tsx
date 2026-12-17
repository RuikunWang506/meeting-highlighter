import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CaptureStatus, MeetingView } from "../shared/messages.js";
import type { FlagKind } from "../shared/types.js";
import type { PanelAuth } from "./auth.js";
import { FlagBar, FlagList, type GitHubSend, KIND_STYLE, useDisplayName } from "./Flags.js";
import { createFlagMessage, flaggedLines, toggleSelection } from "./flagInput.js";
import {
  ConsentBanner,
  Presence,
  RecapBanner,
  ShareBanner,
  ShareControl,
} from "./MeetingExtras.js";
import { type Row, rows as toRows } from "./transcriptState.js";
import { type Connection, draftToGitHub, ownerAction, useMeeting } from "./useMeeting.js";

type Props = { meetingId: string; auth: PanelAuth };

export function MeetingPage({ meetingId, auth }: Props) {
  const { state, connection, latency, send } = useMeeting(meetingId, auth);
  const token = auth.token;
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { meeting, capture, isOwner } = state;
  const [displayName, setDisplayName] = useDisplayName(isOwner ? "Host" : "Guest");
  // Lines picked for a precise flag, and the last one clicked (for shift-click ranges).
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [lastClicked, setLastClicked] = useState<number | null>(null);
  const rows = toRows(state);
  const flagged = useMemo(() => flaggedLines(state.flags), [state.flags]);
  // Stable between renders, so the Send to GitHub preview doesn't reload on every update.
  const githubRepo = isOwner ? state.githubRepo : null;
  const github: GitHubSend | null = useMemo(
    () =>
      githubRepo
        ? {
            repo: githubRepo,
            request: (flagId, options) => draftToGitHub(meetingId, token, flagId, options),
          }
        : null,
    [githubRepo, meetingId, token],
  );

  // Tell the others who we are and whether we're picking lines. Sent again
  // after a reconnect, since the server forgets a closed connection.
  const selecting = selected.size > 0;
  useEffect(() => {
    if (connection !== "open") return;
    const timer = setTimeout(
      () => send({ type: "presence", display_name: displayName.trim() || "Guest", selecting }),
      300, // wait for typing in the name field to pause
    );
    return () => clearTimeout(timer);
  }, [connection, displayName, selecting, send]);

  function flag(kind: FlagKind, note: string) {
    send(createFlagMessage(kind, selected, note, displayName));
    setSelected(new Set());
  }

  function clickLine(id: number, shift: boolean) {
    const orderedIds = state.utterances.map((u) => u.id);
    setSelected((current) =>
      toggleSelection(current, id, { shift, lastClickedId: lastClicked, orderedIds }),
    );
    setLastClicked(id);
  }

  async function run(action: "capture/start" | "capture/stop" | "end") {
    setBusy(true);
    setActionError(await ownerAction(meetingId, token, action));
    setBusy(false);
  }

  if (connection === "not_found" || connection === "sharing_ended" || connection === "full") {
    return (
      <main className="mx-auto max-w-2xl p-6 text-slate-700">
        {connection === "full" ? (
          "This meeting already has as many guests as it allows. Ask the host, or try again later."
        ) : connection === "sharing_ended" ? (
          "The host stopped sharing this meeting (or ended it)."
        ) : (
          <>
            Meeting not found, or no longer shared. Check that you have the full link, including the{" "}
            <code>?g=…</code> part.
          </>
        )}
      </main>
    );
  }

  const ended = meeting?.status === "ended";
  const running = ["starting", "preparing", "live"].includes(capture.state);
  return (
    <div className="flex h-screen flex-col text-slate-900">
      <header className="flex flex-wrap items-center gap-3 border-b border-slate-200 px-4 py-3">
        <h1 className="mr-auto text-lg font-semibold">{meeting?.title || "Meeting"}</h1>
        {isOwner && meeting && (
          <span
            className="text-xs text-slate-500"
            title="AI cost of this meeting's flags, and the cap"
          >
            AI ${(meeting.spendCents / 100).toFixed(2)} of $
            {(meeting.spendCapCents / 100).toFixed(2)}
          </span>
        )}
        <Presence people={state.presence} />
        <StatusPill capture={capture} meeting={meeting} connection={connection} />
        {isOwner && !ended && (
          <>
            {meeting && (
              <ShareControl meeting={meeting} token={token} disabled={connection !== "open"} />
            )}
            {running ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => run("capture/stop")}
                className={buttonClass}
              >
                Stop capture
              </button>
            ) : (
              <button
                type="button"
                disabled={busy || capture.state === "stopping"}
                onClick={() => run("capture/start")}
                className={`${buttonClass} bg-slate-900 text-white`}
              >
                Start capture
              </button>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={() => run("end")}
              className={buttonClass}
            >
              End meeting
            </button>
          </>
        )}
      </header>

      {actionError && <Banner tone="error">{actionError}</Banner>}
      {capture.state === "failed" && (
        <Banner tone="error">
          <p className="font-medium">{capture.message ?? "Capture failed."}</p>
          {capture.fix && <p className="mt-1">{capture.fix}</p>}
        </Banner>
      )}
      {state.error && (
        <Banner tone="error">
          <p>{state.error.message}</p>
          {state.error.fix && <p className="mt-1">{state.error.fix}</p>}
        </Banner>
      )}
      {isOwner && meeting?.shareUrl && <ShareBanner shareUrl={meeting.shareUrl} />}
      {ended && isOwner && <RecapBanner meetingId={meetingId} token={token} />}
      {isOwner && capture.state === "live" && <ConsentBanner meetingId={meetingId} />}
      {isOwner && running && (
        <Banner tone="info">
          Tip: use headphones. Without them the mic also hears the other people; most of those
          echoes are filtered out, but not all.
        </Banner>
      )}

      <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
        <div className="flex min-h-0 flex-1 flex-col">
          <Transcript rows={rows} selected={selected} flagged={flagged} onLineClick={clickLine} />
          <FlagBar
            selectedCount={selected.size}
            disabled={connection !== "open" || ended || rows.length === 0}
            refused={state.flagRefused}
            displayName={displayName}
            onDisplayName={setDisplayName}
            onFlag={flag}
            onClearSelection={() => setSelected(new Set())}
          />
          {isOwner && latency.n > 0 && (
            <footer className="border-t border-slate-200 px-4 py-2 text-xs text-slate-500">
              Speech to screen, per word: median {latency.medianMs} ms · p90 {latency.p90Ms} ms ·{" "}
              {latency.n} words
            </footer>
          )}
        </div>
        <FlagList
          flags={state.flags}
          summary={meeting?.runningSummary ?? null}
          onSendNow={(flagId) => send({ type: "run_flag_now", flag_id: flagId })}
          github={github}
        />
      </div>
    </div>
  );
}

const buttonClass =
  "rounded border border-slate-300 px-3 py-1.5 text-sm font-medium disabled:opacity-50";

function Banner({ tone, children }: { tone: "error" | "info"; children: React.ReactNode }) {
  const colors =
    tone === "error"
      ? "border-red-200 bg-red-50 text-red-800"
      : "border-sky-200 bg-sky-50 text-sky-800";
  return <div className={`border-b px-4 py-2 text-sm ${colors}`}>{children}</div>;
}

function StatusPill(props: {
  capture: CaptureStatus;
  meeting: MeetingView | null;
  connection: Connection;
}) {
  const { capture, meeting, connection } = props;
  let text: string;
  let live = false;
  if (connection !== "open") text = connection === "connecting" ? "Connecting…" : "Reconnecting…";
  else if (capture.state === "live") {
    text = "Transcribing";
    live = true;
  } else if (capture.state === "starting" || capture.state === "preparing")
    text = capture.message ?? "Starting…";
  else if (capture.state === "stopping") text = "Stopping…";
  else if (meeting?.status === "ended") text = "Meeting ended";
  else if (capture.state === "failed") text = "Capture failed";
  else if (meeting?.status === "live")
    text = capture.state === "stopped" ? "Capture stopped" : "Receiving lines";
  else text = "Not transcribing";

  return (
    <span
      className={`flex items-center gap-2 rounded-full px-3 py-1 text-sm ${live ? "bg-red-50 text-red-700" : "bg-slate-100 text-slate-600"}`}
      title={capture.message}
    >
      {live && <span className="h-2 w-2 animate-pulse rounded-full bg-red-600" />}
      {text}
    </span>
  );
}

function formatTime(seconds: number): string {
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

/**
 * The transcript. It follows new lines (auto-scroll) unless you have scrolled
 * up to read, or are selecting text; "Jump to latest" turns following back on.
 */
function Transcript(props: {
  rows: Row[];
  selected: ReadonlySet<number>;
  flagged: Map<number, Set<FlagKind>>;
  onLineClick: (id: number, shift: boolean) => void;
}) {
  const { rows, selected, flagged, onLineClick } = props;
  const containerRef = useRef<HTMLDivElement>(null);
  const [following, setFollowing] = useState(true);
  const [selecting, setSelecting] = useState(false);

  // Selecting text inside the transcript pauses auto-scroll, so the selection doesn't move away.
  useEffect(() => {
    function onSelectionChange() {
      const selection = document.getSelection();
      const inside =
        !!selection &&
        !selection.isCollapsed &&
        !!containerRef.current?.contains(selection.anchorNode);
      setSelecting(inside);
    }
    document.addEventListener("selectionchange", onSelectionChange);
    return () => document.removeEventListener("selectionchange", onSelectionChange);
  }, []);

  // useLayoutEffect runs after the new rows are in the page but before they are
  // drawn, so scrolling here never shows a frame at the old position.
  // biome-ignore lint/correctness/useExhaustiveDependencies: rows is the trigger, not a value used inside.
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (container && following && !selecting && selected.size === 0) {
      container.scrollTop = container.scrollHeight;
    }
  }, [rows, following, selecting, selected]);

  function onScroll() {
    const container = containerRef.current;
    if (!container) return;
    const distanceFromBottom =
      container.scrollHeight - container.scrollTop - container.clientHeight;
    setFollowing(distanceFromBottom < 48);
  }

  // Picking lines for a flag also pauses auto-scroll, so they don't move away.
  const paused = !following || selecting || selected.size > 0;
  return (
    <div className="relative flex-1 overflow-hidden">
      <div ref={containerRef} onScroll={onScroll} className="h-full overflow-y-auto px-4 py-3">
        {rows.length === 0 && (
          <p className="text-slate-400">No transcript yet. Lines appear here as people speak.</p>
        )}
        <ul className="space-y-2">
          {rows.map((row) => {
            // Only final lines (they have an id) can be selected or flagged.
            const id = "id" in row ? row.id : null;
            const isSelected = id !== null && selected.has(id);
            const kinds = id !== null ? flagged.get(id) : undefined;
            // A line flagged as both shows the Answer colour.
            const kind = kinds?.has("answer") ? "answer" : kinds?.has("do") ? "do" : null;
            let look = "border-transparent";
            if (isSelected) look = "border-sky-500 bg-sky-100";
            else if (kind) look = KIND_STYLE[kind].line;
            return (
              <li
                key={row.sourceKey}
                className={`flex gap-3 rounded-r border-l-4 py-0.5 pr-1 leading-relaxed ${look} ${id !== null ? "cursor-pointer hover:bg-slate-50" : ""}`}
                onMouseDown={(event) => {
                  // Shift-click would otherwise extend a text selection instead of selecting lines.
                  if (event.shiftKey && id !== null) event.preventDefault();
                }}
                onClick={(event) => {
                  // Don't treat the end of a text selection (drag) as a click.
                  if (id === null || !document.getSelection()?.isCollapsed) return;
                  onLineClick(id, event.shiftKey);
                }}
                onKeyDown={(event) => {
                  if (id !== null && (event.key === "Enter" || event.key === " ")) {
                    event.preventDefault();
                    onLineClick(id, event.shiftKey);
                  }
                }}
                tabIndex={id !== null ? 0 : undefined}
              >
                <span className="w-10 shrink-0 pt-0.5 text-right text-xs tabular-nums text-slate-400">
                  {formatTime(row.startSec)}
                </span>
                <span
                  className={`w-14 shrink-0 text-sm font-medium ${row.speaker === "Me" ? "text-sky-700" : "text-emerald-700"}`}
                >
                  {row.speaker}
                </span>
                <span className={row.isFinal ? "" : "italic text-slate-400"}>{row.text}</span>
              </li>
            );
          })}
        </ul>
      </div>
      {paused && rows.length > 0 && (
        <button
          type="button"
          onClick={() => {
            document.getSelection()?.removeAllRanges();
            setFollowing(true);
          }}
          className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full bg-slate-900 px-4 py-1.5 text-sm text-white shadow"
        >
          {selecting || selected.size > 0 ? "Auto-scroll paused while selecting" : "Jump to latest"}
        </button>
      )}
    </div>
  );
}
