# Progress

## M0: Skeleton (done, 2026-12-01)

**What works**

- One pnpm package: `src/server` (Fastify), `src/panel` (React + Vite + Tailwind), `src/shared`.
- zod-validated settings (`src/server/settings.ts`). Empty `.env` values count as "not set".
  Errors name the bad variable but never print its value. Recall settings are optional until M1.
  `.env.example` has the same variable names as `.env`, plus optional overrides commented out.
- Postgres 17 in Docker Compose on host port 5433, since a native Postgres already uses 5432 on the dev Mac.
- Drizzle schema for `meetings`, `utterances` and `flags`, and the first migration `drizzle/0000_init.sql`.
- `GET /health` returns `{ ok, db }`: 200 when Postgres answers, 503 when it doesn't.
  The server survives Postgres restarts and reconnects on its own.
- In dev, Vite proxies to Fastify. In production, Fastify serves `dist/panel` and returns
  `index.html` for `/m/*`.
- `pnpm check` passes: tsc, Biome, and Vitest with 8 tests (settings, health, panel serving).

**How to try it**

```sh
pnpm db:up && pnpm db:migrate && pnpm dev
# open http://localhost:5173  ->  "server ok, database up"
```

**Decisions and notes**

- Transcript times (`start_ts`, `end_ts`, `window_*_ts`) are float **seconds since recording start**.
  This matches Recall's real-time payload, which only has relative timestamps
  (see `docs/recall-notes.md` §4).
- `spend_cents` is a float, because one flag can cost a fraction of a cent.
- `pnpm db:migrate` runs drizzle-orm's migrator (`src/server/db/migrate.ts`) instead of
  `drizzle-kit migrate`, which exited with code 1 and no message even when the migration succeeded.
  `drizzle-kit generate` is still used to write the migrations.
- vitest is pinned to 4.x. vitest 5 doesn't list Node 25 as supported.
- Biome skips Markdown, so it won't reformat `CLAUDE.md` or the docs.
- `AI_PRICES` defaults to empty. Fill it in before M3, when the spend cap starts using it.

## M1: New foundation (done, 2026-12-03)

The project switched from a Recall.ai meeting bot to local capture on the user's Mac
(see "Direction change" in `CLAUDE.md`). M1 lays the base for that. Some M0 notes above
(Postgres, Docker, `*_ts` columns, Recall settings) no longer apply.

**What works**

- **SQLite instead of Postgres.** Docker Compose and `pg` are gone. The driver is `@libsql/client`
  with Drizzle (`drizzle-orm/libsql`). The database file is created at `data/meeting-highlighter.sqlite`
  (`DATABASE_PATH`) on first start, and migrations run on every start of the server, `pnpm replay`
  and `pnpm db:migrate`. WAL mode lets the server and a replay use the file at the same time.
- **New schema** following the data model in `CLAUDE.md`, as a new first migration `drizzle/0000_init.sql`:
  `meetings` (title, share_url, started_at, ...), `utterances` (source, source_key unique per meeting,
  start_sec, end_sec) and `flags` (utterance_ids as a JSON array, window_*_sec).
- **`TranscriptLine`** (`src/shared/transcript.ts`): the zod schema and type every source produces.
- **Ingest** (`src/server/ingest.ts`), the one path for all sources. It validates a line, writes it to
  `recordings/<meeting id>.jsonl`, stores final lines once per `sourceKey`, and tells listeners
  (`utterance` / `utterance_partial`, ready for the M2 WebSocket). Partial lines are never stored.
  Lines for an unknown meeting, or invalid lines, are refused and nothing is stored or recorded.
- **`pnpm replay <file> [--speed N]`** (`src/server/sources/replay.ts` and `src/server/cli/replay.ts`):
  creates a new meeting and feeds a transcript file through ingest. Each line is sent when its speech
  ended (`endSec`), divided by the speed; `--speed 0` means no waiting.
