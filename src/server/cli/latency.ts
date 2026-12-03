// pnpm latency [meeting id]
//
// Summarizes the per-word latency measured during live capture (from
// data/latency.jsonl, written by the server). Without a meeting id, shows
// the meeting measured most recently.
import { dirname, join } from "node:path";
import { LATENCY_STAGES, readLatencyFile, summarizeSamples } from "../latency.js";
import { loadDotEnv, loadSettings } from "../settings.js";

loadDotEnv();
const settings = loadSettings();
const path = join(dirname(settings.DATABASE_PATH), "latency.jsonl");

const samples = await readLatencyFile(path).catch(() => {
  console.error(`No latency measured yet (${path} not found). Run a live capture first.`);
  process.exit(1);
});
const meetingId = process.argv[2] ?? samples.at(-1)?.meetingId;
if (!meetingId) {
  console.error(`${path} has no samples.`);
  process.exit(1);
}

const forMeeting = samples.filter((sample) => sample.meetingId === meetingId);
const lines = new Set(forMeeting.map((sample) => sample.sourceKey)).size;
const { stages } = summarizeSamples(meetingId, samples);
const descriptions = {
  helper: "speech → helper printed the line (on-device transcription)",
  server: "speech → server sent it to the panels",
  panel: "speech → text on the owner's screen (target: median ≤ 2000 ms)",
  answer: "Answer flag → first answer text, per flag (target: median < 3000 ms)",
};

console.log(`Meeting ${meetingId}: ${lines} lines with word times\n`);
console.log("Latency, ms (per word; answer: per flag)");
for (const stage of LATENCY_STAGES) {
  const s = stages[stage];
  console.log(
    `  ${stage.padEnd(7)} median ${String(s.medianMs ?? "-").padStart(5)}   p90 ${String(s.p90Ms ?? "-").padStart(5)}   n=${s.n}   ${descriptions[stage]}`,
  );
}
