import type { AssistantDecision } from "../../server/contracts.js";
import { todaySections } from "./decision-presentation.js";

/** What the Mac app's menu bar light remembers between two reads of Today. */
export interface CheckInMemory {
  /** The next check-in the last read reported. */
  next: number | null;
  /** A check-in window opened with questions waiting, and the popover hasn't been opened since. */
  due: boolean;
  /** The last check-in found opened: the same read, looked at again, doesn't open it twice. */
  opened: number | null;
}

export const noCheckIn: CheckInMemory = {
  next: null,
  due: false,
  opened: null,
};

/** The memory after a read: a reported check-in now in the past opened its window. */
export function afterRead(
  memory: CheckInMemory,
  read: {
    waiting: number;
    nextCheckInAt: number | null;
    now: number;
    /** The popover is open, so the operator has seen what waits. */
    shown: boolean;
  },
): CheckInMemory {
  const opened =
    memory.next !== null &&
    memory.next <= read.now &&
    memory.next !== memory.opened;
  return {
    opened: opened ? memory.next : memory.opened,
    next: read.nextCheckInAt,
    due: !read.shown && read.waiting > 0 && (memory.due || opened),
  };
}

/** Whether the menu bar item is lit: a question is at risk, or a check-in is due. */
export const isLit = (
  questions: readonly Pick<AssistantDecision, "atRisk">[],
  { due }: CheckInMemory,
): boolean => questions.some((q) => q.atRisk) || (due && questions.length > 0);

/** The questions the popover steps through, in the order Today lists them. */
export const popoverOrder = (
  questions: readonly AssistantDecision[],
): AssistantDecision[] =>
  todaySections({
    decisions: questions,
    snoozed: [],
    undelivered: [],
    sent: [],
    reading: [],
  }).flatMap(({ items }) =>
    items.flatMap((i) => (i.kind === "decision" ? [i.decision] : [])),
  );
