import { useCallback, useEffect, useRef, type ComponentProps } from "react";
import {
  taskSchema,
  type RuntimeInboxItem,
  type Session,
  type WorkspaceMaintenanceInboxItem,
  type TaskInboxItem,
  type TaskRead,
} from "../../src/operator/contracts.js";
import type { OperatorClient } from "./api.js";
import { failureText } from "../../src/operator/runtime-restart-copy.js";
import {
  maintenanceReasonLabels,
  moreBlockersText,
  unknownRetentionText,
} from "../../src/operator/workspace-maintenance-copy.js";
import { ActionLink, Button } from "./components.js";
import { approvalActsOn } from "./delivery-presentation.js";
import { clockLabel } from "./presentation.js";
import { holdNotices, requestActionLabel } from "./inbox-presentation.js";
import { QuestionResponse } from "./question-response.js";
import { RetryMaintenance } from "./workspace-maintenance-retry.js";
import { StartAgainAction } from "./task-restart.js";
import { useOperatorResource } from "./resource.js";
import { Alert } from "./ui/alert.js";

/**
 * The task read behind an Inbox detail's independent holds. Each change of `observedAt` (the
 * Inbox's last successful read: a poll or Refresh) rereads it, unless a read is already pending.
 */
export function useInboxTask(
  client: OperatorClient,
  session: Session,
  taskId: string | null,
  observedAt: number | null,
  scope: "approval" | "question" | "request",
) {
  const loader = useCallback(
      (signal: AbortSignal) =>
        client.read(`/api/operator/tasks/${taskId}`, taskSchema, signal),
      [client, taskId],
    ),
    resource = useOperatorResource(
      taskId ? `${session.csrfToken}:inbox-${scope}:${taskId}` : null,
      loader,
    ),
    current = useRef(resource),
    seen = useRef(observedAt);
  current.current = resource;
  useEffect(() => {
    if (seen.current === observedAt) return;
    seen.current = observedAt;
    if (!taskId) return;
    // A slow hold read settles before the next poll replaces it; poll skips while one is in flight.
    void current.current.poll();
  }, [observedAt, taskId]);
  return resource;
}

type TaskResource = ReturnType<typeof useInboxTask>;

/** The holds answering does not clear; a read still loading or failed shows none and never gates answering. */
export const answerHolds = (state: TaskResource["state"]) =>
  state.data && !state.error
    ? holdNotices(state.data.data, "answer", null)
    : [];

/**
 * An Inbox question with the independent holds that answering does not clear. The read lives here,
 * above QuestionResponse, so the holds survive its switch to the recorded confirmation. The first
 * read still loading, or a failed read, shows no hold and never gates answering.
 */
export function InboxQuestion({
  observedAt,
  ...props
}: Omit<ComponentProps<typeof QuestionResponse>, "holds"> & {
  observedAt: number | null;
}) {
  const { state } = useInboxTask(
    props.client,
    props.session,
    props.taskId,
    observedAt,
    "question",
  );
  return (
    <QuestionResponse
      {...props}
      observedAt={observedAt}
      holds={answerHolds(state)}
    />
  );
}

/** The exact action, target, revision and requester of an approval, or that it is unavailable. */
export function ApprovalFacts({
  task,
  item,
}: {
  task: TaskRead["data"];
  item: TaskInboxItem;
}) {
  const approval = task.approvals.find(
    (a) => a.interactionId === (item.interactionId ?? item.id),
  );
  const actsOn = approval ? approvalActsOn(approval) : null;
  return approval && !approval.materialUnavailable ? (
    <dl className="inbox-approval-facts">
      <dt>Exact action</dt>
      <dd className="literal">{approval.action ?? "Unavailable"}</dd>
      {actsOn && (
        <>
          <dt>Acts on</dt>
          <dd>{actsOn}</dd>
        </>
      )}
      <dt>Target</dt>
      <dd className="literal">{approval.target ?? "Unavailable"}</dd>
      <dt>Version</dt>
      <dd>version {approval.revision}</dd>
      {item.requesterName && (
        <>
          <dt>Requester</dt>
          <dd>{item.requesterName}</dd>
        </>
      )}
    </dl>
  ) : (
    <p role="status">Exact approval unavailable</p>
  );
}

