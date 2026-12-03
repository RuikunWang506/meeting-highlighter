// Settings for the desktop app. No Electron imports here, so it can be tested
// with plain Vitest.
//
// The desktop app keeps everything in its own folder,
//   ~/Library/Application Support/Meeting Highlighter/
//     settings.env   the same keys as .env (AI provider, key, models, ...)
//     data/          the SQLite database and latency log
//     recordings/    transcript lines and recaps of each meeting
//     logs/          the server log
// so it works from any working directory, with no repo checkout.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";

/** Port of the desktop app's server. Not 3000, so it doesn't clash with `pnpm dev`. */
export const DESKTOP_PORT = 3917;

/** Written on first start, so the app runs right away with canned answers. */
export const SETTINGS_TEMPLATE = `# Meeting Highlighter settings. Same keys as .env.example in the repo.
# Edit this file, then choose Meeting Highlighter > Restart.

# "fake" gives canned answers with no AI call and no cost, for trying the app.
# Set AI_PROVIDER=anthropic and AI_API_KEY=... for real answers from Claude,
# or AI_PROVIDER=ollama for a local Ollama model (then set AI_MODEL_* to Ollama models).
AI_PROVIDER=fake
AI_API_KEY=
# AI_BASE_URL=https://api.deepseek.com/anthropic
# AI_MODEL_ANSWER=claude-sonnet-5-5
# AI_MODEL_DO=claude-opus-5-5
# AI_MODEL_SUMMARY=claude-haiku-5-5
# AI_WEB_SEARCH=false

# Spend cap per meeting, in cents (500 = $5).
# DEFAULT_SPEND_CAP_CENTS=500
# Delete transcripts after this many days.
# TRANSCRIPT_RETENTION_DAYS=30

# Push approved Do drafts to GitHub (a fine-grained token with access to the repo).
# GITHUB_TOKEN=
# GITHUB_REPO=owner/name
`;

export type DesktopPaths = {
  /** Electron's app.getPath("userData"). */
  userData: string;
  /** Electron's app.getAppPath(): the repo in development, the app bundle when packaged. */
  appPath: string;
  /** process.resourcesPath: Contents/Resources inside the packaged app. */
  resourcesPath: string;
  isPackaged: boolean;
};

export function settingsFile(paths: DesktopPaths): string {
  return join(paths.userData, "settings.env");
}

export function logFile(paths: DesktopPaths): string {
  return join(paths.userData, "logs", "server.log");
}

/** Where ngrok usually is. Apps started from Finder don't get the shell's PATH. */
const NGROK_PLACES = ["/opt/homebrew/bin/ngrok", "/usr/local/bin/ngrok"];

/**
 * The environment the server is started with: the app's own defaults, then
 * whatever settings.env sets (its values win).
 */
export function desktopEnv(
  paths: DesktopPaths,
  settingsText: string,
  exists: (path: string) => boolean = existsSync,
): NodeJS.ProcessEnv {
  const defaults: NodeJS.ProcessEnv = {
    NODE_ENV: "production",
    HOST: "127.0.0.1",
    PORT: String(DESKTOP_PORT),
    DATABASE_PATH: join(paths.userData, "data", "meeting-highlighter.sqlite"),
    RECORDINGS_DIR: join(paths.userData, "recordings"),
    // The capture helper is copied into the app bundle (see "extraResources"
    // in package.json); in development it's the one `pnpm capture:build` made.
    MAC_CAPTURE_BIN: paths.isPackaged
      ? join(paths.resourcesPath, "mh-capture")
      : join(paths.appPath, "capture/mac/.build/release/mh-capture"),
    NGROK_BIN: NGROK_PLACES.find((place) => exists(place)) ?? "ngrok",
  };
  // parseEnv reads KEY=value lines (and skips comments) the same way .env is read.
  return { ...defaults, ...parseEnv(settingsText) };
}
