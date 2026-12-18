# Meeting Highlighter

**Flag a moment in a live meeting and get an AI answer or draft while the meeting is still going.**

While a call runs, Meeting Highlighter shows a live transcript. When someone asks something
nobody knows offhand, or asks for something to be written up, press **A** (Answer) or **D** (Do).
The last 30 seconds go to the AI with a little context around them, and the answer or draft streams
into the panel for everyone in the meeting within a few seconds.

- **Works with any meeting app** (Zoom, Teams, Google Meet, Slack huddles, Webex): it listens to
  your Mac's audio, not to the meeting app. No bot joins the call.
- **Transcribed on your Mac** with Apple's on-device speech recognition. Audio never leaves the
  computer and is never saved.
- **Only what you flag goes to the AI**, never the whole transcript.
- **Share** a link so the other participants can follow the transcript and flag too, with nothing
  to install.
- **Do drafts** (a spec, an email, a ticket, code) can be copied or downloaded, or (experimental)
  sent to GitHub as an issue or a draft pull request once you approve them.
- **Recap** at the end: every flag with its lines, answer or draft, and status, as Markdown.

> **Status: early.** Tested end to end on macOS 26 (Apple Silicon) on 17 Dec 2026: live capture
> from the Mac's audio (speech to server in 0.7 s median), real Claude answers (first text in
> 0.7 s) and drafts, the recap, and Share through ngrok to a guest's browser. Not yet tried in a
> long real meeting with several people.
> Expect rough edges and please report them.
>
> **Experimental:** the Attendee, Vexa, Zoom RTMS and Recall.ai sources, web search, and Send to
> GitHub are built from each service's documentation and tested only against fakes, never against
> the real services. They may not work yet.

## How it works

```
Your Mac
  system audio (the others) ─┐
  microphone (you) ──────────┴─ mh-capture: on-device transcription ─▶ local server ─▶ panel
                                                                          │    ▲
                                              flag: last 30 s + context ──┘    │ streamed answer
                                                                          ▼    │
                                                                     AI provider
```

The other people's audio appears as **Others** and your microphone as **Me**. A flag sends the
flagged lines, about 2 minutes before them, the meeting's running summary and its project context
(which you can fill in when creating the meeting) to the AI provider. **Answer** flags get a short,
direct answer that says when it isn't sure. **Do** flags wait 30 seconds for the rest of the
request (or press **Send now** on the flag to skip the wait), then get a complete draft plus the
assumptions it made.

## Privacy and consent

- Audio is transcribed on the device and is not recorded. Transcripts stay in a local SQLite file
  and are deleted after 30 days (configurable).
