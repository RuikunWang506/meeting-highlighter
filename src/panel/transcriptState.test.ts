import { describe, expect, it } from "vitest";
import type { FlagView, ServerMessage, UtteranceView } from "../shared/messages.js";
import {
  applyMessage,
  dropStalePartials,
  initialState,
  rows,
  type TranscriptState,
} from "./transcriptState.js";

const final = (key: string, startSec: number, text = `final ${key}`): UtteranceView => ({
  id: startSec,
  sourceKey: key,
  speaker: "Others",
  text,
  startSec,
  endSec: startSec + 1,
});

function apply(messages: ServerMessage[], state: TranscriptState = initialState, nowMs = 0) {
  return messages.reduce((current, message) => applyMessage(current, message, nowMs), state);
}

const snapshot: ServerMessage = {
  type: "snapshot",
  meeting: {
    id: "m",
    title: null,
    status: "live",
    startedAtMs: 0,
    spendCents: 0,
    spendCapCents: 500,
    shareUrl: null,
    runningSummary: null,
  },
  utterances: [final("a", 1)],
  capture: { state: "live" },
  isOwner: true,
  flags: [],
  presence: [],
  githubRepo: null,
};

const partial = (key: string, text: string, startSec = 5): ServerMessage => ({
  type: "utterance_partial",
  line: { sourceKey: key, speaker: "Me", text, startSec, endSec: startSec + 1 },
});

describe("transcript state", () => {
  it("replaces a partial with newer partials, then with its final line", () => {
    let state = apply([snapshot, partial("b", "I think"), partial("b", "I think it is")]);
    expect(rows(state).map((r) => [r.text, r.isFinal])).toEqual([
      ["final a", true],
      ["I think it is", false],
    ]);
    state = apply([{ type: "utterance", utterance: final("b", 5, "I think it is 120.") }], state);
    expect(state.partials).toEqual({});
    expect(rows(state).map((r) => r.text)).toEqual(["final a", "I think it is 120."]);
  });

  it("keeps final lines in spoken order and ignores repeats", () => {
    const state = apply([
      snapshot,
      { type: "utterance", utterance: final("c", 9) },
      { type: "utterance", utterance: final("b", 4) },
      { type: "utterance", utterance: final("b", 4) },
    ]);
    expect(state.utterances.map((u) => u.sourceKey)).toEqual(["a", "b", "c"]);
  });

  it("ignores a partial that arrives after its final line", () => {
    const state = apply([snapshot, partial("a", "fin", 1)]);
    expect(state.partials).toEqual({});
  });

  it("removes a partial dropped as an echo", () => {
    const state = apply([
      snapshot,
      partial("b", "echo"),
      { type: "utterance_dropped", sourceKey: "b", reason: "echo" },
    ]);
    expect(state.partials).toEqual({});
  });

  it("clears partials when capture stops", () => {
    const state = apply([
      snapshot,
      partial("b", "half a"),
      { type: "capture_status", status: { state: "stopped" } },
    ]);
    expect(state.partials).toEqual({});
    expect(state.capture.state).toBe("stopped");
  });

  it("shows a warning with its fix until capture starts again", () => {
    let state = apply([snapshot, { type: "error", message: "No sound", fix: "Check permission" }]);
    expect(state.error).toEqual({ message: "No sound", fix: "Check permission" });
    state = apply([{ type: "capture_status", status: { state: "starting" } }], state);
    expect(state.error).toBeNull();
  });

  it("drops partials that stopped changing", () => {
    const state = apply([snapshot, partial("b", "old")], initialState, 1_000);
    expect(dropStalePartials(state, 10_000).partials).toHaveProperty("b");
    expect(dropStalePartials(state, 20_000).partials).toEqual({});
  });

  it("adds flags, appends streamed answer text, and replaces a flag on status changes", () => {
    const flag: FlagView = {
      id: "f1",
      kind: "answer",
      mode: "last_30s",
      status: "queued",
      createdBy: "Ana",
      note: null,
      utteranceIds: [1],
      windowStartSec: 0,
      windowEndSec: 2,
      result: null,
      error: null,
      model: "claude-sonnet-5-5",
      latencyFirstTokenMs: null,
      costCents: null,
      createdAtMs: 0,
      waitingUntilMs: null,
      githubUrl: null,
    };
    let state = apply([
      snapshot,
      { type: "flag_refused", message: "Too many flags" },
      { type: "flag_created", flag },
      { type: "flag_status", flag: { ...flag, status: "running" } },
      { type: "answer_token", flagId: "f1", text: "About " },
      { type: "answer_token", flagId: "f1", text: "120." },
    ]);
    expect(state.flagRefused).toBeNull();
    expect(state.flags).toEqual([{ ...flag, status: "running", result: "About 120." }]);
    state = apply(
      [{ type: "flag_status", flag: { ...flag, status: "done", result: "About 120 a minute." } }],
      state,
    );
    expect(state.flags.map((f) => [f.status, f.result])).toEqual([["done", "About 120 a minute."]]);
    expect(apply([{ type: "flag_refused", message: "Spend cap" }], state).flagRefused).toBe(
      "Spend cap",
    );
  });

  it("keeps the list of people in the meeting", () => {
    const people = [{ id: "p1", name: "Ana", selecting: true, isOwner: false }];
    expect(apply([snapshot, { type: "presence", people }]).presence).toEqual(people);
  });
});
