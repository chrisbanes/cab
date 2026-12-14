import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  AssistantTaskStatus,
  AssistantThread,
} from "../../server/contracts.js";
import type { Session } from "../../server/contracts.js";
import type { AssistantClient } from "./assistant-api.js";
import { Button, ResourceStatus, StatusBadge } from "./components.js";
import { useResource } from "./resource.js";
import { ThreadComposer } from "./thread-composer.js";
import { type ContextPatch, ThreadContext } from "./thread-context.js";
import { DecisionCard, SnoozeMenu, useCommand } from "./today.js";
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

/** A message's first non-empty line, which names the task it started. */
const firstLine = (text: string) =>
  text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) ?? "";

/**
 * One subject thread: each operator message, the status of the task it started and the
 * agent's reply, in order, then a follow-up composer, the thread's tasks, every decision its
 * tasks asked with its history, and the context its runs may consult. Each message and
 * decision names its task. It rereads until the work settles, so a reply appears on its own.
 * `decision` (from `?decision=`) and `task` (from `?task=`) are scrolled to and focused once
 * they load, and the linked decision is marked; opening a decision answers nothing. The thread
 * can be archived or restored and snoozed or woken here.
 */
export function ThreadView({
  client,
  session,
  threadId,
  generation,
  signedIn,
  decision,
  task: linkedTask,
  visit,
  onTitle,
  onShown,
}: {
  client: AssistantClient;
  session: Session;
  threadId: string;
  /** The sign-in its reads belong to: a new one discards them and reads again. */
  generation: number;
  /** Signed out, it reads nothing until signed in again. */
  signedIn: boolean;
  decision: string | null;
  task: string | null;
  /** Changes with each navigation, so following the same task link again refocuses it. */
  visit: number;
  onTitle: (title: string | null) => void;
  /** Called once per sign-in, after the thread is first shown in it, before it is painted. */
  onShown?: () => void;
}) {
  // Reads are numbered as they start. A confirmed context change patches the context of every
  // read that started before it was confirmed, and is dropped once a read started after it
  // succeeds: a failed reread never brings back what was removed, and the patch touches only
  // its own link, never newer links, messages or decisions.
  const reads = useRef(0);
  const loader = useCallback(
    async (signal: AbortSignal) => {
      const generation = ++reads.current;
      return {
        generation,
        thread: (await client.readThread(threadId, signal)).thread,
      };
    },
    [client, threadId],
  );
  // Signed out, the scope is held, so nothing new is read until signed in again; a thread
  // first opened then is read once signed in.
  const scope = useRef<string | null>(null);
  if (signedIn) scope.current = `${generation}:${threadId}`;
  const { state, refresh, poll } = useResource(scope.current, loader);
  // An answer that arrives later rereads the scope shown then, never the one it started in.
  const latest = useRef({ refresh, signedIn });
  latest.current = { refresh, signedIn };
  const reread = useCallback(() => {
    if (latest.current.signedIn) void latest.current.refresh();
  }, []);
  const attention = useCommand(reread);
  const [patches, setPatches] = useState<
    { confirmed: number; patch: ContextPatch }[]
  >([]);
  const read = state.data;
  const thread = useMemo<AssistantThread | null>(
    () =>
      read && {
        ...read.thread,
        context: patches
          .filter((p) => read.generation <= p.confirmed)
          .reduce((context, p) => p.patch(context), read.thread.context),
      },
    [read, patches],
  );
  // A lead can close its task before its turn ends, so a run still going may yet reply.
  const settled = thread?.tasks.every(
    (task) =>
      ["done", "failed", "cancelled"].includes(task.status) &&
      task.runs.every(
        (run) => run.status === "done" || run.status === "failed",
      ),
  );
  // A snooze in force ends on its own, so a settled thread keeps polling until it has.
  const snoozed =
    thread?.snoozedUntil != null ||
    thread?.decisions.some((d) => d.snoozedUntil !== null);
  useEffect(() => {
    if (!signedIn || (settled && !snoozed)) return;
    const timer = setInterval(() => void poll(), pollMs);
    return () => clearInterval(timer);
  }, [poll, settled, snoozed, signedIn]);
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
  // The linked task, focused once the thread is shown, again on each visit to its link.
  const [taskTarget, setTaskTarget] = useState<{
    id: string;
    visit: number;
  } | null>(null);
  useEffect(() => {
    setTaskTarget(linkedTask ? { id: linkedTask, visit } : null);
  }, [linkedTask, visit]);
  const shown = thread !== null;
  const announced = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (!shown || announced.current === generation) return;
    announced.current = generation;
    onShown?.();
  }, [shown, onShown, generation]);
  // Once shown, the follow-up composer stays while the thread is read again, so what is typed
  // there keeps its caret through a new sign-in.
  const everShown = useRef(false);
  if (shown) everShown.current = true;
  const followUp = everShown.current && (
    <section
      key="follow-up"
      className="thread-follow-up"
      aria-labelledby="thread-follow-up"
    >
      <h2 id="thread-follow-up">Follow up</h2>
      <ThreadComposer
        client={client}
        session={session}
        threadId={threadId}
        onStarted={reread}
      />
    </section>
  );
  useEffect(() => {
    if (!shown || !taskTarget) return;
    const item = document.getElementById(`task-${taskTarget.id}`);
    if (!item) return;
    item.scrollIntoView({ block: "start" });
    item.focus({ preventScroll: true });
    setTaskTarget(null);
  }, [taskTarget, shown]);

  if (!thread)
    return (
      <>
        <ResourceStatus
          state={state}
          retry={() => void refresh()}
          label="Thread messages"
        />
        {followUp}
      </>
    );
  const tasks = new Map(thread.tasks.map((task) => [task.id, task]));
  // Only the thread's own requests are numbered; a watch's runs are named as such, and
  // context links are offered for the latest own request, as the service binds them.
  const requests = thread.tasks.filter((task) => !task.watchId);
  const numbers = new Map(requests.map((task, i) => [task.id, i + 1]));
  const taskName = (taskId: string) =>
    numbers.has(taskId) ? `Task ${numbers.get(taskId)}` : "Watch run";
  // The work's status follows the message that started it.
  const starters = new Map<string, (typeof thread.messages)[number]>();
  for (const message of thread.messages)
    if (message.author === "operator" && !starters.has(message.taskId))
      starters.set(message.taskId, message);
  const taskLink = (taskId: string) => (
    <a href={`/threads/${thread.id}?task=${taskId}`}>{taskName(taskId)}</a>
  );
  const archive = (action: "archive" | "restore") =>
    attention.run(
      (commandId) =>
        client.archiveThread(
          thread.id,
          action,
          { commandId },
          session.csrfToken,
        ),
      action === "archive" ? "Couldn't archive." : "Couldn't restore.",
    );
  const snooze = (until: number | null) =>
    attention.run(
      (commandId) =>
        client.snoozeThread(thread.id, { commandId, until }, session.csrfToken),
      until === null ? "Couldn't end the snooze." : "Couldn't snooze.",
    );
  return (
    <>
      {state.error && (
        <ResourceStatus
          state={state}
          retry={() => void refresh()}
          label="Thread messages"
        />
      )}
      <section className="thread-attention" aria-label="Thread attention">
        {(thread.archivedAt !== null || thread.snoozedUntil !== null) && (
          <p className="metadata muted" role="status">
            {[
              thread.archivedAt !== null && "Archived",
              thread.snoozedUntil !== null &&
                `Snoozed until ${new Date(thread.snoozedUntil).toLocaleString()}`,
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
        )}
        <div className="thread-attention-actions">
          <Button
            type="button"
            variant="secondary"
            disabled={attention.busy}
            onClick={() =>
              archive(thread.archivedAt === null ? "archive" : "restore")
            }
          >
            {thread.archivedAt === null ? "Archive" : "Restore"}
          </Button>
          {thread.snoozedUntil === null ? (
            <SnoozeMenu
              label="Snooze thread"
              disabled={attention.busy}
              onSnooze={snooze}
            />
          ) : (
            <Button
              type="button"
              variant="secondary"
              disabled={attention.busy}
              onClick={() => snooze(null)}
            >
              End snooze
            </Button>
          )}
          <a className="body" href={`/automations/new?thread=${thread.id}`}>
            Watch this thread
          </a>
        </div>
        {attention.notice}
      </section>
      <ol className="thread-messages" aria-label="Messages">
        {thread.messages.map((message) => {
          const task = tasks.get(message.taskId);
          const status =
            task && starters.get(task.id)?.id === message.id
              ? statusLabels[task.status]
              : undefined;
          return (
            <li
              key={message.id}
              className="thread-message"
              data-author={message.author}
            >
              <p className="metadata muted thread-message-meta">
                <span>{message.author === "operator" ? "You" : "Agent"}</span>
                {taskLink(message.taskId)}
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
      {followUp}
      <section className="thread-tasks" aria-labelledby="thread-tasks">
        <h2 id="thread-tasks">Tasks</h2>
        <ol className="task-list">
          {thread.tasks.map((task) => {
            const status = statusLabels[task.status];
            const text = starters.get(task.id)?.text;
            return (
              <li
                key={task.id}
                id={`task-${task.id}`}
                className="task"
                tabIndex={-1}
                aria-labelledby={`task-${task.id}-name`}
              >
                <h3 id={`task-${task.id}-name`} className="task-name">
                  {taskName(task.id)}
                </h3>
                <p className="body task-request">
                  {text == null
                    ? "Withheld: cab can't show this message safely."
                    : firstLine(text)}
                </p>
                <p className="metadata task-meta">
                  <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
                  <span className="muted">
                    {task.runs.length === 1
                      ? "1 run"
                      : `${task.runs.length} runs`}
                  </span>
                </p>
              </li>
            );
          })}
        </ol>
      </section>
      {thread.decisions.length > 0 && (
        <section
          className="thread-decisions"
          aria-labelledby="thread-decisions"
        >
          <h2 id="thread-decisions">Decisions</h2>
          <ul className="decision-list">
            {thread.decisions.map((d) => (
              <li key={`${d.id}:${d.revision}`} className="thread-decision">
                <p className="metadata muted">{taskLink(d.taskId)}</p>
                <DecisionCard
                  decision={d}
                  client={client}
                  session={session}
                  highlighted={d.id === decision}
                  onSnoozed={reread}
                  onSettled={(settled) => {
                    setFocusTarget({ id: settled.id, from: d.revision });
                    reread();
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
        thread={{ ...thread, tasks: requests }}
        onChanged={(patch) => {
          if (patch) {
            const confirmed = reads.current;
            setPatches((current) => [...current, { confirmed, patch }]);
          }
          reread();
        }}
      />
    </>
  );
}
