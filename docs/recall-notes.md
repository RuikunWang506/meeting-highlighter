# Recall.ai notes (Meeting Bot API)

Researched 2026-12-01 from docs.recall.ai. Every fact below comes from the page cited
next to its section. Anything marked **not confirmed** was missing from the docs or
unclear there, so test it against a real bot before relying on it.
The Create Bot reference page itself says it was last updated 2026-09-23.

---

## 1. API version, regions, auth

Sources: https://docs.recall.ai/docs/regions.md ,
https://docs.recall.ai/reference/authentication.md ,
OpenAPI `servers` block in https://docs.recall.ai/reference/bot_create.md

- **Version**: the version is part of the path, `/api/v1/...` (for example `POST /api/v1/bot/`).
  The regions page gives no separate version number.
- **Region base URLs** (each region is a separate deployment):

  | `RECALL_REGION` | Base URL | OpenAPI label |
  |---|---|---|
  | `us-east-1` | `https://us-east-1.recall.ai` | "Recall.ai API" |
  | `us-west-2` | `https://us-west-2.recall.ai` | "Pay-as-you-go Recall.ai API" |
  | `eu-central-1` | `https://eu-central-1.recall.ai` | "European Recall.ai API" |
  | `ap-northeast-1` | `https://ap-northeast-1.recall.ai` | "Asia Recall.ai API" |

  The legacy host `api.recall.ai` maps to us-east-1.
- **Mapping in code**: `const baseUrl = \`https://${RECALL_REGION}.recall.ai\`;`
  The docs' own curl sample uses `https://RECALL_REGION.recall.ai/api/v1/bot/`.
  Validate `RECALL_REGION` with a zod enum of the four values.
- **Keys are per region.** Login, API keys, webhook secrets and bots all live in one
  region, and a bot must be accessed from the region that created it. Self-serve
  (pay-as-you-go) signups appear to be on **us-west-2**; this is inferred from the
  OpenAPI label, so confirm which region your dashboard account is in.
- **Auth header**: `Authorization: <RECALL_API_KEY>`. A `Token ` prefix is optional.
  Requests without auth get `401`.

```http
POST https://us-west-2.recall.ai/api/v1/bot/
Authorization: <RECALL_API_KEY>
Content-Type: application/json
Accept: application/json
```

---

## 2. Create bot

Sources: https://docs.recall.ai/reference/bot_create.md ,
https://docs.recall.ai/docs/bot-real-time-transcription.md ,
https://docs.recall.ai/docs/real-time-webhook-endpoints.md ,
https://docs.recall.ai/docs/sending-chat-messages.md ,
https://docs.recall.ai/docs/storage-and-playback.md

`POST /api/v1/bot/`. Rate limit is 120 requests/min per workspace. Success is `201 Created`
with a `Bot` object.

Request body we plan to send (every field name is in the reference schema):

```json
{
  "meeting_url": "https://meet.google.com/abc-defg-hij",
  "bot_name": "Meeting Highlighter (transcribing)",
  "chat": {
    "on_bot_join": {
      "send_to": "everyone",
      "message": "Hi, I'm Meeting Highlighter. I'm transcribing this meeting so participants can flag moments for AI answers. Audio/video is not stored.",
      "pin": false
    }
  },
  "recording_config": {
    "transcript": {
      "provider": {
        "recallai_streaming": {
          "mode": "prioritize_low_latency",
          "language_code": "en"
        }
      },
      "diarization": { "use_separate_streams_when_available": true }
    },
    "realtime_endpoints": [
      {
        "type": "webhook",
        "url": "https://<static-ngrok-domain>/webhooks/recall",
        "events": [
          "transcript.data",
          "transcript.partial_data",
          "participant_events.join",
          "participant_events.leave"
        ]
      }
    ],
    "retention": null,
    "video_mixed_mp4": null
  },
  "metadata": { "meeting_id": "<our meetings.id>" }
}
```

