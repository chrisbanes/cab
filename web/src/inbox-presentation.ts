import type {
  InboxItem,
  RuntimeInboxItem,
  TaskInboxItem,
  TaskRead,
  WorkspaceMaintenanceInboxItem,
} from "../../src/operator/contracts.js";
import { type WaitCode, waitLabels } from "../../src/operator/wait-reasons.js";
import {
  type AttentionCode,
  attentionNext,
  isTaskInboxItem,
  kindLabels,
  nextAttention,
  notStartedReasons,
} from "../../src/operator/attention.js";
import { holdLines } from "../../src/operator/wait-reasons.js";
import { sayAgain } from "../../src/operator/task-noun.js";
import { maintenanceInboxReason } from "../../src/operator/workspace-maintenance-copy.js";
import {
  retriesExhausted,
  runtimeSettingsAction,
} from "../../src/operator/runtime-restart-copy.js";
import { clockLabel, midSentence } from "./presentation.js";
import { taskColumnOf } from "./task-overview.js";
import { nextActor, shownProjectName } from "./tasks.js";
import { pendingReviews } from "./result-review-presentation.js";

export const requestKindLabel = (kind: InboxItem["kind"]) => kindLabels[kind];

/** The request's action: its attention code's when it has one, otherwise its kind's. */
export const requestActionLabel = (
  item:
    | Pick<TaskInboxItem, "kind" | "attentionCode" | "lifecycle">
    | Pick<RuntimeInboxItem, "kind" | "lifecycle">
    | Pick<WorkspaceMaintenanceInboxItem, "kind" | "lifecycle">,
) =>
  item.lifecycle?.status === "resolved"
    ? "View resolved item"
    : item.lifecycle?.status === "dismissed"
      ? "View dismissed item"
      : item.kind === "runtime"
        ? runtimeSettingsAction
        : item.kind === "workspace-maintenance"
          ? "Review blocking workspaces"
          : attentionNext("item")[
              item.attentionCode ??
                (item.kind === "intervention"
                  ? "execution-uncertain"
                  : item.kind)
            ].inboxAction;

/**
 * What a request is called in the queue and the pane: the question or exact action when the read
 * model carries it, otherwise the task title. The generic question and approval reasons are not
 * shown; the intervention and native-delivery reasons are.
 */
export function requestHeading(
  item:
    | Pick<
        TaskInboxItem,
        | "kind"
        | "headline"
        | "taskTitle"
        | "projectId"
        | "projectName"
        | "reason"
        | "attentionCode"
      >
    | Pick<RuntimeInboxItem, "kind" | "headline">
    | Pick<
        WorkspaceMaintenanceInboxItem,
        "kind" | "headline" | "usage" | "blockers"
      >,
) {
  // A runtime problem names the runtime; the queue says only that retries ran out.
  if (item.kind === "runtime")
    return { title: item.headline, subtitle: null, reason: retriesExhausted };
  // The installation's maintenance item says what is unresolved; its pane lists the workspaces.
  // The service writes it with task; the web rebuilds it from the same facts with item.
  if (item.kind === "workspace-maintenance")
    return {
      title: item.headline,
      subtitle: null,
      reason: maintenanceInboxReason(item.usage, item.blockers, "item"),
    };
  // Stored headlines may span lines; the queue shows one.
  const title =
      (item.headline ?? item.taskTitle)?.replace(/\s+/g, " ").trim() ?? null,
    // The built-in project reads as no project.
    project = shownProjectName(item.projectId, item.projectName, null),
    subtitle = (item.headline ? [project, item.taskTitle] : [project])
      .filter(Boolean)
      .join(" / ");
  return {
    title,
    subtitle: subtitle || null,
    reason:
      item.attentionCode && cabWrittenReasonCodes.has(item.attentionCode)
        ? attentionNext("item")[item.attentionCode].reason
        : item.attentionCode === "not-started" && item.reason
          ? sayAgain(notStartedReasons, item.reason, "item")
          : item.kind === "intervention" || item.attentionCode
            ? item.reason
            : null,
  };
}

/**
 * Codes whose Inbox reason the service writes only as `attentionNext("task")`, so the web renders
 * the item wording from the code. Other reasons can carry agent or hold text and stay as written.
 */
const cabWrittenReasonCodes: ReadonlySet<AttentionCode> = new Set([
  "allowance-exhausted",
  "creation-cap-reached",
  "blocker-cancelled",
  "external-action-uncertain",
]);

/** Relative age such as "8m", "1h 46m" or "1d 1h"; a future time reads as just now. */
export function ageLabel(createdAt: number, now: number) {
  const minutes = Math.floor(Math.max(0, now - createdAt) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24)
    return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  return hours % 24 ? `${days}d ${hours % 24}h` : `${days}d`;
}

