import { shownProjectName } from "./tasks.js";
import { Textarea } from "./ui/textarea.js";
import { AgentChip } from "./agent-chip.js";
import type { OperatorCommand } from "../../src/operator/contracts.js";
import { NativeSelect } from "./ui/native-select.js";
import { Card } from "./ui/card.js";
import {
  Fragment,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  inboxReadSchema,
  type InboxItem,
  type Session,
  type TaskListSummary,
  type Workspace,
} from "../../src/operator/contracts.js";
import { InboxTabs, inboxTabCounts, PinnedProblems } from "./inbox-home.js";
import { inboxTabHref, priorityLabels } from "./inbox-tabs.js";
import { ItemTriage } from "./item-triage.js";
import {
  projectLabel,
  workspaceLabels,
} from "../../src/operator/project-labels.js";
import type { OperatorClient } from "./api.js";
import { ChevronDown, ChevronUp } from "lucide-react";
import { ActionLink, Button, ResourceStatus } from "./components.js";
import { Badge } from "./ui/badge.js";
import { useMediaQuery } from "./use-media-query.js";
import {
  ageLabel,
  filterCounts,
  itemRows,
  itemTotal,
  rowFor,
  rowKey,
  settleSends,
  type QueueAnchor,
  queueGroups,
  queueSteps,
  requestActionLabel,
  requestHeading,
  requestIdentity,
  requestKindLabel,
  messageSenderText,
} from "./inbox-presentation.js";
import { clockLabel } from "./presentation.js";
import { inboxSummaryOf, requestKindIcons } from "./request-presentation.js";
import { useOperatorResource } from "./resource.js";
import {
  answerHolds,
  ApprovalDetail,
  InterventionDetail,
  RuntimeDetail,
  useInboxTask,
  WorkspaceMaintenanceDetail,
} from "./inbox-detail.js";
import { InboxContext } from "./inbox-context.js";
import {
  inboxSelectionHref,
  isTaskInboxItem,
} from "../../src/operator/attention.js";
import { workspaceMaintenanceInboxId } from "../../src/core/inbox-lifecycle.js";
import { closeResolvedNotifications } from "./notifications.js";
import { shortcutApplies } from "./focus-mode.js";
import { QuestionResponse } from "./question-response.js";
import { ResultReviewPanel } from "./result-review.js";
import type { QuestionResponseStates } from "./question-response-state.js";
import {
  taskProjectReadOnly,
  taskReadOnlyNotice,
} from "./project-lifecycle-model.js";
import "./inbox.css";
export class InboxState {
  project = "";
  kind = "";
  scrollTop = 0;
  selected: InboxItem | null = null;
  /** The request a wide layout opened by itself; not navigation, so no history entry. */
  auto: InboxItem | null = null;
  /** Where the phone detail came from, so Back can focus it without selecting anything. */
  returnFocus: { id: string; index: number } | null = null;
  /** Where the selection last stood in the queue, so Previous/Next continue after it leaves. */
  anchor: QueueAnchor | null = null;
  /** Unsent result review drafts by review, shared with task detail; cleared only by `clear`. */
  reviewDrafts = new Map<string, string>();
  /** A fresh view of the queue; unsent review drafts survive it. */
  resetView() {
    this.project = "";
    this.kind = "";
    this.scrollTop = 0;
    this.selected = null;
    this.auto = null;
    this.returnFocus = null;
    this.anchor = null;
  }
  /** Sign-out and session changes: the view and every unsent draft. */
  clear() {
    this.resetView();
    this.reviewDrafts.clear();
  }
}
/** What the Inbox asks the shell header to show; the shell only merges it into its props. */
export interface InboxHeader {
  subtitle?: string;
  /** Single-column layout with a request open: a Back link, the request title and one action. */
  detail?: {
    title: string;
    subtitle?: string;
    back: { href: string; label: string };
    /** Absent for a request with no task to open. */
    action?: ReactNode;
  };
}
export async function loadInbox(
  client: OperatorClient,
  signal: AbortSignal,
  status = "actionable",
) {
  // A notification that arrives while this read is in flight is newer than what it saw.
  const startedAt = Date.now();
  const items: InboxItem[] = [];
  let cursor: string | null = null;
  const seen = new Set<string>();
  for (;;) {
    const page: import("zod").infer<typeof inboxReadSchema> = await client.read(
      `/api/operator/inbox${status === "actionable" && !cursor ? "" : `?${new URLSearchParams({ ...(status === "actionable" ? {} : { status }), ...(cursor ? { cursor } : {}) })}`}`,
      inboxReadSchema,
      signal,
    );
    items.push(...page.data.items);
    if (!page.data.nextCursor) {
      // Both callers (the shell's summary and this route) pass through here, so a notification
      // whose request is no longer waiting closes after whichever read happens.
      if (status === "actionable")
        void closeResolvedNotifications(items, page.data.complete, startedAt);
      return {
        items,
        complete: page.data.complete,
        unavailable: page.data.unavailable,
        observedAt: page.observedAt,
      };
    }
    if (seen.has(page.data.nextCursor)) throw Error("unavailable");
    seen.add(page.data.nextCursor);
    cursor = page.data.nextCursor;
  }
}
export function Inbox({
  client,
  session,
  path,
  navigate,
  state,
  questions,
  observation,
  onSummary,
  onHeader,
  chrome,
  queueRefresh,
  tasks,
  notices,
  onTasksChanged,
}: {
  client: OperatorClient;
  session: Session;
  path: string;
  navigate: (path: string) => void;
  state: InboxState;
  questions: QuestionResponseStates;
  /** The workspace read: its change refreshes the list and its projects name the filter. */
  observation: Workspace | null;
  /** Reports the unresolved total and project count (or null) so the shell matches this list. */
  onSummary?: (summary: ReturnType<typeof inboxSummaryOf>) => void;
  /** Reports the header content for this view (null on unmount). */
  onHeader?: (header: InboxHeader | null) => void;
  /** At the sidebar shell the queue header owns the page heading, summary and Refresh. */
  chrome?: { onRefresh: () => void; refreshing: boolean } | undefined;
  /** On a phone the header has no Refresh, so the filter row ends with it. */
  queueRefresh?: { onRefresh: () => void; refreshing: boolean } | undefined;
  /** The task list read, which counts the items under each tab. */
  tasks?: readonly TaskListSummary[] | undefined;
  /** Getting-started rows that need attention, above the pinned problems. */
  notices?: ReactNode;
  /** Re-reads the task list, whose tabs a recorded answer or visibility change moves. */
  onTasksChanged?: () => void;
}) {
  const requestedStatus =
    new URLSearchParams(path.split("?")[1] ?? "").get("status") ?? "actionable";
  const status = ["actionable", "resolved", "dismissed"].includes(
    requestedStatus,
  )
    ? requestedStatus
    : "actionable";
  const loader = useCallback(
    async (signal: AbortSignal) => {
      const actionable = await loadInbox(client, signal);
      const view =
        status === "actionable"
          ? actionable
          : await loadInbox(client, signal, status);
      return { ...view, actionable, viewStatus: status };
    },
    [client, status],
  );
  const resource = useOperatorResource(
      `${session.csrfToken}:action-inbox:${status}`,
      loader,
    ),
    poll = useRef(resource.poll);
  poll.current = resource.poll;
  useEffect(() => {
    const timer = setInterval(() => poll.current(), 15000);
    return () => clearInterval(timer);
  }, []);
  const changed = () => {
    resource.refresh();
    onTasksChanged?.();
  };
  const actionableSummary = inboxSummaryOf({
    data: resource.state.data?.actionable ?? null,
    error: resource.state.error,
  });
  const count = actionableSummary?.count,
    projectCount = actionableSummary?.projects;
  useEffect(() => {
    onSummary?.(
      count === undefined || projectCount === undefined
        ? null
        : { count, projects: projectCount },
    );
    return () => onSummary?.(null);
  }, [count, projectCount, onSummary]);
  const seen = useRef(observation);
  useEffect(() => {
    if (seen.current !== observation) {
      seen.current = observation;
      if (observation) poll.current();
    }
  }, [observation]);
  const [startSentFor, setStartSentFor] = useState<string | null>(null);
  const [, render] = useState(0),
    queue = useRef<HTMLDivElement>(null),
    single = useMediaQuery("(max-width: 760px)"),
    // The task-context inspector has room from 1280px.
    inspector = useMediaQuery("(min-width: 1280px)") && !single;
  const params = new URLSearchParams(path.split("?")[1] ?? ""),
    urlId = params.get("request"),
    urlTask = params.get("task"),
    // A wide layout without a request in the URL shows the last chosen one, else the one it opened itself.
    implicit = !urlId && !single ? (state.selected ?? state.auto) : null,
    selectedId = urlId ?? implicit?.id ?? null,
    // A runtime or maintenance item belongs to no task: its id alone selects it.
    runtimeId = Boolean(
      selectedId?.startsWith("runtime:") ||
        selectedId === workspaceMaintenanceInboxId,
    ),
    taskId =
      urlTask ??
      (implicit && isTaskInboxItem(implicit) ? implicit.taskId : null) ??
      null;
  const sameRequest = (item: InboxItem) =>
    item.id === selectedId &&
    (!isTaskInboxItem(item) || item.taskId === taskId);
  const items = resource.state.data?.items ?? [],
    current = items.find(sameRequest);
  if (current && urlId) state.selected = current;
  const selected = selectedId
    ? (current ??
      (urlId
        ? state.selected && sameRequest(state.selected)
          ? state.selected
          : null
        : implicit))
    : null;
  // The queue's display order (grouped) is the one order for position, Previous/Next and focus.
  // Problems without an item are pinned above the tabs rather than queued.
  const requests = queueGroups(
    items.filter(
      (item) =>
        (status !== "actionable" || isTaskInboxItem(item)) &&
        (!state.project ||
          (isTaskInboxItem(item) && item.projectId === state.project)) &&
        (!state.kind || item.kind === state.kind),
    ),
  ).flatMap((group) => group.items);
  // One row per item: its first request leads, and the pane lists the rest.
  const rows = itemRows(requests);
  // A sent start is kept only for the selection it was sent from; another selection drops the
  // pane (and its command), so the flag must not describe a later one.
  // biome-ignore lint/correctness/useExhaustiveDependencies: clears exactly when the selection changes.
  useEffect(() => setStartSentFor(null), [selectedId]);
  // One read of the selected request's task serves its holds, approval facts and the inspector.
  const task = useInboxTask(
    client,
    session,
    // An intervention below the inspector width shows nothing from the task read, except the
    // Start again it offers in place.
    selectedId &&
      taskId &&
      !runtimeId &&
      (inspector ||
        selected?.kind !== "intervention" ||
        selected.attentionCode === "not-started" ||
        startSentFor === taskId)
      ? taskId
      : null,
    resource.state.fetchedAt,
    "request",
  );
  // Only a task read decides: a read still loading, failed or skipped never makes the Inbox read-only.
  const taskData = task.state.data?.data,
    projectReadOnly = taskData
      ? taskProjectReadOnly(taskData.task.projectId, taskData.project)
      : false;
  // Open the first request once per chosen status when its first fresh read arrives on a wide layout.
  // Keyed by status so a stale effect for the outgoing status cannot use up the next one's auto-open.
  const autoFor = useRef<string | null>(status);
  const observedStatus = useRef(status);
  useEffect(() => {
    if (observedStatus.current === status) return;
    observedStatus.current = status;
    // Only the select arms its destination; links and history cancel an obsolete mount arm.
    if (autoFor.current !== status) autoFor.current = null;
  }, [status]);
  useEffect(() => {
    if (
      autoFor.current !== status ||
      resource.state.status !== "fresh" ||
      resource.state.data?.viewStatus !== status
    )
      return;
    autoFor.current = null;
    const first = rows[0];
    if (!single && !urlId && !state.selected && !state.auto && first) {
      state.auto = first;
      render((v) => v + 1);
    }
  });
  // Keep the queue's own scroll across detail visits (a hidden queue forgets its offset), and
  // again once a remount's first read has rows to scroll.
  const hasRows = rows.length > 0;
  useLayoutEffect(() => {
    if (queue.current && hasRows && !(single && urlId))
      queue.current.scrollTop = state.scrollTop;
  }, [state, single, urlId, hasRows]);
  // Returning from the phone detail focuses the opened row, or the row now at its place.
  useLayoutEffect(() => {
    if (!single || urlId || !state.returnFocus || !queue.current) return;
    const { id, index } = state.returnFocus,
      list = [...queue.current.querySelectorAll<HTMLElement>(".inbox-row")],
      // A pinned problem sits above the queue, in the same pane.
      row =
        queue.current
          .closest(".inbox-queue")
          ?.querySelector<HTMLElement>(
            `.inbox-pinned .inbox-row[data-record-id="${CSS.escape(id)}"]`,
          ) ??
        list.find((el) => el.dataset.rowKey === id) ??
        list[Math.min(index, list.length - 1)];
    if (row || resource.state.status === "fresh") state.returnFocus = null;
    row?.focus({ preventScroll: true });
  }, [single, urlId, state, resource.state.status]);
  // The selection's row: its item's row while any of the item's requests is queued.
  const selectedRow = rowFor(rows, selected),
    position = selectedRow ? rows.indexOf(selectedRow) : -1;
  if (selected && position >= 0)
    state.anchor = {
      id: selected.id,
      index: position,
      // Neighbours by item, so a new request leading a row still finds it.
      previousId: rows[position - 1] && rowKey(rows[position - 1]!),
      nextId: rows[position + 1] && rowKey(rows[position + 1]!),
    };
  const anchored = Boolean(selected && state.anchor?.id === selected.id),
    heading = selected
      ? `${requestKindLabel(selected.kind)}${position >= 0 ? ` · ${position + 1} of ${rows.length}` : ""}`
      : null,
    // Only a complete read shows a request has left: an incomplete one may simply omit it.
    leftQueue = Boolean(
      selected &&
        !current &&
        resource.state.status === "fresh" &&
        resource.state.data?.complete,
    ),
    recorded = Boolean(
      selected &&
        isTaskInboxItem(selected) &&
        questions.recordedHere(selected.taskId, selected.id),
    );
  const subtitle =
    status !== "actionable"
      ? `${resource.state.data?.items.length ?? 0} ${status} · ${count ?? "—"} actionable`
      : count === undefined || projectCount === undefined
        ? undefined
        : leftQueue && recorded
          ? `${count} unresolved · confirmation retained`
          : count === 0
            ? "0 unresolved across your projects"
            : projectCount === 0
              ? `${count} unresolved`
              : `${count} unresolved across ${projectCount} project${projectCount === 1 ? "" : "s"}`;
  const detailTitle = single && selected ? heading : null,
    detailSubtitle =
      (selected && isTaskInboxItem(selected)
        ? shownProjectName(selected.projectId, selected.projectName, null)
        : null) ?? undefined,
    detailTask =
      selected && isTaskInboxItem(selected) ? selected.taskId : undefined,
    detailRuntime = Boolean(selected && !isTaskInboxItem(selected));
  useEffect(() => {
    onHeader?.(
      detailTitle && (detailTask || detailRuntime)
        ? {
            ...(subtitle ? { subtitle } : {}),
            detail: {
              title: detailTitle,
              ...(detailSubtitle ? { subtitle: detailSubtitle } : {}),
              back: { href: "/inbox", label: "Inbox" },
              ...(detailTask
                ? {
                    action: (
                      <ActionLink
                        variant="secondary"
                        href={`/tasks/${detailTask}`}
                      >
                        Open item
                      </ActionLink>
                    ),
                  }
                : {}),
            },
          }
        : subtitle
          ? { subtitle }
          : null,
    );
  }, [
    onHeader,
    detailTitle,
    detailSubtitle,
    detailTask,
    detailRuntime,
    subtitle,
  ]);
  useEffect(() => () => onHeader?.(null), [onHeader]);
  const labels = workspaceLabels(observation);
  const loaded =
      status === "actionable" ? items.filter(isTaskInboxItem) : items,
    counts = filterCounts(loaded),
    projects = [
      ...new Map(
        loaded.flatMap((item) =>
          isTaskInboxItem(item)
            ? [[item.projectId, item.projectName] as const]
            : [],
        ),
      ),
    ],
    filtered = Boolean(state.project || state.kind),
    complete = Boolean(resource.state.data?.complete),
    empty = complete && !loaded.length;
  const now = Date.now();
  const choose = (item: InboxItem) => {
    state.selected = item;
    const itemRow = rowFor(rows, item);
    state.returnFocus = {
      id: rowKey(itemRow ?? item),
      index: Math.max(0, itemRow ? rows.indexOf(itemRow) : 0),
    };
    navigate(
      inboxSelectionHref(item) +
        (status === "actionable" ? "" : `&status=${status}`),
    );
  };
  /** After a recorded answer: leave the confirmation without opening another request. */
  const back = () => {
    state.selected = null;
    state.auto = null;
    navigate("/inbox");
  };
  const clear = () => {
    state.project = "";
    state.kind = "";
    render((v) => v + 1);
  };
  const row = (item: InboxItem) => {
    const Icon = requestKindIcons[item.kind],
      heading = requestHeading(item),
      more = isTaskInboxItem(item)
        ? requests.filter((r) => isTaskInboxItem(r) && r.taskId === item.taskId)
            .length - 1
        : 0;
    return (
      <button
        type="button"
        className="inbox-row"
        key={rowKey(item)}
        data-row-key={rowKey(item)}
        data-record-id={item.id}
        data-kind={item.kind}
        aria-pressed={selectedRow?.id === item.id}
        onClick={() => choose(item)}
      >
        <span className="inbox-row-label">
          <Icon aria-hidden="true" />
          {requestKindLabel(item.kind)}
        </span>
        <strong title={heading.title ?? undefined}>
          {heading.title ?? "Unavailable item"}
        </strong>
        {heading.subtitle && (
          <span className="inbox-row-subtitle">{heading.subtitle}</span>
        )}
        {heading.reason && (
          <span className="inbox-row-reason">{heading.reason}</span>
        )}
        <span className="inbox-row-action">{requestActionLabel(item)} →</span>
        {isTaskInboxItem(item) && item.priority !== "normal" && (
          <span className="inbox-row-priority" data-priority={item.priority}>
            {priorityLabels[item.priority]} priority
          </span>
        )}
        {more > 0 && (
          <span className="inbox-row-more">
            {more} more request{more === 1 ? "" : "s"}
          </span>
        )}
        {isTaskInboxItem(item) && (
          <span className="inbox-row-people">
            <AgentChip className="inbox-row-agent" agent={item.agent} />
            {item.message && (
              <span className="inbox-row-sender">
                {messageSenderText(item.message)}
              </span>
            )}
          </span>
        )}
        {((isTaskInboxItem(item) && item.requesterName) ||
          item.createdAt !== null) && (
          <span className="inbox-row-meta">
            {isTaskInboxItem(item) && item.requesterName}
            {isTaskInboxItem(item) &&
              item.requesterName &&
              item.createdAt !== null &&
              " · "}
            {item.createdAt !== null && (
              <time dateTime={new Date(item.createdAt).toISOString()}>
                {clockLabel(item.createdAt)} · {ageLabel(item.createdAt, now)}
              </time>
            )}
          </span>
        )}
      </button>
    );
  };
  // A review is known by its item, or by the task read before the queue lists it.
  const isReview =
      selected?.kind === "result-review" ||
      (!selected &&
        Boolean(
          task.state.data?.data.resultReviews?.some(
            (r) => r.reviewId === selectedId,
          ),
        )),
    isQuestion =
      selected?.kind === "question" ||
      (!selected &&
        !isReview &&
        !selectedId?.startsWith("intervention:") &&
        !runtimeId),
    // Questions and reviews put their response first, then visibility and identities.
    responseFirst = isQuestion || isReview,
    selectedHeading = selected ? requestHeading(selected) : null,
    KindIcon = selected ? requestKindIcons[selected.kind] : null,
    neighbours = queueSteps(
      rows.map((row) => ({ id: rowKey(row), row })),
      selectedRow ? rowKey(selectedRow) : (selected?.id ?? null),
      state.anchor,
    ),
    previous = neighbours.previous?.row,
    next = neighbours.next?.row,
    continuation = next ?? previous,
    continuationHeading = continuation ? requestHeading(continuation) : null;
  // J and K step like the wide layout's Previous/Next; the moved-to request's heading takes focus.
  const steps = useRef({ previous, next, choose });
  steps.current = { previous, next, choose };
  const focusHeading = useRef(false),
    detailHeading = useRef<HTMLHeadingElement>(null),
    selectedRowKey = selectedRow ? rowKey(selectedRow) : undefined,
    // The selected item's queued requests, and those its visibility change covers.
    sameItem = (request: InboxItem) =>
      Boolean(
        selected &&
          isTaskInboxItem(selected) &&
          isTaskInboxItem(request) &&
          request.taskId === selected.taskId,
      ),
    selectedRequests = requests.filter(sameItem),
    visibilityGroup = selected
      ? [selected, ...items.filter((i) => sameItem(i) && i.id !== selected.id)]
      : [];
  useEffect(() => {
    if (single) return;
    const onKey = (event: KeyboardEvent) => {
      const target = event.target instanceof HTMLElement ? event.target : null,
        { previous, next, choose } = steps.current;
      // A menu, such as the sidebar's account menu, keeps its own letters.
      if (target?.closest('[role="menu"], [role="menubar"], [role="listbox"]'))
        return;
      const item = shortcutApplies("j", event, target)
        ? next
        : shortcutApplies("k", event, target)
          ? previous
          : undefined;
      if (!item) return;
      event.preventDefault();
      focusHeading.current = true;
      choose(item);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [single]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the selection moves, after its row renders.
  useEffect(() => {
    if (!focusHeading.current || !detailHeading.current) return;
    focusHeading.current = false;
    detailHeading.current.focus();
    [...(queue.current?.querySelectorAll<HTMLElement>(".inbox-row") ?? [])]
      .find((el) => el.dataset.rowKey === selectedRowKey)
      ?.scrollIntoView({ block: "nearest" });
  }, [selectedId, selectedRowKey]);
  const meta = selected && isTaskInboxItem(selected) && (
    <div className="inbox-detail-meta">
      {requestIdentity(selected) && (
        <p className="inbox-identity">{requestIdentity(selected)}</p>
      )}
      {status === "actionable" && !projectReadOnly && (
        <ItemTriage
          key={selected.taskId}
          item={selected}
          priority={selected.priority}
          prioritySetBy={selected.prioritySetBy}
          client={client}
          session={session}
          onChanged={changed}
        />
      )}
      {!inspector && (selected.evidence || selected.conversation) && (
        <div className="inbox-detail-links">
          {selected.evidence && (
            <ActionLink variant="secondary" href={selected.evidence}>
              Item evidence
            </ActionLink>
          )}
          {selected.conversation && (
            <ActionLink variant="secondary" href={selected.conversation}>
              Requesting conversation
            </ActionLink>
          )}
        </div>
      )}
    </div>
  );
  return (
    <section
      className={`action-inbox ${selectedId ? "inbox-selected" : ""} ${empty && !selectedId ? "inbox-empty" : ""}`}
      aria-label="Action Inbox"
    >
      <div className="inbox-queue">
        <div className="inbox-queue-head">
          {chrome && (
            <div className="inbox-title">
              <h1 className="inbox-heading">Inbox</h1>
              {subtitle && <p className="inbox-summary">{subtitle}</p>}
              <Button
                variant="secondary"
                onClick={chrome.onRefresh}
                disabled={chrome.refreshing}
              >
                Refresh
              </Button>
            </div>
          )}
          {notices}
          <PinnedProblems
            items={resource.state.data?.actionable.items ?? []}
            selectedId={selectedId}
            onChoose={choose}
          />
          <InboxTabs
            tab="needs-you"
            counts={inboxTabCounts(tasks)}
            navigate={navigate}
          />
          <div className="inbox-filters">
            <NativeSelect
              aria-label="Inbox status"
              value={status}
              onChange={(e) => {
                state.resetView();
                autoFor.current = e.target.value;
                navigate(
                  `/inbox${e.target.value === "actionable" ? "" : `?status=${e.target.value}`}`,
                );
              }}
            >
              <option value="actionable">Actionable</option>
              <option value="resolved">Resolved</option>
              <option value="dismissed">Dismissed</option>
            </NativeSelect>
            <NativeSelect
              aria-label="Project"
              value={state.project}
              onChange={(e) => {
                state.project = e.target.value;
                render((v) => v + 1);
              }}
            >
              <option value="">All projects · {counts.total}</option>
              {projects.map(([id, name]) => (
                <option key={id} value={id}>
                  {projectLabel(labels, id, name).text} ·{" "}
                  {counts.project[id] ?? 0}
                </option>
              ))}
            </NativeSelect>
            <NativeSelect
              aria-label="Request kind"
              value={state.kind}
              onChange={(e) => {
                state.kind = e.target.value;
                render((v) => v + 1);
              }}
            >
              <option value="">All request types · {counts.total}</option>
              <option value="question">
                Questions · {counts.kind.question ?? 0}
              </option>
              <option value="approval">
                Approvals · {counts.kind.approval ?? 0}
              </option>
              <option value="result-review">
                Result reviews · {counts.kind["result-review"] ?? 0}
              </option>
              <option value="intervention">
                Interventions · {counts.kind.intervention ?? 0}
              </option>
              {status !== "actionable" && (
                <>
                  <option value="runtime">
                    Runtime · {counts.kind.runtime ?? 0}
                  </option>
                  <option value="workspace-maintenance">
                    Workspace maintenance ·{" "}
                    {counts.kind["workspace-maintenance"] ?? 0}
                  </option>
                </>
              )}
            </NativeSelect>
            {queueRefresh && (
              <Button
                variant="secondary"
                onClick={queueRefresh.onRefresh}
                disabled={queueRefresh.refreshing}
              >
                Refresh
              </Button>
            )}
          </div>
        </div>
        <ResourceStatus
          state={resource.state}
          retry={resource.refresh}
          label="Inbox"
        />
        {resource.state.data && !resource.state.data.complete && (
          <p role="alert">
            Queue coverage is incomplete. Unavailable requests may remain.
          </p>
        )}
        <div
          className="inbox-rows"
          role="tabpanel"
          id="inbox-tab-panel"
          aria-labelledby="inbox-tab-needs-you"
          ref={queue}
          onScroll={(e) => {
            state.scrollTop = e.currentTarget.scrollTop;
          }}
        >
          {queueGroups(rows).map((group) => (
            <Fragment key={group.id}>
              <h2 className="inbox-group">{group.heading}</h2>
              {group.items.map(row)}
            </Fragment>
          ))}
          {!rows.length && resource.state.status === "fresh" && (
            <Card className="inbox-empty-card">
              {!complete ? (
                <p>No requests visible in available coverage.</p>
              ) : filtered && loaded.length ? (
                <>
                  <h2 className="small-heading">No matching requests.</h2>
                  <p className="body muted">
                    Nothing matches these filters. There are still{" "}
                    {itemTotal(loaded)} unresolved items across all projects.
                  </p>
                  <Button variant="secondary" onClick={clear}>
                    Clear filters
                  </Button>
                </>
              ) : (
                <>
                  <h2 className="small-heading">Nothing needs you.</h2>
                  <p className="body muted">
                    Questions, approvals and execution problems will appear
                    here. Other items are in progress or closed.
                  </p>
                  <ActionLink
                    variant="secondary"
                    href={inboxTabHref("in-progress")}
                  >
                    See items in progress
                  </ActionLink>
                </>
              )}
            </Card>
          )}
        </div>
        <p className="inbox-caption">
          {status === "actionable"
            ? "Only items that need your decision or intervention. Routine progress stays in item views."
            : "Inbox history. Dismissed requests do not block completion; no answer, approval or execution release is implied."}
          {!single && " J and K move between requests."}
        </p>
      </div>
      <section className="inbox-detail" aria-label="Selected request">
        {selectedId && (taskId || runtimeId) ? (
          <>
            {heading && selected && KindIcon && (
              <header className="inbox-detail-header">
                <Badge
                  className="inbox-kind"
                  variant={
                    selected.kind === "intervention" ||
                    selected.kind === "runtime"
                      ? "destructive"
                      : "attention"
                  }
                >
                  <KindIcon aria-hidden="true" />
                  {requestKindLabel(selected.kind)}
                </Badge>
                {position >= 0 && (
                  <span className="inbox-position">
                    {position + 1} of {rows.length}
                  </span>
                )}
                {!single && (
                  <span className="inbox-detail-tools">
                    {isTaskInboxItem(selected) && (
                      <a
                        className="inbox-open-task"
                        href={`/tasks/${selected.taskId}`}
                      >
                        Open item
                      </a>
                    )}
                    {anchored && (
                      <>
                        <Button
                          variant="secondary"
                          className="inbox-step"
                          aria-label="Previous request"
                          aria-keyshortcuts="K"
                          title="Previous request (K)"
                          disabled={!previous}
                          onClick={() => previous && choose(previous)}
                        >
                          <ChevronUp aria-hidden="true" />
                        </Button>
                        <Button
                          variant="secondary"
                          className="inbox-step"
                          aria-label="Next request"
                          aria-keyshortcuts="J"
                          title="Next request (J)"
                          disabled={!next}
                          onClick={() => next && choose(next)}
                        >
                          <ChevronDown aria-hidden="true" />
                        </Button>
                      </>
                    )}
                  </span>
                )}
              </header>
            )}
            <div className="inbox-detail-body">
              {selectedRequests.length > 1 && (
                <nav
                  className="inbox-item-requests"
                  aria-label="Requests on this item"
                >
                  <ul>
                    {selectedRequests.map((request) => (
                      <li key={request.id}>
                        <button
                          type="button"
                          aria-current={
                            request.id === selectedId ? "true" : undefined
                          }
                          onClick={() => choose(request)}
                        >
                          {requestKindLabel(request.kind)} ·{" "}
                          {requestHeading(request).title ?? "Unavailable"}
                        </button>
                      </li>
                    ))}
                  </ul>
                </nav>
              )}
              {selected && (
                <div className="inbox-detail-intro">
                  {selectedHeading?.subtitle && (
                    <p className="inbox-detail-project">
                      {selectedHeading.subtitle}
                    </p>
                  )}
                  <h2 ref={detailHeading} tabIndex={-1}>
                    {selectedHeading?.title ?? "Selected request"}
                  </h2>
                  {selectedHeading?.reason && selected.kind !== "runtime" && (
                    <p className="inbox-reason">{selectedHeading.reason}</p>
                  )}
                  {leftQueue && (
                    <p role="status">
                      This request has left the current queue. Its exact detail
                      remains selected.
                    </p>
                  )}
                  {leftQueue &&
                    (continuation && continuationHeading ? (
                      <button
                        type="button"
                        className="inbox-continue"
                        onClick={() => choose(continuation)}
                      >
                        <span className="inbox-continue-label">
                          Next request <span aria-hidden="true">→</span>
                        </span>
                        <strong>
                          {continuationHeading.title ?? "Unavailable item"}
                        </strong>
                        {continuationHeading.subtitle && (
                          <span className="inbox-row-subtitle">
                            {continuationHeading.subtitle}
                          </span>
                        )}
                      </button>
                    ) : filtered && loaded.length ? (
                      <p className="inbox-continue-end">
                        No more requests match these filters.{" "}
                        <Button variant="secondary" onClick={clear}>
                          Clear filters
                        </Button>
                      </p>
                    ) : (
                      <p className="inbox-continue-end">
                        {status === "actionable"
                          ? "No actionable requests remain."
                          : "No more requests in this view."}{" "}
                        <ActionLink
                          variant="secondary"
                          href={inboxTabHref("in-progress")}
                        >
                          See items in progress
                        </ActionLink>
                      </p>
                    ))}
                </div>
              )}
              {!responseFirst && meta}
              {selected && !responseFirst && (
                <InboxVisibility
                  key={`${selected.id}:${selected.lifecycle?.status}`}
                  item={selected}
                  group={visibilityGroup}
                  client={client}
                  session={session}
                  onChanged={changed}
                />
              )}
              {projectReadOnly && (
                <p role="status">{taskReadOnlyNotice(taskData?.project)}</p>
              )}
              {selected?.lifecycle &&
              selected.lifecycle.status !== "actionable" &&
              // A resolved review still shows its outcome and material.
              !(isReview && selected.lifecycle.status === "resolved") ? (
                <p>
                  {selected.lifecycle.status === "resolved"
                    ? "This request is resolved and cannot be answered or restored."
                    : selected.kind === "question" ||
                        selected.kind === "approval"
                      ? "Dismissed. This request remains unanswered but is no longer required for completion."
                      : selected.kind === "result-review"
                        ? "Dismissed. The review stays pending and no response was recorded."
                        : "Dismissed from Inbox. The underlying condition is unchanged."}
                </p>
              ) : isReview ? (
                task.state.data ? (
                  <ResultReviewPanel
                    key={selectedId}
                    client={client}
                    session={session}
                    task={task.state.data.data}
                    reviewId={selectedId}
                    onChanged={changed}
                    // Without its queue item the pane's heading cannot name the decision.
                    showDecision={!selected}
                    drafts={state.reviewDrafts}
                    readOnly={projectReadOnly}
                  />
                ) : (
                  <ResourceStatus
                    state={task.state}
                    retry={task.refresh}
                    label="Review"
                  />
                )
              ) : isQuestion && taskId && projectReadOnly ? (
                <ActionLink
                  variant="secondary"
                  href={`/tasks/${taskId}?request=${selectedId}`}
                >
                  Open question
                </ActionLink>
              ) : isQuestion && taskId ? (
                <QuestionResponse
                  client={client}
                  session={session}
                  taskId={taskId}
                  interactionId={selectedId}
                  states={questions}
                  onRecorded={changed}
                  observedAt={resource.state.fetchedAt}
                  requesterName={selected?.requesterName}
                  compactContext={Boolean(selected)}
                  onBack={back}
                  holds={answerHolds(task.state)}
                />
              ) : selected?.kind === "approval" ? (
                <ApprovalDetail item={selected} resource={task} />
              ) : selected?.kind === "runtime" ? (
                <RuntimeDetail item={selected} />
              ) : selected?.kind === "workspace-maintenance" ? (
                <WorkspaceMaintenanceDetail
                  client={client}
                  session={session}
                  item={selected}
                />
              ) : selected ? (
                <InterventionDetail
                  item={selected}
                  leftQueue={leftQueue}
                  startKept={startSentFor === taskId}
                  start={
                    task.state.data && !projectReadOnly
                      ? {
                          client,
                          session,
                          task: task.state.data.data,
                          onChanged: changed,
                          onStart: () => setStartSentFor(taskId),
                        }
                      : undefined
                  }
                />
              ) : (
                <p>Selected request is unavailable.</p>
              )}
              {selected && responseFirst && (
                <InboxVisibility
                  key={`${selected.id}:${selected.lifecycle?.status}`}
                  item={selected}
                  group={visibilityGroup}
                  client={client}
                  session={session}
                  onChanged={changed}
                />
              )}
              {responseFirst && meta}
            </div>
          </>
        ) : (
          <p>Select a request to review its complete form or exact material.</p>
        )}
      </section>
      {inspector && selected && isTaskInboxItem(selected) && (
        <InboxContext
          item={selected}
          task={task}
          open={!leftQueue && !recorded}
        />
      )}
    </section>
  );
}

function InboxVisibility({
  item,
  group = [item],
  client,
  session,
  onChanged,
}: {
  item: InboxItem;
  /** The item's requests in this view, the selected one first: a change covers them all. */
  group?: readonly InboxItem[];
  client: OperatorClient;
  session: Session;
  onChanged: () => void;
}) {
  const [note, setNote] = useState(""),
    // Commands not yet confirmed; a retry resends each with its own key.
    [pending, setPending] = useState<OperatorCommand[] | null>(null),
    [message, setMessage] = useState(""),
    [busy, setBusy] = useState(false),
    [recorded, setRecorded] = useState(false),
    [revealed, setRevealed] = useState(false),
    refocus = useRef(false),
    focusNote = useRef(false),
    noteId = useId();
  const lifecycle = item.lifecycle;
  if (!lifecycle) return null;
  const action = lifecycle.status === "dismissed" ? "restore" : "dismiss";
  // Dismiss covers the item's dismissible actionable requests; Restore its dismissed ones.
  const covered = group.filter((request) =>
    action === "restore"
      ? request.lifecycle?.status === "dismissed"
      : request.lifecycle?.status === "actionable" && request.dismissible,
  );
  const several = covered.length > 1,
    // What one change covers, named when it is not the request in view.
    only = covered[0],
    covers = several
      ? `${covered.length} requests`
      : only && only.id !== item.id
        ? `the ${requestKindLabel(only.kind).toLowerCase()}`
        : null;
  const run = async () => {
    const commands =
      pending ??
      covered.flatMap((request) =>
        request.lifecycle
          ? [
              {
                type: `inbox.${action}` as "inbox.dismiss" | "inbox.restore",
                key: crypto.randomUUID(),
                itemId: request.id,
                expectedRevision: request.lifecycle.revision,
                ...(action === "dismiss" && note ? { note } : {}),
              },
            ]
          : [],
      );
    setPending(commands);
    setBusy(true);
    // The message describes what was changed, not the request in view.
    const kind = only?.kind ?? item.kind;
    try {
      const states: string[] = [];
      for (const command of commands)
        states.push((await client.command(command, session.csrfToken)).state);
      const { unconfirmed, refused } = settleSends(commands, states);
      if (!unconfirmed.length && !refused) {
        setRecorded(true);
        setPending(null);
        setMessage(
          several
            ? action === "dismiss"
              ? `Dismissed ${commands.length} requests. No answer, decision or agent input was sent.`
              : `Restored ${commands.length} requests. No work was started.`
            : action === "dismiss"
              ? kind === "question" || kind === "approval"
                ? "Dismissed. No answer or agent input was sent. This request is no longer required for completion."
                : kind === "result-review"
                  ? "Dismissed. No response was recorded; the review stays pending."
                  : "Dismissed. Only Inbox visibility changed; the underlying condition is unchanged."
              : kind === "question" || kind === "approval"
                ? "Restored. No work was started. A pending request is required for completion again."
                : "Restored. No work was started.",
        );
        onChanged();
      } else {
        // Only unconfirmed commands are resent; recorded and refused ones are settled.
        setMessage(
          unconfirmed.length
            ? "Reply unavailable. Retry to reconcile the same request."
            : "The item changed or this action is unavailable. Refresh Inbox.",
        );
        setPending(unconfirmed.length ? unconfirmed : null);
        if (unconfirmed.length + refused < commands.length) onChanged();
      }
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="inbox-lifecycle">
      <p>
        {lifecycle.status === "resolved"
          ? lifecycle.resolution
          : lifecycle.status === "dismissed"
            ? `Dismissed ${lifecycle.dismissedAt === null ? "" : new Date(lifecycle.dismissedAt).toLocaleString()}`
            : null}
      </p>
      {lifecycle.note && <p>{lifecycle.note}</p>}
      {message && <p role="status">{message}</p>}
      {!recorded &&
        lifecycle.status !== "resolved" &&
        covered.length > 0 &&
        (action === "restore" ? (
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() => void run()}
          >
            {pending
              ? "Retry visibility change"
              : covers
                ? `Restore ${covers}`
                : "Restore"}
          </Button>
        ) : revealed || pending ? (
          <>
            <label htmlFor={noteId}>Dismissal note (optional)</label>
            <Textarea
              id={noteId}
              ref={(el) => {
                if (el && focusNote.current) {
                  focusNote.current = false;
                  el.focus();
                }
              }}
              maxLength={4096}
              value={note}
              disabled={busy || !!pending}
              onChange={(e) => setNote(e.target.value)}
            />
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => void run()}
            >
              {pending
                ? "Retry visibility change"
                : covers
                  ? `Dismiss ${covers}`
                  : "Dismiss request"}
            </Button>
            {!pending && (
              <Button
                variant="secondary"
                disabled={busy}
                onClick={() => {
                  setRevealed(false);
                  setNote("");
                  refocus.current = true;
                }}
              >
                Cancel
              </Button>
            )}
          </>
        ) : (
          <Button
            ref={(el) => {
              if (el && refocus.current) {
                refocus.current = false;
                el.focus();
              }
            }}
            variant="secondary"
            onClick={() => {
              focusNote.current = true;
              setRevealed(true);
            }}
          >
            Dismiss
          </Button>
        ))}
    </div>
  );
}
