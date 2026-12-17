# Meeting Highlighter (working title)

**Live highlight-to-agent for any meeting.** While a meeting is running, people flag moments in the live
transcript and tag them **Answer** (a question for AI) or **Do** (a task). Each flag goes to Claude with the
surrounding context, and the result streams back to everyone while the meeting is still going.

The product is the **highlight-to-agent layer**: the live panel, flags, and the Claude answers and drafts.
Getting the transcript is a pluggable input, not the product. Capture stays minimal and is built on existing
open-source pieces and the operating system's own APIs. We don't compete with full meeting recorders
(Meetily and others) on recording, transcription or summaries.

Repo location: `~/code/meeting-highlighter`. Planned to be open source later (MIT licence at release).

## Direction change (3 Dec 2026)

- Before: a Recall.ai bot joined the call. Now: **local capture on the user's own computer**, so there's no
  third-party meeting service and it works with any meeting app (Zoom, Teams, Meet, Slack huddles, Webex).
- Transcript sources sit behind one interface. Recall, a self-hosted bot (Attendee or Vexa) and Zoom RTMS become
  optional adapters later. The unfinished Recall code in `src/server/recall/` and `docs/recall-notes.md` are
  kept for that adapter. Don't delete them, and don't wire them in now.
- **SQLite replaces Postgres**, so end users can install it without Docker.

## Success criteria for the MVP

- A transcript line appears in the panel within about 2 seconds of being spoken (median), measured and logged.
- Answer flags: first answer text appears **under 3 seconds** after the flag (median), measured and logged.
- Works the same with Zoom, Teams, Google Meet and Slack huddles on the dev Mac, because it captures audio, not
  the meeting app.
- A full meeting can be replayed from a saved transcript file, with no live audio and no cost.
- A new user on a Mac can install and run it without Docker or a database server.

## MVP scope

1. A **Mac capture helper** records system audio (the other people) and the microphone (you), transcribes both on
   the device, and streams transcript lines to the server.
2. A web panel shows the live transcript. You flag moments and tag them Answer or Do. With **Share**, other
   participants open a secret link and can flag too. Everyone sees each other's flags live.
3. **Flagging has to be fast during a live call:**
   - One tap: **"Flag the last 30 s"** as Answer or Do (keyboard: `A` / `D`). This is the main way to flag.
   - Precise mode: select specific lines. Auto-scroll pauses while someone is selecting.
   - Optional note on any flag ("what's the current rate limit?").
4. **Answer** flags go to Claude right away, and the answer streams into the panel.
5. **Do** flags produce a *draft* (code, spec, doc, ticket text) that people can copy or download. In the MVP, Do
   never changes anything outside this app.
6. When the meeting ends: a recap of every flag, with its answer or draft and its status.

Not in the MVP: Windows or Linux capture, a packaged desktop installer, meeting bots, native in-meeting apps,
user accounts, actions on outside systems.

## Stack (decided)