- **Synthetic sample** `fixtures/sample/standup.jsonl` (10 lines, 28 s): partials, "Me" and "Others",
  and one repeated line. Replaying it gives 6 stored, 1 duplicate, 3 partial.
- **Recall code parked** in `src/server/sources/recall/`, moved unchanged from `src/server/recall/` and
  `src/server/cli/replay.ts`, with its Recall-shaped sample in `sample/`. It is not wired in, and it is
  excluded from `tsc` and Vitest (Biome still checks it). Its `README.md` lists what's needed to revive it.
- `pnpm check` passes: tsc, Biome, and Vitest with 20 tests (settings, health, panel serving,
  ingest, replay). Ingest and replay tests run against a real in-memory SQLite database with the
  real migrations.

**How to try it**

```sh
pnpm replay fixtures/sample/standup.jsonl --speed 4
sqlite3 data/meeting-highlighter.sqlite "select speaker, start_sec, text from utterances"
pnpm dev   # http://localhost:5173 -> "server ok, database up"
```

**Decisions and notes**

- Meeting statuses are now `created`, `live`, `ended`. The bot-specific `joining` and `failed` are gone.
  Capture problems will be a separate `capture_status` (M2).
- Lines go to `recordings/` as they arrive, partials and repeats included, so a replay of a recording
  behaves like the live meeting did. Lines from the replay source aren't recorded again.
- Replay marks lines `source: "replay"`, whatever source recorded them, and runs on its own process
  (it doesn't need the server). M2 has to connect it to the live panel: either the replay runs
  inside the server like the Mac helper, or it sends lines to the server.
- `@libsql/client` over `better-sqlite3`: it ships prebuilt binaries that work across Node versions, so
  `pnpm install` needs no compiler and no approved build scripts. Node's built-in `node:sqlite` is
  still experimental in Node 25 and Drizzle 0.45 has no driver for it.
- Your local `.env` may still have `RECALL_*` lines. They're ignored now, and safe to delete.
- The old Docker Postgres container (`meeting-highlighter-postgres-1`) and its volume are no longer
  used. Remove them when you like: `docker rm -f meeting-highlighter-postgres-1` and
  `docker volume rm meeting-highlighter_pgdata`.

## M2: Live transcript (done except the live test, 2026-12-03)

**What works**

- **Mac capture helper `capture/mac` (`mh-capture`)**, Swift, macOS 26:
  - System audio ("Others") comes from a global **Core Audio process tap** in a private aggregate
    device. It was switched from ScreenCaptureKit, so screen recording permission isn't needed.
  - The microphone ("Me") comes from `AVAudioEngine`.
  - Each stream has its own on-device `SpeechAnalyzer` + `SpeechTranscriber`, giving partial
    results, final results and per-word times.
  - JSON events go to stdout and logs to stderr. Exit codes: 2 bad arguments, 3 missing permission, 4 other failure.
  - A missing permission gives a clear JSON error naming it and where to grant it. If system audio
    has been exact silence for 10 s, which is what a denied tap delivers, a `warning` says so.
  - `--system-file` / `--mic-file` play audio files as if they were live, needing no permissions.
  - 18 Swift tests: `pnpm capture:test`.
  - Details: `capture/mac/README.md`. No third-party code is copied; the README lists the references
    (AudioCap, audiotee, OpenOats, HushScribe).
- **Server**:
  - Meeting endpoints: `POST /meetings`, `/meetings/:id/capture/start|stop`, `/end`, `/lines` (used by
    replay) and `GET /meetings/:id/latency`.
  - The panel WebSocket `/m/:id/ws?t=` sends a snapshot on connect, then lines, partials, capture
    status and errors.
  - The server runs the helper for one meeting at a time. Helper times are moved to "seconds since the
    meeting started", and keys are prefixed per run.
  - Owner-only actions need a request from this computer that didn't come through a proxy (no
    `X-Forwarded-For`). Tokens are compared in constant time.
