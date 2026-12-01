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

## Next: M1

Follow the checklist at the end of `docs/recall-notes.md`. First:

1. Fill in `RECALL_API_KEY` and `RECALL_REGION`, and create the workspace webhook secret in the
   Recall dashboard. Recall sends no signature headers until that secret exists.
2. `POST /meetings` creates the bot with `prioritize_low_latency` transcription and
   `retention: null`, and `POST /webhooks/recall` verifies, dedupes, stores final lines and
   saves raw payloads to `fixtures/`.
3. `pnpm replay <fixture>`.
4. Add a small synthetic fixture in `fixtures/sample/` for tests. Decided: `fixtures/` is
   git-ignored because fixtures contain real meeting transcripts. Only `fixtures/sample/` is committed.