| Layer | Choice | Why |
|---|---|---|
| Language | **TypeScript** for server and panel; **Swift** for the Mac capture helper only | One language for the app. Swift is the direct route to macOS audio and speech APIs. |
| Runtime | Node.js 24 or newer. The dev Mac has Node 25. Keep `"engines": { "node": ">=24" }`. | |
| Repo layout | One pnpm package: `src/server`, `src/panel`, `src/shared`, plus `capture/mac` (Swift package) | |
| Server | **Fastify** + `@fastify/websocket` | |
| Live updates | **WebSockets** | Two-way: transcript and answer tokens go out, flags and presence come in. |
| Database | **SQLite** (file in the app's data folder) + **Drizzle ORM** with drizzle-kit migrations | No Docker or database server for users. Drizzle keeps a Postgres option open for a hosted version. |
| Background work | In-process, with `p-limit` for concurrency | Flag status lives in the database. On startup, flags left `queued` or `running` are picked up again. |
| Panel | **React + Vite + Tailwind** | |
| Validation | **zod** | Settings, transcript lines from any source, API inputs, WebSocket messages. |
| AI | `@anthropic-ai/sdk` with streaming and prompt caching, provider configurable (see below) | |
| Mac capture | Swift CLI helper, macOS 26+: a **Core Audio process tap** for system audio, **AVAudioEngine** for the mic, Apple's on-device **SpeechAnalyzer / SpeechTranscriber** for transcription | On-device, free, no model download, low latency. System audio and mic are separate streams, so we get "Others" and "Me" as speakers for free. The tap (changed from ScreenCaptureKit on 3 Dec 2026) needs only System Audio Recording permission, not screen recording, and has no video stream. |
| Sharing the panel | A tunnel (ngrok is installed) started from the app when the user clicks Share | Other participants need no install. |
| Tests / lint | **Vitest**, **Biome**; `swift test` for the helper | |
| Packaging (later) | Decide in M5: Tauri or Electron shell around server + panel + helper, signed and notarized | Not needed to prove the product. |

## Transcript sources

Every source turns audio or meeting data into the same transcript lines and nothing else.

```ts
// src/shared/transcript.ts
type TranscriptLine = {
  source: "mac" | "replay" | "recall" | "attendee" | "zoom_rtms";
  sourceKey: string;        // unique per line within a meeting, for dedupe
  speaker: string;          // "Me", "Others", or a name when the source knows it
  text: string;
  startSec: number;         // seconds since the meeting started
  endSec: number;
  isFinal: boolean;         // partial lines update the live view only and are never stored
};
```

- The server accepts lines from a source through one ingest path (`src/server/ingest.ts`): validate with zod,
  store final lines (dedupe on `sourceKey`), broadcast to panels.
- **mac**: the server spawns `capture/mac`'s binary as a child process. The helper prints one JSON line per
  transcript event on stdout and logs to stderr. The server starts and stops it with the meeting.
- **replay**: `pnpm replay <file>` feeds a saved transcript (JSON lines) at real speed, or faster with
  `--speed 4`. Every live meeting also writes its lines to `recordings/<meeting>.jsonl` (git-ignored) so it can
  be replayed.
- Later adapters (M5+): recall (code in `src/server/recall/`, notes in `docs/recall-notes.md`), attendee,
  zoom_rtms. Each one maps its own events to `TranscriptLine`.

### Mac capture helper (`capture/mac`)

- Swift package that builds a CLI, `mh-capture`. Flags: `--meeting-id`, `--locale` (default `en-US`),
  `--no-mic`, `--no-system`.
- First, look for maintained open-source macOS system-audio capture code under MIT or Apache-2.0 (for example the
  capture parts of Meetily) and reuse it where it saves real work. Note what was reused and its licence in
  `capture/mac/README.md`. Otherwise write the small Core Audio tap + AVAudioEngine code directly.
- Two pipelines: system audio → transcriber → speaker "Others"; mic → transcriber → speaker "Me".
- System audio: a global Core Audio process tap (`CATapDescription`, excluding the helper itself) inside a private
  aggregate device. `NSAudioCaptureUsageDescription` is in an Info.plist embedded in the binary.
- Permissions: System Audio Recording (for system audio; listed under Privacy & Security > Screen & System Audio
  Recording), Microphone, and Speech Recognition if the API asks. They are granted to the app that started the
  server (e.g. Terminal), not to the helper. On a missing permission, print a clear JSON error line naming the
  permission and where to grant it, then exit with a non-zero code. The server shows that message in the panel.
  macOS has no public API to check System Audio Recording ahead of time and a denied tap records only exact
  silence, so the helper also asks TCC's private preflight call (if present) and warns when it has heard only
  exact silence for 10 s.
- Check the current Apple documentation for SpeechAnalyzer and Core Audio taps before writing code. Don't
  rely on memory for these APIs.
- Echo: when the user isn't on headphones, the mic also hears the speakers. Detect near-duplicate lines from both
  streams within a couple of seconds and keep the system-audio one. Recommend headphones in the panel.

## AI provider is configurable

All AI calls go through `src/server/ai.ts`, which uses `@anthropic-ai/sdk` with settings from `.env`:

- `AI_BASE_URL`: empty for Anthropic, or `https://api.deepseek.com/anthropic` for DeepSeek's Anthropic-compatible API
- `AI_API_KEY`
- `AI_MODEL_ANSWER`, `AI_MODEL_DO`, `AI_MODEL_SUMMARY`: defaults `claude-sonnet-5-5`, `claude-opus-5-5`,
  `claude-haiku-5-5`
- `AI_PRICES`: per-million-token prices for input, cached input and output for each model, used for the spend cap
  (the Claude defaults are built into `ai.ts`; this adds or overrides)
- `AI_PROVIDER`: `anthropic` (default), `ollama` (a local Ollama through its Anthropic-compatible API at
  `http://localhost:11434`: fully private, free, no caching) or `fake` (canned answers, no API call, no cost; for
  trying the app and tests)
- `AI_WEB_SEARCH`: `true` lets Answer and Do flags use Anthropic's web search tool (max 3 searches per flag,
  1¢ each, counted in the spend cap). Off by default; ignored for other providers.