- **Echo filter** (`src/server/sources/echo.ts`): when the mic line mostly repeats a system-audio line
  from about the same time, the mic line is dropped (lines under 3 words must match fully) and its
  partial is removed from the panels.
- **Panel**:
  - Home has "New meeting". The meeting page has a live transcript: partials in grey italics replaced
    by final lines, "Me" and "Others" colours, and times.
  - Auto-scroll pauses while you scroll up or select text, with a "Jump to latest" button.
  - There are Start/Stop capture and End meeting buttons, a "Transcribing" indicator, permission errors
    and warnings with their fix, a headphones tip, and live latency stats.
- **Latency** is measured per word at three stages: helper, server and the owner's panel.
  It's logged to `data/latency.jsonl`, shown in the panel and summarized by `pnpm latency`.
- **Replay connects to the live panel**: with the server running, `pnpm replay` creates the meeting through
  the API, prints the panel link, posts each line and ends the meeting. Without it (or with `--offline`)
  it writes to the database directly, as before.
- `pnpm check` passes: 54 Vitest tests (latency maths, echo filter, the Mac source with a fake helper,
  meeting routes and WebSocket, panel state, plus the M1 tests).

**Measured so far (file mode: synthetic voices through the real helper, server and panel)**

- My run: per-word latency from speech to the owner's screen was median 753 ms, p90 1135 ms (35 words).
  The helper stage alone was median 684 ms.
- Owner's run: all 11 lines had the right speaker, word accuracy was about 97% ("webhooks" → "wet hooks",
  "spec" → "speck"), and helper → server latency was median 650 ms, p90 944 ms. No errors.

**Pending (owner): the live test in a real call.** It needs the System Audio Recording and Microphone
permissions for Terminal and a real Zoom/Meet/Teams/Slack call. Steps are in `README.md` ("Live transcript
from your Mac"); afterwards run `pnpm latency`. To confirm in that test:

- that the permission is given to Terminal when Terminal starts the server, which starts the helper;
- the exact name of the System Settings section ("System Audio Recording Only");
- whether the 10 s silence warning fires during a normal call;
- the echo filter without headphones.

**How to try it**

```sh
pnpm capture:build && pnpm dev                       # http://localhost:5173 → New meeting → Start capture
pnpm replay fixtures/sample/standup.jsonl --speed 4  # with pnpm dev running: prints a panel link
pnpm latency                                         # latency of the last live capture
```

To test without permissions, set `MAC_CAPTURE_ARGS=--system-file <file> --mic-file <file>` in `.env`.

**Decisions and notes**

- Added WebSocket messages beyond the original list: `snapshot`, `utterance_dropped`, `meeting` and
  `latency_sample` (now in `CLAUDE.md`). They are defined in `src/shared/messages.ts`.
- `TranscriptLine` gained an optional `wordEndsSec` (final lines only), used for latency and never stored.
- Apple's partial results carry no word times, so latency is measured per word: a word counts as shown
  in the first update that has that many words.
- A final result isn't guaranteed for every partial. A partial is promoted to final once the analyzer's
  `resultsFinalizationTime` has passed its end.
- The System Audio Recording check uses TCC's private `TCCAccessPreflight`, loaded at run time. If it's
  missing, nothing breaks: macOS asks on the first start. There is no public API for this check.
- If the output device changes mid-meeting (e.g. headphones plugged in), the tap's aggregate device keeps
  the old clock device. Stop and start capture if system audio stops.
- The tunnel caveat for M4: owner checks rely on `X-Forwarded-For`, which ngrok adds. Keep that true.

## M3: Answer flags end to end (3 Dec 2026)

**What works**

- **Flagging** over the panel WebSocket (`create_flag`), by anyone with the panel link:
  - "Last 30 s": the 30 s up to the latest thing said, using the transcript's own clock (so it also works
    for fast replays and after a pause). It includes lines still being spoken, marked as such for Claude.
  - Selected lines: click lines, shift-click for a range. Auto-scroll pauses while lines are selected.
  - Keys `A` / `D`, buttons, an optional note (Enter in the note flags as Answer), and a display name
    remembered in the browser.
