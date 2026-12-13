import { useCallback, useEffect } from "react";
import type { AssistantInboxResponse } from "../../src/operator/assistant-contracts.js";
import type { Session } from "../../src/operator/contracts.js";
import type { AssistantClient } from "./assistant-api.js";
import { ResourceStatus, StatusBadge } from "./components.js";
import { useOperatorResource } from "./resource.js";
import "./assistant.css";

const pollMs = 5000;

/** The assistant's Inbox: one row per thread, newest activity first, with its open decisions. */
export function ThreadInbox({
  client,
  session,
}: {
  client: AssistantClient;
  session: Session;
}) {
  const loader = useCallback(
    (signal: AbortSignal) => client.readInbox(signal),
    [client],
  );
  const { state, refresh, poll } = useOperatorResource<AssistantInboxResponse>(
    session.csrfToken,
    loader,
  );
  useEffect(() => {
    const timer = setInterval(() => void poll(), pollMs);
    return () => clearInterval(timer);
  }, [poll]);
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
      <p className="body muted">
        No threads yet. Start one with <a href="/threads/new">New thread</a>.
      </p>
    );
  return (
    <ul className="thread-rows" aria-label="Threads">
      {state.data.rows.map((row) => (
        <li key={row.threadId} className="thread-row">
          <a className="body" href={`/threads/${row.threadId}`}>
            {row.title}
          </a>
          {row.openDecisions > 0 && (
            <StatusBadge tone="warning">
              {row.openDecisions === 1
                ? "1 decision"
                : `${row.openDecisions} decisions`}
            </StatusBadge>
          )}
          <span className="metadata muted">
            {new Date(row.updatedAt).toLocaleString()}
          </span>
        </li>
      ))}
    </ul>
  );
}
