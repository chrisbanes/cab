import { z } from "zod";
import type {
  InboxItem,
  RuntimeInboxItem,
  TaskInboxItem,
  WorkspaceMaintenanceInboxItem,
} from "./contracts.js";
import { type TaskNoun, taskWords } from "./task-noun.js";

/** A task's attention codes, in the precedence that names who acts next. */
export const attentionCodes = [
  "execution-uncertain",
  "execution-not-settled",
  "not-started",
  "allowance-exhausted",
  "stacked-blocker-failed",
  "external-action-uncertain",
  "approval",
  "question",
  "result-review",
  "unresolved-result",
  "completion-rejected",
  "creation-cap-reached",
  "blocker-cancelled",
  "question-delivery",
] as const;
export type AttentionCode = (typeof attentionCodes)[number];
export const attentionCodeSchema = z.enum(attentionCodes);

/**
 * Who acts next for each code, shared by the List, the Inbox and the task detail. cab owns
 * `question-delivery` (a recorded answer it is still delivering to the agent); the operator owns
 * the rest, and only those raise Inbox interventions. A recorded answer still keeps its Inbox
 * question item, labelled from this table.
 */
export const attentionNext = (
  noun: TaskNoun,
): Record<
  AttentionCode,
  { operator: boolean; action: string; reason: string; inboxAction: string }
> => {
  const w = taskWords(noun);
  return {
    "execution-uncertain": {
      operator: true,
      action: "inspect execution",
      reason: "Execution ownership is uncertain",
      inboxAction: "Inspect execution",
    },
    "execution-not-settled": {
      operator: true,
      action: "retire leftover execution",
      reason: "Leftover execution is not settled",
      inboxAction: "Retire leftover execution",
    },
    "not-started": {
      operator: true,
      action: "start again",
      reason:
        "Refused before it ran, or its held turn was released; Start again queues it",
      inboxAction: "Start again",
    },
    "allowance-exhausted": {
      operator: true,
      action: "set the execution allowance",
      reason: `The ${w.task}'s execution allowance holds a new turn; admitted work continues`,
      inboxAction: "Set execution allowance",
    },
    // History only: raised before stacking was removed, and resolved at upgrade.
    "stacked-blocker-failed": {
      operator: true,
      action: "no action; stacking was removed",
      reason: "A stacked blocker failed before stacking was removed",
      inboxAction: `Open ${w.task}`,
    },
    "external-action-uncertain": {
      operator: true,
      action: "Refresh delivery or check the action",
      reason: "External action outcome is unknown",
      inboxAction: "Refresh delivery or check the action",
    },
    approval: {
      operator: true,
      action: "review material & decide",
      reason: "Approval needs a decision",
      inboxAction: "Review material & decide",
    },
    question: {
      operator: true,
      action: "answer question",
      reason: "Question needs an answer",
      inboxAction: "Answer question",
    },
    "result-review": {
      operator: true,
      action: "review result",
      reason: "Result needs your review",
      inboxAction: "Review result",
    },
    "unresolved-result": {
      operator: true,
      action: "resolve result destination",
      reason: "Result destination needs attention",
      inboxAction: "Inspect execution",
    },
    "completion-rejected": {
      operator: true,
      action: "review rejected completion",
      reason: "Completion requires review",
      inboxAction: "Inspect execution",
    },
    "creation-cap-reached": {
      operator: true,
      action: `review the ${w.tasks} its agents created`,
      reason: `Its agents created the most ${w.tasks} allowed beneath it; cab refuses more`,
      inboxAction: `Open ${w.task}`,
    },
    "blocker-cancelled": {
      operator: true,
      action: "remove or reopen the cancelled blocker",
      reason: `${w.ATask} this ${w.task} waits on was cancelled, so it would wait for ever`,
      inboxAction: `Open ${w.task}`,
    },
    "question-delivery": {
      operator: false,
      action: "delivering answer",
      reason: "Answer recorded; delivery to the agent is pending",
      inboxAction: `View ${w.task}`,
    },
  };
};

/**
 * Codes whose Inbox reason is always this table's: the operator API writes
 * `attentionNext("task")[code].reason` for them, and the web renders `attentionNext("item")`.
 */
export const tableReasonCodes: ReadonlySet<AttentionCode> = new Set([
  "allowance-exhausted",
  "creation-cap-reached",
  "blocker-cancelled",
  "external-action-uncertain",
]);