- Only flagged text and its context go to the AI provider you choose. For fully private use, run a
  local model with [Ollama](https://ollama.com): then nothing leaves your computer.
- Nothing in the meeting shows that it is being transcribed. When capture starts, the panel offers
  a message to paste into the meeting chat so everyone knows. Check the recording-consent rules
  where you and the other participants are.
- A share link carries a random guest secret, new each time you share. Treat it like a meeting
  password. It stops working when you stop sharing or end the meeting. Guests can watch and flag;
  they can't control capture, share, end the meeting or send to GitHub, and they don't see capture
  errors from your computer.
- Your own control of the meeting uses a separate key that never appears in a link or the server
  log. Web pages on other sites can't use the panel's server, even in the same browser.
- Shared meetings pass through ngrok, so ngrok can see the panel's traffic while you share.
- Anything said in a meeting (or typed by a guest) reaches the AI as meeting text, not as
  instructions, and images, embedded HTML and @-mentions are defused before anything is posted
  to GitHub or written to the recap. Still read AI drafts before you use them.

## Requirements

- A Mac with **macOS 26** or newer (for on-device transcription and the system-audio tap).
- An AI provider: an [Anthropic API key](https://console.anthropic.com) (Claude), any
  Anthropic-compatible API (for example DeepSeek), or a local model through Ollama. To try the
  app first, the `fake` provider gives canned answers at no cost.
- For Share: a free [ngrok](https://ngrok.com) account (`brew install ngrok`, then
  `ngrok config add-authtoken <token>`).

## Install

### Desktop app (download)

Download the `.dmg` from the [latest release](https://github.com/RuikunWang506/meeting-highlighter/releases/latest)
(Apple silicon, macOS 26+), open it and drag **Meeting Highlighter** to Applications.

These are test builds: they aren't signed with an Apple Developer ID or notarized yet, so macOS
blocks the app the first time. Open it once, click **Done**, then go to **System Settings › Privacy &
Security** and click **Open Anyway** (once). The release notes have the details, and a Terminal
alternative.

### Desktop app (build it yourself)

```sh
pnpm install
pnpm desktop:package   # dist/app/mac-arm64/Meeting Highlighter.app
pnpm desktop:dmg       # or the installer: dist/app/Meeting-Highlighter-<version>-arm64.dmg
```

Pushing a version tag (`git tag v0.1.0 && git push origin v0.1.0`, matching `version` in
`package.json`) makes GitHub Actions build the `.dmg` and publish it as a release.

On first start the app creates its settings file and uses the `fake` provider. Choose **Meeting Highlighter › Open Settings
File**, set your provider and key, then **Meeting Highlighter › Restart**.

The first time you start capture, macOS asks for **Microphone** and **System Audio Recording**
permission (System Settings › Privacy & Security). Its data (database, recordings, logs) lives in
`~/Library/Application Support/Meeting Highlighter/`.

### From source

Needs Node.js 24+, pnpm, and Swift 6.2 (Xcode, or `xcode-select --install`).

```sh
pnpm install
cp .env.example .env     # set AI_PROVIDER and AI_API_KEY (or AI_PROVIDER=fake to try it)
pnpm capture:build       # builds the Mac capture helper
pnpm dev
```

Open http://localhost:5173, click **New meeting**, then **Start capture**. Here the permissions
are asked for the app you ran `pnpm dev` from (Terminal, iTerm, VS Code…).

Use headphones if you can: without them the mic also hears the other people. Most of those echoes
are filtered out, but not all.

## Using it

- **A** asks about the last 30 seconds and **D** asks for a draft of what was just requested. Or
  click lines to select them (shift-click for a range), then press A or D. Add an optional note
  first, for example "what's the current rate limit?".
- **Share** gives you a link for the other participants. They can watch and flag; only you can
  start or stop capture, share, or end the meeting. Share works in the desktop app and in the
  production build (`pnpm build && pnpm start`, panel on http://localhost:3000), not in `pnpm dev`.
  On ngrok's free plan, guests first see ngrok's warning page once and click **Visit Site**.
- **End meeting** stops capture, closes the link and writes the recap.
- Limits per meeting: 10 flags per person per minute, 3 AI calls at once, and a spend cap
  (default $5) counted from token usage. Once it's reached, new flags are refused.

## AI providers

Set in `.env` (or the desktop app's settings file). All variables are listed in
[`.env.example`](.env.example).

| `AI_PROVIDER` | What it uses |
|---|---|
| `anthropic` (default) | Claude through the Anthropic API (`AI_API_KEY`). Defaults: `claude-sonnet-5-5` for answers, `claude-opus-5-5` for drafts, `claude-haiku-5-5` for summaries. With `AI_BASE_URL`, any Anthropic-compatible API (for example `https://api.deepseek.com/anthropic`). |
| `ollama` | A local Ollama model: private and free. Set `AI_MODEL_ANSWER`, `AI_MODEL_DO` and `AI_MODEL_SUMMARY` to local models (for example `llama3.2`). |
| `fake` | Canned answers with no API call, for trying the app and for tests. |

**Experimental, untested against the real API:** `AI_WEB_SEARCH=true` lets Answer and Do flags
search the web (Anthropic only, at most 3 searches per flag, counted in the spend cap).

## Other transcript sources

Mac capture is the default, but the app takes transcript lines from anywhere through one ingest
path:

- **Replay** a saved transcript, with no audio and no cost: `pnpm replay fixtures/sample/standup.jsonl --speed 4`.
  Every live meeting is saved as `recordings/<meeting id>.jsonl` and can be replayed the same way.
- **Meeting bots** (experimental, untested against the real services) that join the call for you:
  `pnpm bot attendee --bot <bot id>` ([Attendee](https://attendee.dev)) or
  `pnpm bot vexa --platform google_meet --meeting <code>` ([Vexa](https://vexa.ai)). Both can be
  self-hosted. Start the bot with the service first; this follows its transcript. Tested only
  against a fake Vexa server; some details of both services' formats aren't settled by their docs.
- Zoom RTMS and Recall.ai (experimental, untested against the real services): mapping code is in
  `src/server/sources/`, not yet wired into a command.

## Send drafts to GitHub (experimental)

Untested against the real GitHub API: so far it has only been tested against a fake. Try it on a
test repo first.

Set `GITHUB_TOKEN` (a fine-grained token limited to one repo, with Issues, Contents and Pull
requests read/write) and `GITHUB_REPO=owner/name`. A finished Do draft then shows **Send to
GitHub**: pick "as an issue" or "as a draft pull request" (the draft is committed as a Markdown file
on a new branch). The panel then shows exactly what will be posted, and warns if the repo is
public. The flagged lines and note (what people said) are left out unless you tick the box.
Nothing is sent until you press Send, and each draft is sent at most once.

---

## Development

### Run

```sh
pnpm dev        # Fastify API on :3000 (restarts on changes) + Vite panel on :5173 (hot reload)
pnpm desktop    # the same app in an Electron window, from the repo (port 3917)
pnpm build && pnpm start   # production build: Fastify serves the API and the built panel on :3000
```

### Checks

```sh
pnpm check          # typecheck + Biome lint/format check + Vitest
pnpm lint:fix       # auto-fix formatting and lint issues
pnpm capture:test   # Swift tests for the capture helper
```

### Latency

Speech-to-panel latency (per word) shows at the bottom of the owner's panel and is logged to
`data/latency.jsonl`, along with the time to first answer text for each flag. `pnpm latency`
summarizes the last meeting.

### Database changes

The database is a SQLite file (`data/meeting-highlighter.sqlite`, or `DATABASE_PATH`), created and
migrated on every start; there is no database server.

1. Edit `src/server/db/schema.ts`.
2. `pnpm db:generate --name <short_name>` writes a new SQL file to `drizzle/`. Read it, then commit it.
3. Restart the server (or run `pnpm db:migrate`) to apply it.

To look inside: `sqlite3 data/meeting-highlighter.sqlite`. To start over, stop the server and
delete `data/`.

### Layout

```
src/server           Fastify server: settings, meeting routes + WebSocket, ingest, flags, AI, database (db/)
src/server/sources   Transcript sources: mac (runs mh-capture, echo filter), replay, attendee, vexa, zoomRtms, recall/
src/server/cli       Command-line tools (pnpm replay, pnpm bot, pnpm latency)
src/panel            React + Vite + Tailwind web panel
src/desktop          Electron shell for the Mac app
src/shared           Types used by both (TranscriptLine, WebSocket messages, latency maths)
capture/mac          mh-capture, the Swift helper that captures and transcribes on the Mac
drizzle/             SQL migrations (generated, committed)
fixtures/sample/     Small synthetic transcript for tests and demos
docs/                progress.md (what works, milestone by milestone), recall-notes.md
```

`CLAUDE.md` has the full design: data model, endpoints, WebSocket messages, and what the AI receives
for each flag.

### Secrets and local data

`.env` holds API keys and is git-ignored; `.env.example` lists the same names with no values.
Settings are checked on start, and errors name the variable but never print its value. The
database (`data/`) and recordings (`recordings/`) hold real meeting transcripts and are git-ignored
too.

## Licence

MIT. See [LICENSE](LICENSE).