/** Facet counts over every loaded item, so each option shows what choosing it would list. */
export function filterCounts(items: readonly InboxItem[]) {
  const project: Record<string, number> = {},
    kind: Record<string, number> = {};
  for (const item of items) {
    // A runtime or maintenance item belongs to no project: it counts toward the total and its kind only.
    if (isTaskInboxItem(item))
      project[item.projectId] = (project[item.projectId] ?? 0) + 1;
    kind[item.kind] = (kind[item.kind] ?? 0) + 1;
  }
  return { total: items.length, project, kind };
}

export interface HoldNotice {
  id: string;
  title: string;
  items: string[];
  detail: string;
}

/** Reasons with no dedicated notice still say what holds execution. */
const heldLabels: Partial<Record<string, string>> = {
  "task-unready": "item not ready",
  "task-not-open": "item not open",
  "project-lead-unconfigured": "project lead not configured",
  "project-lead-revoked": "project lead revoked",
  "admission-blocked": "waiting to start",
};

/** What answering a question says about each notice; any id not listed falls back to a generic line. */
const answerDetails: Record<string, string> = {
  blocked:
    "Source-owned hold. Answering does not clear it; execution still waits for the GitHub blocker.",
  "blockers-unknown":
    "GitHub blockers could not be confirmed. Answering does not clear this hold.",
  "source-held":
    "Source review or hold is unresolved. Answering does not clear it.",
  dependency: "Dependency hold. Answering does not clear it.",
  paused: "Answering does not resume work.",
};

/**
 * Independent holds an approval (or, with "answer", a recorded answer) does not clear, from the
 * task read's waits in the same order as task detail and the CLI. The wording is the only thing the action changes.
 */
export function holdNotices(
  task: TaskRead["data"],
  action: "approve" | "answer",
  /**
   * The approval in view, which is not a hold on itself: its interaction id. Null when no
   * approval is in view, so every pending approval holds.
   */
  deciding: string | null,
): HoldNotice[] {
  const notices: HoldNotice[] = [],
    openBlockers = (task.source?.nativeBlockers ?? [])
      .filter((blocker) => blocker.state === "open")
      .map((blocker) => blocker.label);
  // The task read's waits in the flow's order, then what makes the task itself not startable.
  const codes = [
    ...task.waits.map((wait) => wait.code),
    ...task.admission.reasons.filter(
      (r) => r === "task-unready" || r === "task-not-open",
    ),
  ];
  for (const code of codes) {
    if (code === "imported-blockers-blocked")
      notices.push({
        id: "blocked",
        title: "Execution blocked by dependency",
        items: openBlockers,
        detail:
          "Source-owned hold. Approval does not clear it; execution still waits for the GitHub blocker.",
      });
    else if (code === "imported-blockers-unknown")
      notices.push({
        id: "blockers-unknown",
        title: "Execution held: dependencies unconfirmed",
        items: openBlockers,
        detail:
          "GitHub blockers could not be confirmed. Approval does not clear this hold.",
      });
    else if (code === "source-held")
      notices.push({
        id: "source-held",
        title: "Execution held by the source",
        items: [],
        detail:
          "Source review or hold is unresolved. Approval does not clear it.",
      });
    else if (code === "local-dependency")
      notices.push({
        id: "dependency",
        title: "Execution blocked by dependency",
        items: task.localDependencies
          .filter((dependency) => dependency.state !== "done")
          .map((dependency) => dependency.title ?? "Unavailable item"),
        detail: "Dependency hold. Approval does not clear it.",
      });
    else if (code === "project-paused")
      notices.push({
        id: "paused",
        title: "Project paused",
        items: [],
        detail: "Approval does not resume work.",
      });
    else if (code === "power-held") {
      const reason = task.waits.find((wait) => wait.code === code)?.detail;
      notices.push({
        id: code,
        title: "Execution held by power supervision",
        items: reason ? [reason] : [],
        detail: "Approving does not clear it.",
      });
    }
    // The request being decided is not a hold on itself; other open approvals still are.
    else if (
      code !== "approval" ||
      deciding === null ||
      task.waits
        .find((wait) => wait.code === code)
        ?.links.some((link) => link.kind !== "request" || link.id !== deciding)
    ) {
      // A wait's detail, such as an assignment's profile, says what the hold is about.
      const about = task.waits.find((wait) => wait.code === code)?.detail;
      notices.push({
        id: code,
        title: `Execution held (${heldLabels[code] ?? midSentence(waitLabels("item")[code as WaitCode])})`,
        items: about ? [about] : [],
        detail: "Approving does not clear it.",
      });
    }
  }
  if (!notices.length && !task.admission.eligible)
    notices.push({
      id: "held",
      title: "Execution held",
      items: [],
      detail: "Approving does not clear it.",
    });
  return action === "answer"
    ? notices.map((notice) => ({
        ...notice,
        detail: answerDetails[notice.id] ?? "Answering does not clear it.",
      }))
    : notices;
}