- **The AI call** (`src/server/ai.ts`, `src/server/prompt.ts`, `src/server/flags.ts`):
  - Claude gets the flagged lines, about 2 minutes before them (for Do, also 30 s after), the running
    summary (filled in from M4), the note and an instruction for the kind. The project context goes in the
    system prompt.
  - Prompt caching: the system prompt and the project context are marked `cache_control`; the per-flag
    content comes after them, so the cached beginning is the same for every flag in a meeting.
  - Anthropic: `effort` low for Answer, high for Do (the current models can't turn thinking off), and
    server-side refusal fallback (`fallbacks: "default"`). With `AI_BASE_URL` set (DeepSeek), only standard
    fields are sent, with thinking off for Answer.
  - Answers stream to every panel (`answer_token`), then `flag_status` with the result, tokens, cost and
    time to first text. Failures show a readable reason (bad key, no credit, rate limited, refusal…).
- **Limits**: 10 flags per person per minute (address + display name), 3 AI calls at once per meeting
  (`p-limit`; the rest wait as "queued"), and the spend cap. Cost is computed from token usage
  (cache reads and writes included) and added to `meetings.spend_cents`; the owner sees "AI $x of $5.00".
  Unknown models are charged at the highest known price.
- **Restart-safe**: flags left `queued` or `running` are run again on start.
- **Latency**: time from the flag reaching the server to the first answer text is stored per flag, logged to
  `data/latency.jsonl` (stage `answer`), shown on each flag card and in `pnpm latency`.
- **`AI_PROVIDER=fake`**: canned answers that quote the flagged lines, no API call, no cost, no key needed.
  Used by all tests and for trying the app.
- New migration `0001`: `flags.mode`, `flags.error`, `flags.cost_cents`.
- `pnpm check` passes: 83 Vitest tests (new: AI request building and pricing, prompt, the flag service
  with selection, rate limit, spend cap, concurrency, failure and resume, panel flag state, and the
  WebSocket flow end to end).

**Tried in the browser (fake AI)**: "Answer last 30 s" with the A key and "Do 2 selected lines" with a note,
on the sample standup. Both streamed into the Flags list; flagged lines are coloured; the selection
cleared after flagging. Found and fixed: shift-click extended a text selection instead of selecting lines.

**Pending (owner): a real Claude call.** The API key has no credit yet. With credit:

1. In `.env`, set `AI_API_KEY` and remove `AI_PROVIDER=fake` (if set).
2. `pnpm dev`, create a meeting with some project context, then `pnpm replay fixtures/sample/standup.jsonl`
   with the server running and press A while lines arrive.
3. Check the flag card: first text under 3 s, and a cost. Flag again: the server log line
   ("… cached tokens …") should show cached tokens once the system prompt + context are long enough to
   cache (Anthropic caches only prompts above a minimum length, about 1–4k tokens depending on the model).
4. `pnpm latency` shows the `answer` median (target: under 3000 ms).

**Decisions and notes**

- New messages: `flag_refused` (to the sender only) and `MeetingView` now carries `spendCents` and
  `spendCapCents`. `CLAUDE.md` is updated.
- "Last 30 s" flags store their window and re-read it when they run, so a line finalized just after the
  click is included.
- The first-token latency is measured on the server (flag received → first text sent). The panel adds only
  the local WebSocket hop on top.
- Do flags already run (with Opus and the 30 s after), but start right away; M4 adds the wait for the 30 s
  after the flag and the draft view.

## M4: the rest of the MVP (3 Dec 2026)

**What works**

- **Do drafts**: a Do flag waits 30 s (the panel counts down "Listening … s more") so Claude also gets the
  rest of the request, then runs on the Do model with the 30 s after the flag. Ending the meeting runs waiting
  Do flags at once. Drafts can be copied or downloaded as `.md`.
- **Running summary** (`src/server/summary.ts`): every ~3 minutes for live meetings, from the lines since the
  last update only (`meetings.summary_until_id`, migration `0002`), on the summary model, counted toward the
  spend cap. Shown in the panel ("Meeting summary"), sent with every flag, updated once more at the end.
- **Share** (`src/server/tunnel.ts`): `POST /meetings/:id/share` starts `ngrok http <panel port> --log stdout
  --log-format json --inspect=false` (one tunnel for all shared meetings) and reads the public URL from its
  log; `DELETE` turns it off and stops ngrok once no meeting is shared. Clear messages for a missing ngrok or
  authtoken.
- **Guest access**: guests need the token *and* a shared meeting. Stopping sharing or ending the meeting
  disconnects them (close code 4403) and refuses them from then on. The owner check now also requires a
  localhost `Host` header, on top of the loopback address and no `X-Forwarded-For`.
- **Vite hardening for the tunnel**: `server.fs.allow` limited to `src/` and `node_modules/` (plus
  `data/`, `recordings/`, `*.sqlite*` and `.env*` denied); ngrok host names allowed. Checked with curl: the
  database file and `package.json` give 403, an unknown host gives 403, an ngrok host is served, and a tunnel
  request to an owner route through the Vite proxy gives 403.
- **Presence**: each panel sends its name and whether it is selecting lines; everyone sees who is here, with a
  dot for people picking lines.
- **Shared flags**: everyone in the meeting sees every flag and answer live (from M3).
- **Consent message**: while capture is live, the owner gets a one-click message to paste into the meeting chat.
- **Recap** (`src/server/recap.ts`): `GET /meetings/:id/recap` (Markdown; `?download=1` as a file). Ending the
  meeting stops capture, closes sharing, runs waiting flags, updates the summary, waits for running flags (up to
  2 minutes) and writes `recordings/<meeting id>.recap.md`. The panel shows "Open recap" / "Download recap".
- **Retention**: meetings older than `TRANSCRIPT_RETENTION_DAYS` (default 30) are deleted with their lines,
  flags, recording and recap, on start and daily.
- `pnpm check` passes: 96 Vitest tests (new: tunnel with a fake ngrok, share and guest access, presence, Do
  wait, summary, recap, retention, host check).

**Tried in the browser (fake AI, a fake ngrok script, the fake capture helper)**: Share showed the link and
"Stop sharing"; presence showed "Host (host)"; a Do flag counted down, and End meeting ran it at once, closed
the tunnel, showed the recap links and wrote the recap file with the final summary; the consent banner showed
while transcribing. Fixed: the share link box pushed the header buttons onto a second line.

**Pending (owner)**

- **A real Share test.** It needs your ngrok account (`ngrok config add-authtoken <token>` once), and it makes
  the panel reachable from the internet while sharing is on, so it is yours to run. Share works only in
  production (since the follow-up after M5), so: `pnpm build && pnpm start` (or the desktop app), open
  http://localhost:3000, open a meeting,
  click Share, open the link on your phone (not on wifi), check you can flag but see no capture or End buttons,
  then Stop sharing and check the phone is disconnected. On ngrok's free plan, visitors first see an ngrok
  warning page; they click through once.
- A real Claude call (from M3) and the live capture test (from M2).

**Decisions and notes**

- One tunnel serves every shared meeting; each link carries its meeting's token, and only shared meetings
  accept guests.
- In development the tunnel points at Vite (the panel), which proxies the API and WebSocket to Fastify and
  passes `Host` and `X-Forwarded-For` through unchanged; in production at Fastify, which serves only
  `dist/panel`.
- The rate-limit key behind the tunnel is the real address from `X-Forwarded-For` plus the display name.
- The recap is built from the database on request, so it is never out of date; the file is a copy for keeping.

## M5, part 1: private and optional pieces (3 Dec 2026)

Only the parts that are neither public nor irreversible.

**What works**

- **Local Ollama option** (`AI_PROVIDER=ollama`): Ollama's Anthropic-compatible `/v1/messages`
  (checked in Ollama's docs) through the same client, with standard fields only (Ollama has no prompt
  caching, so no `cache_control`). Local models cost nothing. Settings refuse Claude model names with this
  provider. **Tried for real** with the local `llama3.2` (Ollama 0.17): an Answer prompt streamed a correct
  answer ("429 Too Many Requests"); first text after 5.8 s cold (model loading), **288–310 ms warm**.
- **Web search switch** (`AI_WEB_SEARCH=true`, off by default): Answer and Do flags on Anthropic get the
  `web_search_20260209` tool (max 3 searches), searches cost 1¢ each in the spend cap, and a paused turn
  (`pause_turn`) is continued up to 3 times. Not tried against the real API (no credit yet).
- **Recall adapter core**: `recallEventToLine` maps Recall transcript events to `TranscriptLine`s and is
  tested by feeding the saved Recall sample through ingest. `events.ts` compiles and is tested again. The
  webhook route stays parked (it needs a public URL, a Recall account and its secret).
- `pnpm check` passes: 108 Vitest tests.

**Not done in part 1**: packaging, Windows capture, the Attendee/Vexa and Zoom RTMS adapters, pushing Do drafts
to GitHub, and the public README. All but Windows capture were done in part 2, after the owner agreed to go
ahead.

## M5, part 2: desktop app, bot adapters, GitHub, README (3 Dec 2026)

**What works**

- **Desktop app (Electron 45, electron-builder 26).** Electron was chosen over Tauri because the server
  is Node: Electron's main process runs it unchanged (`startServer()` in `src/server/start.ts`, now
  shared with `pnpm dev`), and Tauri would need Node bundled in separately. `pnpm desktop` runs it from
  the repo; `pnpm desktop:package` builds `dist/app/mac-arm64/Meeting Highlighter.app` (312 MB) with the
  capture helper in `Contents/Resources/mh-capture`, the usage descriptions for Microphone, System Audio
  Recording and Speech Recognition in its Info.plist, and an ad-hoc signature (no Developer ID).
  Settings, database, recordings and the server log live in `~/Library/Application Support/Meeting
  Highlighter/`. On first start it writes `settings.env` with `AI_PROVIDER=fake`. The app menu has
  Open Settings File / Open Data Folder / Open Server Log / Restart. Port 3917, so it doesn't clash with
  `pnpm dev`. ngrok is found in Homebrew's folders (apps opened from Finder don't get the shell's PATH).
  **Tried**: the packaged app started, `/health` was up, the panel loaded, a meeting was created, and
  Quit stopped the server and freed the port.
