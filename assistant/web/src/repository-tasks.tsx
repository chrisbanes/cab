import { ArrowUpRight, CircleStop, Plus, TriangleAlert } from "lucide-react";
import {
  type FocusEventHandler,
  type FormEvent,
  type MouseEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import {
  type AssistantDecision,
  type AssistantRepositoryTask,
  type AssistantRepositoryTasks,
  type MayReason,
  type Session,
  underWayStages,
} from "../../server/contracts.js";
import { ClientError } from "./api.js";
import type { AssistantClient } from "./assistant-api.js";
import { FormDialog, InlineText, When } from "./components.js";
import { cardTitle, sourceLink } from "./decision-presentation.js";
import { onIos } from "./platform.js";
import {
  changesNote,
  leadNote,
  progressStages,
  pullRequestNote,
  repositoryLabel,
  repositoryUrl,
  stageLabels,
  taskFacts,
  threadNote,
} from "./repository-presentation.js";
import {
  controlNote,
  newTaskFrom,
  refusalNote,
  refusedNote,
  stopWords,
  type TaskButton,
  taskButtonLabels,
  taskButtons,
  taskFailureNote,
} from "./task-control-presentation.js";
import { Alert } from "./ui/alert.js";
import { Button } from "./ui/button.js";

/** The link that opens a T3 thread on this device; nothing when none does. */
function ThreadLink({
  links,
  children,
}: {
  links: AssistantRepositoryTask["threadLinks"];
  children: ReactNode;
}) {
  const link = links && sourceLink({ source: { app: "t3", links } }, onIos());
  if (!link?.href) return null;
  return (
    <a
      className="task-link"
      href={link.href}
      {...(link.newTab ? { target: "_blank", rel: "noopener noreferrer" } : {})}
    >
      {children}
      <ArrowUpRight aria-hidden="true" size={14} />
    </a>
  );
}

/** Each repository whose lead has gone quiet, or can't be checked, with the way to its thread. */
export function LeadNotes({
  repositories,
}: {
  repositories: readonly AssistantRepositoryTasks[];
}) {
  return repositories.map((repository) => {
    const note = leadNote(repository, Date.now());
    return (
      note && (
        <Alert
          key={repository.id}
          className="lead-note"
          variant={note.quiet ? "warning" : "default"}
        >
          {note.quiet && <TriangleAlert aria-hidden="true" size={16} />}
          <p className="body">{note.words}</p>
          <ThreadLink links={repository.lead.links}>
            Open lead in T3 Code
          </ThreadLink>
        </Alert>
      )
    );
  });
}

/**
 * How far a task is, on one line: a bar while it is under way, its stage in words, then its
 * repository, pull request and time. The bar only repeats the words, so it is not read out.
 */
export function TaskProgressLine({
  task,
  label,
}: {
  task: AssistantRepositoryTask;
  label: string;
}) {
  const steps = progressStages.filter((stage) => underWayStages.has(stage));
  const at = steps.indexOf(task.stage as (typeof steps)[number]);
  return (
    <span
      className="task-line metadata muted"
      data-under-way={at >= 0 || undefined}
    >
      {at >= 0 && (
        <span className="task-bar" aria-hidden="true">
          {steps.map((step, index) => (
            <span key={step} data-reached={index <= at || undefined} />
          ))}
        </span>
      )}
      <span className="task-stage">{stageLabels[task.stage]}</span>{" "}
      {taskFacts(task, label)} · <When at={task.finishedAt ?? task.updatedAt} />
    </span>
  );
}

/** What a task's buttons need: the signed-in client, its repository's tasks and a reread. */
export interface TaskControlProps {
  client: AssistantClient;
  session: Session;
  tasks: readonly AssistantRepositoryTask[];
  onChanged: () => void;
}

const failureNote = (error: unknown) =>
  error instanceof ClientError
    ? taskFailureNote(error.code, error.fieldPaths)
    : taskFailureNote("unavailable");

/** A task's buttons with why it may not start, and where cab's last message about it stands. */
export function TaskControls({
  task,
  client,
  session,
  tasks,
  onChanged,
  row = false,
}: TaskControlProps & {
  task: AssistantRepositoryTask;
  /** In a row or card, where Stop is an icon and Hold is plain text. */
  row?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  // A refused Start or Resume, shown until what refuses the task changes.
  const [refusal, setRefusal] = useState<{
    button: TaskButton;
    reasons: readonly MayReason[];
    /** The list at the answer; `standing` is taken from the first one after it. */
    seen: readonly AssistantRepositoryTask[];
    standing: string | null;
  } | null>(null);
  const latest = useRef(tasks);
  latest.current = tasks;
  /** What a refusal by `reasons` rests on: the blockers, and where the tasks named are. */
  const standing = (
    blockers: AssistantRepositoryTask["blockers"],
    reasons: readonly MayReason[],
  ) =>
    JSON.stringify([
      blockers,
      reasons.flatMap((reason) =>
        reason.tasks.map(({ id }) => {
          const other = tasks.find((candidate) => candidate.id === id);
          return [other?.stage, other?.stoppingSince];
        }),
      ),
    ]);
  const [failure, setFailure] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const confirm = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const controls = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (asking) confirm.current?.showModal();
  }, [asking]);
  const press = async (button: TaskButton) => {
    setBusy(true);
    setFailure(null);
    setRefusal(null);
    // The pressed button goes, or is disabled, so the task keeps focus.
    controls.current?.focus();
    try {
      const done = await client.pressTask(
        task.id,
        button === "start-anyway" ? "start" : button,
        button === "start-anyway" ? { anyway: true } : {},
        session.csrfToken,
      );
      if (done.refusal.length)
        setRefusal({
          button,
          reasons: done.refusal,
          seen: latest.current,
          standing: null,
        });
    } catch (error) {
      setFailure(failureNote(error));
    } finally {
      setBusy(false);
      onChanged();
    }
  };
  const buttons = taskButtons(task);
  const note = controlNote(task);
  // The list at the press may be out of date, so it can't say what the refusal rests on.
  if (refusal && refusal.standing === null && refusal.seen !== tasks)
    setRefusal({
      ...refusal,
      standing: standing(task.blockers, refusal.reasons),
    });
  const refused =
    refusal &&
    (refusal.standing === null ||
      refusal.standing === standing(task.blockers, refusal.reasons))
      ? refusedNote(refusal.button, refusal.reasons)
      : refusalNote(task);
  const links = task.wake?.links ?? task.threadLinks;
  if (!buttons.length && !note && !refused && !failure) return null;
  return (
    <div
      className="task-controls"
      // Stop with nothing to say beside it sits at the row's end, not under it.
      data-inline={
        (row && buttons[0] === "stop" && !note && !refused && !failure) ||
        undefined
      }
      ref={controls}
      tabIndex={-1}
    >
      {/* Mounted before its text arrives, so a screen reader hears it. */}
      <div role="status">
        {refused && <div className="metadata task-refusal">{refused}</div>}
        {note && (
          <div className="metadata muted">
            {note}{" "}
            {(task.stoppingSince !== null ||
              task.wake?.silent ||
              (task.wake && task.wake.status !== "delivered")) && (
              <ThreadLink links={links}>Open in T3 Code</ThreadLink>
            )}
          </div>
        )}
      </div>
      <div className="metadata" role="status">
        {failure}
      </div>
      {buttons.length > 0 && (
        <div className="task-buttons">
          {buttons.map((button) => {
            const icon = row && button === "stop";
            return (
              <Button
                key={button}
                type="button"
                variant={
                  icon || (row && button === "hold") ? "ghost" : "secondary"
                }
                size={icon ? "icon" : "sm"}
                disabled={busy}
                aria-label={`${taskButtonLabels[button]}: ${task.title}`}
                title={icon ? taskButtonLabels[button] : undefined}
                onClick={() =>
                  button === "stop" ? setAsking(true) : void press(button)
                }
              >
                {icon ? (
                  <CircleStop aria-hidden="true" />
                ) : (
                  taskButtonLabels[button]
                )}
              </Button>
            );
          })}
        </div>
      )}
      {asking && (
        <dialog
          ref={confirm}
          className="watch-confirm"
          aria-labelledby={titleId}
          onClose={() => setAsking(false)}
        >
          <h2 id={titleId} className="section-heading">
            Stop “{task.title}”?
          </h2>
          {stopWords(task, tasks).map((words) => (
            <p key={words} className="body">
              {words}
            </p>
          ))}
          <div className="decision-actions">
            <Button
              type="button"
              variant="secondary"
              // The safe choice has focus first.
              autoFocus
              onClick={() => confirm.current?.close()}
            >
              Keep it running
            </Button>
            <Button
              type="button"
              variant="destructive"
              onClick={() => {
                confirm.current?.close();
                void press("stop");
              }}
            >
              Stop task
            </Button>
          </div>
        </dialog>
      )}
    </div>
  );
}

