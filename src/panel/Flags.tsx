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

function FlagCard({ flag }: { flag: FlagView }) {
  const [copied, setCopied] = useState(false);
  const style = KIND_STYLE[flag.kind];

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
        {STATUS_TEXT[flag.status] && (
          <span className={flag.status === "failed" ? "text-red-700" : "animate-pulse"}>
            {STATUS_TEXT[flag.status]}
          </span>
        )}
        {flag.result && (
          <button type="button" onClick={copy} className="ml-auto text-slate-600 underline">
            {copied ? "Copied" : "Copy"}
          </button>
        )}
      </div>
      {flag.note && <p className="mt-1 text-sm italic text-slate-700">“{flag.note}”</p>}
      {flag.result && (
        <div className="mt-2 whitespace-pre-wrap break-words text-sm leading-relaxed">
          {flag.result}
        </div>
      )}
      {flag.error && <p className="mt-2 text-sm text-red-700">{flag.error}</p>}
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

/** All flags, newest first. */
export function FlagList({ flags }: { flags: FlagView[] }) {
  return (
    <aside className="flex min-h-0 flex-col border-slate-200 bg-slate-50 lg:w-[28rem] lg:border-l">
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
              <FlagCard key={flag.id} flag={flag} />
            ))}
          </ul>
        )}
      </div>
    </aside>
  );
}
