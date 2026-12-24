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
import {
  Button,
  InlineText,
  ResourceStatus,
  StatusBadge,
  When,
} from "./components.js";
import { cardTitle } from "./decision-presentation.js";
import { useResource } from "./resource.js";
import { ThreadComposer } from "./thread-composer.js";
import { newerContext } from "./context-presentation.js";
import { elapsedLabel } from "./run-presentation.js";
import { TaskMove } from "./task-move.js";
import { ThreadContext } from "./thread-context.js";
import { ChosenStep, NextSteps } from "./next-steps.js";
import { DecisionCard, SnoozeMenu, useCommand, useCommands } from "./today.js";
import { useChanges } from "./changes.js";
import "./assistant.css";

const pollMs = 2000;
// After this long with no read changing the thread, it is read every `idlePollMs` instead.
const quietMs = 60_000;
const idlePollMs = 15_000;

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

type Task = AssistantThread["tasks"][number];

/**
 * Whether the task's work is queued or running, so it can be stopped: a turn waiting on a
 * native question reads `waiting` but its run is still running.
 */
const inFlight = (task: Task) =>
  task.status === "queued" ||
  task.status === "running" ||
  (task.status === "waiting" && task.runs.at(-1)?.status === "running");

/**
 * A task's status as shown: a stop reads Stopping until its agent stopped, then Stopped, never a
 * failure, or Stop not confirmed when cab couldn't confirm it; work in flight, how long.
 */
function shownStatus(task: Task, now: number) {
  if (task.agentStop === "ending")
    return { label: "Stopping", tone: "idle" as const };
  if (task.agentStop === "unconfirmed")
    return { label: "Stop not confirmed", tone: "error" as const };
  if (task.stoppedAt !== undefined)
    return { label: "Stopped", tone: "idle" as const };
  const status = statusLabels[task.status];
  const run = task.runs.at(-1);
  return inFlight(task) && run
    ? {
        ...status,
        label: `${status.label} · ${elapsedLabel(run.startedAt, now)}`,
      }
    : status;
}

/** A message's first non-empty line, which names the task it started. */
const firstLine = (text: string) =>
  text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) ?? "";

type Move = AssistantThread["moves"][number];

/** Where a task moved out of this thread went: a link to it in its new thread. */
function MovedTo({ move }: { move: Move }) {
  return (
    <li className="thread-message thread-move">
      <p className="metadata">
        <a
          id={`move-${move.id}`}
          href={`/threads/${move.threadId}?task=${move.taskId}`}
        >
          {`Moved “${move.taskTitle ?? "a task"}” to ${move.threadTitle ?? "another thread"}`}
        </a>
        <span className="muted">
          {" · "}
          <When at={move.movedAt} />
        </span>
      </p>
    </li>
  );
}

/** Where a task in this thread was moved from, linking back. */
function MovedFrom({ move }: { move: Move | undefined }) {
  if (!move) return null;
  return (
    <p className="metadata thread-message-meta">
      <a href={`/threads/${move.threadId}`}>
        {`Moved from ${move.threadTitle ?? "another thread"}`}
      </a>
    </p>
  );
}

/** Links to the tasks a run started, each in its own new thread. */
export function StartedTasks({
  created,
}: {
  created:
    | { taskId: string; threadId: string; title: string | null }[]
    | undefined;
}) {
  if (!created?.length) return null;
  return (
    <ul className="metadata" aria-label="Started tasks">
      {created.map((c) => (
        <li key={c.taskId}>
          <a href={`/threads/${c.threadId}?task=${c.taskId}`}>
            {`Started ${c.title ?? "a task in a new thread"}`}
          </a>
        </li>
      ))}
    </ul>
  );
}