/**
 * `holdNotices` for surfaces that list every open approval as its own row: the merged approval
 * hold is dropped unless an approval is in view; then only the other open approvals remain.
 */
export function holdNoticesBesideRequests(
  task: TaskRead["data"],
  action: "approve" | "answer",
  deciding: string | null,
): HoldNotice[] {
  return holdNotices(task, action, deciding).filter(
    (notice) => notice.id !== "approval" || deciding !== null,
  );
}

type TaskAttentionRow = {
  id: string;
  title: string;
  kind: "request" | "hold" | "execution" | "action";
};

/** One projection feeds the pinned card, inspector count and inspector rows. */
export function taskAttentionProjection(
  task: TaskRead["data"],
  action: "approve" | "answer",
  deciding: string | null,
) {
  const requests = [...task.approvals, ...task.questions].filter(
      (request) =>
        request.status === "open" && request.lifecycle?.status !== "dismissed",
    ),
    reviews = pendingReviews(task),
    normalRunning =
      // Submission reports a healthy turn start as starting, with the same writer and capacity.
      (task.execution.state === "running" ||
        task.execution.state === "starting") &&
      !task.execution.holds.stop &&
      !task.execution.holds.uncertainty,
    // Capacity is normal queueing, never operator attention; the strip and Execution name it.
    waits = task.waits.filter((wait) => wait.code !== "capacity"),
    noticeTask = { ...task, waits },
    notices = [
      ...new Map(
        holdNoticesBesideRequests(noticeTask, action, deciding)
          .filter(
            (notice) =>
              notice.id !== "approval" ||
              !requests.some((request) => request.kind === "approval"),
          )
          .map((notice) => [notice.id, notice] as const),
      ).values(),
    ],
    cardWaits = waits.filter((wait) => wait.code !== "approval"),
    // Beside a request every notice is listed. Otherwise card waits name their own holds with
    // their Fix, and the inspector rows list only those, so the two agree and the card stays
    // compact; the strip's state badge still says when the task itself is not startable.
    shownNotices =
      requests.length > 0 || cardWaits.length === 0
        ? notices
        : notices.filter(
            (notice) =>
              notice.id !== "task-unready" && notice.id !== "task-not-open",
          ),
    cardNotices =
      requests.length > 0 || cardWaits.length === 0
        ? notices.filter(
            (notice) =>
              !(notice.id === "source-held" && task.source?.hold?.active),
          )
        : [],
    executionHolds = holdLines(task.execution.holds, task.taskHold)
      .filter(
        (hold) =>
          !normalRunning ||
          (hold.kind !== "writer" && hold.kind !== "capacity"),
      )
      .filter((hold) => !notices.some((notice) => notice.id === hold.kind)),
    attentionCodes = task.attention.codes.filter(
      (code) =>
        attentionNext("item")[code].operator &&
        code !== "question" &&
        code !== "approval" &&
        code !== "result-review" &&
        !(code === "unresolved-result" && task.unresolvedResults.length > 0),
    ),
    unresolvedResults = task.unresolvedResults,
    completionPending = task.completionRequests.filter(
      (request) => request.status === "pending",
    ),
    actions: TaskAttentionRow[] = [];

  if (
    (task.execution.state === "stopping" || task.execution.holds.stop) &&
    !executionHolds.some((hold) => hold.kind === "stop")
  )
    actions.push({
      id: "execution-stop",
      title: "Stop requested; effects may continue",
      kind: "action",
    });
  if (
    (task.execution.state === "uncertain" ||
      task.execution.holds.uncertainty ||
      attentionCodes.includes("execution-uncertain")) &&
    !executionHolds.some((hold) => hold.kind === "uncertainty")
  )
    actions.push({
      id: "execution-uncertain",
      title: attentionNext("item")["execution-uncertain"].reason,
      kind: "action",
    });
  if (
    task.source?.hold?.active &&
    !notices.some((notice) => notice.id === "source-held")
  )
    actions.push({
      id: "source-held",
      title: "Source hold is active",
      kind: "action",
    });
  for (const code of attentionCodes)
    if (
      (code !== "execution-uncertain" ||
        !executionHolds.some((hold) => hold.kind === "uncertainty")) &&
      !actions.some((item) => item.id === code)
    )
      actions.push({
        id: code,
        title: attentionNext("item")[code].reason,
        kind: "action",
      });
  for (const item of unresolvedResults)
    actions.push({
      id: `unresolved-result:${item.resultId}`,
      title: attentionNext("item")["unresolved-result"].reason,
      kind: "action",
    });
  for (const request of completionPending)
    actions.push({
      id: `completion-pending:${request.requestId}`,
      title: "Completion requested",
      kind: "action",
    });

  const pinned = Boolean(
    requests.length ||
      reviews.length ||
      actions.length ||
      cardWaits.length ||
      executionHolds.length ||
      notices.some(
        (notice) =>
          notice.id === "source-held" ||
          notice.id === "assignment-recovery-unresolved",
      ),
  );
  const rows: TaskAttentionRow[] = pinned
    ? [
        ...requests.map((request) => ({
          id: `request:${request.interactionId}`,
          title: `${request.kind === "approval" ? "Approval" : "Question"} pending`,
          kind: "request" as const,
        })),
        ...reviews.map((review) => ({
          id: `request:${review.reviewId}`,
          title: "Review requested",
          kind: "request" as const,
        })),
        ...shownNotices.map((notice) => ({
          id: `hold:${notice.id}`,
          title: notice.title,
          kind: "hold" as const,
        })),
        ...executionHolds.map((hold) => ({
          id: `execution:${hold.kind}`,
          title: hold.label,
          kind: "execution" as const,
        })),
        ...actions.filter(
          (actionItem) =>
            !notices.some((notice) => notice.id === actionItem.id),
        ),
      ]
    : [];
  return {
    pinned,
    requests,
    reviews,
    waits,
    cardWaits,
    notices,
    cardNotices,
    executionHolds,
    actions,
    unresolvedResults,
    completionPending,
    rows,
  };
}