Put the system prompt and the meeting's `project_context` first and mark them for prompt caching. On DeepSeek,
`cache_control` is ignored but repeated prompt beginnings are cached automatically; turn thinking off for Answer
flags; read usage from the final `message_delta`. Keep code provider-neutral in the MVP path. A local Ollama option
comes in M5 for fully private use.

## Architecture

```
Your Mac
  mh-capture (Swift) ── JSON lines on stdout ──▶ ingest ──▶ SQLite
    system audio → "Others"                         │
    mic          → "Me"                             ▼
                                               WebSocket ──▶ Panel (you, on localhost)
  replay file ───────────────────────────────▶ ingest      └─▶ Panel (others, through the Share tunnel)
                                                                   │ flag (last 30 s or selected lines)
                                                                   ▼
                      Claude API ◀── in-process worker ◀── create_flag over WebSocket
                          └─ streamed tokens ──▶ WebSocket ──▶ every panel
```

## Data model

- `meetings`: id, title, status, panel_token (the owner's secret), guest_token (new per Share, null when not
  shared), share_url, project_context, running_summary,
  summary_until_id (last line the summary covers), spend_cents (real), spend_cap_cents, started_at, ended_at
- `utterances`: id, meeting_id, source, source_key (unique per meeting), speaker, text, start_sec, end_sec
- `flags`: id, meeting_id, utterance_ids (JSON array), window_start_sec, window_end_sec, created_by (display
  name), kind (`answer` | `do`), mode (`last_30s` | `lines`), note, status (`queued` | `running` | `done` |
  `failed`), result, error, model, tokens_in, tokens_out, cached_tokens, cost_cents, latency_first_token_ms,
  created_at

Times are seconds since the meeting started.

## HTTP endpoints

- `POST /meetings` with an optional title, project context and spend cap. Creates the meeting and returns the panel
  link `/m/:id#o=<panel_token>` (in the fragment, so it is never sent to a server or logged; the panel moves it
  to local storage). It does not start capture.
- Owner calls send the token in the `X-Owner-Token` header (never in the URL) with a JSON body; other bodies get
  415. Requests whose `Origin` is another website, or with `Sec-Fetch-Site: cross-site`, get 403.
- `POST /meetings/:id/capture/start` and `/stop`: start or stop the Mac helper for that meeting.
- `POST /meetings/:id/share` and `DELETE /meetings/:id/share`: open or close the tunnel and return the share link.
- `POST /meetings/:id/end`: stop capture, close sharing, write the recap.
- `GET /meetings/:id/recap`: the recap as Markdown.
- `GET /health`

## WebSocket (`/m/:id/ws?o=<panel_token>` for the owner, `?g=<guest_token>` for guests; message types in `src/shared`)

