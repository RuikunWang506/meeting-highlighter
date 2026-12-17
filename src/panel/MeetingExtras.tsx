// Smaller parts of the meeting page: who is here (presence), the Share link,
// the consent message for the meeting chat, and the recap after the meeting.
import { useState } from "react";
import type { MeetingView, PresenceView } from "../shared/messages.js";
import { shareAction } from "./useMeeting.js";

/** Pasted into the meeting chat when capture starts, so everyone knows (CLAUDE.md, "Consent"). */
export const CONSENT_MESSAGE =
  "Heads-up: I'm transcribing this call on my own computer with Meeting Highlighter, so I can flag " +
  "moments and get AI help during the meeting. Audio stays on my computer and isn't saved; only the " +
  "parts I flag are sent to an AI service. Tell me if you'd rather I stop.";

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** A "Copy" button that says "Copied" for a moment. */
function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={async () => {
        if (await copyText(text)) {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        }
      }}
      className="rounded border border-current px-2 py-0.5 text-xs font-medium"
    >
      {copied ? "Copied" : label}
    </button>
  );
}

/** Names of the people with the panel open; a dot shows who is picking lines. */
export function Presence({ people }: { people: PresenceView[] }) {
  if (people.length === 0) return null;
  return (
    <ul className="flex flex-wrap items-center gap-1 text-xs" aria-label="People here">
      {people.map((person) => (
        <li
          key={person.id}
          className="flex items-center gap-1 rounded-full bg-slate-100 px-2 py-0.5 text-slate-700"
          title={person.selecting ? `${person.name} is selecting lines` : person.name}
        >
          {person.selecting && (
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-sky-500" />
          )}
          {person.name}
          {person.isOwner && <span className="text-slate-400">(host)</span>}
        </li>
      ))}
    </ul>
  );
}

/** The owner's Share control: turn the link on or off, and copy it. */
export function ShareControl(props: { meeting: MeetingView; token: string; disabled: boolean }) {
  const { meeting, token, disabled } = props;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function toggle() {
    setBusy(true);
    const result = await shareAction(meeting.id, token, meeting.shareUrl ? "DELETE" : "POST");
    setError("error" in result ? result.error : null);
    setBusy(false);
  }

  return (
    <>
      <button
        type="button"
        disabled={busy || disabled}
        onClick={toggle}
        className="rounded border border-slate-300 px-3 py-1.5 text-sm font-medium disabled:opacity-50"
      >
        {busy ? "…" : meeting.shareUrl ? "Stop sharing" : "Share"}
      </button>
      {error && (
        <p className="basis-full text-sm text-red-700" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

/** The share link and how to treat it, under the header while sharing is on. */
export function ShareBanner({ shareUrl }: { shareUrl: string }) {
  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-emerald-200 bg-emerald-50 px-4 py-2 text-sm text-emerald-900">
      <span className="font-medium">Share link:</span>
      <code className="max-w-full truncate text-xs">{shareUrl}</code>
      <CopyButton text={shareUrl} />
      <span className="text-xs text-emerald-800">
        Anyone with this link can see the transcript and flag, so treat it like a meeting password.
        It stops working when you stop sharing or end the meeting.
      </span>
    </div>
  );
}

/** Shown to the owner while capturing: a message to paste into the meeting chat. */
export function ConsentBanner({ meetingId }: { meetingId: string }) {
  const key = `meeting-highlighter:consent-dismissed:${meetingId}`;
  const [dismissed, setDismissed] = useState(() => sessionStorage.getItem(key) === "1");
  if (dismissed) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-amber-200 bg-amber-50 px-4 py-2 text-sm text-amber-900">
      <span>
        Nothing in the meeting shows that it's being transcribed. Let everyone know in the chat:
      </span>
      <CopyButton text={CONSENT_MESSAGE} label="Copy message" />
      <button
        type="button"
        onClick={() => {
          sessionStorage.setItem(key, "1");
          setDismissed(true);
        }}
        className="ml-auto text-xs underline"
      >
        Done
      </button>
    </div>
  );
}

/** After the meeting: the recap, fetched with the owner header (no token in any link). */
export function RecapBanner({ meetingId, token }: { meetingId: string; token: string }) {
  const [recap, setRecap] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function load(): Promise<string | null> {
    try {
      const response = await fetch(`/meetings/${encodeURIComponent(meetingId)}/recap`, {
        headers: { "x-owner-token": token },
      });
      if (!response.ok) throw new Error(`The server said ${response.status}`);
      setError(null);
      return await response.text();
    } catch (caught) {
      setError((caught as Error).message);
      return null;
    }
  }

  async function download() {
    const text = await load();
    if (text === null) return;
    const url = URL.createObjectURL(new Blob([text], { type: "text/markdown" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `meeting-recap-${meetingId}.md`;
    link.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="border-b border-slate-200 bg-slate-50 px-4 py-2 text-sm">
      <div className="flex flex-wrap items-center gap-3">
        <span>The meeting has ended. The recap lists every flag with its answer or draft.</span>
        <button
          type="button"
          className="font-medium underline"
          onClick={async () => setRecap(recap === null ? await load() : null)}
        >
          {recap === null ? "Show recap" : "Hide recap"}
        </button>
        <button type="button" className="font-medium underline" onClick={download}>
          Download recap (.md)
        </button>
        {error && <span className="text-red-700">{error}</span>}
      </div>
      {recap !== null && (
        <pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap rounded border border-slate-200 bg-white p-3 text-xs">
          {recap}
        </pre>
      )}
    </div>
  );
}