/**
 * The queue's two groups in server order: runtime problems and interventions, then questions and
 * approvals oldest first. A runtime item leads Intervention and counts in its heading.
 */
export function queueGroups<T extends Pick<InboxItem, "kind">>(
  rows: readonly T[],
) {
  const isIntervention = (row: T) =>
      row.kind === "intervention" ||
      row.kind === "runtime" ||
      row.kind === "workspace-maintenance",
    interventions = rows.filter(isIntervention),
    requests = rows.filter((row) => !isIntervention(row));
  return [
    {
      id: "intervention",
      heading: `Intervention · ${interventions.length}`,
      items: interventions,
    },
    {
      id: "requests",
      heading: "Questions & approvals · oldest first",
      items: requests,
    },
  ].filter((group) => group.items.length);
}

/** "requester · version N · HH:MM": the identities the read model has; a missing one is omitted. */
export const requestIdentity = (
  item: Pick<TaskInboxItem, "requesterName" | "revision" | "createdAt">,
) =>
  [
    item.requesterName,
    item.revision === null ? null : `version ${item.revision}`,
    item.createdAt === null ? null : clockLabel(item.createdAt),
  ]
    .filter(Boolean)
    .join(" · ");

/** Who asked whom, from the root to the requesting assignment ("Operator → Mira → Jonas"). */
export function assignmentChain(
  task: Pick<TaskRead["data"], "assignments">,
  requestingAssignmentId: string | null,
) {
  const byId = new Map(task.assignments.map((a) => [a.assignmentId, a])),
    chain: string[] = [],
    seen = new Set<string>();
  let id: string | null | undefined = requestingAssignmentId;
  while (id) {
    const assignment = byId.get(id);
    if (!assignment || seen.has(id)) {
      if (chain.length) chain.unshift("Requester unknown");
      return chain;
    }
    seen.add(id);
    chain.unshift(assignment.name ?? "Name unavailable");
    id = assignment.requesterAssignmentId;
  }
  if (chain.length)
    chain.unshift(id === null ? "Operator" : "Requester unknown");
  return chain;
}

/**
 * The inspector's task facts; before the task read lands only the item's facts are known. The
 * next action is the operator's only while the request is still open in the queue.
 */
export const taskContext = (
  task:
    | Pick<
        TaskRead["data"],
        "task" | "execution" | "admission" | "source" | "lead" | "attention"
      >
    | undefined,
  item: Pick<TaskInboxItem, "kind" | "attentionCode" | "lifecycle">,
  open: boolean,
) => ({
  source: !task
    ? null
    : task.source
      ? `${task.source.repositoryName ?? "repository unavailable"}#${task.source.number ?? "?"}`
      : "Local item",
  // Lead accountability stays visible, in the task views' wording when there is none.
  lead: !task
    ? "Unavailable"
    : task.lead
      ? (task.lead.name ?? "Name unavailable")
      : "No lead configured",
  // The task's next actor once its read lands, as on the List and the task page.
  next: !open
    ? null
    : task
      ? nextActor(task.attention.codes, taskColumnOf(task), "item").text
      : item.attentionCode
        ? (nextAttention([item.attentionCode], "item")?.text ?? null)
        : `Next: you · ${midSentence(requestActionLabel(item))}`,
});

