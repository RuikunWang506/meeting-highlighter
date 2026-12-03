// A stand-in for the real mh-capture helper, for tests. It prints the same
// kind of JSON events, without any audio.
//
//   node fake-mh-capture.mjs [--scenario normal|permission|crash] --meeting-id <id>
//
// normal:     status, ready, a warning, a few lines (including a mic echo), then waits for
//             SIGINT or stdin to close, prints a last final line and "stopped".
// permission: prints a permission error and exits with code 3.
// crash:      prints a ready event and exits with code 4 without an error event.
const args = process.argv.slice(2);
const scenario = args.includes("--scenario") ? args[args.indexOf("--scenario") + 1] : "normal";

const startedAtMs = Date.now();
const send = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const line = (fields) => send({ type: "line", emittedAtMs: Date.now(), ...fields });

if (scenario === "permission") {
  send({
    type: "error",
    code: "permission_denied",
    message: "Terminal needs System Audio Recording permission.",
    permission: "system_audio_recording",
    fix: "Open System Settings > Privacy & Security > Screen & System Audio Recording > System Audio Recording Only.",
  });
  process.exit(3);
}

send({ type: "status", state: "preparing", message: "Loading the speech model" });
send({ type: "ready", startedAtMs, streams: ["system", "mic"], locale: "en_US" });
process.stderr.write("mh-capture: capturing system + mic\n");
send({
  type: "warning",
  code: "no_system_audio",
  message: "No sound from other apps so far.",
  fix: "Check System Audio Recording.",
});

if (scenario === "crash") process.exit(4);

line({
  stream: "system",
  key: "system-1",
  text: "What is the",
  startSec: 0.1,
  endSec: 1,
  isFinal: false,
});
line({
  stream: "system",
  key: "system-1",
  text: "What is the rate limit?",
  startSec: 0.1,
  endSec: 1.6,
  wordEndsSec: [0.3, 0.5, 0.7, 1.1, 1.5],
  isFinal: true,
});
// The mic heard the speakers: an echo that should be dropped.
line({
  stream: "mic",
  key: "mic-1",
  text: "what is the rate limit",
  startSec: 0.2,
  endSec: 1.7,
  isFinal: true,
});
line({ stream: "mic", key: "mic-2", text: "I think", startSec: 2, endSec: 2.6, isFinal: false });

function stop() {
  line({
    stream: "mic",
    key: "mic-2",
    text: "I think it is 120 per minute.",
    startSec: 2,
    endSec: 3.8,
    wordEndsSec: [2.2, 2.5, 2.8, 3, 3.3, 3.4, 3.7],
    isFinal: true,
  });
  send({ type: "stopped" });
  process.exit(0);
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
process.stdin.on("end", stop);
process.stdin.resume();
