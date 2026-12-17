import { readPanelAuth } from "./auth.js";
import { Home } from "./Home.js";
import { MeetingPage } from "./MeetingPage.js";

// Two pages, chosen from the address, so no router library is needed:
//   /                       start a meeting
//   /m/:id#o=… or ?g=…      a meeting's live panel (owner or guest link, see auth.ts)
export function App() {
  const match = window.location.pathname.match(/^\/m\/([^/]+)\/?$/);
  if (match?.[1]) {
    const meetingId = decodeURIComponent(match[1]);
    const auth = readPanelAuth(meetingId);
    if (!auth) {
      return (
        <main className="mx-auto max-w-2xl p-6 text-slate-700">
          This link is missing its key. Ask the host for the full share link (it ends in{" "}
          <code>?g=…</code>).
        </main>
      );
    }
    return <MeetingPage meetingId={meetingId} auth={auth} />;
  }
  return <Home />;
}
