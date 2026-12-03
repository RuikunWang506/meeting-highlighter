// The flag bar (flag the last 30 s or the selected lines, as Answer or Do)
// and the list of flags with their streamed answers.
import { useEffect, useState } from "react";
import type { FlagView } from "../shared/messages.js";
import type { FlagKind } from "../shared/types.js";
import { isTypingTarget } from "./flagInput.js";

const NAME_KEY = "meeting-highlighter:display-name";

/** The display name shown on your flags, remembered in this browser. */
export function useDisplayName(defaultName: string) {
  const [name, setName] = useState(() => localStorage.getItem(NAME_KEY) ?? "");
  useEffect(() => {
    if (name.trim()) localStorage.setItem(NAME_KEY, name.trim());
  }, [name]);
  return [name || defaultName, setName] as const;
}

export const KIND_STYLE: Record<FlagKind, { label: string; badge: string; line: string }> = {
  answer: {
    label: "Answer",
    badge: "bg-amber-100 text-amber-800",
    line: "border-amber-400 bg-amber-50/60",
  },
  do: {
    label: "Do",
    badge: "bg-violet-100 text-violet-800",
    line: "border-violet-400 bg-violet-50/60",
  },
};

type FlagBarProps = {
  selectedCount: number;
  disabled: boolean;
  refused: string | null;
  displayName: string;
  onDisplayName: (name: string) => void;
  onFlag: (kind: FlagKind, note: string) => void;
  onClearSelection: () => void;
};

/** Buttons and keys A / D to flag; an optional note; Esc clears the selection. */
export function FlagBar(props: FlagBarProps) {
  const { selectedCount, disabled, refused, displayName, onDisplayName, onFlag, onClearSelection } =
    props;
  const [note, setNote] = useState("");

  function flag(kind: FlagKind) {
    if (disabled) return;
    onFlag(kind, note);
    setNote("");
  }

  // Keyboard shortcuts, except while typing in a field.
  // No dependency list: the listener is renewed each render, so it always sees the latest note and props.
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (isTypingTarget(event.target)) {
        // In the note field, Enter flags as Answer (the common case).
        if (event.key === "Enter" && (event.target as HTMLElement).id === "flag-note") {
          event.preventDefault();
          flag("answer");
        }
        return;
      }
      const key = event.key.toLowerCase();
      if (key === "a") flag("answer");
      else if (key === "d") flag("do");
      else if (event.key === "Escape") onClearSelection();
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  });

  const what =
    selectedCount > 0
      ? `${selectedCount} selected line${selectedCount === 1 ? "" : "s"}`
      : "last 30 s";
  return (
    <div className="border-t border-slate-200 bg-white px-4 py-3">
      {refused && <p className="mb-2 text-sm text-red-700">{refused}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={disabled}
          onClick={() => flag("answer")}
          className="rounded bg-amber-500 px-3 py-2 text-sm font-semibold text-white disabled:opacity-50"
          title="Ask AI about this part (key A)"
        >
          Answer {what} <kbd className="ml-1 rounded bg-amber-600 px-1 text-xs">A</kbd>
        </button>
        <button
          type="button"
          disabled={disabled}
          onClick={() => flag("do")}
          className="rounded bg-violet-600 px-3 py-2 text-sm font-semibold text-white disabled:opacity-50"
          title="Have AI draft what was asked for (key D)"
        >
          Do {what} <kbd className="ml-1 rounded bg-violet-700 px-1 text-xs">D</kbd>
        </button>
        {selectedCount > 0 && (
          <button
            type="button"
            onClick={onClearSelection}
            className="text-sm text-slate-600 underline"
          >
            Clear selection (Esc)
          </button>
        )}
        <input
          id="flag-note"
          value={note}
          onChange={(event) => setNote(event.target.value)}
          placeholder="Note (optional), e.g. what's the current rate limit?"
          maxLength={1000}
          className="min-w-48 flex-1 rounded border border-slate-300 px-2 py-1.5 text-sm"
        />
        <label className="flex items-center gap-1 text-xs text-slate-500">
          Name
          <input
            value={displayName}
            onChange={(event) => onDisplayName(event.target.value)}
            maxLength={40}
            className="w-28 rounded border border-slate-300 px-2 py-1 text-sm text-slate-900"
          />
        </label>
      </div>
      <p className="mt-1 text-xs text-slate-400">
        Click lines to select them (shift-click for a range); without a selection, flags cover the
        last 30 s.
      </p>
    </div>
  );
}