- **Meeting-bot adapters**, checked against each service's docs:
  - `pnpm bot attendee --bot <id>` and `pnpm bot vexa --platform <p> --meeting <code>` poll the bot's
    transcript every 2 s and send new or changed lines to the running server, so no public URL or
    webhook is needed. Vexa drafts (`completed: false`) become partial lines. **Tried** against a fake
    Vexa server: a draft line was replaced by its confirmed text, a line with no speaker came through as
    "Unknown", and Ctrl+C ended the meeting.
  - Attendee webhook mapping and signature check are there too (for a later webhook route).
  - Zoom RTMS: webhook signature and URL-validation answer (both documented exactly), and the mapping of
    the SDK's `onTranscriptData` callback to lines. Not wired: it needs a Zoom app with RTMS and the
    `@zoom/rtms` SDK.
- **Send Do drafts to GitHub.** With `GITHUB_TOKEN` and `GITHUB_REPO`, a finished Do draft shows "Send to
  GitHub" to the owner: as an issue, or as a draft pull request (the draft committed as
  `meeting-drafts/<date>-<slug>.md` on a new branch from the default branch; a normal pull request if the
  plan has no draft PRs). Two clicks (choose, then confirm); owner on localhost only; each draft at most
  once; the link shows on the flag for everyone and in the recap. GitHub REST API version 2026-03-10.
  **Tried** in the browser up to the confirm step (nothing sent). The API calls are tested against a fake.
