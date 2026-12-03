# mh-capture (Mac capture helper)

A small Swift command-line tool that captures **system audio** (the other people
in the call, speaker "Others") and the **microphone** (you, speaker "Me"),
transcribes both **on this Mac**, and prints transcript lines as JSON on stdout.
The server starts and stops it per meeting (`src/server/sources/mac.ts`).
Audio never leaves the computer and is never saved.

Requires macOS 26 or newer (for SpeechAnalyzer) and Swift 6.2 (Xcode or the
Command Line Tools).

## Build and test

From the repo root:

```sh
pnpm capture:build   # swift build -c release → capture/mac/.build/release/mh-capture
pnpm capture:test    # swift test (test.sh adds the Swift Testing paths the Command Line Tools need)
```

## Run it by hand

```sh
capture/mac/.build/release/mh-capture --meeting-id test            # both streams
capture/mac/.build/release/mh-capture --meeting-id test --no-mic   # system audio only
capture/mac/.build/release/mh-capture --system-file others.aiff --mic-file me.aiff
```

| Flag | Meaning |
|---|---|
| `--meeting-id <id>` | Required for live capture (used in logs). |
| `--locale <id>` | Speech locale, default `en-US`. A near match is used if needed (e.g. `en_GB` for `en-IE`). |
| `--no-mic` / `--no-system` | Capture only one stream. |
| `--system-file <file>` / `--mic-file <file>` | Test mode: transcribe audio files at real speed as if they were live, without any permissions. |

It stops on Ctrl+C (SIGINT), SIGTERM, or when its stdin closes (so it never
outlives the server). Before exiting it transcribes what is left and prints the
last final lines.

Exit codes: `0` stopped normally, `2` bad arguments, `3` missing permission, `4` any other failure.

## Output: one JSON object per line

The schema is in `Sources/CaptureCore/Events.swift`; the server reads it in
`src/server/sources/mac.ts`. Keep the two in sync.

```json
{"type":"status","state":"preparing","message":"Loading the speech model"}
{"type":"ready","startedAtMs":1796330560000,"streams":["system","mic"],"locale":"en_US"}
{"type":"line","stream":"system","key":"system-1","text":"So for the public","startSec":0.009,"endSec":1.2,"isFinal":false,"emittedAtMs":1796330561300}
{"type":"line","stream":"system","key":"system-1","text":"So for the public API, what is the current rate limit per key?","startSec":0.009,"endSec":4.089,"wordEndsSec":[0.249,0.489,…],"isFinal":true,"emittedAtMs":1796330564800}
{"type":"warning","code":"no_system_audio","message":"No sound from other apps so far. …","fix":"Open System Settings > …"}
{"type":"error","code":"permission_denied","message":"…","permission":"system_audio_recording","fix":"Open System Settings > …"}
{"type":"stopped"}
```

- Times are seconds since `startedAtMs`. The server shifts them to "seconds since the meeting started".
- A partial line and the final line it becomes share the same `key`.
- Final lines carry `wordEndsSec` (when each space-separated word ended), used to
  measure latency per word. Partial lines don't: Apple's partial results have no word times.
- A `warning` means capture goes on but something may be wrong; the panel shows its message and `fix`.
- Logs go to stderr, prefixed `mh-capture:`.

## Permissions

macOS gives permissions to the app that **started** the helper (Terminal, iTerm,
VS Code…), not to `mh-capture` itself. So grant them to the app you run `pnpm dev` from:

| Permission | Needed for | Where |
|---|---|---|
| System Audio Recording | system audio ("Others") | System Settings > Privacy & Security > Screen & System Audio Recording, section "System Audio Recording Only" |
| Microphone | your voice ("Me") | System Settings > Privacy & Security > Microphone |