/**
 * An approval in the Inbox: the exact action, target and revision, and the independent holds an
 * approval does not clear. Deciding happens in the task's request view, where the material is shown.
 */
export function ApprovalDetail({
  item,
  resource,
}: {
  item: TaskInboxItem;
  /** The Inbox's one read of this task; each poll or Refresh rereads the holds. */
  resource: TaskResource;
}) {
  const task = resource.state.data?.data,
    // Only this approval is not a hold on itself; other open approvals on the task still are.
    holds = task
      ? holdNotices(task, "approve", item.interactionId ?? item.id)
      : [];
  return (
    <div className="inbox-approval">
      <div className="inbox-approval-body">
        {task && <ApprovalFacts task={task} item={item} />}
        {resource.state.error && (
          <Alert variant="destructive" role="alert">
            <p className="body">
              {task
                ? `Independent holds could not be refreshed; showing the last read from ${new Date(resource.state.fetchedAt ?? 0).toLocaleTimeString()}.`
                : "Independent holds could not be read; they remain in effect."}
            </p>
            <Button variant="secondary" onClick={resource.refresh}>
              Retry
            </Button>
          </Alert>
        )}
        {holds.map((hold) => (
          <Alert key={hold.id} role="status">
            <p className="body">
              <strong>{hold.title}</strong>
            </p>
            {hold.items.map((name) => (
              <p key={name} className="body">
                {name}
              </p>
            ))}
            <p className="body muted">{hold.detail}</p>
          </Alert>
        ))}
      </div>
      <div className="inbox-decision">
        <p>
          Your decision is bound to the action, target and version in the exact
          approval. Changed material requires a new review.
        </p>
        <ActionLink href={item.destination}>
          Review material & decide
        </ActionLink>
      </div>
    </div>
  );
}

/** An intervention in the Inbox: the recorded reason and its attention code's action. */
export function InterventionDetail({
  item,
  leftQueue = false,
  start,
  startKept = false,
}: {
  item: TaskInboxItem;
  /** The request is no longer current, so it no longer asserts that ownership is held. */
  leftQueue?: boolean;
  /** What a refused-before-start request needs to offer Start again in place. */
  start?:
    | {
        client: OperatorClient;
        session: Session;
        task: TaskRead["data"];
        onChanged: () => void;
        onStart: () => void;
      }
    | undefined;
  /** A start was sent from this pane: it stays, whatever the request's code becomes. */
  startKept?: boolean;
}) {
  if ((item.attentionCode === "not-started" || startKept) && start)
    return (
      <div className="inbox-approval">
        <div className="inbox-approval-body">
          <p>
            {start.task.execution.reasonCodes.includes("held-turn-released")
              ? "cab interrupted this request's held turn and released it."
              : "Nothing ran for this request: it was refused at admission before it started."}
          </p>
        </div>
        <StartAgainAction {...start} />
        <div className="inbox-decision">
          <ActionLink href={item.destination}>Open item</ActionLink>
        </div>
      </div>
    );
  return (
    <div className="inbox-approval">
      <div className="inbox-approval-body">
        <p>
          {item.attentionCode === "creation-cap-reached"
            ? "Its agents created the most items allowed beneath this item, so cab refuses them more. Review what they created; dismiss this when you're done."
            : item.attentionCode === "blocker-cancelled"
              ? "An item this item waits on was cancelled. Remove that dependency or reopen the item, or this item waits for ever."
              : "Review the exact execution state before acting."}
        </p>
        {!leftQueue && item.attentionCode === "execution-uncertain" && (
          <p className="metadata">
            <strong>Ownership stays held</strong>
          </p>
        )}
      </div>
      <div className="inbox-decision">
        <ActionLink href={item.destination}>
          {requestActionLabel(item)}
        </ActionLink>
      </div>
    </div>
  );
}