Field notes:
- `bot_name`: shown in the call. Default is "Meeting Notetaker", max 100 chars.
- `chat.on_bot_join`: `send_to` (`host` | `everyone` | `everyone_except_host`) and
  `message` (1–4096 chars) are required. `pin` defaults to false. The schema says pin works on
  "Google Meet and Microsoft Teams" only. **Conflict**: the chat guide says Teams doesn't allow
  pinning and Meet only pins when continuous chat is off. Keep `pin: false`.
  On non-Zoom platforms only `everyone` is supported, so always use `everyone`.
  Google Meet chat is limited to 500 chars, so keep the join message under that.
- `realtime_endpoints[]`: `type` is `webhook` | `websocket` | `rtmp` | `desktop_sdk_callback`.
  A webhook needs `url` and `events`, and you can add `metadata` (string map).
  The allowed webhook `events` are `transcript.data`, `transcript.partial_data`,
  `transcript.provider_data`, and `participant_events.` followed by `join`, `leave`, `update`,
  `speech_on`, `speech_off`, `webcam_on`, `webcam_off`, `microphone_on`, `microphone_off`,
  `screenshare_on`, `screenshare_off` or `chat_message`.
  **Bot status changes cannot be subscribed here** (see section 7).
- `participant_events.chat_message` is useful for the M5 `/ai` chat command.
- `metadata`: string key/value pairs. It is echoed back as `bot.metadata` in every event,
  which lets us map an event to our meeting without a lookup. Putting our meeting id
  there is our own design choice.
- `join_at`: omit it for an ad-hoc bot (joins now). The docs say to schedule production bots
  at least 10 minutes ahead and to use ad-hoc bots sparingly.
- `automatic_leave`: defaults are fine for MVP (for example `everyone_left_timeout.timeout`
  defaults to 2 s and `noone_joined_timeout` to 1200 s).
- **`507` response** means no ad-hoc bot is free in the pool. Retry every 30 s, up to
  10 times.
- Other status codes: `400` (no body).

Response (abridged, fields from the `Bot` schema). Store `id` as `meetings.recall_bot_id`.

```json
{
  "id": "8c5f1b9e-....-uuid",
  "meeting_url": { "...": "..." },
  "bot_name": "Meeting Highlighter (transcribing)",
  "join_at": "2026-12-01T10:00:00Z",
  "recording_config": { "...": "..." },
  "status_changes": [
    { "code": "ready", "message": null, "sub_code": null, "created_at": "..." }
  ],
  "recordings": [],
  "metadata": { "meeting_id": "..." }
}
```
(The exact values in `status_changes` and the shape of `meeting_url` in the response are
**not confirmed**. Log the first real response into `fixtures/`.)

---

## 3. Transcription providers and latency

Sources: https://docs.recall.ai/docs/recallai-transcription.md ,
https://docs.recall.ai/docs/bot-real-time-transcription.md ,
https://docs.recall.ai/docs/transcription.md ,
https://docs.recall.ai/docs/meeting-caption-transcription.md ,
https://docs.recall.ai/docs/deepgram.md , https://docs.recall.ai/docs/diarization

**The most important finding: the default mode is too slow for us.**
`recallai_streaming.mode` defaults to `prioritize_accuracy`, which uses an async model and is
"typically 3-10 minutes delayed" on real-time endpoints. We **must** set
`"mode": "prioritize_low_latency"`.

