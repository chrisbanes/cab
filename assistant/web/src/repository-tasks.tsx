import { ArrowUpRight, TriangleAlert } from "lucide-react";
import type { FocusEventHandler, MouseEvent, ReactNode } from "react";
import {
  type AssistantDecision,
  type AssistantRepositoryTask,
  type AssistantRepositoryTasks,
  underWayStages,
} from "../../server/contracts.js";
import { InlineText, When } from "./components.js";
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
import { Alert } from "./ui/alert.js";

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

/** Which repository's items Today shows; every one by default. */
export function RepositoryFilter({
  repositories,
  value,
  onChange,
}: {
  repositories: readonly AssistantRepositoryTasks[];
  value: string | null;
  onChange: (name: string | null) => void;
}) {
  return (
    <div className="today-filter body">
      <label className="metadata muted" htmlFor="today-repository">
        Repository
      </label>
      <select
        id="today-repository"
        data-slot="native-select"
        value={value ?? ""}
        onChange={(event) => onChange(event.target.value || null)}
      >
        <option value="">All</option>
        {repositories.map((repository) => (
          <option key={repository.id} value={repository.name}>
            {repositoryLabel(repository)}
          </option>
        ))}
      </select>
    </div>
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

/** A repository task's row in Today's list; it opens the task. */
export function TaskRow({
  task,
  label,
  current,
  onFollow,
  onFocus,
  onBlur,
}: {
  task: AssistantRepositoryTask;
  label: string;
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
        href={`/today/${task.id}`}
        aria-current={current || undefined}
        onClick={onFollow}
        onFocus={onFocus}
        onBlur={onBlur}
      >
        <span className="today-row-title">
          <InlineText text={task.title} />
        </span>{" "}
        <TaskProgressLine task={task} label={label} />
      </a>
    </li>
  );
}

/** A repository task in Today's pane: its progress, details and what happened. */
export function TaskDetail({
  task,
  repository,
  label,
  questions,
}: {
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
