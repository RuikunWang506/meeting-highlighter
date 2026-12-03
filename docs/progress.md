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

## Next: M2

Live transcript from the Mac:

1. Before writing Swift, check Apple's current docs for SpeechAnalyzer / SpeechTranscriber and
   ScreenCaptureKit audio, and look for MIT/Apache-2.0 macOS system-audio capture code to reuse.
2. `capture/mac` (`mh-capture`): system audio → "Others", mic → "Me", JSON lines on stdout,
   clear permission errors.
3. The server spawns it per meeting and pipes its lines into ingest. Echo dedupe between the two streams.
4. WebSocket and panel: live transcript with partials, speakers and auto-scroll. Connect replays too.
5. Measure speech-to-panel latency in a real call on the dev Mac.
