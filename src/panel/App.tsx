import { useEffect, useState } from "react";
import type { HealthResponse } from "../shared/types.js";

// M0 shell: shows that the panel loads and can reach the server through the
// Vite proxy. The live transcript arrives in M2.
export function App() {
  const [health, setHealth] = useState<HealthResponse | "unreachable" | null>(null);

  useEffect(() => {
    fetch("/health")
      .then((response) => response.json() as Promise<HealthResponse>)
      .then(setHealth)
      .catch(() => setHealth("unreachable"));
  }, []);

  let status = "checking…";
  if (health === "unreachable") status = "server unreachable";
  else if (health) status = health.ok ? "server ok, database up" : "server ok, database down";

  return (
    <main className="mx-auto max-w-2xl p-6 font-sans text-slate-900">
      <h1 className="text-2xl font-semibold">Meeting Highlighter</h1>
      <p className="mt-2 text-slate-600">The live transcript will appear here.</p>
      <p className="mt-6 text-sm">
        Status: <span data-testid="health">{status}</span>
      </p>
    </main>
  );
}
