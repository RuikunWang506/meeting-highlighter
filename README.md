# Meeting Highlighter

Flag moments in a live meeting transcript as **Answer** (ask Claude) or **Do**
(get a draft), and see results stream back during the call. See `CLAUDE.md` for
the full plan and `docs/progress.md` for what works today.

## Requirements

- Node.js 24 or newer (`node --version`)
- pnpm (`pnpm --version`)
- Docker Desktop, running (for Postgres)
- ngrok (from M1, so Recall can reach your local webhook)

## Setup

```sh
pnpm install
cp .env.example .env        # then fill in AI_API_KEY (Recall keys are needed from M1)
pnpm db:up                  # start Postgres in Docker (host port 5433)
pnpm db:migrate             # create the tables
```

Postgres runs on port **5433**, not 5432, so it doesn't clash with a Postgres
already installed on your Mac. To use another database, set `DATABASE_URL` in `.env`.

## Run in development

```sh
pnpm dev
```

This starts two processes:

- Fastify API on http://127.0.0.1:3000 (restarts on file changes)
- Vite panel on http://localhost:5173 (hot reload). It forwards `/health`,
  `/meetings`, `/webhooks` and the panel WebSocket to Fastify.

Open http://localhost:5173. It should say "server ok, database up".
Or check the API directly: `curl localhost:3000/health`.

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
3. `pnpm db:migrate` applies it.

`pnpm db:down` stops Postgres and keeps the data. `docker compose down -v` also deletes the data.

## Layout

```
src/server   Fastify server: settings, routes, database (db/)
src/panel    React + Vite + Tailwind web panel
src/shared   Types used by both
drizzle/     SQL migrations (generated, committed)
docs/        progress.md, recall-notes.md
```

## Secrets

`.env` holds API keys and is git-ignored. `.env.example` lists the same variable
names with no values. The server checks settings on startup with zod. If something
is missing or invalid, the error names the variable but never prints its value.