- **Public README** rewritten for users first (what it is, privacy and consent, install, providers,
  sources, GitHub), with the developer notes below. `LICENSE` (MIT) added, as planned in CLAUDE.md.
- `pnpm check` passes: 131 Vitest tests.

**Not done**

- **Windows capture**: can't be built or run on this Mac.
- **Signing and notarizing** the app: needs the owner's Apple Developer account.

**Decisions and notes**

- Attendee and Vexa are polled rather than called back by webhook: polling works from a laptop with no
  public URL, which fits the app.
- Unclear in the docs, and handled both ways or guessed: Attendee's `transcription` is a string in one
  example and an object in another, and its `timestamp_ms` doesn't say from when; whether a Vexa draft and
  its confirmation share a `segment_id`; the unit of Zoom RTMS timestamps (`rtmsTimeToSec` guesses by
  size). Check these against real meetings.
- `electron` 45 has no install script, so `pnpm desktop` and `pnpm desktop:package` run
  `pnpm desktop:setup` (Electron's own `install.js`) first to fetch the Electron binary.

## After M5: CI, docs, Share, Send now (3 Dec 2026)

- **CI** (`.github/workflows/ci.yml`): on pushes to main and pull requests, `pnpm check` on Linux (Node 24,
  pnpm 12.25.1 installed with npm because pnpm/action-setup doesn't document pnpm 12), and `swift build` +
  `swift test` of the capture helper on `macos-26` (Xcode 26.6 by default). The first run happens on this
  push; macOS runners can queue for a while.
- **README** marks the Attendee, Vexa, Zoom RTMS and Recall sources, web search and Send to GitHub as
  experimental: built from the docs, tested only against fakes.
- **Share only in production** (the desktop app, or `pnpm build && pnpm start`). In `pnpm dev` there is no
  tunnel and Share answers with where it works, because the tunnel would have exposed Vite's dev server.
  Vite no longer allows ngrok host names.
- **Send now** on a Do flag that's still waiting skips the rest of the 30 s (anyone in the meeting can
  press it; it only shortens the wait). Tried in the browser with fake AI: the countdown went away and
  the draft came back at once.
- `pnpm check` passes: 133 Vitest tests.

## Real-world tests (17 Dec 2026)

Run on the dev Mac (macOS 26.6, Apple Silicon) with the current `main`.

- **Real Claude (M3, M4).** Test server with its own database, the sample standup replayed, one Answer
  and one Do flag sent over the WebSocket like a panel would:
  - Answer on `claude-sonnet-5-5`: first text after **677 ms** (target under 3 s), done in 3.6 s, 0.5¢.
    It answered the note, said what the transcript couldn't tell it, and didn't invent numbers.
  - Do on `claude-opus-5-5` (with Send now): first text after 1.7 s, done in 11 s, 2.4¢. A complete
    GitHub issue with open values marked TBD.
  - Running summary updated at the end (0.02¢); the recap file has the summary, both flags and the
    cost ($0.03 in all). `GET /recap` right after `/end` can still show "No summary yet", because the
    meeting finishes in the background; the file written a moment later is complete.
  - Prompt caching: 0 cached tokens, as expected: the cached prefix is below Anthropic's minimum.
- **Live capture (M2) in the packaged desktop app**, rebuilt from `main`. Speech played through the
  speakers with `afplay`; no headphones:
  - System audio ("Others"): 4 of 4 sentences, correct speaker; "webhooks" heard as "wet hooks".
  - Mic ("Me"): picked up the speakers (3 partial lines); the echo filter dropped them as echoes, as
    designed. A person talking into the mic is still untested.
  - Latency, speech to server: median **705 ms**, p90 1063 ms (44 words).
  - macOS didn't prompt: Meeting Highlighter already had its microphone and audio permissions.
- **Share (M4)** in the packaged desktop app, with the owner's ngrok account (free plan):
  - Turning Share on returned an `ngrok-free.dev` link. Through it, from outside: the panel page loads;
    every owner route (`capture/start`, `end`, `POST /meetings`, `DELETE share`, `latency`) gives 403;
    a wrong token gives 404.
  - A guest WebSocket through the tunnel gets `isOwner: false`, the transcript, and can flag; the
    answer streams back.
  - In a real browser (the Claude desktop app's browser, going out through ngrok's public address):
    ngrok's one-time warning page, then the panel marked "Guest", "Receiving lines", no capture,
    Share or End buttons; pressing A created a flag and its answer streamed in.
  - Stop sharing: the guest's connection closed (4403) and the panel said "The host stopped sharing
    this meeting"; the link then gave 404. With no meeting shared, the app stopped ngrok.
  - A cloud browser behind an HTTP proxy loaded the page but its WebSocket never reached the app: that
    proxy's limit, not the app's (the same link worked from a normal browser).
  - Cloudflare quick tunnels (`cloudflared tunnel --url`, no account) were also tried three times as an
    account-free option: each registered, but its `trycloudflare.com` name never resolved (NXDOMAIN,
    also over DNS-over-HTTPS, for 3+ minutes). Not adopted; Share stays on ngrok.

## Security review and fixes (17 Dec 2026)

An independent review (a separate agent reading the code at bb37e71, without the build history) found
one high, three medium and eight low issues. All confirmed ones are fixed, each with tests (176 in all):

- **High (H1):** any web page in the owner's browser could act as the owner, because the share link's
  token was also the owner's. Now the owner key travels only in a header (and the owner's own
  WebSocket), the owner's link keeps it in the URL fragment, share links carry a separate guest key that
  changes on every Share, requests and WebSockets from other websites are refused, owner POSTs must be
  JSON, and no page can be framed.
