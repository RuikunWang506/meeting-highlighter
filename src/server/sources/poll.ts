// Polls a meeting bot's transcript (Attendee, Vexa) and sends only what changed.
//
// Polling needs no public URL, unlike webhooks, so it fits an app that runs on
// the user's own computer. Each poll returns the whole transcript so far; we
// remember what was already sent (by sourceKey) and send only new lines and
// lines whose text or finality changed. Ingest dedupes final lines anyway, so
// sending one twice is harmless, just wasteful.
import type { TranscriptLine } from "../../shared/transcript.js";

export type LinePollerOptions = {
  /** Fetches the transcript so far, already turned into TranscriptLines. */
  fetchLines: () => Promise<TranscriptLine[]>;
  /** Sends new or changed lines (to the server, or straight to ingest). */
  send: (lines: TranscriptLine[]) => Promise<void>;
  /** Time between polls. */
  intervalMs?: number;
  log: (message: string) => void;
};

export class LinePoller {
  // sourceKey → what we sent last ("final:" or "partial:" + text).
  private readonly sent = new Map<string, string>();
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private readonly options: LinePollerOptions) {}

  /** One poll. Returns how many lines were sent. */
  async tick(): Promise<number> {
    const lines = await this.options.fetchLines();
    const changed = lines.filter((line) => {
      const seen = this.sent.get(line.sourceKey);
      // A final line never goes back to partial.
      if (seen?.startsWith("final:")) return false;
      return seen !== `${line.isFinal ? "final" : "partial"}:${line.text}`;
    });
    if (changed.length === 0) return 0;
    // In time order, so the panel shows them in order.
    changed.sort((a, b) => a.startSec - b.startSec);
    await this.options.send(changed);
    for (const line of changed) {
      this.sent.set(line.sourceKey, `${line.isFinal ? "final" : "partial"}:${line.text}`);
    }
    return changed.length;
  }

  /** Polls until stop(). A failed poll is logged and retried on the next one. */
  start(): void {
    const intervalMs = this.options.intervalMs ?? 2000;
    const loop = async () => {
      if (this.running) return; // the previous poll is still going
      this.running = true;
      try {
        await this.tick();
      } catch (error) {
        this.options.log(`Polling the transcript failed: ${(error as Error).message}`);
      } finally {
        this.running = false;
      }
    };
    void loop();
    this.timer = setInterval(loop, intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

/** GET a JSON URL, with a clear error for the usual failures. */
export async function getJson(
  url: string,
  headers: Record<string, string>,
  fetchFn: typeof fetch = fetch,
): Promise<unknown> {
  const response = await fetchFn(url, { headers, signal: AbortSignal.timeout(10_000) });
  if (response.status === 401 || response.status === 403) {
    throw new Error(`${url} refused the API key (${response.status})`);
  }
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return response.json();
}
