# Meeting Highlighter

Flag moments in a live meeting transcript as **Answer** (ask Claude) or **Do**
(get a draft), and see results stream back during the call. The transcript comes
from your own Mac (system audio and microphone, transcribed on the device), so it
works with any meeting app. See `CLAUDE.md` for the full plan and
`docs/progress.md` for what works today.

## Requirements

- Node.js 24 or newer (`node --version`)
- pnpm (`pnpm --version`)

No Docker or database server: the database is a SQLite file the app creates itself.

## Setup

```sh
pnpm install
cp .env.example .env        # then fill in AI_API_KEY
```

The database is created at `data/meeting-highlighter.sqlite` on first start
(set `DATABASE_PATH` in `.env` to use another file). Migrations run on every start.

## Run in development

```sh
pnpm dev
```

This starts two processes:

- Fastify API on http://127.0.0.1:3000 (restarts on file changes)
- Vite panel on http://localhost:5173 (hot reload). It forwards `/health`,
  `/meetings` and the panel WebSocket to Fastify.

Open http://localhost:5173. It should say "server ok, database up".
Or check the API directly: `curl localhost:3000/health`.

## Replay a transcript

```sh
pnpm replay fixtures/sample/standup.jsonl            # real speed (about 28 s)
pnpm replay fixtures/sample/standup.jsonl --speed 4  # 4x faster; --speed 0 = no waiting
```

Each replay creates a new meeting in the database and feeds the lines through
the same ingest path as live capture. A file has one transcript line per line
(JSON, see `src/shared/transcript.ts`). Live meetings are saved in that format to
`recordings/<meeting id>.jsonl`, so any of them can be replayed.

## Run the production build locally

```sh
pnpm build    # builds the panel into dist/panel
pnpm start    # Fastify serves the API and the built panel on port 3000
```

## Checks

```sh
pnpm check        # typecheck + Biome lint/format check + Vitest
pnpm test         # tests only
pnpm lint:fix     # auto-fix formatting and lint issues
```

## Database changes

1. Edit `src/server/db/schema.ts`.
2. `pnpm db:generate --name <short_name>` writes a new SQL file to `drizzle/`.
   Read it, then commit it.
3. Restart the server (or run `pnpm db:migrate`) to apply it.

To look inside the database: `sqlite3 data/meeting-highlighter.sqlite`.
To start over, stop the server and delete the `data/` folder.

## Layout

```
src/server           Fastify server: settings, routes, ingest, database (db/)
src/server/sources   Transcript sources: replay now; Mac capture next; recall/ is parked until M5
src/server/cli       Command-line tools (pnpm replay)
src/panel            React + Vite + Tailwind web panel
src/shared           Types used by both (TranscriptLine, statuses)
drizzle/             SQL migrations (generated, committed)
fixtures/sample/     Small synthetic transcript for tests and demos
docs/                progress.md, recall-notes.md
```

## Secrets and local data

`.env` holds API keys and is git-ignored. `.env.example` lists the same variable
names with no values. The server checks settings on startup with zod. If something
is missing or invalid, the error names the variable but never prints its value.

The SQLite database (`data/`) and recordings (`recordings/`) hold real meeting
transcripts and are git-ignored too.
