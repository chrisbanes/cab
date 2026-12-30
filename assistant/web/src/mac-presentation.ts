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

/** The Dock badge's count: the questions at risk alone, never everything that waits. */
export const badgeCount = (
  questions: readonly Pick<AssistantDecision, "atRisk">[],
): number => questions.filter((q) => q.atRisk).length;

/** The alert cursor this browser stored; undefined, so no history shows, when there is none. */
export const alertCursor = (stored: string | null): number | undefined =>
  stored !== null && /^\d{1,15}$/.test(stored) ? Number(stored) : undefined;

/** Opened from an alert, as the service worker marks it, so the page records the look as one. */
export const alertPath = (path: string) => `${path}&from=alert`;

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

/** Why the Mac app can't show alerts; null when it can. */
export const macAlertsNote = (
  notifications: "allowed" | "denied" | "undecided",
): string | null =>
  notifications === "allowed"
    ? null
    : notifications === "denied"
      ? "Notifications for cab are off, or show no alerts, in System Settings."
      : "Alerts can't be shown until you allow notifications.";