| Option (`recording_config.transcript.provider.<key>`) | Latency per docs | Notes |
|---|---|---|
| `recallai_streaming` + `prioritize_low_latency` | "Typically 1-3 seconds after an utterance is finalized" | **English only** (`language_code: "en"` is required; any other value fails). No `key_terms`, `spelling` or `filter_profanity`. Decimals are dropped ("one point six" becomes `16`). $0.15/h. No third-party key needed. |
| `recallai_streaming` + `prioritize_accuracy` (default) | 3–10 min | Not usable live. Supports ~40 languages and `auto`. |
| Third-party: `deepgram_streaming`, `assembly_ai_v3_streaming`, `elevenlabs_streaming`, `aws_transcribe_streaming`, `rev_streaming`, `speechmatics_streaming`, `gladia_v2_streaming`, `soniox_streaming`, `grok_streaming` | "varies by provider"; the general guide says to expect updates every 1–3 s | You need the provider's API key in the Recall dashboard, set up per region. Billed by the provider. Example: `{"deepgram_streaming": {"model": "nova-3"}}`, with `language: "multi"` for code-switching. |
| `meeting_captions: {}` | **not stated** | Free. Uses the platform's own captions. Zoom, Meet and Teams (not personal Teams). Needs the host or org to enable captions. No per-word timestamps. Can fail with `transcript.failed`. |

- **Which one is fastest?** The docs **do not compare provider latency** and say
  "We recommend testing each 3rd party provider". For the MVP (English):
  `recallai_streaming` in low-latency mode is the only option with a documented 1–3 s
  figure and no extra account. If we need other languages, try Deepgram or AssemblyAI streaming.
- **Partial results**: add `"transcript.partial_data"` to the endpoint's `events`. No provider
  option is needed. Partials arrive "typically in the hundreds of ms to low seconds range but
  varies slightly by provider". Whether `recallai_streaming` low-latency mode actually
  emits partials is **not confirmed**: the page doesn't say so either way. Test it on the first call.
  (Some third-party providers have their own partial options in the schema, for example
  AWS `enable_partial_results_stabilization`.)
