import { ItemTriage } from "./item-triage.js";
import type { ReactNode } from "react";
import { randomUUID } from "./browser-crypto.js";
import { taskProjectReadOnly } from "./project-lifecycle-model.js";
import { useRef, useState } from "react";
import {
  type CommandReceipt,
  type OperatorCommand,
  operatorCommandSchema,
  type Session,
  type TaskRead,
  type Workspace,
} from "../../src/operator/contracts.js";
import type { OperatorClient } from "./api.js";
import { useCommandSend } from "./command-send.js";
import { SendFeedback } from "./coordination-actions.js";
import { ActionLink, Button, ShortId, StatusBadge } from "./components.js";
import {
  sandboxEscalationCommandUnavailable,
  sandboxEscalationPlace,
  sandboxEscalationResultLine,
  sandboxReviewPlace,
  sandboxReviewResultLine,
} from "../../src/operator/sandbox-escalation-copy.js";
import {
  admissionLine,
  allowanceSection,
  evidenceNotice,
  evidenceWarning,
  executionHoldLines,
  executionStatus,
  holdsUnreadable,
  partitionRecoveryRecords,
  recordLine,
  resumeWarning,
  staleRevisions,
} from "./task-execution-model.js";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from "./ui/dialog.js";
import { Input } from "./ui/input.js";
import { NativeSelect } from "./ui/native-select.js";

type Data = TaskRead["data"];

