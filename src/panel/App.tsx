import { Home } from "./Home.js";
import { MeetingPage } from "./MeetingPage.js";

// Two pages, chosen from the address, so no router library is needed:
//   /            start a meeting
//   /m/:id?t=…   a meeting's live panel (t is the meeting's secret token)
export function App() {
  const match = window.location.pathname.match(/^\/m\/([^/]+)\/?$/);
  const token = new URLSearchParams(window.location.search).get("t");
  if (match?.[1]) {
    if (!token) {
      return (
        <main className="mx-auto max-w-2xl p-6 text-slate-700">
          This link is missing its token (the <code>?t=…</code> part). Ask for the full link.
        </main>
      );
    }
    return <MeetingPage meetingId={decodeURIComponent(match[1])} token={token} />;
  }
  return <Home />;
}