/**
 * A runtime whose automatic restarts ran out: why, each attempt and its outcome, and the only
 * action, which opens the runtime's settings. It has no task, so no task read or context.
 */
export function RuntimeDetail({ item }: { item: RuntimeInboxItem }) {
  return (
    <div className="inbox-approval">
      <div className="inbox-approval-body">
        <p>{item.reason}</p>
        <p>{failureText(item.lastFailure)}</p>
        {item.attempts.length > 0 && (
          <>
            <h3 className="small-heading">Restart attempts</h3>
            <ol className="inbox-attempts">
              {item.attempts.map((attempt) => (
                <li key={attempt.attempt}>
                  Attempt {attempt.attempt} · {clockLabel(attempt.at)} ·{" "}
                  {attempt.outcome === "started" ? "Started" : "Failed"}
                  {attempt.failure && ` — ${failureText(attempt.failure)}`}
                </li>
              ))}
            </ol>
          </>
        )}
      </div>
      <div className="inbox-decision">
        <ActionLink href={item.destination}>
          {requestActionLabel(item)}
        </ActionLink>
      </div>
    </div>
  );
}

/**
 * The installation's maintenance item: each blocking workspace by task, with cab's reason, and for
 * a refusal backing off its next automatic retry and Retry now. A task's link opens its page only;
 * the removal confirmation is never opened from here.
 */
export function WorkspaceMaintenanceDetail({
  client,
  session,
  item,
}: {
  client: OperatorClient;
  session: Session;
  item: WorkspaceMaintenanceInboxItem;
}) {
  type Blocker = WorkspaceMaintenanceInboxItem["blockers"][number];
  const unknown = (b: Blocker) =>
    b.condition === "retention" && b.reason === "clock-unknown";
  const groups: {
    heading: string;
    listed: (b: Blocker) => boolean;
    note?: string;
  }[] = [
    {
      heading: "Over the disk limit",
      listed: (b) => b.condition === "disk-cap",
    },
    {
      heading: "Past retention, not removed",
      listed: (b) => b.condition === "retention" && !unknown(b),
    },
    {
      heading: "Retention time unknown, kept",
      listed: unknown,
      note: "Retention never removes these. Remove each with Remove workspace… on its item page.",
    },
  ];
  return (
    <div className="inbox-approval">
      <div className="inbox-approval-body">
        {groups.map(({ heading, listed, note }) => {
          const blockers = item.blockers.filter(listed);
          return blockers.length ? (
            <section key={heading} aria-label={heading}>
              <h3 className="small-heading">{heading}</h3>
              <ul className="inbox-attempts">
                {blockers.map((b) => (
                  <li key={b.workspaceId}>
                    {/* Each link is named by its task, so no two share a name. */}
                    <a href={b.destination}>
                      {b.taskTitle ?? `Item ${b.taskId}`}
                    </a>
                    {b.projectName && ` · ${b.projectName}`}
                    {" — "}
                    {unknown(b)
                      ? unknownRetentionText
                      : (maintenanceReasonLabels("item")[b.reason] ??
                        b.reasonText)}
                    {b.retryAt !== undefined && (
                      <>
                        {` Next automatic retry ${clockLabel(b.retryAt)}.`}{" "}
                        <RetryMaintenance
                          client={client}
                          session={session}
                          taskId={b.taskId}
                          taskTitle={b.taskTitle ?? `Item ${b.taskId}`}
                          workspaceId={b.workspaceId}
                        />
                      </>
                    )}
                  </li>
                ))}
              </ul>
              {note && <p>{note}</p>}
            </section>
          ) : null;
        })}
        {moreBlockersText(item.moreBlockers) && (
          <p>{moreBlockersText(item.moreBlockers)}</p>
        )}
        {!item.blockers.length && !item.moreBlockers && (
          <p>No listed workspace can be trimmed or removed safely.</p>
        )}
        <p className="metadata muted">
          This item clears once usage is within the limit, no workspace past its
          retention is refused, and every workspace whose retention time is
          unknown is removed.
        </p>
      </div>
    </div>
  );
}