macOS asks for System Audio Recording the first time the tap starts (Apple:
"The first time you start recording from an aggregate device that contains a
tap, the system prompts you to grant the app system audio recording
permission"). Screen recording permission is **not** needed.

Checking this permission is awkward:

- macOS has no public API to check or request it ahead of time.
- When it is denied, nothing fails: the tap just delivers exact silence.

So the helper does two things. Before starting, it asks TCC (the privacy
database) through its private `TCCAccessPreflight` call, loaded at run time
the way AudioCap does it. If the answer is a clear "denied", it reports a
`permission_denied` error. If that call is missing or undecided, it just
starts and lets macOS ask. And if the first 10 s bring only exact zeros, it
sends a `warning` (this can also simply mean nothing has played yet).

If a terminal never shows the prompt (audiotee reports this for some
terminals, e.g. iTerm), add the app by hand in the System Settings section
above, then quit and reopen it.

Speech recognition permission is not needed: SpeechAnalyzer runs on the device
without asking. The first run may download the speech model for the locale
(a `status` event with state `installing_model`).

A missing permission gives an `error` event naming it and saying where to grant
it, then exit code 3. The panel shows that message.

## How it works

- **System audio** (`Sources/mh-capture/SystemAudioTap.swift`): a Core Audio
  process tap, following Apple's "Capturing system audio with Core Audio taps".
  - `CATapDescription(monoGlobalTapButExcludeProcesses:)` taps everything the Mac
    plays, mixed to mono, except this process, unmuted and private.
  - `AudioHardwareCreateProcessTap` creates the tap, and a private aggregate
    device holds it, clocked by the current output device.
  - An IO proc block on our own dispatch queue receives the audio, with host-time
    timestamps. No `tapautostart`: with it, starting would wait until some app
    plays sound.
  - `Sources/mh-capture/Info.plist` (with `NSAudioCaptureUsageDescription`, which
    Apple requires for taps) is embedded in the binary by a linker flag in
    `Package.swift`, because a command-line tool has no app bundle.
  - If the output device changes mid-meeting (e.g. headphones plugged in), the
    aggregate device keeps the old one as its clock. Stop and start capture if
    system audio stops arriving.
- **Microphone**: an `AVAudioEngine` input tap.
- **Transcription**: one `SpeechAnalyzer` + `SpeechTranscriber` per stream, with
  `volatileResults` (partials while someone talks), `fastResults` (lower latency)
  and `audioTimeRange` (word times). Audio is converted to the analyzer's
  `bestAvailableAudioFormat`. Timestamps from both streams use the host clock, so
  gaps (silence the system doesn't deliver) keep the right times.
- A partial result is promoted to final once the analyzer's
  `resultsFinalizationTime` has passed its end, because a final result isn't
  guaranteed for every partial.
- `CaptureCore` holds the logic that doesn't touch audio hardware (options, events,
  segment assembly, timeline, conversion) and is unit tested.

## Reused code and licences

No third-party code is copied into this package. Written directly against Apple's
documentation for SpeechAnalyzer, SpeechTranscriber, Core Audio taps
(`CATapDescription`, `AudioHardwareCreateProcessTap`) and AVAudioEngine, the
CoreAudio SDK headers, and Apple's "Bringing advanced speech-to-text capabilities
to your app" sample.

Open-source projects read for reference (patterns only, no code copied):

- [OpenOats](https://github.com/yazinsai/OpenGranola) (MIT, formerly OpenGranola): macOS meeting capture with a Core Audio process tap.
- [AudioCap](https://github.com/insidegui/AudioCap) (BSD-2-Clause): the tap and
  aggregate-device setup, the cleanup order, and the TCC preflight for `kTCCServiceAudioCapture`.
- [audiotee](https://github.com/makeusabrew/audiotee) (MIT): a Core Audio tap in a command-line tool, and its notes on terminal permissions.
- [HushScribe](https://github.com/drcursor/HushScribe) (MIT): ScreenCaptureKit audio to PCM buffers (the earlier approach).

### Why a tap and not ScreenCaptureKit

The first version used ScreenCaptureKit. Apple's engineers recommend a Core
Audio process tap for audio-only capture, and OpenOats, AudioCap, audiotee and
Meetily use one. A tap needs only System Audio Recording permission, not screen
recording, and has no video stream to discard. Switched on 3 Dec 2026.
