import { useCallback, useEffect, useState } from "react";
import type {
  AssistantTaskStatus,
  AssistantThread,
} from "../../server/contracts.js";
import type { Session } from "../../server/contracts.js";
import type { AssistantClient } from "./assistant-api.js";
import { ResourceStatus, StatusBadge } from "./components.js";
import { useResource } from "./resource.js";
import { ThreadContext } from "./thread-context.js";
import { DecisionCard } from "./today.js";
import "./assistant.css";

const pollMs = 2000;

const statusLabels: Record<
  AssistantTaskStatus,
  { label: string; tone: "idle" | "warning" | "error" | "success" }
> = {
  queued: { label: "Queued", tone: "idle" },
  running: { label: "Running", tone: "idle" },
  waiting: { label: "Waiting", tone: "warning" },
  done: { label: "Done", tone: "success" },
  failed: { label: "Failed", tone: "error" },
  cancelled: { label: "Cancelled", tone: "idle" },
};

/**
 * One subject thread: each operator message, the status of the work it started and the
 * agent's reply, in order, then every decision its work asked with its history, then the
 * context its runs may consult. It rereads
 * until the work settles, so a reply appears on its own. `decision` (from `?decision=`) is
 * scrolled to and focused once it loads; opening it answers nothing.
 */
export function ThreadView({
  client,
  session,
  threadId,
  decision,
  onTitle,
}: {
  client: AssistantClient;
  session: Session;
  threadId: string;
  decision: string | null;
  onTitle: (title: string | null) => void;
}) {
  const loader = useCallback(
    async (signal: AbortSignal) =>
      (await client.readThread(threadId, signal)).thread,
    [client, threadId],
  );
  const { state, refresh, poll } = useResource<AssistantThread>(
    `${session.csrfToken}:${threadId}`,
    loader,
  );
  // A context change returns the thread as it now stands. Its context is shown at once, until a
  // read that started after it lands, so a failed reread never brings back what was removed;
  // only the context, so a late response never replaces newer messages or decisions.
  const [changed, setChanged] = useState<{
    thread: AssistantThread;
    at: number;
  } | null>(null);
  const thread =
    state.data && changed && changed.at > (state.fetchedAt ?? 0)
      ? { ...state.data, context: changed.thread.context }
      : state.data;
  // A lead can close its task before its turn ends, so a run still going may yet reply.
  const settled = thread?.tasks.every(
    (task) =>
      ["done", "failed", "cancelled"].includes(task.status) &&
      task.runs.every(
        (run) => run.status === "done" || run.status === "failed",
      ),
  );
  useEffect(() => {
    if (settled) return;
    const timer = setInterval(() => void poll(), pollMs);
    return () => clearInterval(timer);
  }, [poll, settled]);
  useEffect(() => {
    onTitle(thread?.title ?? null);
  }, [onTitle, thread?.title]);
  useEffect(() => () => onTitle(null), [onTitle]);
  // The decision to focus once it is shown: the linked one, then whichever was just settled,
  // once a read shows it past the revision it was settled from.
  const [focusTarget, setFocusTarget] = useState<{
    id: string;
    from?: number;
  } | null>(decision ? { id: decision } : null);
  useEffect(() => {
    if (!focusTarget) return;
    const shown = thread?.decisions.find((d) => d.id === focusTarget.id);
    if (focusTarget.from !== undefined && shown?.revision === focusTarget.from)
      return;
    const card = document.getElementById(`decision-${focusTarget.id}`);
    if (!card) return;
    card.scrollIntoView({ block: "start" });
    card.focus({ preventScroll: true });
    setFocusTarget(null);
  }, [focusTarget, thread]);

  if (!thread)
    return (
      <ResourceStatus
        state={state}
        retry={() => void refresh()}
        label="Thread messages"
      />
    );
  const tasks = new Map(thread.tasks.map((task) => [task.id, task]));
  // The work's status follows the message that started it.
  const starters = new Map<string, string>();
  for (const message of thread.messages)
    if (message.author === "operator" && !starters.has(message.taskId))
      starters.set(message.taskId, message.id);
  return (
    <>
      {state.error && (
        <ResourceStatus
          state={state}
          retry={() => void refresh()}
          label="Thread messages"
        />
      )}
      <ol className="thread-messages" aria-label="Messages">
        {thread.messages.map((message) => {
          const task = tasks.get(message.taskId);
          const status =
            task && starters.get(task.id) === message.id
              ? statusLabels[task.status]
              : undefined;
          return (
            <li
              key={message.id}
              className="thread-message"
              data-author={message.author}
            >
              <p className="metadata muted">
                {message.author === "operator" ? "You" : "Agent"}
              </p>
              {message.text === null ? (
                <p className="body muted">
                  Withheld: cab can't show this message safely.
                </p>
              ) : (
                <p className="body thread-message-text">{message.text}</p>
              )}
              {status && task && (
                <p className="thread-message-status">
                  <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
                </p>
              )}
            </li>
          );
        })}
      </ol>
      {thread.decisions.length > 0 && (
        <section
          className="thread-decisions"
          aria-labelledby="thread-decisions"
        >
          <h2 id="thread-decisions">Decisions</h2>
          <ul className="decision-list">
            {thread.decisions.map((d) => (
              <li key={`${d.id}:${d.revision}`}>
                <DecisionCard
                  decision={d}
                  client={client}
                  session={session}
                  onSettled={(settled) => {
                    setFocusTarget({ id: settled.id, from: d.revision });
                    void refresh();
                  }}
                />
              </li>
            ))}
          </ul>
        </section>
      )}
      <ThreadContext
        client={client}
        session={session}
        thread={thread}
        onChanged={(next) => {
          if (next) setChanged({ thread: next, at: Date.now() });
          void refresh();
        }}
      />
    </>
  );
}
