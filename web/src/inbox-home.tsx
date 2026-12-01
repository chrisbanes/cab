import { useEffect, useRef, type KeyboardEvent, type ReactNode } from "react";
import {
  inboxSelectionHref,
  inboxTabs,
  isTaskInboxItem,
  type InboxTab,
} from "../../src/operator/attention.js";
import type {
  InboxItem,
  TaskListSummary,
} from "../../src/operator/contracts.js";
import { ResourceStatus } from "./components.js";
import { requestActionLabel, requestHeading } from "./inbox-presentation.js";
import {
  emptyTabText,
  inboxTabHref,
  inboxTabLabels,
  itemCount,
} from "./inbox-tabs.js";
import { requestKindIcons, requestKindLabel } from "./request-presentation.js";
import type { ResourceState } from "./resource.js";
import { TaskRow } from "./task-views.js";
import type { TaskAggregate } from "./tasks.js";

/** Items per tab, by the server's `inboxTab`; null until the task list is read. */
export function inboxTabCounts(tasks: readonly TaskListSummary[] | undefined) {
  if (!tasks) return null;
  const counts = { "needs-you": 0, "in-progress": 0, closed: 0 };
  for (const task of tasks) counts[task.inboxTab]++;
  return counts;
}

// A chosen tab may remount with its panel; this carries its focus across.
let focusChosenTab = false;

/** The Inbox tabs: each is an address, so links, Back and reloads open it. */
export function InboxTabs({
  tab,
  counts,
  navigate,
}: {
  tab: InboxTab;
  counts: Record<InboxTab, number> | null;
  navigate: (path: string) => void;
}) {
  const choose = (next: InboxTab) => {
    if (next === tab) return;
    focusChosenTab = true;
    navigate(inboxTabHref(next));
  };
  const list = useRef<HTMLDivElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once the chosen tab renders.
  useEffect(() => {
    if (!focusChosenTab) return;
    focusChosenTab = false;
    list.current
      ?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
      ?.focus();
  }, [tab]);
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = inboxTabs.indexOf(tab),
      last = inboxTabs.length - 1;
    const next =
      event.key === "ArrowRight"
        ? index === last
          ? 0
          : index + 1
        : event.key === "ArrowLeft"
          ? index === 0
            ? last
            : index - 1
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? last
              : null;
    if (next === null) return;
    event.preventDefault();
    choose(inboxTabs[next]!);
  };
  return (
    <div
      role="tablist"
      aria-label="Inbox"
      className="inbox-tabs"
      ref={list}
      onKeyDown={move}
    >
      {inboxTabs.map((id) => (
        <button
          key={id}
          type="button"
          role="tab"
          id={`inbox-tab-${id}`}
          aria-selected={id === tab}
          aria-controls={id === tab ? "inbox-tab-panel" : undefined}
          tabIndex={id === tab ? 0 : -1}
          onClick={() => choose(id)}
        >
          {inboxTabLabels[id]}
          {counts && (
            <>
              <span className="inbox-tab-count" aria-hidden="true">
                {counts[id]}
              </span>
              <span className="sr-only">, {itemCount(counts[id])}</span>
            </>
          )}
        </button>
      ))}
    </div>
  );
}

/**
 * Problems that belong to no item, such as a runtime that won't start or workspace
 * maintenance, pinned above the list. Each opens its detail, which leads to the fix: in place
 * when `onChoose` is given, otherwise at its Needs you address.
 */
export function PinnedProblems({
  items,
  selectedId,
  onChoose,
}: {
  items: readonly InboxItem[];
  selectedId?: string | null;
  onChoose?: (item: InboxItem) => void;
}) {
  const pinned = items.filter((item) => !isTaskInboxItem(item));
  if (!pinned.length) return null;
  return (
    <ul className="inbox-pinned" aria-label="Problems without an item">
      {pinned.map((item) => {
        const Icon = requestKindIcons[item.kind],
          heading = requestHeading(item),
          body = (
            <>
              <span className="inbox-row-label">
                <Icon aria-hidden="true" />
                {requestKindLabel(item.kind)}
              </span>
              <strong>{heading.title ?? "Unavailable"}</strong>
              {heading.reason && (
                <span className="inbox-row-reason">{heading.reason}</span>
              )}
              <span className="inbox-row-action">
                {requestActionLabel(item)} →
              </span>
            </>
          );
        return (
          <li key={item.id}>
            {onChoose ? (
              <button
                type="button"
                className="inbox-row"
                data-record-id={item.id}
                data-kind={item.kind}
                aria-pressed={selectedId === item.id}
                onClick={() => onChoose(item)}
              >
                {body}
              </button>
            ) : (
              <a
                className="inbox-row"
                data-record-id={item.id}
                data-kind={item.kind}
                href={inboxSelectionHref(item)}
              >
                {body}
              </a>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * The In progress or Closed tab: the items the server lists under it. Until a task starts a
 * turn, Needs you is the getting-started card (`firstRun`) rather than the request queue.
 */
export function InboxTaskTab({
  tab,
  tasks,
  problems,
  navigate,
  refresh,
  firstRun,
  notices,
}: {
  tab: InboxTab;
  tasks: ResourceState<TaskAggregate>;
  problems: readonly InboxItem[];
  navigate: (path: string) => void;
  refresh: () => void;
  firstRun?: ReactNode;
  /** Getting-started rows that need attention after the first turn. */
  notices?: ReactNode;
}) {
  const rows = tasks.data?.tasks.filter((t) => t.inboxTab === tab) ?? [];
  return (
    <section className="inbox-tasks" aria-label="Inbox">
      {notices}
      <PinnedProblems items={problems} />
      <InboxTabs
        tab={tab}
        counts={inboxTabCounts(tasks.data?.tasks)}
        navigate={navigate}
      />
      <div
        role="tabpanel"
        id="inbox-tab-panel"
        aria-labelledby={`inbox-tab-${tab}`}
      >
        {tab === "needs-you" ? (
          firstRun
        ) : (
          <>
            {tasks.status !== "fresh" && (
              <ResourceStatus state={tasks} retry={refresh} label="Items" />
            )}
            {tasks.data && !rows.length && (
              <p className="body empty-state">{emptyTabText[tab]}</p>
            )}
            <div className="task-list">
              {rows.map((t) => (
                <TaskRow key={t.id} task={t} />
              ))}
            </div>
          </>
        )}
      </div>
    </section>
  );
}
