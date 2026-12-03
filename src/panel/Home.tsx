import { useEffect, useState } from "react";
import type { CreateMeetingResponse } from "../shared/messages.js";
import type { HealthResponse } from "../shared/types.js";

export function Home() {
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [health, setHealth] = useState<HealthResponse | "unreachable" | null>(null);

  useEffect(() => {
    fetch("/health")
      .then((response) => response.json() as Promise<HealthResponse>)
      .then(setHealth)
      .catch(() => setHealth("unreachable"));
  }, []);

  async function createMeeting(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/meetings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(title.trim() ? { title: title.trim() } : {}),
      });
      if (!response.ok) throw new Error(`The server said ${response.status}`);
      const meeting = (await response.json()) as CreateMeetingResponse;
      // Go to the meeting's panel (the link includes its secret token).
      window.location.assign(meeting.panelPath);
    } catch (caught) {
      setError((caught as Error).message);
      setBusy(false);
    }
  }

  let status = "checking…";
  if (health === "unreachable") status = "server unreachable (is pnpm dev running?)";
  else if (health) status = health.ok ? "server ok" : "server ok, database down";

  return (
    <main className="mx-auto max-w-xl p-6 text-slate-900">
      <h1 className="text-2xl font-semibold">Meeting Highlighter</h1>
      <p className="mt-2 text-slate-600">
        A live transcript of your call, captured and transcribed on this Mac.
      </p>

      <form onSubmit={createMeeting} className="mt-8 flex gap-2">
        <input
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          placeholder="Meeting title (optional)"
          className="flex-1 rounded border border-slate-300 px-3 py-2"
        />
        <button
          type="submit"
          disabled={busy}
          className="rounded bg-slate-900 px-4 py-2 font-medium text-white disabled:opacity-50"
        >
          New meeting
        </button>
      </form>
      {error && <p className="mt-3 text-sm text-red-700">{error}</p>}

      <p className="mt-8 text-sm text-slate-500">
        To try it without a call: <code>pnpm replay fixtures/sample/standup.jsonl</code> prints a
        link to a replayed meeting.
      </p>
      <p className="mt-2 text-xs text-slate-400" data-testid="health">
        Status: {status}
      </p>
    </main>
  );
}
