// Small helpers for flagging, kept free of React so they can be tested.
import type { ClientMessage, FlagView } from "../shared/messages.js";
import type { FlagKind } from "../shared/types.js";

/**
 * The create_flag message for a click or key press: the selected lines if any
 * are selected, otherwise the last 30 s.
 */
export function createFlagMessage(
  kind: FlagKind,
  selectedIds: ReadonlySet<number>,
  note: string,
  displayName: string,
): ClientMessage {
  const trimmedNote = note.trim();
  return {
    type: "create_flag",
    kind,
    ...(selectedIds.size > 0
      ? { mode: "lines", utterance_ids: [...selectedIds].sort((a, b) => a - b) }
      : { mode: "last_30s" }),
    ...(trimmedNote ? { note: trimmedNote } : {}),
    display_name: displayName.trim() || "Guest",
  };
}

/** For each flagged line, the kinds of flag on it (to colour flagged lines). */
export function flaggedLines(flags: FlagView[]): Map<number, Set<FlagKind>> {
  const lines = new Map<number, Set<FlagKind>>();
  for (const flag of flags) {
    for (const id of flag.utteranceIds) {
      const kinds = lines.get(id) ?? new Set<FlagKind>();
      kinds.add(flag.kind);
      lines.set(id, kinds);
    }
  }
  return lines;
}

/**
 * Lines selected by a click. A plain click toggles one line; a shift-click
 * selects every line from the last clicked one to this one.
 * `orderedIds` is every final line's id in transcript order.
 */
export function toggleSelection(
  selected: ReadonlySet<number>,
  clickedId: number,
  {
    shift,
    lastClickedId,
    orderedIds,
  }: { shift: boolean; lastClickedId: number | null; orderedIds: number[] },
): Set<number> {
  const next = new Set(selected);
  if (shift && lastClickedId !== null) {
    const from = orderedIds.indexOf(lastClickedId);
    const to = orderedIds.indexOf(clickedId);
    if (from !== -1 && to !== -1) {
      const [low, high] = from < to ? [from, to] : [to, from];
      for (const id of orderedIds.slice(low, high + 1)) next.add(id);
      return next;
    }
  }
  if (next.has(clickedId)) next.delete(clickedId);
  else next.add(clickedId);
  return next;
}

/** True when a key press is meant for a text field, not a shortcut. */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.isContentEditable ||
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT"
  );
}
