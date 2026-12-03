# Recall.ai source (partly revived in M5)

**M5 (3 Dec 2026):** `events.ts` and the new `lines.ts` are live again: `recallEventToLine`
turns Recall transcript webhook events into `TranscriptLine`s (speaker names from Recall),
tested by feeding `sample/standup.jsonl` through ingest (`lines.test.ts`). Still parked: the
webhook route, signature check and fixture replay below, which need a public URL, a Recall
account and its webhook secret to wire in and test.

Unfinished code for a Recall.ai meeting-bot source, written before the switch to
local Mac capture (see "Direction change" in `CLAUDE.md`). It was moved here
from `src/server/recall/` and `src/server/cli/replay.ts` without changes.
Research notes are in `docs/recall-notes.md`.

**It is not wired into the server, and it is excluded from `tsc` (tsconfig.json)
and Vitest (vitest.config.ts).** Biome still formats and lints it.

What it has (all tested against Postgres before it was parked, 3 Dec 2026):

- `verify.ts`: Recall webhook signature check (HMAC-SHA256, `webhook-*` and `svix-*` headers).
- `events.ts`: zod schemas for `transcript.data` / `transcript.partial_data` and bot status events.
- `webhook.ts`: `POST /webhooks/recall` route: verify, save raw payload, dedupe, store.
- `fixtures.ts`, `replay.ts`, `cli/replay.ts`: save raw payloads as JSONL and replay them, re-signed.
- `sample/standup.jsonl`: a synthetic Recall-shaped fixture (see `sample/README.md`).

To revive it as an adapter in M5:

- Map Recall events to `TranscriptLine` (`src/shared/transcript.ts`) and send them
  through `src/server/ingest.ts` instead of `store.ts`, which targets the old Postgres schema.
- Fix the relative imports (the files moved one folder deeper) and the sample path in `replay.test.ts`.
- Add `RECALL_*` settings back to `src/server/settings.ts`.
- Remove the exclusions from `tsconfig.json` and `vitest.config.ts`.
