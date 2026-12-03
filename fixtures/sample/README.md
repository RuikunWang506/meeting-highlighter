# Sample transcript (synthetic)

`standup.jsonl` is made up. It is not from a real meeting and contains no real
people. It is written the way the Mac capture helper's recordings will look:
one `TranscriptLine` (`src/shared/transcript.ts`) per line, speakers "Me" (mic)
and "Others" (system audio), and partial lines before their final version.

Real recordings go to `recordings/<meeting id>.jsonl`, which is git-ignored.
Only this folder is committed, so keep it small and synthetic.

What's in it (10 lines over 28.4 seconds):

| Lines | What it tests |
|---|---|
| 3 partial lines (`isFinal: false`) | Shown live, never stored |
| 6 final lines from "Me" and "Others" | Stored |
| "Me"'s first final line sent twice (same `sourceKey`) | Stored once |
| A question ("what's the current rate limit") | Something to flag as Answer in M3 |
| A request ("can someone draft a ticket") | Something to flag as Do in M4 |

Replaying it once gives: **6 stored, 1 duplicate, 3 partial**.
`src/server/sources/replay.test.ts` checks exactly this.

Try it: `pnpm replay fixtures/sample/standup.jsonl` (about 28 s), or add `--speed 4`.
