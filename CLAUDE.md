# Meeting Highlighter (working title)

People in a live remote meeting flag moments in the transcript and tag them
**Answer** (a question for AI) or **Do** (a hands-on task). Each flag goes to
Claude with the surrounding context, and the result streams back to everyone
while the meeting is still going.

Repo location: `~/code/meeting-highlighter`

## Success criteria for the MVP

- Answer flags: first answer text appears in the panel **under 3 seconds** after the flag (median), measured and logged.
- A transcript line appears in the panel within about 2 seconds of being spoken.
- Works on Zoom, Google Meet and Teams through the same code path.
- A full meeting can be replayed locally from saved webhook payloads, with no real call and no Recall cost.

## MVP scope

1. A bot joins a Zoom / Google Meet / Teams call and streams the transcript to our server.
2. A web panel shows the live transcript. Anyone with the meeting's secret link can flag moments and tag them Answer or Do. Everyone sees each other's flags live.
3. **Flagging has to be fast during a live call:**
   - One tap: **"Flag the last 30 s"** as Answer or Do (keyboard: `A` / `D`). This is the main way to flag.
   - Precise mode: select specific lines. Auto-scroll pauses while someone is selecting.
   - Optional note on any flag ("what's the current rate limit?").
4. **Answer** flags go to Claude right away, and the answer streams into the panel.
5. **Do** flags produce a *draft* (code, spec, doc, ticket text) that people can copy or download. In the MVP, Do never changes anything outside this app.
6. When the meeting ends: a recap of every flag, with its answer or draft and its status.

Not in the MVP: native Zoom App or Meet add-on, user accounts, multiple organizations, actions on outside systems, hosting.

## Stack (decided)

| Layer | Choice | Why |
|---|---|---|
| Language | **TypeScript** everywhere | One language for server, panel and the later Zoom App / Meet add-on (both are web apps with JavaScript SDKs). |
| Runtime | Node.js 24 or newer. The dev Mac has Node 25. Set `"engines": { "node": ">=24" }`, and use Node 24 LTS when hosting. | Long-running server holding many open connections. |
| Repo layout | **One package** (pnpm): `src/server`, `src/panel`, `src/shared` | Simpler than a monorepo. Shared types imported directly. Split later only if needed. |
| Server | **Fastify** + `@fastify/websocket` | Fast, mature, simple long-lived connections. |
| Live updates | **WebSockets** | Two-way: transcript and answer tokens go out, flags and presence come in. |
| Database | **PostgreSQL** (Docker Compose locally) + **Drizzle ORM** / drizzle-kit migrations | Typed SQL, light. |
| Background work | **In-process**, with `p-limit` for concurrency | No queue service for the MVP. Flag status lives in Postgres. On startup, flags left `queued` or `running` are picked up again. |
| Panel | **React + Vite + Tailwind** | Vite dev server proxies to Fastify in dev. Fastify serves the built panel otherwise. |
| Validation | **zod** | Settings, webhook payloads, API inputs, WebSocket messages. |
| AI | `@anthropic-ai/sdk` with streaming and prompt caching | See "Models" below. |
| Meeting data | **Recall.ai** Meeting Bot API | One API for Zoom, Meet, Teams and Webex, with real-time transcript events. |
| Tests / lint | **Vitest**, **Biome** | Fast, one tool each. |
| Local tunnel | **ngrok** | So Recall can reach the local webhook. |

## Models

- **Answer**: `claude-sonnet-5-5`. Fast enough for the 3-second target and strong at reasoning.
- **Do**: `claude-opus-5-5`. Slower, better drafts. A draft taking a minute is fine.
- **Running meeting summary**: `claude-haiku-5-5`, updated every ~3 minutes from new final lines only. Cheap and fast.
- Put the system prompt and the meeting's `project_context` first, and mark them for **prompt caching**. That cuts cost and time to first token on every later flag.
- Web search for Answer flags is off in the MVP. Add it behind a per-meeting switch in M5.

### AI provider is configurable

All AI calls go through one module (`src/server/ai.ts`) that uses `@anthropic-ai/sdk` with settings from `.env`:

- `AI_BASE_URL`: empty for Anthropic, or `https://api.deepseek.com/anthropic` for DeepSeek's Anthropic-compatible API
- `AI_API_KEY`
- `AI_MODEL_ANSWER`, `AI_MODEL_DO`, `AI_MODEL_SUMMARY`: Claude model names by default. DeepSeek maps `claude-opus*` to `deepseek-v4-pro` and other `claude*` names to `deepseek-flash`, or you can use its own model names.
- `AI_PRICES`: per-million-token prices for input, cached input and output for each model, used for the spend cap. Prices differ by provider, and DeepSeek's can change by time of day.

Differences to handle when the provider is DeepSeek (check its current Anthropic API compatibility page before relying on this):
- `cache_control` is ignored, but DeepSeek caches repeated prompt beginnings automatically, so keep the stable parts first anyway. Cached tokens show up in `cache_read_input_tokens`.
- Turn thinking off for Answer flags to keep the first token fast.
- Read token usage from the final `message_delta` event when streaming.
- Anthropic's own web search tool isn't available there. If web search is added later, use the provider's own search tool.

