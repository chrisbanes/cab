import { inboxTabs } from "../../src/operator/attention.js";
import type { TaskPriority } from "../../src/core/task-priority.js";

/** The Inbox home page's views: the tabs, then Snoozed beside them. */
export const inboxViews = [...inboxTabs, "snoozed"] as const;
export type InboxView = (typeof inboxViews)[number];

/** The Inbox home page's tab names; the operator interface calls a task an item. */
export const inboxTabLabels: Record<InboxView, string> = {
  "needs-you": "Needs you",
  "in-progress": "In progress",
  closed: "Closed",
  snoozed: "Snoozed",
};

/** The view an Inbox address opens: `?tab=`, or Needs you. */
export function inboxTabOf(path: string): InboxView {
  const tab = new URLSearchParams(path.split(/[?#]/)[1] ?? "").get("tab");
  return inboxViews.find((t) => t === tab) ?? "needs-you";
}

export const inboxTabHref = (tab: InboxView) =>
  tab === "needs-you" ? "/inbox" : `/inbox?tab=${tab}`;

/**
 * Where a former home or task list address lands: the Inbox, on the tab that holds what it
 * listed. Other addresses are not rewritten.
 */
export function legacyHomeUrl(pathname: string, search: string) {
  if (pathname === "/") return "/inbox";
  if (pathname !== "/tasks") return null;
  const state = new URLSearchParams(search).get("state");
  return inboxTabHref(
    state === "Done" || state === "Cancelled" ? "closed" : "in-progress",
  );
}

/** What an empty view says. */
export const emptyTabText: Record<InboxView, string> = {
  "needs-you": "Nothing needs you.",
  "in-progress": "No items in progress.",
  closed: "No closed items.",
  snoozed: "No snoozed items.",
};

/** The tab's accessible count, such as "3 items". */
export const itemCount = (n: number) => `${n} item${n === 1 ? "" : "s"}`;

export const priorityLabels: Record<TaskPriority, string> = {
  low: "Low",
  normal: "Normal",
  high: "High",
  urgent: "Urgent",
};

/** When a snoozed item returns, in the operator's locale. */
export const snoozedUntilText = (until: number) =>
  `Snoozed until ${new Date(until).toLocaleString(undefined, {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  })}`;

const pad = (n: number) => String(n).padStart(2, "0");

/** A local time as a `datetime-local` input value. */
export const snoozeInputValue = (time: number) => {
  const d = new Date(time);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

/** The snooze a form offers first: 09:00 tomorrow, local time. */
export function defaultSnoozeUntil(now: number) {
  const d = new Date(now);
  d.setDate(d.getDate() + 1);
  d.setHours(9, 0, 0, 0);
  return d.getTime();
}

/** A `datetime-local` value as a time to snooze until; null unless it is in the future. */
export function snoozeUntilOf(value: string, now: number): number | null {
  const time = new Date(value).getTime();
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value) && time > now
    ? time
    : null;
}

/**
 * The priority select's first option: the agent decides. While it does, it names the priority
 * the agent (or the default) gave; once the operator chose one, it hands the choice back.
 */
export const agentDecidesLabel = (
  priority: TaskPriority,
  setBy: "agent" | "operator" | null,
) =>
  setBy === "operator"
    ? "Let the agent decide"
    : `Agent decides (${priorityLabels[priority]})`;

export const snoozePassedText =
  "That time has passed. Choose a later time to snooze until.";
