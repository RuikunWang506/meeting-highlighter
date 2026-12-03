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

## Next: M3

Answer flags end to end: last-30-s and line selection, streamed answers through a configurable AI
client (fake in tests until the API key has credit), first-token latency logging, prompt caching,
the rate limit and the spend cap.