- Server to panel: `snapshot` (everything on connect), `utterance`, `utterance_partial`, `utterance_dropped`
  (echo), `meeting` (status and spend changes), `flag_created`, `flag_status`, `answer_token`, `flag_refused`
  (to the sender only), `presence`, `capture_status`, `error`. Close codes: 4404 (wrong id or token, or not
  shared), 4403 (sharing stopped, or the upgrade came from another website's page).
- Panel to server: `create_flag` { kind, mode: `last_30s` | `lines`, utterance_ids?, note?, display_name },
  `presence` { display_name, selecting }, `latency_sample` (owner's panel only, per-word latency)

Only the meeting owner on localhost may start or stop capture, share or end the meeting. People using the share
link can view and flag only, and only while the meeting is shared. "Owner" means: the owner token, from an
allowed origin, on a connection from 127.0.0.1 with no `X-Forwarded-For` (ngrok adds it) and a localhost `Host`
header. Every response forbids framing (`frame-ancestors 'none'`, `X-Frame-Options: DENY`) and sends
`Referrer-Policy: no-referrer`. Share works only in production (the desktop app,
or `pnpm build && pnpm start`), where the tunnel points at Fastify serving the built panel. In development
(`pnpm dev`) Share is off with a message saying so, because the tunnel would expose Vite's dev server; Vite's
`server.fs.allow` stays limited to `src/` and `node_modules/` anyway.

## What Claude receives for each flag

- The flagged lines with speakers. For `last_30s`, the final lines in that time window.
- About 2 minutes of transcript before the flag (and, for Do, up to 30 s after it, so the full request is captured).
- The running summary, updated every ~3 minutes from new final lines only.
- The meeting's `project_context`: repo, goals, glossary.
- An instruction for the kind. Answer means a short, direct answer that says when it is unsure or when the
  transcript doesn't contain enough to answer. Do means a complete draft plus the assumptions it made.

Only flagged parts go to Claude, never the whole transcript on every line.

## Safety, privacy and cost

- **Audio never leaves the computer.** Transcription is on-device. Only flagged text and its context go to the AI
  provider.
- Raw audio is not saved. Transcripts stay in the local SQLite file and `recordings/`. A setting deletes them
  after 30 days.
- **Consent:** nothing in the meeting shows that it is being transcribed, so the panel shows a clear "Transcribing"
  state and, when capture starts, a one-click message the user can paste into the meeting chat to tell everyone.
- The share link carries only a random `guest_token`, new on every Share and cleared when sharing stops. It
  never carries the owner token. Treat the link like a meeting password, and close the tunnel when the meeting
  ends.
- Rate limits: at most 10 flags per minute per open panel (not per display name, which anyone can change), 30
  per minute from all of a meeting's guests together, 20 flags waiting or running per meeting, and 3 Claude calls
  running at once per meeting. At most 20 guest panels per meeting (more are closed with 4429); WebSocket messages
  are capped at 16 KiB and 20 per second per panel (more closes the panel with 1008); presence updates are sent
  at most every 250 ms.
- Per-meeting spend cap (default $5), counted from token usage. Once reached, new flags are refused with a clear
  message.
- Secrets (`AI_API_KEY`, and later any adapter keys) live in `.env` only. Commit `.env.example`, never `.env`.
  `recordings/`, `fixtures/` (except `fixtures/sample/`) and the SQLite file are git-ignored.

## Milestones

- **M0** (done, `8d77a18`): skeleton with Fastify, Vite panel, Drizzle, `/health`, settings, tests.
- **M1: new foundation.** Switch Postgres to SQLite (remove Docker Compose and `pg`), update the schema to the data
  model above with a new first migration, add `TranscriptLine` and the ingest path, `pnpm replay`, and a synthetic
  sample in `fixtures/sample/`. Tests for ingest, dedupe and replay. Move the unfinished Recall code from
  `src/server/recall/` to `src/server/sources/recall/` unchanged, exclude it from the build and tests until M5,
  and commit it so it isn't lost.
- **M2: live transcript.** The Mac capture helper (`capture/mac`) with both pipelines and the permission errors, the
  server spawning it, and the panel showing the live transcript (partials, speakers, auto-scroll). Measure
  speech-to-panel latency in a real call on the dev Mac.
- **M3: Answer flags end to end.** Last-30-s and line selection, streamed answers, latency logging, prompt caching,
  rate limit and spend cap.
- **M4: the rest of the MVP.** Do drafts, running summary, Share link through the tunnel, presence, shared flags,
  consent message, and the end-of-meeting recap.
- **M5 (toward open source):** packaged Mac app (signed, notarized), Windows capture, local Ollama option,
  source adapters (Recall, Attendee or Vexa, Zoom RTMS), web search switch, pushing Do drafts to GitHub after
  approval, public README and release. Done so far: Ollama, web search, the adapters' mapping code
  (`pnpm bot` for Attendee and Vexa), an unsigned Electron app (`pnpm desktop:package`; Electron was chosen
  in M5), GitHub drafts, the README and LICENSE. Left: signing and notarizing, Windows capture, and the
  release itself.

## How to work in this repo

- Before using any outside API (Apple's audio and speech APIs, Anthropic, a tunnel), check its current
  documentation. Don't rely on memory.
- Keep each milestone small, with tests. End each milestone with a short note in `docs/progress.md`: what works, how
  to try it, what's next.
- Commit at the end of each milestone, staging files by name (never `git add -A`).
- Work through the milestones continuously, without stopping between them. After each milestone: run
  `pnpm check`, update `docs/progress.md`, commit (staging files by name), and `git push` to `origin` (private).
- Only stop for things the owner must do personally: the live capture test (permissions and a real call), a real
  Claude API call (the API key has no credit yet: use a fake AI client in tests and keep going), or anything
  public or irreversible (making the repo public, a release, publishing, sending messages). Mark such steps as
  pending in `docs/progress.md` and continue with the rest.
- The owner is newer to TypeScript and Swift. Keep code plain and readable, and explain non-obvious patterns in
  short comments.