Keep code provider-neutral: no Anthropic-only features in the MVP path.

## Architecture

```
Meeting (Zoom/Meet/Teams)
   └─ Recall.ai bot ── transcript webhook ──▶ POST /webhooks/recall
                                               │ verify signature, dedupe, store
                                               ▼
                                            Postgres ──▶ WebSocket ──▶ Panel (browser)
                                               ▲                         │ flag (last 30 s or selected lines)
                                               │                         ▼
                       Claude API ◀── in-process worker ◀── create_flag over WebSocket
                           │
                           └─ streamed tokens ──▶ WebSocket ──▶ Panel
```

Development without a real meeting: `pnpm replay <fixture>` posts saved webhook payloads to the local server at real speed (or faster with `--speed 4`).

## Data model

- `meetings`: id, meeting_url, recall_bot_id, panel_token (random secret), status, project_context, running_summary, spend_cents, spend_cap_cents, created_at, ended_at
- `utterances`: id, meeting_id, recall_utterance_key (unique, for dedupe), speaker, text, start_ts, end_ts
- `flags`: id, meeting_id, utterance_ids[], window_start_ts, window_end_ts, created_by (display name), kind (`answer` | `do`), note, status (`queued` | `running` | `done` | `failed`), result, model, tokens_in, tokens_out, cached_tokens, latency_first_token_ms, created_at

Only final transcript lines are stored. Partial lines go to panels for the live view and are never saved.

## HTTP endpoints

- `POST /meetings` with a meeting URL, optional project context and optional spend cap. Creates the Recall bot and returns the panel link `/m/:id?t=<panel_token>`.
- `POST /webhooks/recall` receives real-time events.
- `POST /meetings/:id/end` removes the bot and writes the recap.
- `GET /meetings/:id/recap` returns the recap as Markdown.
- `GET /health`

## WebSocket (`/m/:id/ws?t=<panel_token>`, message types in `src/shared`)

- Server to panel: `utterance`, `utterance_partial`, `flag_created`, `flag_status`, `answer_token`, `presence`, `error`
- Panel to server: `create_flag` { kind, mode: `last_30s` | `lines`, utterance_ids?, note?, display_name }, `presence` { display_name, selecting }

## What Claude receives for each flag

- The flagged lines with speakers. For `last_30s`, the final lines in that time window.
- About 2 minutes of transcript before the flag (and, for Do, up to 30 s after it, so the full request is captured).
- The running summary.
- The meeting's `project_context`: repo, goals, glossary.
- An instruction for the kind. Answer means a short, direct answer that says when it is unsure or when the transcript doesn't contain enough to answer. Do means a complete draft plus the assumptions it made.

Only flagged parts go to Claude, never the whole transcript on every line.

## Safety and cost

- The panel link carries a random `panel_token`. Requests without it are rejected. Anyone with the link can flag, so treat the link like a meeting password.
- Rate limit: at most 10 flags per participant per minute and 3 Claude calls running at once per meeting.
- Per-meeting spend cap (default $5). Count spend from token usage. Once the cap is reached, new flags are refused with a clear message.
- Verify the signature on every Recall webhook request. Ignore events already stored (dedupe on `recall_utterance_key`).
- The bot's display name says it transcribes, and it announces itself when it joins. Participants may be in places that require everyone's consent.
- Transcripts are deleted 30 days after a meeting ends (setting). Don't keep audio or video recordings unless a later feature needs them.
- Secrets (`RECALL_API_KEY`, `RECALL_WEBHOOK_SECRET`, `AI_API_KEY`, `DATABASE_URL`) live in `.env` only. Commit `.env.example`, never `.env`.

## Milestones

- **M0**: Skeleton. pnpm package, TypeScript config, zod-validated settings, Docker Compose Postgres, Drizzle schema + first migration, Fastify with `/health`, Vite panel shell served through the dev proxy, Vitest + Biome passing, README with setup steps.
- **M1**: Recall bot joins a real test call. The webhook stores final lines and **saves every raw payload to `fixtures/`**. Add `pnpm replay`. From here on, develop mostly against replays.
- **M2**: Live transcript panel over WebSocket, with partial lines, speaker names and auto-scroll.
- **M3**: Answer flags end to end: last-30-s and line selection, streamed answers, latency logging, prompt caching, rate limit and spend cap.
- **M4**: Do drafts, running summary, presence, shared flags and the end-of-meeting recap.
- **M5** (later): post answers into the meeting chat through the bot, `/ai` chat command, web search switch, push Do drafts to GitHub as pull requests after approval, native Zoom/Meet panel, hosting (Fly.io + Neon).

## How to work in this repo

- Before coding against Recall, check the current Recall.ai docs for: API version and region base URL, how to set real-time endpoints on bot creation, transcript event names and payload shape, which transcription provider gives the lowest latency, webhook signature verification, speaker names, and the send-chat-message endpoint. Don't rely on memory for these.
- Keep each milestone small, with tests. End each milestone with a short note in `docs/progress.md`: what works, how to try it, what's next.
- The owner is newer to TypeScript. Keep code plain and readable, and explain non-obvious TypeScript patterns in short comments.