function formatTime(seconds: number | null): string {
  if (seconds === null) return "?";
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

const STATUS_TEXT: Record<FlagView["status"], string> = {
  queued: "Waiting…",
  running: "Thinking…",
  done: "",
  failed: "Failed",
};

/** The current time, updated every second while `active` (for countdowns). */
function useNow(active: boolean): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

/** Saves text as a file through the browser's download. */
function download(text: string, fileName: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/markdown" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.click();
  URL.revokeObjectURL(url);
}

/** Where an approved draft goes; set for the owner when GitHub is configured. */
export type GitHubSend = {
  repo: string;
  /** Sends the draft; resolves with an error message, or null when it worked. */
  send: (flagId: string, target: "issue" | "pr") => Promise<string | null>;
};

/**
 * "Send to GitHub" for a finished Do draft: pick issue or pull request, then
 * confirm. Nothing is sent before the second click.
 */
function SendToGitHub({ flag, github }: { flag: FlagView; github: GitHubSend | null }) {
  const [choice, setChoice] = useState<"issue" | "pr" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (flag.githubUrl) {
    return (
      <p className="mt-2 text-xs text-slate-600">
        Sent to GitHub:{" "}
        <a href={flag.githubUrl} target="_blank" rel="noreferrer" className="underline">
          {flag.githubUrl.replace("https://github.com/", "")}
        </a>
      </p>
    );
  }
  if (!github) return null;

  async function confirm() {
    if (!choice || !github) return;
    setBusy(true);
    setError(await github.send(flag.id, choice));
    setBusy(false);
    setChoice(null);
  }

  return (
    <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-slate-600">
      {choice === null ? (
        <>
          <span>Send to GitHub ({github.repo}):</span>
          <button type="button" onClick={() => setChoice("issue")} className="underline">
            as an issue
          </button>
          <button type="button" onClick={() => setChoice("pr")} className="underline">
            as a draft pull request
          </button>
        </>
      ) : (
        <>
          <span>
            {choice === "issue"
              ? `Create an issue in ${github.repo} with this draft?`
              : `Commit this draft to a new branch in ${github.repo} and open a draft pull request?`}
          </span>
          <button
            type="button"
            disabled={busy}
            onClick={confirm}
            className="rounded bg-slate-800 px-2 py-0.5 font-medium text-white disabled:opacity-50"
          >
            {busy ? "Sending…" : "Send"}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => setChoice(null)}
            className="underline"
          >
            Cancel
          </button>
        </>
      )}
      {error && (
        <p className="basis-full text-red-700" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function FlagCard(props: {
  flag: FlagView;
  github: GitHubSend | null;
  onSendNow: (flagId: string) => void;
}) {
  const { flag, github, onSendNow } = props;
  const [copied, setCopied] = useState(false);
  const style = KIND_STYLE[flag.kind];
  const waiting = flag.status === "queued" && flag.waitingUntilMs !== null;
  const now = useNow(waiting);
  const status = waiting
    ? `Listening ${Math.max(0, Math.ceil(((flag.waitingUntilMs ?? 0) - now) / 1000))} s more for the rest of the request…`
    : STATUS_TEXT[flag.status];

  async function copy() {
    if (!flag.result) return;
    await navigator.clipboard.writeText(flag.result);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  return (
    <li className="rounded border border-slate-200 bg-white p-3 shadow-sm">
      <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
        <span className={`rounded px-1.5 py-0.5 font-semibold ${style.badge}`}>{style.label}</span>
        <span>{flag.createdBy}</span>
        <span>
          {formatTime(flag.windowStartSec)}–{formatTime(flag.windowEndSec)}
        </span>
        {status && (
          <span className={flag.status === "failed" ? "text-red-700" : "animate-pulse"}>
            {status}
          </span>
        )}
        {waiting && (
          <button
            type="button"
            onClick={() => onSendNow(flag.id)}
            className="rounded border border-slate-300 px-1.5 py-0.5 font-medium text-slate-700"
            title="Skip the rest of the wait and draft from what has been said so far"
          >
            Send now
          </button>
        )}
        {flag.result && (
          <span className="ml-auto flex gap-3">
            <button type="button" onClick={copy} className="text-slate-600 underline">
              {copied ? "Copied" : "Copy"}
            </button>
            {flag.kind === "do" && flag.status === "done" && (
              <button
                type="button"
                onClick={() => download(flag.result ?? "", `draft-${flag.id.slice(0, 8)}.md`)}
                className="text-slate-600 underline"
              >
                Download
              </button>
            )}
          </span>
        )}
      </div>
      {flag.note && <p className="mt-1 text-sm italic text-slate-700">“{flag.note}”</p>}
      {flag.result && (
        <div className="mt-2 whitespace-pre-wrap break-words text-sm leading-relaxed">
          {flag.result}
        </div>
      )}
      {flag.error && <p className="mt-2 text-sm text-red-700">{flag.error}</p>}
      {flag.kind === "do" && flag.status === "done" && <SendToGitHub flag={flag} github={github} />}
      {flag.status === "done" && (
        <p className="mt-2 text-xs text-slate-400">
          {flag.model}
          {flag.latencyFirstTokenMs !== null &&
            ` · first text after ${(flag.latencyFirstTokenMs / 1000).toFixed(1)} s`}
          {flag.costCents !== null && ` · ${flag.costCents.toFixed(2)}¢`}
        </p>
      )}
    </li>
  );
}

/** The running summary, folded away until opened. */
function Summary({ text }: { text: string | null }) {
  return (
    <details className="border-b border-slate-200 bg-white px-4 py-2 text-sm">
      <summary className="cursor-pointer font-semibold text-slate-700">Meeting summary</summary>
      <div className="mt-2 whitespace-pre-wrap text-slate-700">
        {text ??
          "The summary appears after a few minutes of the meeting, and updates every ~3 minutes."}
      </div>
    </details>
  );
}

/** The summary, then all flags, newest first. */
export function FlagList(props: {
  flags: FlagView[];
  summary: string | null;
  /** Null for guests, or when GitHub isn't set up. */
  github: GitHubSend | null;
  /** "Send now" on a waiting Do flag. */
  onSendNow: (flagId: string) => void;
}) {
  const { flags, summary, github, onSendNow } = props;
  return (
    <aside className="flex min-h-0 flex-col border-slate-200 bg-slate-50 lg:w-[28rem] lg:border-l">
      <Summary text={summary} />
      <h2 className="border-b border-slate-200 px-4 py-2 text-sm font-semibold text-slate-700">
        Flags{" "}
        {flags.length > 0 && <span className="font-normal text-slate-500">({flags.length})</span>}
      </h2>
      <div className="flex-1 overflow-y-auto p-3">
        {flags.length === 0 ? (
          <p className="text-sm text-slate-400">
            No flags yet. Press A to ask AI about the last 30 s, or D to have it draft something.
          </p>
        ) : (
          <ul className="space-y-3">
            {[...flags].reverse().map((flag) => (
              <FlagCard key={flag.id} flag={flag} github={github} onSendNow={onSendNow} />
            ))}
          </ul>
        )}
      </div>
    </aside>
  );
}
