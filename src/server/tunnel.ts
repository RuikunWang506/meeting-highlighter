// The Share link: an ngrok tunnel from a public https URL to the panel on this
// computer, so other participants can open the panel without installing anything.
//
// One tunnel serves every shared meeting (each meeting's link carries its own
// secret token). It is started on the first Share and stopped when no meeting
// is shared any more.
//
// We run the ngrok agent (`ngrok http <port>`) as a child process and read its
// JSON log on stdout. The line that announces the tunnel carries the public URL:
//   {"lvl":"info","msg":"started tunnel","url":"https://abc.ngrok-free.app",...}
// Traffic inspection is turned off (--inspect=false), so ngrok's local
// inspector doesn't keep copies of the meeting's requests.
import { type ChildProcess, spawn } from "node:child_process";
import { createInterface } from "node:readline";

export type TunnelOptions = {
  /** The ngrok binary. */
  command: string;
  /** Extra arguments before ours (tests use them to run a fake ngrok script). */
  args?: string[];
  /** The local port to forward to: where the panel is served. */
  port: number;
  log: (message: string) => void;
  /** How long to wait for the tunnel to come up. */
  timeoutMs?: number;
};

/** Thrown when the tunnel can't be opened. The message says what to do. */
export class TunnelError extends Error {}

/** What to tell the owner for the error ngrok printed. */
function explain(error: string): string {
  if (/authtoken|ERR_NGROK_4018|ERR_NGROK_105/i.test(error)) {
    return `ngrok needs your authtoken. Get it from https://dashboard.ngrok.com/get-started/your-authtoken and run: ngrok config add-authtoken <token>. (ngrok said: ${error})`;
  }
  if (/ERR_NGROK_108|simultaneous|limited to 1/i.test(error)) {
    return `Another ngrok agent is already running (the free plan allows one). Stop it and try again. (ngrok said: ${error})`;
  }
  return `ngrok could not open the tunnel: ${error}`;
}

export class Tunnel {
  private child: ChildProcess | null = null;
  private opening: Promise<string> | null = null;
  private publicUrl: string | null = null;

  constructor(private readonly options: TunnelOptions) {}

  /** The public URL while the tunnel is open. */
  get url(): string | null {
    return this.publicUrl;
  }

  /** Opens the tunnel (or reuses the open one) and resolves with its public URL. */
  open(): Promise<string> {
    if (this.publicUrl) return Promise.resolve(this.publicUrl);
    // Two Share clicks at once share one start.
    this.opening ??= this.start().finally(() => {
      this.opening = null;
    });
    return this.opening;
  }

  private start(): Promise<string> {
    const { command, port, log } = this.options;
    const args = [
      ...(this.options.args ?? []),
      "http",
      String(port),
      "--log",
      "stdout",
      "--log-format",
      "json",
      "--inspect=false",
    ];
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
      this.child = child;
      let settled = false;
      const fail = (message: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.kill();
        this.child = null;
        reject(new TunnelError(message));
      };
      const timer = setTimeout(
        () =>
          fail(
            "ngrok did not open a tunnel in time. Try again, or run `ngrok http` yourself to see why.",
          ),
        this.options.timeoutMs ?? 20_000,
      );

      child.on("error", (error: NodeJS.ErrnoException) => {
        fail(
          error.code === "ENOENT"
            ? "ngrok is not installed. Install it (brew install ngrok), then add your authtoken."
            : `Could not start ngrok: ${error.message}`,
        );
      });

      createInterface({ input: child.stdout }).on("line", (line) => {
        let record: { lvl?: string; msg?: string; url?: string; err?: string };
        try {
          record = JSON.parse(line);
        } catch {
          return; // not a JSON log line
        }
        if (!settled && typeof record.url === "string" && record.url.startsWith("https://")) {
          settled = true;
          clearTimeout(timer);
          this.publicUrl = record.url.replace(/\/$/, "");
          log(`Share tunnel open: ${this.publicUrl} → localhost:${port}`);
          resolve(this.publicUrl);
        } else if ((record.lvl === "eror" || record.lvl === "crit") && record.err) {
          // ngrok writes its level as "eror". Errors before the URL mean it failed.
          if (!settled) fail(explain(record.err));
          else log(`ngrok: ${record.err}`);
        }
      });
      createInterface({ input: child.stderr }).on("line", (line) => log(`ngrok: ${line}`));

      child.on("exit", (code) => {
        if (!settled) fail(`ngrok stopped before the tunnel opened (exit code ${code}).`);
        else if (this.child === child) {
          log(`Share tunnel closed (ngrok exit code ${code})`);
          this.child = null;
          this.publicUrl = null;
        }
      });
    });
  }

  /** Stops the tunnel. Shared links stop working at once. */
  async close(): Promise<void> {
    const child = this.child;
    this.child = null;
    this.publicUrl = null;
    if (!child || child.exitCode !== null) return;
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGTERM");
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 3000))]);
    if (child.exitCode === null) child.kill("SIGKILL");
    this.options.log("Share tunnel closed");
  }
}