/** A command behind a confirmation; Cancel sends nothing and returns focus to the trigger. */
export function ConfirmCommand({
  trigger,
  title,
  description,
  confirm,
  disabled,
  onConfirm,
  destructive = false,
}: {
  trigger: string;
  title: string;
  description: string;
  confirm: string;
  disabled?: boolean;
  onConfirm: () => void;
  destructive?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const cancel = useRef<HTMLButtonElement>(null);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="secondary" disabled={disabled}>
          {trigger}
        </Button>
      </DialogTrigger>
      <DialogContent
        role="alertdialog"
        className="stop-dialog"
        onOpenAutoFocus={(event) => {
          // Opens on the choice that sends nothing.
          event.preventDefault();
          cancel.current?.focus();
        }}
      >
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription className="body">{description}</DialogDescription>
        <div className="stop-dialog-actions">
          <Button
            variant={destructive ? "destructive" : "primary"}
            onClick={() => {
              setOpen(false);
              onConfirm();
            }}
          >
            {confirm}
          </Button>
          <DialogClose asChild>
            <Button ref={cancel} type="button" variant="secondary">
              Cancel
            </Button>
          </DialogClose>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** A domain receipt for exactly this task command, at a version after the one it was sent with. */
const dependencyMatches = (c: OperatorCommand, r: CommandReceipt) =>
  (c.type === "dependency.add" || c.type === "dependency.remove") &&
  r.kind === "domain" &&
  r.key === c.key &&
  "state" in r.result &&
  r.result.id === c.taskId &&
  r.result.projectId === c.projectId &&
  r.result.version > c.expectedVersion;

function Dependencies({
  data,
  client,
  session,
  onChanged,
}: {
  data: Data;
  client: OperatorClient;
  session: Session;
  onChanged: () => void;
}) {
  const readOnly = taskProjectReadOnly(data.task.projectId, data.project);
  const taskId = data.task.id,
    candidates = data.dependencyCandidates;
  const [choice, setChoice] = useState("");
  const { entry, send, sending, outcome, uncertain, clear } = useCommandSend(
    client,
    session,
    `${taskId}:dependency`,
    dependencyMatches,
    (kind) => {
      if (kind === "recorded") setChoice("");
      if (kind === "recorded" || kind === "conflict") onChanged();
    },
    readOnly,
  );
  // A send waiting for a check holds every other dependency change until it is resolved.
  const busy = readOnly || Boolean(sending) || uncertain;
  const change = (type: "dependency.add" | "dependency.remove", id: string) =>
    void send(
      operatorCommandSchema.parse({
        type,
        key: randomUUID(),
        projectId: data.task.projectId,
        taskId,
        blockerTaskId: id,
        expectedVersion: data.task.version,
      }),
    );
  const chosen = candidates?.find((c) => c.id === choice);
  return (
    <section aria-labelledby="execution-dependencies">
      <h4 id="execution-dependencies">Local dependencies</h4>
      <p className="muted">
        Local dependencies gate new execution independently of readiness.
      </p>
      {data.localDependencies.length ? (
        <ul className="execution-list">
          {data.localDependencies.map((b) => (
            <li key={b.id}>
              <a href={`/tasks/${b.id}`}>{b.title ?? "Title unavailable"}</a>{" "}
              <span className="metadata muted">{b.state}</span>
              <ConfirmCommand
                trigger="Remove"
                title={`Remove ${b.title ?? "this item"} as a blocker?`}
                description="This item no longer waits for it. You can add it again."
                confirm="Remove dependency"
                disabled={busy}
                onConfirm={() => change("dependency.remove", b.id)}
              />
            </li>
          ))}
        </ul>
      ) : (
        <p>No local item blockers.</p>
      )}
      {candidates === undefined ? (
        <p className="muted">Dependency choices are unavailable.</p>
      ) : data.source ? (
        <p className="muted">
          An imported item follows its source's dependencies; local blockers
          cannot be added.
        </p>
      ) : candidates.length ? (
        <div className="execution-add">
          <label htmlFor="execution-blocker">Local blocker</label>
          <NativeSelect
            id="execution-blocker"
            value={choice}
            onChange={(event) => setChoice(event.target.value)}
          >
            <option value="">Choose an item</option>
            {candidates.map((c) => (
              <option key={c.id} value={c.id}>
                {c.title ?? "Title unavailable"} · {c.state}
              </option>
            ))}
          </NativeSelect>
          <ConfirmCommand
            trigger="Add dependency…"
            title={`Wait for ${chosen?.title ?? "this item"}?`}
            description="New execution of this item waits until the blocker is done. You can remove it again."
            confirm="Add dependency"
            disabled={busy || !chosen}
            onConfirm={() => chosen && change("dependency.add", chosen.id)}
          />
        </div>
      ) : (
        <p className="muted">No other item in this project can be added.</p>
      )}
      <SendFeedback
        entry={entry}
        outcome={outcome}
        recorded={(c) =>
          c.type === "dependency.add"
            ? "Dependency added."
            : "Dependency removed."
        }
        conflict="Not changed: the item changed since it was read."
        check={() => void send()}
        review={{ label: "Review current dependencies", onClick: clear }}
      />
    </section>
  );
}

/**
 * The task's execution allowance and its set/remove form, fenced on the allowance version read.
 * A typed total stays through a conflict or failure, so it can be sent again after the reread.
 */
function ExecutionAllowance({
  data,
  client,
  session,
  onChanged,
}: {
  data: Data;
  client: OperatorClient;
  session: Session;
  onChanged: () => void;
}) {
  const readOnly = taskProjectReadOnly(data.task.projectId, data.project);
  const taskId = data.task.id,
    allowance = data.executionAllowance;
  const [draft, setDraft] = useState("");
  const { entry, send, sending, outcome, uncertain, clear } = useCommandSend(
    client,
    session,
    `${taskId}:allowance`,
    (c, r) =>
      c.type === "task.allowance.set" &&
      r.kind === "task-allowance" &&
      r.key === c.key &&
      r.taskId === taskId,
    (kind) => {
      if (kind === "recorded") setDraft("");
      if (kind === "recorded" || kind === "conflict") onChanged();
    },
    readOnly,
  );
  if (!allowance) return null;
  const section = allowanceSection(allowance);
  const total = /^\d{1,9}$/.test(draft.trim()) ? Number(draft.trim()) : null;
  const busy = readOnly || Boolean(sending) || uncertain;
  const set = (value: number | null) =>
    void send(
      operatorCommandSchema.parse({
        type: "task.allowance.set",
        key: randomUUID(),
        taskId,
        expectedAllowanceVersion: allowance.version,
        total: value,
      }),
    );
  return (
    <section id="execution-allowance" aria-labelledby="execution-allowance-h">
      <h4 id="execution-allowance-h">Execution allowance</h4>
      <p data-allowance-summary>{section.summary}</p>
      <p className="muted">
        It holds only new admissions; admitted work continues.{" "}
        {section.excluded}
      </p>
      {section.canSet && (
        <form
          className="execution-add"
          onSubmit={(event) => {
            event.preventDefault();
            if (total !== null) set(total);
          }}
        >
          <label htmlFor="execution-allowance-total">Total</label>
          <Input
            id="execution-allowance-total"
            className="w-24"
            type="number"
            min={0}
            step={1}
            inputMode="numeric"
            value={draft}
            disabled={busy}
            onChange={(event) => setDraft(event.target.value)}
          />
          <Button
            type="submit"
            variant="secondary"
            disabled={busy || total === null}
          >
            {sending ? "Saving…" : "Set total"}
          </Button>
          {section.canRemove && (
            <ConfirmCommand
              trigger="Remove…"
              title="Remove the execution allowance?"
              description="New admissions are no longer held by it. Charges stay recorded, and setting a total again counts them."
              confirm="Remove allowance"
              disabled={busy}
              onConfirm={() => set(null)}
            />
          )}
        </form>
      )}
      <SendFeedback
        entry={entry}
        outcome={outcome}
        recorded={(c) =>
          c.type === "task.allowance.set" && c.total === null
            ? "Allowance removed."
            : "Allowance set."
        }
        conflict="Not changed: the allowance changed since it was read."
        check={() => void send()}
        review={{ label: "Review current allowance", onClick: clear }}
      />
    </section>
  );
}

/** The Execution tab: status, gates, lead, holds, recovery evidence and local dependencies. */
export function TaskExecution({
  data,
  project,
  client,
  session,
  onChanged,
  capturedContext,
}: {
  data: Data;
  project: Workspace["data"]["projects"][number] | undefined;
  client: OperatorClient;
  session: Session;
  onChanged: () => void;
  capturedContext: ReactNode;
}) {
  const taskId = data.task.id,
    recovery = data.executionRecovery,
    status = executionStatus(data.execution, recovery),
    holds = executionHoldLines(data.execution, data.taskHold, recovery),
    notice = evidenceNotice(recovery);
  const name = (assignmentId: string) =>
    data.assignments.find((a) => a.assignmentId === assignmentId)?.name ??
    "Assignment";
  const records = recovery?.records ?? [];
  const { active: activeRecords, settled: settledRecords } =
    partitionRecoveryRecords(records);
  const recordRow = (
    r: NonNullable<Data["executionRecovery"]>["records"][number],
  ) => (
    <li key={r.workId ?? r.generation.requestSequence}>
      <ShortId value={r.workId ?? "withheld"} />{" "}
      {r.binding ? (
        <a href={`/assignments/${r.binding.assignmentId}/recovery`}>
          {name(r.binding.assignmentId)}
        </a>
      ) : (
        "Assignment identity not recorded"
      )}{" "}
      <span className="metadata muted">
        request {r.generation.requestSequence} · {recordLine(r)}
      </span>
    </li>
  );
  return (
    <section id="execution" className="task-execution">
      <h3 className="section-heading">Execution</h3>
      <p data-execution-status>
        <StatusBadge tone={status.held ? "warning" : "neutral"}>
          {status.label}
        </StatusBadge>
      </p>
      {status.note && <p role="note">{status.note}</p>}
      <dl className="execution-facts">
        <dt>Project</dt>
        <dd>
          {project
            ? `${project.name ?? "Name unavailable"} · ${project.paused ? "Paused" : "Active"}`
            : "Project state unavailable"}
        </dd>
        <dt>Item</dt>
        <dd>
          {data.task.state} · {data.task.ready ? "Ready" : "Not ready"}
        </dd>
        <dt>Admission</dt>
        <dd>{admissionLine(data.admission)}</dd>
        <dt>Accountable lead</dt>
        <dd>
          {data.lead ? (
            <>
              {data.lead.name ?? "Name unavailable"}
              {data.leadAssignmentId && (
                <>
                  {" · "}
                  <a
                    href={`/tasks/${taskId}?assignment=${data.leadAssignmentId}`}
                  >
                    Item-scoped lead execution
                  </a>
                </>
              )}
            </>
          ) : (
            "No project lead is configured"
          )}
        </dd>
      </dl>
      <section aria-labelledby="execution-holds">
        <h4 id="execution-holds">Execution ownership and recovery</h4>
        {holds.length ? (
          <ul className="execution-list">
            {holds.map((h) => (
              <li key={h.kind}>
                <strong>{h.label}</strong> · {h.clears}
              </li>
            ))}
          </ul>
        ) : recovery ? (
          <p>No unresolved execution hold is reported.</p>
        ) : (
          <p>{holdsUnreadable}</p>
        )}
        <p className="muted">{resumeWarning}</p>
      </section>
      <section aria-labelledby="execution-evidence">
        <h4 id="execution-evidence">Recorded recovery evidence</h4>
        {notice && <p>{notice}</p>}
        {activeRecords.length > 0 && (
          <ol className="execution-list">{activeRecords.map(recordRow)}</ol>
        )}
        {settledRecords.length > 0 && (
          <details className="execution-settled">
            <summary className="metadata">
              {settledRecords.length} settled
            </summary>
            <ol className="execution-list">{settledRecords.map(recordRow)}</ol>
          </details>
        )}
        <p className="muted">{evidenceWarning}</p>
        {data.assignments.length > 0 && (
          <ul className="settings-links body">
            {data.assignments.map((a) => (
              <li key={a.assignmentId}>
                <ActionLink
                  variant="secondary"
                  href={`/assignments/${a.assignmentId}/recovery`}
                >
                  {a.name ?? "Assignment"}: recovery
                </ActionLink>
              </li>
            ))}
          </ul>
        )}
      </section>
      {data.task.state === "open" && (
        <section aria-labelledby="item-triage-heading">
          <h4 id="item-triage-heading">Inbox</h4>
          <ItemTriage
            item={{ taskId: data.task.id, projectId: data.task.projectId }}
            priority={data.task.priority}
            prioritySetBy={data.task.prioritySetBy}
            snoozedUntil={data.task.snoozedUntil}
            client={client}
            session={session}
            onChanged={onChanged}
          />
        </section>
      )}
      <ExecutionAllowance
        data={data}
        client={client}
        session={session}
        onChanged={onChanged}
      />
      <SandboxEscalations
        escalations={data.sandboxEscalations ?? []}
        reviews={data.sandboxReviews ?? []}
      />
      <Dependencies
        data={data}
        client={client}
        session={session}
        onChanged={onChanged}
      />
      {capturedContext}
    </section>
  );
}

/**
 * Each command the task's turns asked to run outside the sandbox, and each connector call a
 * reviewer or the operator decided, oldest first, and how it ended.
 */
function SandboxEscalations({
  escalations,
  reviews,
}: {
  escalations: NonNullable<Data["sandboxEscalations"]>;
  reviews: NonNullable<Data["sandboxReviews"]>;
}) {
  if (escalations.length === 0 && reviews.length === 0) return null;
  const entries = [
    ...escalations.map((e) => ({
      at: e.requestedAt,
      item: (
        <li key={e.interactionId} data-escalation={e.outcome}>
          {e.command === null ? (
            sandboxEscalationCommandUnavailable
          ) : (
            <code>{e.command}</code>
          )}{" "}
          <span className="metadata muted">{sandboxEscalationPlace(e)}</span>
          <p>{sandboxEscalationResultLine(e)}</p>
        </li>
      ),
    })),
    ...reviews.map((r) => ({
      at: r.startedAt,
      item: (
        <li key={`review-${r.reviewId}`} data-review={r.outcome}>
          {r.command === null ? (
            sandboxEscalationCommandUnavailable
          ) : (
            <code>{r.command}</code>
          )}{" "}
          <span className="metadata muted">{sandboxReviewPlace(r)}</span>
          <p>{sandboxReviewResultLine(r)}</p>
          {r.rationale !== null && (
            <p className="metadata muted">Rationale: {r.rationale}</p>
          )}
        </li>
      ),
    })),
  ].sort((a, b) => a.at - b.at);
  return (
    <section aria-labelledby="execution-escalations">
      <h4 id="execution-escalations">Escalations and reviews</h4>
      <ol className="execution-list">{entries.map((e) => e.item)}</ol>
    </section>
  );
}

const withdrawnBy = {
  lead: "its lead",
  operator: "the operator",
  cab: "cab when delegation was removed",
} as const;

/** Who withdrew a delegated assignment, when and why: history from before delegation was removed. */
export function WithdrawalRecord({
  record,
}: {
  record: NonNullable<
    NonNullable<Data["assignments"][number]["withdrawal"]>["record"]
  >;
}) {
  return (
    <p data-withdrawal-record>
      Withdrawn by {withdrawnBy[record.actor]} on{" "}
      {new Date(record.withdrawnAt).toLocaleString()}:{" "}
      {record.reason ?? "reason withheld"}. Final.
    </p>
  );
}

/**
 * Apply current instructions for the next turn, in a stale assignment row's facts. It changes only
 * the revisions the next turn captures; an unconfirmed send stays checkable once the row is current.
 */
export function ApplyInstructions({
  readOnly = false,
  assignment,
  projectId,
  taskId,
  client,
  session,
  onChanged,
}: {
  readOnly?: boolean;
  assignment: Data["assignments"][number];
  projectId: string;
  taskId: string;
  client: OperatorClient;
  session: Session;
  onChanged: () => void;
}) {
  const assignmentId = assignment.assignmentId,
    stale = staleRevisions(assignment);
  const { entry, send, sending, outcome, uncertain, clear } = useCommandSend(
    client,
    session,
    `${taskId}:apply:${assignmentId}`,
    (c, r) =>
      c.type === "assignment.apply" &&
      r.kind === "domain" &&
      r.key === c.key &&
      "taskId" in r.result &&
      r.result.id === c.assignmentId &&
      r.result.projectId === c.projectId &&
      r.result.version > c.expectedVersion,
    (kind) => {
      if (kind === "recorded" || kind === "conflict") onChanged();
    },
    readOnly,
  );
  if (!stale.length && !uncertain && !outcome) return null;
  return (
    <div data-apply-instructions>
      {stale.length > 0 && (
        <p>
          Captured revisions are behind the current ones: {stale.join(", ")}.
          Changing configuration does not change this assignment until applied
          for its next turn.
        </p>
      )}
      {stale.length > 0 && !uncertain && (
        <ConfirmCommand
          trigger="Apply current instructions for the next turn…"
          title="Apply current instructions for the next turn?"
          description="The next turn captures the current project instructions and agent revision. A turn already running keeps the revisions it started with."
          confirm="Apply"
          disabled={readOnly || Boolean(sending)}
          onConfirm={() =>
            void send(
              operatorCommandSchema.parse({
                type: "assignment.apply",
                key: randomUUID(),
                projectId,
                assignmentId,
                expectedVersion: assignment.version,
              }),
            )
          }
        />
      )}
      <SendFeedback
        entry={entry}
        outcome={outcome}
        recorded="Applied. The next turn uses the current instructions and agent settings."
        conflict="Not applied: the assignment changed since it was read."
        check={() => void send()}
        review={{ label: "Review current revisions", onClick: clear }}
      />
    </div>
  );
}
