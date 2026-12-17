// Who this panel is, and the secret it proves it with.
//
// - The owner's link is /m/<id>#o=<owner token>. The fragment (#…) is never sent
//   to a server, so the owner token stays out of server and proxy logs. The panel
//   keeps it in this site's local storage, which other sites can't read, and
//   removes it from the address bar.
// - A guest's link (from Share) is /m/<id>?g=<guest token>.
export type PanelAuth = { role: "owner" | "guest"; token: string };

const storageKey = (meetingId: string) => `mh-owner:${meetingId}`;

type Where = { hash: string; search: string; pathname: string };
type KeyValueStore = Pick<Storage, "getItem" | "setItem">;

function localStore(): KeyValueStore | null {
  try {
    return window.localStorage;
  } catch {
    return null; // storage can be blocked; then the owner keeps the #o= link
  }
}

/** Reads the panel's key from the address (or, for the owner, from local storage). */
export function readPanelAuth(
  meetingId: string,
  where: Where = window.location,
  store: KeyValueStore | null = localStore(),
  replaceAddress: (url: string) => void = (url) => window.history.replaceState(null, "", url),
): PanelAuth | null {
  const fromLink = new URLSearchParams(where.hash.slice(1)).get("o");
  if (fromLink) {
    try {
      store?.setItem(storageKey(meetingId), fromLink);
      replaceAddress(where.pathname + where.search);
    } catch {
      // Not stored: the owner can keep using the link they have.
    }
    return { role: "owner", token: fromLink };
  }
  const stored = store?.getItem(storageKey(meetingId));
  if (stored) return { role: "owner", token: stored };
  const guest = new URLSearchParams(where.search).get("g");
  if (guest) return { role: "guest", token: guest };
  return null;
}

/** Headers for an owner-only request. JSON always, so the request can't be a simple cross-site one. */
export function ownerHeaders(token: string): Record<string, string> {
  return { "content-type": "application/json", "x-owner-token": token };
}