/**
 * One subject thread: each operator message, the status of the task it started and the
 * agent's reply, in order, then a follow-up composer, the thread's tasks, every decision its
 * tasks asked with its history, and the context its runs may consult. Each message and
 * decision names its task. It rereads on an interval, settled or not, so a reply or another
 * client's change appears on its own. `decision` (from `?decision=`) and `task` (from
 * `?task=`) are scrolled to and focused once they load, and the linked decision is marked;
 * opening a decision answers nothing. The thread can be archived or restored and snoozed or
 * woken here.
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
  // The last snapshot a read returned, serialized, and when a read or command last changed
  // things: the poll slows once nothing has for `quietMs`.
  const seen = useRef({ json: "", changedAt: Date.now() });
  const loader = useCallback(
    async (signal: AbortSignal) => {
      const { thread } = await client.readThread(threadId, signal);
      const json = JSON.stringify(thread);
      if (!signal.aborted && json !== seen.current.json)
        seen.current = { json, changedAt: Date.now() };
      return thread;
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
  // The polling effect's reschedule, so a command's reread also restarts the 2 s cadence.
  const restart = useRef<(() => void) | null>(null);
  const reread = useCallback(() => {
    seen.current.changedAt = Date.now();
    if (latest.current.signedIn) void latest.current.refresh();
    restart.current?.();
  }, []);
  const attention = useCommand(reread);
  // Each task's Stop, keyed by task, so a retry after an unconfirmed send reuses its command id.
  const stops = useCommands(reread);
  // A Retry after signing in again resends the same command with the current session's token.
  const currentSession = useRef(session);
  currentSession.current = session;
  // What each confirmed Stop announced: the stop's own label (Stopping, then how it settled),
  // which the stop's response gives until a read shows the stop, or the status the task had
  // already settled in. Whether that response left the stop unconfirmed also stands until a read
  // shows the stop.
  const [stopNotices, setStopNotices] = useState<
    ReadonlyMap<string, string | { stop: string; unconfirmed: boolean }>
  >(() => new Map());
  // The task whose Stop is asking to confirm, and each task's Stop, to return focus to.
  const [confirmingStop, setConfirmingStop] = useState<string | null>(null);
  const stopButtons = useRef(new Map<string, HTMLButtonElement>());
  const keepRunning = (taskId: string) => {
    setConfirmingStop(null);
    stopButtons.current.get(taskId)?.focus();
  };
  // The context shown is the newest whole snapshot any read or confirmed change returned in
  // this scope, by the server's revision: a late or failed read never brings back an older one,
  // and two snapshots are never merged. Messages, tasks and decisions come only from reads.
  const [kept, setKept] = useState<{
    scope: string | null;
    context: AssistantThread["context"];
  } | null>(null);
  const offer = useCallback((context: AssistantThread["context"]) => {
    const shown = scope.current;
    setKept((current) =>
      current?.scope === shown && current.context.revision >= context.revision
        ? current
        : { scope: shown, context },
    );
  }, []);
  const read = state.data;
  // Work in flight, or a stop still ending, keeps the 2 s reads; elapsed time ticks each second.
  const working = !!read?.tasks.some(
    (task) => inFlight(task) || task.agentStop === "ending",
  );
  const workingRef = useRef(working);
  workingRef.current = working;
  // A confirmation ends with its task's work, so a later run never reopens it.
  useEffect(() => {
    if (
      confirmingStop &&
      read &&
      !read.tasks.some((task) => task.id === confirmingStop && inFlight(task))
    )
      setConfirmingStop(null);
  }, [read, confirmingStop]);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!working) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [working]);
  useEffect(() => {
    if (read) offer(read.context);
  }, [read, offer]);
  const thread = useMemo<AssistantThread | null>(
    () =>
      read && {
        ...read,
        context: newerContext(
          read.context,
          kept?.scope === scope.current ? kept.context : null,
        ),
      },
    [read, kept],
  );
  // A settled thread keeps polling too: another client can still change its context, a run may
  // yet reply, and a snooze in force ends on its own. It slows when nothing has changed for a
  // while and speeds up again, with an immediate read, when the window is back in view.
  useEffect(() => {
    if (!signedIn) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const schedule = () => {
      clearTimeout(timer);
      if (stopped) return;
      const quiet =
        !workingRef.current && Date.now() - seen.current.changedAt >= quietMs;
      timer = setTimeout(tick, quiet ? idlePollMs : pollMs);
    };
    // Rescheduled once the read settles, so a change it shows sets the next delay.
    const tick = () => void poll().finally(schedule);
    const wake = () => {
      if (document.visibilityState === "hidden") return;
      seen.current.changedAt = Date.now();
      tick();
    };
    window.addEventListener("focus", wake);
    document.addEventListener("visibilitychange", wake);
    seen.current.changedAt = Date.now();
    restart.current = schedule;
    schedule();
    return () => {
      restart.current = null;
      stopped = true;
      clearTimeout(timer);
      window.removeEventListener("focus", wake);
      document.removeEventListener("visibilitychange", wake);
    };
  }, [poll, signedIn]);
  useChanges(poll);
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
  // A linked decision whose task moved away (an alert sent before the move) is followed along
  // the thread's moves out, once, to the thread that has it now; otherwise this thread stays.
  const followed = useRef(false);
  const [unmounted] = useState(() => new AbortController());
  useEffect(() => () => unmounted.abort(), [unmounted]);
  useEffect(() => {
    if (!decision || !read || followed.current) return;
    followed.current = true;
    if (read.decisions.some((d) => d.id === decision)) return;
    const { signal } = unmounted;
    void (async () => {
      const visited = new Set([threadId]);
      const queue = [read];
      for (let next = queue.shift(); next; next = queue.shift())
        for (const move of next.moves) {
          if (move.direction !== "out" || visited.has(move.threadId)) continue;
          visited.add(move.threadId);
          const { thread: there } = await client.readThread(
            move.threadId,
            signal,
          );
          if (signal.aborted) return;
          if (!there.decisions.some((d) => d.id === decision)) {
            queue.push(there);
            continue;
          }
          // The live query keeps `from=alert` if it is not yet recorded, so it is recorded once.
          window.history.replaceState(
            window.history.state,
            "",
            `/threads/${move.threadId}${window.location.search}`,
          );
          window.dispatchEvent(new PopStateEvent("popstate"));
          return;
        }
    })().catch(() => {});
  }, [client, decision, read, threadId, unmounted]);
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
      <h2 id="thread-follow-up" className="section-heading">
        Follow up
      </h2>
      <ThreadComposer
        client={client}
        session={session}
        threadId={threadId}
        onStarted={reread}
      />
    </section>
  );
  // After a move, focus goes to the moved-to link it left, once a read shows it.
  const [movedTo, setMovedTo] = useState<string | null>(null);
  const shownMoves = thread?.moves.map((m) => m.id).join(" ") ?? "";
  useEffect(() => {
    if (!movedTo || !shownMoves.split(" ").includes(movedTo)) return;
    setMovedTo(null);
    // Only when focus was lost with the moved task, never from wherever the operator went meanwhile.
    const active = document.activeElement;
    if (active && active !== document.body) return;
    document.getElementById(`move-${movedTo}`)?.focus();
  }, [movedTo, shownMoves]);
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
        <ResourceStatus state={state} retry={reread} label="Thread messages" />
        {followUp}
      </>
    );
  const tasks = new Map(thread.tasks.map((task) => [task.id, task]));
  // Only the thread's own requests are numbered; a watch's runs are named as such. The server
  // supplies the request context links are offered for (`context.requestTaskId`).
  const requests = thread.tasks.filter((task) => !task.watchId);
  const numbers = new Map(requests.map((task, i) => [task.id, i + 1]));
  const taskName = (taskId: string) =>
    numbers.has(taskId) ? `Task ${numbers.get(taskId)}` : "Watch run";
  // The work's status follows the message that started it.
  const starters = new Map<string, (typeof thread.messages)[number]>();
  for (const message of thread.messages)
    if (message.author === "operator" && !starters.has(message.taskId))
      starters.set(message.taskId, message);
  // Each moved-to entry stays where its task was: before the first message still here after
  // it, or at the end. A task moved here shows the latest move that brought it.
  const movedOut = new Map<string | null, Move[]>();
  const movedIn = new Map<string, Move>();
  for (const move of thread.moves)
    if (move.direction === "out")
      movedOut.set(move.beforeMessageId, [
        ...(movedOut.get(move.beforeMessageId) ?? []),
        move,
      ]);
    else movedIn.set(move.taskId, move);
  // Entries before the same message keep the order their tasks had, whatever order they moved in.
  const movedBefore = (messageId: string | null) =>
    (movedOut.get(messageId) ?? [])
      .toSorted((a, b) => (a.position ?? 0) - (b.position ?? 0))
      .map((move) => <MovedTo key={move.id} move={move} />);
  const taskLink = (taskId: string) => (
    <a href={`/threads/${thread.id}?task=${taskId}`}>{taskName(taskId)}</a>
  );
  // An operator's own words stay as typed. An agent wrote its replies and a created task's
  // first message, though that is stored as a request.
  const agentWrote = (message: (typeof thread.messages)[number]) =>
    message.author !== "operator" ||
    (starters.get(message.taskId)?.id === message.id &&
      !!tasks.get(message.taskId)?.origin);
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
        <ResourceStatus state={state} retry={reread} label="Thread messages" />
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
          {/* A watch gap or a finding's decision brought this archived thread back to the Inbox;
              archiving hides it again. */}
          {thread.archivedAt !== null &&
            ((thread.watchGap?.since ?? -1) > thread.archivedAt ||
              (thread.findingAskedAt ?? -1) > thread.archivedAt) && (
              <Button
                type="button"
                variant="secondary"
                disabled={attention.busy}
                onClick={() => archive("archive")}
              >
                Archive
              </Button>
            )}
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
          const starts = task && starters.get(task.id)?.id === message.id;
          const status = starts ? shownStatus(task, now) : undefined;
          // An agent wrote a created task's first message, though it is stored as a request.
          const origin = starts ? task.origin : undefined;
          return [
            ...movedBefore(message.id),
            <li
              key={message.id}
              className="thread-message"
              data-author={origin ? "agent" : message.author}
            >
              <p className="metadata muted thread-message-meta">
                <span>
                  {origin
                    ? "An agent"
                    : message.chosenStep
                      ? "You chose a next step"
                      : message.author === "operator"
                        ? "You"
                        : "Agent"}
                </span>
                {taskLink(message.taskId)}
              </p>
              {origin && (
                <p className="metadata thread-message-meta">
                  <a href={`/threads/${origin.threadId}?task=${origin.taskId}`}>
                    {`Came from ${origin.threadTitle ?? "another thread"}`}
                  </a>
                  <span className="muted">
                    {" · its run of "}
                    <When at={origin.runAt} />
                  </span>
                  {origin.watchId && (
                    <>
                      {" · "}
                      <a href={`/automations/${origin.watchId}`}>Watch</a>
                    </>
                  )}
                </p>
              )}
              {starts && <MovedFrom move={movedIn.get(message.taskId)} />}
              {message.chosenStep ? (
                <ChosenStep text={message.text} chosen={message.chosenStep} />
              ) : message.text === null ? (
                <p className="body muted">
                  Withheld: cab can't show this message safely.
                </p>
              ) : (
                <p className="body thread-message-text">
                  {agentWrote(message) ? (
                    <InlineText text={message.text} />
                  ) : (
                    message.text
                  )}
                </p>
              )}
              {message.nextSteps && (
                <NextSteps
                  steps={message.nextSteps}
                  threadId={thread.id}
                  client={client}
                  session={session}
                  onChosen={reread}
                />
              )}
              {status && task && (
                <p className="thread-message-status">
                  <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
                </p>
              )}
            </li>,
          ];
        })}
        {movedBefore(null)}
      </ol>
      {followUp}
      <section className="thread-tasks" aria-labelledby="thread-tasks">
        <h2 id="thread-tasks" className="section-heading">
          Tasks
        </h2>
        <ol className="task-list">
          {thread.tasks.map((task) => {
            const status = shownStatus(task, now);
            const notice = stopNotices.get(task.id);
            const starter = starters.get(task.id);
            const text = starter?.text;
            const stop = stops(task.id);
            // An outside task has no starter message: its question names it, and its decision's frame who asked.
            const outside = thread.decisions.find(
              (d) => d.taskId === task.id && d.outside,
            );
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
                  {outside ? (
                    <InlineText text={firstLine(cardTitle(outside))} />
                  ) : text == null ? (
                    "Withheld: cab can't show this message safely."
                  ) : starter && agentWrote(starter) ? (
                    <InlineText text={firstLine(text)} />
                  ) : (
                    firstLine(text)
                  )}
                </p>
                <p className="metadata task-meta">
                  <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
                  <span className="muted">
                    {task.runs.length === 1
                      ? "1 run"
                      : `${task.runs.length} runs`}
                  </span>
                </p>
                {inFlight(task) && (
                  <Button
                    ref={(button) => {
                      if (button) stopButtons.current.set(task.id, button);
                      else stopButtons.current.delete(task.id);
                    }}
                    type="button"
                    variant="destructive"
                    disabled={stop.busy}
                    aria-expanded={confirmingStop === task.id}
                    aria-label={`Stop ${taskName(task.id)}`}
                    onClick={() => setConfirmingStop(task.id)}
                  >
                    Stop
                  </Button>
                )}
                {inFlight(task) && confirmingStop === task.id && (
                  // biome-ignore lint/a11y/noStaticElementInteractions: Escape anywhere in the prompt keeps the task running.
                  <div
                    className="metadata"
                    onKeyDown={(event) => {
                      if (event.key === "Escape") keepRunning(task.id);
                    }}
                  >
                    <p className="body">
                      Stop this task? cab ends its agent's turn and any command
                      it is running, and records no reply.
                    </p>
                    <Button
                      type="button"
                      variant="destructive"
                      // Focus moves to the confirmation the Stop opened.
                      autoFocus
                      onClick={() => {
                        setConfirmingStop(null);
                        stop.run(async (commandId) => {
                          const { thread: settled } = await client.stopTask(
                            thread.id,
                            task.id,
                            { commandId },
                            currentSession.current.csrfToken,
                          );
                          const after = settled.tasks.find(
                            (t) => t.id === task.id,
                          );
                          setStopNotices((prior) =>
                            new Map(prior).set(
                              task.id,
                              !after
                                ? { stop: "Stopped", unconfirmed: false }
                                : after.stoppedAt !== undefined
                                  ? {
                                      stop: shownStatus(after, Date.now())
                                        .label,
                                      unconfirmed:
                                        after.agentStop === "unconfirmed",
                                    }
                                  : `${statusLabels[after.status].label}.`,
                            ),
                          );
                        }, "Couldn't stop.");
                      }}
                    >
                      Stop task
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      onClick={() => keepRunning(task.id)}
                    >
                      Keep running
                    </Button>
                  </div>
                )}
                {(typeof notice === "object" && task.stoppedAt === undefined
                  ? notice.unconfirmed
                  : task.agentStop === "unconfirmed") && (
                  <p className="body">
                    cab couldn't confirm this task's agent stopped. It may still
                    be acting: stop the cab service, and if a command it started
                    is still running, end it yourself.
                  </p>
                )}
                <p className="metadata muted" role="status">
                  {typeof notice === "object"
                    ? `${task.stoppedAt !== undefined ? status.label : notice.stop}.`
                    : (notice ?? "")}
                </p>
                {stop.notice}
                <MovedFrom move={movedIn.get(task.id)} />
                <StartedTasks
                  created={task.runs.flatMap((run) => run.created ?? [])}
                />
                {/* A watch occurrence's task keeps its home thread's run history; an outside task has no message to move. */}
                {!task.watchId && !outside && (
                  <TaskMove
                    client={client}
                    session={session}
                    thread={thread}
                    taskId={task.id}
                    taskName={taskName(task.id)}
                    disabled={["queued", "running"].includes(
                      task.runs.at(-1)?.status ?? "",
                    )}
                    onMoved={(confirmed) => {
                      const left = confirmed?.moves.findLast(
                        (m) => m.direction === "out" && m.taskId === task.id,
                      );
                      if (left) setMovedTo(left.id);
                      reread();
                    }}
                  />
                )}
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
          <h2 id="thread-decisions" className="section-heading">
            Decisions
          </h2>
          <ul className="decision-list">
            {thread.decisions.map((d) => (
              <li key={d.id} className="thread-decision">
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
        onChanged={(changed) => {
          if (changed) offer(changed.context);
          reread();
        }}
      />
    </>
  );
}
