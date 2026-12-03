# Sample fixture (synthetic)

`standup.jsonl` is made up. It is not from a real meeting and contains no real
people or transcripts. It follows the payload shapes in `docs/recall-notes.md`
§4 (transcript events) and §7 (bot status events). Those shapes come from
Recall's docs, not from a recorded call, so replace or extend this file once a
real call has been recorded and checked.

Format: one JSON object per line, the same as the files the webhook saves to
`fixtures/<botId>.jsonl`:

```json
{"received_at":"2026-12-03T10:00:09.000Z","webhook_id":"msg_sample_004","body":{"event":"transcript.data", ...}}
```

What's in it (15 events over 36 seconds):

| Event | What it tests |
|---|---|
| `bot.joining_call`, `bot.in_call_recording` | Meeting status becomes `joining`, then `live` |
| 3 × `transcript.partial_data` | Partial lines are never stored |
| Alice, Bob, Carol, Alice, Bob final lines | Stored, with words in 3-word chunks joined into one line |
| Bob's line sent twice with the same `webhook_id` | A retried delivery is stored once |
| A line whose speaker name is `null` | Stored as "Unknown speaker" |
| A line from participant `2147483647` | The bot's own audio is dropped |
| Carol's line whose last word has `end_timestamp: null` | The end time falls back to that word's start |
| `bot.call_ended`, `bot.done` | Meeting status becomes `ended` |

Expected result of one replay: **6 lines stored**, 1 duplicate, meeting status `ended`.
The replay test (`src/server/recall/replay.test.ts`) checks exactly this.

To regenerate or extend it, edit the file by hand. Keep it small and synthetic:
real recordings never go in this folder, because only `fixtures/sample/` is committed.
