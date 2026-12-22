import { ChevronLeft } from "lucide-react";
import { type ReactNode, useCallback, useEffect } from "react";
import type { AssistantInboxResponse } from "../../server/contracts.js";
import type { Session } from "../../server/contracts.js";
import type { AssistantClient } from "./assistant-api.js";
import { ResourceStatus, StatusBadge, When } from "./components.js";
import { decisionCount } from "./decision-presentation.js";
import { useResource } from "./resource.js";
import { useChanges } from "./changes.js";
import "./assistant.css";

const pollMs = 5000;

/**
 * The assistant's Inbox: one row per thread neither archived nor snoozed, newest activity
 * first, with its open decisions; or with `archived` or `snoozed`, those threads.
 */
export function ThreadInbox({
  client,
  session,
  view = "inbox",
}: {
  client: AssistantClient;
  session: Session;
  view?: "inbox" | "archived" | "snoozed";
}) {
  const loader = useCallback(
    (signal: AbortSignal) => client.readInbox(signal, view),
    [client, view],
  );
  const { state, refresh, poll } = useResource<AssistantInboxResponse>(
    `${session.csrfToken}:${view}`,
    loader,
  );
  useEffect(() => {
    const timer = setInterval(() => void poll(), pollMs);
    return () => clearInterval(timer);
  }, [poll]);
  useChanges(poll);
  const other = (
    <p className="body thread-views">
      {view !== "inbox" && (
        <a className="back-link" href="/threads">
          <ChevronLeft aria-hidden="true" size={14} />
          Back to threads
        </a>
      )}
      {view !== "snoozed" && <a href="/threads/snoozed">Snoozed threads</a>}
      {view !== "archived" && <a href="/threads/archived">Archived threads</a>}
    </p>
  );
  if (!state.data)
    return (
      <ResourceStatus
        state={state}
        retry={() => void refresh()}
        label="Threads"
      />
    );
  if (state.data.rows.length === 0)
    return (
      <>
        {view !== "inbox" ? (
          <p className="body muted">No {view} threads.</p>
        ) : (
          <p className="body muted">
            No threads here. Start one with{" "}
            <a href="/threads/new">New thread</a>.
          </p>
        )}
        {other}
      </>
    );
  return (
    <>
      <ul
        className="thread-rows"
        aria-label={
          view === "archived"
            ? "Archived threads"
            : view === "snoozed"
              ? "Snoozed threads"
              : "Threads"
        }
      >
        {state.data.rows.map((row) => (
          <InboxRow key={row.threadId} row={row} />
        ))}
      </ul>
      {other}
    </>
  );
}

/**
 * One thread's row: its title linking to it, its open decisions, a watch gap and its latest
 * activity. `current` marks the thread being read; `before` precedes the title and
 * `children` follow the row's own parts.
 */
export function InboxRow({
  row,
  current = false,
  before,
  children,
}: {
  row: AssistantInboxResponse["rows"][number];
  current?: boolean;
  before?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <li className="thread-row">
      {before}
      <a
        className="body thread-row-title"
        href={`/threads/${row.threadId}`}
        data-thread-row={row.threadId}
        aria-current={current ? "page" : undefined}
      >
        {row.title}
      </a>
      {/* Neutral: amber is for a decision at risk, which the inbox rows do not report. */}
      {row.openDecisions > 0 && (
        <StatusBadge>{decisionCount(row.openDecisions)}</StatusBadge>
      )}
      {row.watchGap && (
        <a href={`/automations/${row.watchGap.watchId}`}>
          <StatusBadge tone="error">Watch not succeeding</StatusBadge>
        </a>
      )}
      <span className="metadata muted">
        <When at={row.updatedAt} />
      </span>
      {children}
    </li>
  );
}