/** Where the selection last stood in the displayed queue, kept while it is shown there. */
export interface QueueAnchor {
  id: string;
  index: number;
  previousId: string | undefined;
  nextId: string | undefined;
}
/**
 * Previous/Next for a selection: its neighbours while it is displayed; once it has left the rows
 * (answered, filtered out or omitted), its former neighbours if still shown, else the rows now
 * either side of its former place. Never the selection itself, and nothing without its anchor.
 */
export function queueSteps<T extends { id: string }>(
  rows: readonly T[],
  selectedId: string | null,
  anchor: QueueAnchor | null,
): { previous?: T | undefined; next?: T | undefined } {
  const position = rows.findIndex((row) => row.id === selectedId);
  if (position >= 0)
    return { previous: rows[position - 1], next: rows[position + 1] };
  if (!anchor || anchor.id !== selectedId) return {};
  const shown = (id: string | undefined) => rows.find((row) => row.id === id),
    before = shown(anchor.previousId),
    after = shown(anchor.nextId),
    // Rows can arrive or leave around it, so a former neighbour places it better than its index.
    next =
      after ?? (before ? rows[rows.indexOf(before) + 1] : rows[anchor.index]),
    previous =
      before ??
      (after
        ? rows[rows.indexOf(after) - 1]
        : rows[Math.min(anchor.index, rows.length) - 1]);
  // With every row above it gone, the row that slid into its place is only Next.
  return { previous: previous === next ? undefined : previous, next };
}

/**
 * Needs you's rows: one per item (task), led by its first request in queue order, so the most
 * urgent and then the oldest. A problem that belongs to no item is its own row.
 */
export function itemRows<
  T extends Pick<InboxItem, "id" | "kind"> & { taskId?: string },
>(requests: readonly T[]): T[] {
  const seen = new Set<string>();
  return requests.filter((request) => {
    if (!isTaskInboxItem(request) || request.taskId === undefined) return true;
    if (seen.has(request.taskId)) return false;
    seen.add(request.taskId);
    return true;
  });
}

/** The row that holds a request: its item's row, or its own when it belongs to no item. */
export function rowFor<
  T extends Pick<InboxItem, "id" | "kind"> & { taskId?: string },
>(rows: readonly T[], request: T | null): T | undefined {
  if (!request) return undefined;
  return rows.find((row) =>
    isTaskInboxItem(request) && isTaskInboxItem(row)
      ? row.taskId === request.taskId
      : row.id === request.id,
  );
}

/** How many rows a set of requests makes: one per item, plus each problem without one. */
export const itemTotal = (
  requests: readonly (Pick<InboxItem, "id" | "kind"> & { taskId?: string })[],
) => itemRows(requests).length;

/**
 * A row's identity: its item, so the row stays the same element while the request leading it
 * changes (requests created in the same second order by id), or its own id without an item.
 */
export const rowKey = (
  row: Pick<InboxItem, "id" | "kind"> & { taskId?: string },
) => (row.taskId === undefined ? row.id : `item:${row.taskId}`);

/**
 * After sending an item's visibility commands in order: the ones whose reply was lost, to resend
 * with their own keys, and how many the service refused. Recorded ones are settled.
 */
export function settleSends<T>(
  commands: readonly T[],
  states: readonly ("recorded" | "unknown" | string)[],
) {
  return {
    unconfirmed: commands.filter((_, i) => states[i] === "unknown"),
    refused: states.filter((s) => s !== "recorded" && s !== "unknown").length,
  };
}

/** Who wrote a message item's message, and where it came from: "From Ann · Gmail". */
export const messageSenderText = (message: {
  sender: string | null;
  source: string | null;
}) =>
  `From ${message.sender ?? "an unavailable sender"}${message.source ? ` · ${message.source}` : ""}`;

/** The message's link and the host it opens, when it is http(s); anything else is no link. */
export function messageLink(
  link: string | null,
): { href: string; host: string } | null {
  try {
    const url = link ? new URL(link) : null;
    return url && ["http:", "https:"].includes(url.protocol)
      ? { href: link!, host: url.host }
      : null;
  } catch {
    return null;
  }
}