/** Why a `not-started` intervention was raised, by cause; the service writes it with task. */
export const notStartedReasons = (noun: TaskNoun) => ({
  unsettled: "Refused request is waiting for execution ownership to settle",
  released: `cab interrupted the held turn and released it; Start again continues the ${taskWords(noun).task}`,
  refused: "Refused before it started; nothing ran",
});

/**
 * The leading code and its "Next:" text. `uncertainColumn` adds `execution-uncertain` for a task
 * in the Uncertain column, the List's uncertainty rule.
 */
export function nextAttention(
  codes: readonly AttentionCode[],
  noun: TaskNoun,
  uncertainColumn = false,
) {
  const code = attentionCodes.find(
    (c) =>
      codes.includes(c) || (c === "execution-uncertain" && uncertainColumn),
  );
  if (!code) return undefined;
  const next = attentionNext(noun)[code];
  return {
    code,
    operator: next.operator,
    text: `Next: ${next.operator ? "you" : "cab"} · ${next.action}`,
  };
}

/**
 * The operator-owned code an Inbox intervention stands for. Questions, approvals and result
 * reviews have their own items, and cab-owned codes raise none.
 */
export const interventionCode = (codes: readonly AttentionCode[]) =>
  attentionCodes.find(
    (c) =>
      c !== "question" &&
      c !== "approval" &&
      c !== "result-review" &&
      attentionNext("task")[c].operator &&
      codes.includes(c),
  );

/** The Inbox home page's tabs, in display order. */
export const inboxTabs = ["needs-you", "in-progress", "closed"] as const;
export type InboxTab = (typeof inboxTabs)[number];

/**
 * The one rule for a task's Inbox tab. A task needs the operator while the Inbox lists an
 * actionable request for it: a question (including an answer cab is still delivering),
 * approval, result review or intervention for a hold only the operator can clear. Dismissing
 * or resolving its last one takes it out, and so does a snooze until its time passes.
 * Otherwise an open task is in progress and a done or cancelled one is closed.
 */
export function inboxTab(
  state: string,
  actionableRequest: boolean,
  snoozed: boolean,
): InboxTab {
  if (actionableRequest && !snoozed) return "needs-you";
  return state === "open" ? "in-progress" : "closed";
}

/** One label per Inbox kind; the record keeps every kind visible if the enum grows. */
export const kindLabels: Record<InboxItem["kind"], string> = {
  question: "Question",
  approval: "Approval",
  intervention: "Intervention",
  runtime: "Runtime",
  "result-review": "Result review",
  "workspace-maintenance": "Workspace maintenance",
};

/** Task items carry a task and project; runtime and workspace maintenance items belong to none. */
export const isTaskInboxItem = <T extends Pick<InboxItem, "kind">>(
  item: T,
): item is Extract<T, Pick<TaskInboxItem, "kind">> =>
  item.kind !== "runtime" && item.kind !== "workspace-maintenance";

/**
 * The identity of one alert: what the Inbox shows, what a push notification is tagged with and
 * what the page keeps open. A question or approval is its interaction (a later delivery code is
 * not new), a result review is its request, an intervention is its task and problem, and a
 * runtime is one exhaustion episode.
 */
export function inboxAlertKey(item: InboxItem): string {
  switch (item.kind) {
    case "question":
    case "approval":
    case "result-review":
      return item.id;
    case "intervention":
      return `${item.id}:${item.attentionCode ?? ""}`;
    case "runtime":
      return `${item.id}:${item.since}`;
    // A refresh keeps the episode's start, so only a recurrence is a new alert.
    case "workspace-maintenance":
      return `${item.id}:${item.createdAt}`;
    default: {
      const exhaustive: never = item;
      return exhaustive;
    }
  }
}

/** The Inbox address that selects one request, used by the page's queue and by push links. */
export function inboxSelectionHref(
  item:
    | Pick<TaskInboxItem, "id" | "kind" | "taskId">
    | Pick<RuntimeInboxItem, "id" | "kind">
    | Pick<WorkspaceMaintenanceInboxItem, "id" | "kind">,
): string {
  switch (item.kind) {
    case "question":
    case "approval":
    case "intervention":
    case "result-review":
      return `/inbox?task=${item.taskId}&request=${encodeURIComponent(item.id)}`;
    case "runtime":
    case "workspace-maintenance":
      return `/inbox?request=${encodeURIComponent(item.id)}`;
    default: {
      const exhaustive: never = item;
      return exhaustive;
    }
  }
}