- **Diarization**: `"diarization": {"use_separate_streams_when_available": true}` ("perfect
  diarization") transcribes each participant's audio separately and labels lines with real
  participant names. It works on Zoom, Teams and Meet. In real-time mode it costs about **1.8x**
  the transcription credits. It can't tell apart several people on one device.
- Events come as small chunks. The docs say real-time webhooks "often come as single words
  rather than full sentences". We may have to merge consecutive final events from the same
  speaker into one panel line (our design choice).

---

## 4. Transcript events and payload

Sources: https://docs.recall.ai/docs/real-time-event-payloads.md ,
https://docs.recall.ai/docs/bot-real-time-transcription.md ,
https://docs.recall.ai/docs/real-time-webhook-endpoints.md

Event names: `transcript.data` (final) and `transcript.partial_data` (partial).

The body Recall POSTs for `transcript.data` (shape from the docs, example values are ours):

```json
{
  "event": "transcript.data",
  "data": {
    "data": {
      "words": [
        { "text": "what's the", "start_timestamp": { "relative": 12.34 }, "end_timestamp": { "relative": 12.9 } },
        { "text": "rate limit", "start_timestamp": { "relative": 12.9 },  "end_timestamp": null }
      ],
      "language_code": "en",
      "participant": {
        "id": 100,
        "name": "Alice Chen",
        "is_host": true,
        "platform": "desktop",
        "extra_data": null,
        "email": null
      }
    },
    "realtime_endpoint": { "id": "uuid", "metadata": {} },
    "transcript":        { "id": "uuid", "metadata": {} },
    "recording":         { "id": "uuid", "metadata": {} },
    "bot":               { "id": "uuid", "metadata": { "meeting_id": "..." } }
  }
}
```

`transcript.partial_data` has the same shape **without `language_code`**.

Where things are:
- Bot id: `data.bot.id`. Our meeting id is in `data.bot.metadata` if we set it.
- Speaker: `data.data.participant.name` (may be `null`) and `data.data.participant.id` (an **integer**, unique within the meeting).
- Text: join `data.data.words[].text` with spaces.
- Timestamps: `start_timestamp.relative` / `end_timestamp.relative` are **float seconds since
  the recording started**. Real-time events have **no absolute time**.
  `end_timestamp` **can be `null`**. Participant events do carry
  `timestamp.absolute` (ISO 8601) as well as `relative`.
- **There is no utterance id** in either event. The docs confirm only artifact-level ids.

**Recommended `recall_utterance_key`:**
`${bot.id}:${participant.id}:${words[0].start_timestamp.relative}`
(you could add `:${last word end or start}` too). Final utterances "will not change", and each has
a fixed speaker and start time, so a retried delivery of the same event produces the same key.
This is our inference and is **not confirmed** by the docs. Compare it against `webhook-id`
(below) on the first real call. Svix-style `webhook-id` normally stays the same across retries
of one message, which would make it a second dedupe key, but the docs **don't say** whether that's true
for real-time endpoints. Store both.

Delivery facts (real-time webhooks):
- Return 2xx quickly. Any non-2xx response or network error is retried: **up to 60 retries, 1 s apart**.
  After that the endpoint is marked `failed` and **gets no more events for that bot**.
  There's no manual retry.
- Events are sent **serially, in order**: "blocking a webhook request will delay any subsequent
  requests". So: verify, write to the DB / broadcast, and return 200 right away. Never call
  Claude inside the handler.
- Duplicates: not mentioned in the docs. Because of retries, assume they can happen.
- No events are sent after the bot reaches `done`.
- A transcript up to the current point can't be fetched while the bot is still in the call.
  You must store the real-time events.

---

## 5. Webhook signature verification

Sources: https://docs.recall.ai/docs/authenticating-requests-from-recallai.md ,
https://docs.recall.ai/docs/real-time-webhook-endpoints.md

Applies to: real-time webhook endpoints, real-time websocket endpoints (on the HTTP upgrade
request), signed callbacks, and the Svix status webhooks. All of them use the same algorithm.

- **Secret**: a *workspace verification secret*. Create it in the dashboard under
  Developers → API Keys & Secrets → Create Workspace Secret, for example
  `https://us-west-2.recall.ai/dashboard/developers/api-keys`. **Recall sends no signature headers
  until you create one.** It looks like `whsec_<base64>`. Put it in `RECALL_WEBHOOK_SECRET`.
- **Headers**: `webhook-id`, `webhook-timestamp`, `webhook-signature`.
  Accounts created before 2025-12-15 get `svix-id`, `svix-timestamp` and `svix-signature` on their
  **Svix** (status) webhooks. Accept both.
- **Algorithm**: HMAC-SHA256.
  1. Key = base64-decode the part after `whsec_`.
  2. Signed content = `${webhook-id}.${webhook-timestamp}.${rawBody}`. Use the **raw** body
     bytes exactly as received, never re-serialized JSON. The body is empty for GET or websocket upgrade.
  3. Expected = base64 of HMAC-SHA256(key, signed content).
  4. `webhook-signature` holds space-separated `v1,<base64sig>` entries (there can be several
     during secret rotation, since the old secret stays valid 24 h). Accept if any `v1` entry matches,
     using a constant-time compare.
- **Timestamp tolerance**: **not specified** in the docs. Our own policy: reject if
  `|now - webhook-timestamp| > 5 min` (the timestamp is presumably unix seconds, **not confirmed**).
  Careful: during replays from `fixtures/`, either re-sign the payloads or skip verification
  in replay mode.
- Alternative (not recommended): a `?token=...` query param on the endpoint URL. If you use it,
  put a `/` before the `?` or Recall returns 400.
- Not supported for the Desktop SDK (not relevant to us).

```ts
// src/server/recall/verify.ts
import { createHmac, timingSafeEqual } from "node:crypto";

// Headers come from Fastify as lower-case keys. The value type is string | string[] | undefined.
type Headers = Record<string, string | string[] | undefined>;

function header(h: Headers, name: string): string | undefined {
  const v = h[name];
  return Array.isArray(v) ? v[0] : v;
}

export function verifyRecallSignature(
  secret: string,           // "whsec_..."
  headers: Headers,
  rawBody: string,          // exact body text, before JSON.parse
  toleranceSec = 300,
): boolean {
  const id = header(headers, "webhook-id") ?? header(headers, "svix-id");
  const ts = header(headers, "webhook-timestamp") ?? header(headers, "svix-timestamp");
  const sigHeader = header(headers, "webhook-signature") ?? header(headers, "svix-signature");
  if (!secret.startsWith("whsec_") || !id || !ts || !sigHeader) return false;

  // Our own replay guard (Recall docs give no tolerance).
  const age = Math.abs(Date.now() / 1000 - Number(ts));
  if (!Number.isFinite(age) || age > toleranceSec) return false;

  const key = Buffer.from(secret.slice("whsec_".length), "base64");
  const expected = createHmac("sha256", key).update(`${id}.${ts}.${rawBody}`).digest();

  // The header may hold several "v1,<sig>" entries separated by spaces.
  return sigHeader.split(" ").some((entry) => {
    const [version, sig] = entry.split(",");
    if (version !== "v1" || !sig) return false;
    const given = Buffer.from(sig, "base64");
    // timingSafeEqual throws if lengths differ, so check first.
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}
```

Fastify note: to get the raw body, register a content-type parser for `application/json`
with `{ parseAs: "string" }` on the webhook route, and verify before `JSON.parse`.

**Real-time vs status webhooks**:
- Real-time endpoints are set **per bot** in `recording_config.realtime_endpoints`. They are
  delivered by Recall directly, retried 60× at 1 s, and have no static IPs.
- Status-change webhooks are configured **once in the dashboard**
  (`https://<region>.recall.ai/dashboard/webhooks/`) for all bots. They are delivered by
  **Svix**, retried for 24 h with backoff, time out after 15 s, and come from published Svix IPs.
  They use the same workspace secret and algorithm.
  Both can point at `POST /webhooks/recall`. Tell them apart by the `event` prefix (`transcript.`,
  `participant_events.` or `bot.`).

---

## 6. Speaker names

Sources: https://docs.recall.ai/docs/diarization ,
https://docs.recall.ai/docs/transcription-faq ,
https://docs.recall.ai/docs/meeting-participants-events.md ,
https://docs.recall.ai/docs/real-time-event-payloads.md

- Every transcript event carries `participant { id, name, is_host, platform, extra_data, email }`.
  `email` is only filled with Recall's calendar integration and a feature flag, so ignore it.
- `name` **can be null**. For example, if someone was talking before the bot joined, the first
  utterance has a null speaker. Show "Unknown speaker".
- Participant id `2147483647` is the bot's own output audio. Filter it out.
- With perfect diarization (separate streams), names come from the platform's per-participant
  streams on Zoom, Teams and Meet. Without it, Recall uses the platform's active-speaker events.
- **Teams**: the "Automatically identify me in meeting captions and transcripts" setting must be on,
  or multi-speaker diarization breaks (this matters for mixed-stream mode).
- **Google Meet**: when a room joins through one device, all of those people share one stream and
  one name. Perfect diarization can't split them.
- **Rejoins create duplicate participants** (a new `id` with the same name). This always happens
  on Meet, and for anonymous users on Teams and Zoom. So don't assume one id per person.
  Display by `name`.
- Separate `participant_events.join/leave/update` events exist if we want a roster. The payload
  includes `timestamp.absolute`. Not needed for M1.
- Dial-in / phone participants: **not covered** in the docs.

---

## 7. Leaving the call, and bot status events

Sources: https://docs.recall.ai/reference/bot_leave_call_create.md ,
https://docs.recall.ai/docs/bot-status-change-events.md

**Leave call** (used by `POST /meetings/:id/end`):

```http
POST https://<region>.recall.ai/api/v1/bot/<bot_id>/leave_call/
Authorization: <RECALL_API_KEY>
```
No request body. `200` returns the `Bot` object, `400` returns no body. Rate limit: 300/min per workspace.
"Removes the bot from the meeting. This is irreversible." Note the trailing `/`.

**Status events** come only through the dashboard-configured Svix webhook, not real-time endpoints.
Event names:
`bot.joining_call`, `bot.in_waiting_room`, `bot.in_call_not_recording`,
`bot.recording_permission_allowed`, `bot.recording_permission_denied`, `bot.in_call_recording`,
`bot.call_ended`, `bot.done`, `bot.fatal`, and the `bot.breakout_room_*` events.

```json
{
  "event": "bot.done",
  "data": {
    "data": { "code": "done", "sub_code": null, "updated_at": "2026-12-01T10:45:00Z" },
    "bot":  { "id": "uuid", "metadata": { "meeting_id": "..." } }
  }
}
```
(The `code` value inside `data.data` is our assumption, **not confirmed**. The docs give only the schema
with `code: string`.) `sub_code` is set on `call_ended`, `recording_permission_denied` and `fatal`.
Recall may add new codes, so don't use a closed zod enum: use `z.string()`.

How we use them: `bot.in_call_recording` means "live". `bot.call_ended`, `bot.done` and `bot.fatal`
mean the meeting is over, so write the recap if `/end` was never called. Don't poll the API.
Also subscribe the dashboard endpoint to `transcript.done` and `transcript.failed`; the real-time
guide lists these as prerequisites.

---

## 8. Send chat message (M5)

Sources: https://docs.recall.ai/reference/bot_send_chat_message_create.md ,
https://docs.recall.ai/docs/sending-chat-messages.md

```http
POST https://<region>.recall.ai/api/v1/bot/<bot_id>/send_chat_message/
Authorization: <RECALL_API_KEY>
Content-Type: application/json

{ "to": "everyone", "message": "Answer: the current rate limit is 120/min.", "pin": false }
```
- `message` is required (1–4096 chars). `to` defaults to `everyone`. `pin` defaults to false.
- Response: `200` with the Bot object. `400` and `404` have no body. Rate limit is 300/min per workspace.
- Platforms: Zoom, Meet and Teams only. No Webex.
  - Zoom: 4096 chars. `to` can be `everyone`, `host`, `everyone_except_host` or a participant id (DM). No pinning.
  - Google Meet: **500 chars**. `everyone` only. If continuous chat is on and the host org blocks
    external chat, a signed-in bot can't send.
  - Teams: 4096 chars. `everyone` only. Can't send in channel meetings. The tenant must allow anonymous
    users to chat, unless we use signed-in Teams bots.
- So: truncate answers to 500 chars for Meet and include the panel link.

---

## 9. Retention, deletion, transcript-only bot

Sources: https://docs.recall.ai/docs/storage-and-playback.md ,
https://docs.recall.ai/reference/bot_create.md

- `recording_config.retention`:
  - `{"type":"timed","hours":N}` deletes media N hours after the recording is `done` (min 1, default 168).
  - `{"type":"forever"}` keeps it.
  - **`null` = Zero Data Retention**: no recording media is stored, and data reaches you only through real-time streams.
  - If you omit it, accounts created after 2025-06-12 keep media **forever**. **Always set it explicitly.**
- `video_mixed_mp4` is on by default and nullable, so set it to `null` to skip mixed video. Other audio/video
  artifacts (`audio_mixed_mp3`, `video_separate_mp4`, etc.) default to `null`/off.
- Deleting existing media: `POST /api/v1/bot/{id}/delete_media/` (Delete Bot Media) or
  Delete Recording (`recording_destroy`). The exact paths are from the reference page names and are
  **not confirmed**, because I didn't open those pages in full. Deletion doesn't remove data held by third-party
  transcription providers.
- **Transcript-only bot**: the docs **don't describe** a "transcript-only" mode by name. The
  closest documented setup is `retention: null` plus `video_mixed_mp4: null` with real-time
  transcription. Whether that combination is accepted, and whether real-time transcription still runs,
  is **not confirmed**. Test it on the first call. With ZDR, we can't fetch the transcript from Recall
  after the call. That's fine, because we store final lines ourselves.

---

## 10. Pricing and limits for dev

Sources: https://www.recall.ai/pricing , https://docs.recall.ai/docs/calculating-usage.md ,
https://docs.recall.ai/docs/billing-faq.md , https://docs.recall.ai/reference/bot_create.md

- Pay-as-you-go: **$0.50 per bot hour**, prorated per second. **The first 5 hours are free** for new accounts
  (pricing page). Recall.ai transcription costs **+$0.15/h**, and perfect diarization uses about 1.8x
  transcription credits in real time. Meeting captions are free.
- Billable time runs from `joining_call` to `done`, **including the waiting room**. Bots ending in `fatal`
  aren't billed. So always call `leave_call`, and keep `automatic_leave` timeouts reasonable.
- Storage: 7 days free. The pricing page and the docs disagree on the price after that, which doesn't matter with `retention: null`.
- Self-serve accounts use prepaid credits. With a negative balance you can't create new bots.
- Rate limits: create bot 120/min, leave call 300/min, send chat 300/min (per workspace).
- Ad-hoc bot pool: `507` when empty, retry every 30 s × 10.
- Using `pnpm replay` against `fixtures/` costs nothing. Record a fixture on every real call.

---

## M1 checklist

One-time human setup (in the region's dashboard):
1. Sign up and note the region, then set `RECALL_REGION` (probably `us-west-2` for pay-as-you-go).
2. Create an API key, which goes in `RECALL_API_KEY`.
3. Create a workspace verification secret (`whsec_...`), which goes in `RECALL_WEBHOOK_SECRET`.
4. Claim a static ngrok domain and run `ngrok http --domain <domain> 3000`
   (source: https://docs.recall.ai/docs/local-webhook-development).
5. In the dashboard webhooks page, add `https://<domain>/webhooks/recall` and subscribe it to
   `bot.*` status events, `transcript.done` and `transcript.failed`.

What our code does:
1. `POST /meetings` → `POST {base}/api/v1/bot/` with the body in section 2 (low-latency mode,
   partials, `retention: null`, `metadata.meeting_id`). On `507`, retry every 30 s (max 10).
   Save `id` as `recall_bot_id`.
2. `POST /webhooks/recall`: read the raw body, check `verifyRecallSignature`, and return `401` if it fails.
3. Save the raw body plus headers to `fixtures/<meeting>/<n>.json` (M1 requirement).
4. Parse with zod and switch on `event`:
   - `transcript.partial_data`: broadcast to panels only, never store.
   - `transcript.data`: build the key `${bot.id}:${participant.id}:${firstWordStart}`, then
     `INSERT ... ON CONFLICT (recall_utterance_key) DO NOTHING`, then broadcast.
   - `bot.*`: update `meetings.status`. On `call_ended`, `done` or `fatal`, mark the meeting ended.
5. Return `200` right away. Do any slow work after replying, because events are sent serially.
6. `POST /meetings/:id/end` → `POST {base}/api/v1/bot/{bot_id}/leave_call/`, then write the recap.

## Open questions (test on the first real call)

- Does `recallai_streaming` in `prioritize_low_latency` mode emit `transcript.partial_data`?
- Is `retention: null` + `video_mixed_mp4: null` accepted, and does real-time transcription still work?
- Is `webhook-id` stable across retries of one real-time event? Is our composite key ever duplicated
  for two different utterances?
- How large is each `transcript.data` event: one word or a full sentence? Do we need to merge
  consecutive events from the same speaker?
- Real speech-to-panel latency end to end (target < 2 s). Log `Date.now()` on receipt against the
  word's relative time plus the recording start time. The recording start time isn't in real-time events, so
  we'd need `bot.in_call_recording`'s `updated_at` or a participant event's `absolute`/`relative` pair.
- Is `webhook-timestamp` in unix seconds? (Assumed.)
- Exact `status_changes[].code` values in the Create Bot response and the `data.data.code` values in status
  webhooks.
- Which region is our self-serve account in?
- Non-English meetings: low-latency mode is English only. If we need other languages, pick a
  third-party streaming provider (Deepgram/AssemblyAI) and measure it.