/** "Start a task": a repository, and an issue number or a description. */
export function StartTask({
  repositories,
  chosen,
  client,
  session,
  onChanged,
}: {
  repositories: readonly AssistantRepositoryTasks[];
  /** The repository Tasks is kept to, offered first. */
  chosen: string | null;
  client: AssistantClient;
  session: Session;
  onChanged: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const repositoryId = useId();
  const taskId = useId();
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const task = newTaskFrom(String(fields.get("task")));
    if (!task) return setFailure("Give an issue number or a description.");
    setBusy(true);
    setFailure(null);
    try {
      await client.startNewTask(
        { repository: String(fields.get("repository")), ...task },
        session.csrfToken,
      );
      setOpen(false);
    } catch (error) {
      setFailure(failureNote(error));
    } finally {
      setBusy(false);
      onChanged();
    }
  };
  return (
    <>
      <Button
        ref={opener}
        type="button"
        variant="secondary"
        aria-label="Start a task"
        title="Start a task"
        onClick={() => {
          setFailure(null);
          setOpen(true);
        }}
      >
        <Plus aria-hidden="true" />
      </Button>
      {open && (
        <FormDialog
          title="Start a task"
          detail="cab adds it and asks the repository's lead to start it."
          locked={busy}
          returnTo={opener}
          fallback={opener}
          onClose={() => setOpen(false)}
        >
          <form onSubmit={submit}>
            <div className="form-dialog-content">
              <div className="field">
                <label htmlFor={repositoryId}>Repository</label>
                <select
                  id={repositoryId}
                  name="repository"
                  data-slot="native-select"
                  defaultValue={chosen ?? repositories[0]?.name}
                >
                  {repositories.map((repository) => (
                    <option key={repository.id} value={repository.name}>
                      {repositoryLabel(repository)}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor={taskId}>Issue number or description</label>
                <input
                  id={taskId}
                  name="task"
                  data-slot="input"
                  maxLength={200}
                  required
                />
              </div>
              {failure && (
                <p className="metadata" role="alert">
                  {failure}
                </p>
              )}
            </div>
            <footer>
              <Button
                type="button"
                variant="ghost"
                disabled={busy}
                onClick={() => setOpen(false)}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={busy}>
                Start
              </Button>
            </footer>
          </form>
        </FormDialog>
      )}
    </>
  );
}

/** A repository task's row or card in Tasks; it opens the task. */
export function TaskRow({
  task,
  href,
  label,
  needsYou,
  current,
  onFollow,
  onFocus,
  onBlur,
  controls,
}: {
  controls: TaskControlProps;
  task: AssistantRepositoryTask;
  href: string;
  label: string;
  /** A question about it waits on the operator. */
  needsYou: boolean;
  current: boolean;
  onFollow: (event: MouseEvent<HTMLAnchorElement>) => void;
  onFocus: FocusEventHandler<HTMLAnchorElement>;
  onBlur: FocusEventHandler<HTMLAnchorElement>;
}) {
  return (
    <li>
      <a
        id={`today-row-${task.id}`}
        className="today-row task-row"
        href={href}
        aria-current={current || undefined}
        onClick={onFollow}
        onFocus={onFocus}
        onBlur={onBlur}
      >
        {needsYou && (
          <>
            <span className="task-needs metadata">
              <svg width="16" height="8" viewBox="0 0 16 8" aria-hidden="true">
                <path d="M3.6 0H12.4Q13.2 0 13.5.8L15.8 6.8Q16.2 8 15 8H1Q-.2 8 .2 6.8L2.5.8Q2.8 0 3.6 0Z" />
              </svg>
              Needs you
            </span>{" "}
          </>
        )}
        <span className="today-row-title">
          <InlineText text={task.title} />
        </span>{" "}
        <TaskProgressLine task={task} label={label} />
      </a>
      <TaskControls task={task} {...controls} row />
    </li>
  );
}

/** A repository task in Tasks' pane: its progress, details and what happened. */
export function TaskDetail({
  task,
  repository,
  label,
  questions,
  controls,
}: {
  controls: TaskControlProps;
  task: AssistantRepositoryTask;
  /** Its repository's `owner/repo`, for GitHub links. */
  repository: string;
  label: string;
  /** The open questions about it. */
  questions: readonly AssistantDecision[];
}) {
  const headingId = `task-${task.id}-title`;
  const at = progressStages.indexOf(
    task.stage as (typeof progressStages)[number],
  );
  const pullRequest = pullRequestNote(task);
  const thread = threadNote(task, Date.now());
  const details: [string, ReactNode][] = [
    ["Stage", stageLabels[task.stage]],
    ...(task.note
      ? [
          ["Note", <InlineText key="note" text={task.note} />] as [
            string,
            ReactNode,
          ],
        ]
      : []),
    ...(task.issue !== null
      ? [
          [
            "Issue",
            <a
              key="issue"
              className="task-link"
              href={repositoryUrl(repository, "issues", task.issue)}
              target="_blank"
              rel="noopener noreferrer"
            >
              #{task.issue}
            </a>,
          ] as [string, ReactNode],
        ]
      : []),
    ...(task.pr !== null
      ? [
          [
            "Pull request",
            <a
              key="pr"
              className="task-link"
              href={repositoryUrl(repository, "pull", task.pr)}
              target="_blank"
              rel="noopener noreferrer"
            >
              {pullRequest}
            </a>,
          ] as [string, ReactNode],
        ]
      : []),
    ...(thread || task.threadLinks
      ? [
          [
            "Thread",
            <span key="thread">
              {thread}{" "}
              <ThreadLink links={task.threadLinks}>Open in T3 Code</ThreadLink>
            </span>,
          ] as [string, ReactNode],
        ]
      : []),
    ...(task.waitsFor.length
      ? [
          [
            "Waits for",
            <ul key="waits" className="task-values">
              {task.waitsFor.map(({ id, title, stage }) => (
                <li key={id}>
                  <InlineText text={title} />{" "}
                  <span className="muted">({stageLabels[stage]})</span>
                </li>
              ))}
            </ul>,
          ] as [string, ReactNode],
        ]
      : []),
    ...(task.files.length
      ? [
          [
            "Files",
            <ul key="files" className="task-values">
              {task.files.map((file, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: a fixed list of text the agent may repeat.
                <li key={index}>
                  <code>{file}</code>
                </li>
              ))}
            </ul>,
          ] as [string, ReactNode],
        ]
      : []),
  ];
  return (
    <article
      id={`task-${task.id}`}
      className="decision task-detail"
      data-today
      tabIndex={-1}
      aria-labelledby={headingId}
    >
      <p className="metadata muted">
        {label} · Updated <When at={task.updatedAt} />
      </p>
      <h2 id={headingId} className="decision-question decision-title">
        <InlineText text={task.title} />
      </h2>
      {questions.length > 0 && (
        <ul className="task-values" aria-label="Open questions">
          {questions.map((question) => (
            <li key={question.id} className="body">
              Needs you:{" "}
              <a className="task-link" href={`/today/${question.id}`}>
                <InlineText text={cardTitle(question)} />
              </a>
            </li>
          ))}
        </ul>
      )}
      <TaskControls task={task} {...controls} />
      {/* A stopped, held or cancelled task is at no step; its stage below says so. */}
      {at >= 0 && (
        <ol className="task-progress metadata" aria-label="Progress">
          {progressStages.map((stage, index) => (
            <li key={stage} aria-current={index === at ? "step" : undefined}>
              {stageLabels[stage]}
            </li>
          ))}
        </ol>
      )}
      <table className="decision-facts" aria-label="Details">
        <tbody>
          {details.map(([label, value]) => (
            <tr key={label}>
              <th scope="row">{label}</th>
              <td>{value}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <h3 className="today-section-heading task-history-heading">
        What happened
      </h3>
      <ol className="task-history">
        {task.history.toReversed().map((event, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: entries are only ever added at the end.
          <li key={task.history.length - index}>
            <span className="body">
              <InlineText text={changesNote(event.changes)} />
            </span>
            <span className="metadata muted">
              {event.by} · <When at={event.at} />
            </span>
          </li>
        ))}
      </ol>
    </article>
  );
}