- **Medium:** flag limits are per open panel with a meeting-wide guest budget and a queue cap (M1);
  WebSocket messages are capped in size and rate, guest panels per meeting are capped, presence is
  batched (M2); Send to GitHub previews the exact post, warns on public repos, makes the meeting lines
  opt-in, and meeting text is defused in posts, the recap and the prompt (M3).
- **Low:** tokens redacted from logs and kept out of Referers (L1); the guest key rotates (L2); deleted
  transcripts are overwritten and old latency samples pruned (L3); parallel AI calls reserve their
  worst-case cost against the cap (L4); desktop opens only web links and denies window permissions
  (L5); owner detection needs the key (L6); guests don't see capture errors (L7); the tunnel uses the
  server's own port (L8); the 1000-line cap works (I1); the recap is sandboxed (I5); CI actions are
  pinned to commits without stored credentials (I6).
- Not changed: Electron fuses and the hardened runtime come with signing and notarizing (still to do).

Checked live after the fixes, in the built app: owner panel, reload, flag, end, recap; a guest through
the real ngrok tunnel could watch and flag but had no owner controls, and was cut off when sharing
stopped. The old `?t=` link and a request from another origin were refused, and the owner key was not in
the server log.

## Still pending for the owner

1. A real meeting with other people, to check the mic path with a live voice and the panel latency.
2. Optional, with accounts: a real Attendee or Vexa bot (`pnpm bot …`), a real "Send to GitHub" with a
   fine-grained token on a test repo.
3. For a wider release: an Apple Developer account for signing and notarizing (then also Electron
   fuses and the hardened runtime). Unsigned test releases (.dmg) are published from version tags
   since v0.1.0 (18 Dec 2026).
