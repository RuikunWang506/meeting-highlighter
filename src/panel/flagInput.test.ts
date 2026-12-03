import { describe, expect, it } from "vitest";
import type { FlagView } from "../shared/messages.js";
import { createFlagMessage, flaggedLines, toggleSelection } from "./flagInput.js";

describe("createFlagMessage", () => {
  it("flags the last 30 s when nothing is selected", () => {
    expect(createFlagMessage("answer", new Set(), "  ", " Ana ")).toEqual({
      type: "create_flag",
      kind: "answer",
      mode: "last_30s",
      display_name: "Ana",
    });
  });

  it("flags the selected lines in order, with the note", () => {
    expect(createFlagMessage("do", new Set([9, 3]), " write the spec ", "")).toEqual({
      type: "create_flag",
      kind: "do",
      mode: "lines",
      utterance_ids: [3, 9],
      note: "write the spec",
      display_name: "Guest",
    });
  });
});

describe("toggleSelection", () => {
  const orderedIds = [1, 2, 3, 4, 5];
  it("toggles one line on click", () => {
    const once = toggleSelection(new Set(), 2, { shift: false, lastClickedId: null, orderedIds });
    expect([...once]).toEqual([2]);
    expect([...toggleSelection(once, 2, { shift: false, lastClickedId: 2, orderedIds })]).toEqual(
      [],
    );
  });

  it("selects a range on shift-click, in either direction", () => {
    expect(
      [...toggleSelection(new Set([4]), 2, { shift: true, lastClickedId: 4, orderedIds })].sort(),
    ).toEqual([2, 3, 4]);
  });
});

describe("flaggedLines", () => {
  it("collects the kinds of flag on each line", () => {
    const flag = (kind: FlagView["kind"], utteranceIds: number[]) =>
      ({ kind, utteranceIds }) as FlagView;
    const lines = flaggedLines([flag("answer", [1, 2]), flag("do", [2])]);
    expect([...(lines.get(1) ?? [])]).toEqual(["answer"]);
    expect([...(lines.get(2) ?? [])]).toEqual(["answer", "do"]);
    expect(lines.has(3)).toBe(false);
  });
});
