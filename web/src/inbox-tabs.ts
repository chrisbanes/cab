import { inboxTabs, type InboxTab } from "../../src/operator/attention.js";

/** The Inbox home page's tab names; the operator interface calls a task an item. */
export const inboxTabLabels: Record<InboxTab, string> = {
  "needs-you": "Needs you",
  "in-progress": "In progress",
  closed: "Closed",
};

/** The tab an Inbox address opens: `?tab=`, or Needs you. */
export function inboxTabOf(path: string): InboxTab {
  const tab = new URLSearchParams(path.split(/[?#]/)[1] ?? "").get("tab");
  return inboxTabs.find((t) => t === tab) ?? "needs-you";
}

export const inboxTabHref = (tab: InboxTab) =>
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

/** What an empty tab says. */
export const emptyTabText: Record<InboxTab, string> = {
  "needs-you": "Nothing needs you.",
  "in-progress": "No items in progress.",
  closed: "No closed items.",
};

/** The tab's accessible count, such as "3 items". */
export const itemCount = (n: number) => `${n} item${n === 1 ? "" : "s"}`;
