import type { Execution, TaskRead } from "../../src/operator/contracts.js";
import { sayAgain } from "../../src/operator/task-noun.js";
import {
  type HoldLine,
  holdLines,
  taskHoldReasons,
} from "../../src/operator/wait-reasons.js";
import {
  allowanceExcludedText,
  allowanceSummary,
  type ExecutionAllowance,
} from "../../src/operator/execution-allowance-copy.js";
import {
  executionClosed,
  executionNotSettled,
} from "../../src/operator/task-presentation.js";
import { reasonLabels } from "./tasks.js";

type Data = TaskRead["data"];
type Holds = Execution["holds"];
type Recovery = NonNullable<Data["executionRecovery"]>;
type RecoveryHolds = Pick<Recovery, "holds">;
type RecoveryRecord = Recovery["records"][number];

/** A settled record is terminal, effect-free and unheld; unknown or incomplete state stays visible. */
export function partitionRecoveryRecords(records: readonly RecoveryRecord[]) {
  const settled = records.filter(
    (record) =>
      record.requestState === "completed" &&
      ["completed", "reconciled", "resolved-failed"].includes(
        record.intentState,
      ) &&
      record.pendingEffectCount === 0 &&
      Object.values(record.holds).every((hold) => !hold),
  );
  const settledSet = new Set(settled);
  return {
    active: records.filter((record) => !settledSet.has(record)),
    settled,
  };
}

const stateLabels: Record<Execution["state"], string> = {
  idle: "No active execution is reported",
  selected: "Selected; waiting for admission",
  queued: "Queued; waiting for capacity admission",
  starting: "Starting",
  running: "Running",
  waiting: "Waiting",
  paused: "Paused; no new admission",
  stopping: "Stopping; effects may continue",
  uncertain: "Uncertain or held; recovery is required",
  "not-started": "Not started; refused before it ran",
  completed: "Completed",
  cancelled: "Cancelled",
};

/** States that need no recovery; any recorded hold beside one still means recovery. */
const settled = new Set<Execution["state"]>([
  "idle",
  "selected",
  "queued",
  "waiting",
  "paused",
  "not-started",
  "completed",
  "cancelled",
]);

/** The holds `execution` reports or any task record keeps, an omitted one included. */
export function taskHolds(
  execution: Execution,
  recovery?: RecoveryHolds,
): Holds {
  const recorded = recovery?.holds;
  return {
    stop: execution.holds.stop || Boolean(recorded?.stop),
    writer: execution.holds.writer || Boolean(recorded?.writer),
    capacity: execution.holds.capacity || Boolean(recorded?.capacity),
    uncertainty: execution.holds.uncertainty || Boolean(recorded?.uncertainty),
    task: execution.holds.task || Boolean(recorded?.task),
  };
}

/** Said when the task-wide recovery read is withheld: holds only older records keep are unknown. */
export const holdsUnreadable =
  "Holds from older records can't be read here; open each assignment's recovery.";

/**
 * The task's execution status in the task read's own order, and whether recovery is required.
 * A hold the status does not show is named, so a held execution never reads as idle or queued;
 * without the task-wide recovery read the status is never presented as safe either.
 */
export function executionStatus(
  execution: Execution,
  recovery?: RecoveryHolds,
) {
  const holds = taskHolds(execution, recovery);
  // A closed task's leftovers are "not settled", never held; the hold lines still list them.
  if (executionClosed(execution))
    return {
      label: `${stateLabels[execution.state]}${executionNotSettled(execution) ? " · execution not settled" : ""}`,
      held: !recovery || holds.stop,
      note: recovery ? null : holdsUnreadable,
    };
  const label =
    execution.state === "uncertain" &&
    execution.reasonCodes.includes("runtime-unconfirmed")
      ? "Admitted; runtime state is not confirmed"
      : execution.reasonCodes.includes("turn-release-pending")
        ? "Held; cab interrupted the turn and releases it when it ends"
        : execution.reasonCodes.includes("held-turn-released")
          ? "Released; the held turn was interrupted"
          : execution.state === "waiting" &&
              execution.reasonCodes.includes("allowance-held")
            ? "Waiting; held by the execution allowance"
            : execution.state === "waiting" &&
                execution.reasonCodes.includes("admission-blocked")
              ? "Waiting; blocked from admission"
              : stateLabels[execution.state];
  // A running turn owns its writer and capacity; any other hold, or one left behind, is held.
  const leftover =
    Object.values(holds).some(Boolean) && settled.has(execution.state);
  return {
    label,
    held:
      !recovery ||
      leftover ||
      holds.stop ||
      holds.uncertainty ||
      holds.task ||
      ["stopping", "uncertain"].includes(execution.state),
    note:
      [
        leftover &&
          "Execution holds are still recorded; recovery is required before another writer.",
        !recovery && holdsUnreadable,
      ]
        .filter(Boolean)
        .join(" ") || null,
  };
}

/** One line per active hold, Stop first, in the wording the wait reasons use. */
export function executionHoldLines(
  execution: Execution,
  taskHold: Data["taskHold"],
  recovery?: Recovery,
): HoldLine[] {
  const holds = taskHolds(execution, recovery);
  return holdLines(holds, taskHold ?? (holds.task ? { reason: null } : null));
}

/**
 * The Execution tab's allowance section: the shared summary, the fixed exclusion, and whether a
 * total can be set (unprovable history refuses it) or removed.
 */
export function allowanceSection(a: ExecutionAllowance) {
  return {
    summary: allowanceSummary(a, "item"),
    excluded: allowanceExcludedText("item"),
    canSet: a.state !== "history-unavailable",
    canRemove: a.total !== null,
  };
}

export const admissionLine = (admission: Data["admission"]) =>
  admission.eligible
    ? "Item admission gates are clear"
    : `Item admission blocked: ${admission.reasons.map((r) => reasonLabels[r]).join(", ")}`;

export const evidenceWarning =
  "Recovery records do not confirm that execution has ended or released its holds.";
export const resumeWarning =
  "Effects may continue while an execution is stopping. Resume clears only the Stop. cab releases a held turn's writer only after it interrupts the turn and the runtime reports its end, its process is verified to have exited, or 30 minutes pass with no event for it.";

/** What the evidence list says above its records: unavailable, none, or how many are omitted. */
export function evidenceNotice(recovery: Recovery | undefined): string | null {
  if (!recovery)
    return "Recovery evidence is withheld for this item (its history can't be shown safely) or the service does not report it.";
  if (!recovery.evidenceAvailable)
    return "No recovery records are recorded for this item. That is not evidence of release.";
  return recovery.omittedCount
    ? `Showing the newest ${recovery.records.length} of ${recovery.records.length + recovery.omittedCount} recorded recovery records; ${recovery.omittedCount} older ${recovery.omittedCount === 1 ? "record is" : "records are"} omitted.`
    : null;
}

/** One record's facts in a line; identities are evidence, not proof of termination. */
export function recordLine(record: Recovery["records"][number]): string {
  const holds = Object.entries(record.holds)
    .filter(([, on]) => on)
    .map(([kind]) => kind);
  return [
    `Intent ${record.intentState}`,
    `request ${record.requestState ?? "not recorded"}`,
    holds.length ? `holds: ${holds.join(", ")}` : "no holds recorded",
    record.receiptRecorded
      ? `receipt recorded; workspace ${record.workspace}`
      : "no receipt",
    `${record.pendingEffectCount} pending ${record.pendingEffectCount === 1 ? "effect" : "effects"}`,
  ].join(" · ");
}

/** Which captured revisions are behind the current ones; empty when the row is current. */
export function staleRevisions(a: Data["assignments"][number]): string[] {
  // A first turn takes the revisions current when it is admitted: nothing to apply yet.
  if (a.started === false) return [];
  return [
    a.instructionsRevision !== a.currentInstructionsRevision &&
      `instructions ${a.instructionsRevision} → ${a.currentInstructionsRevision}`,
    a.profileRevision !== a.currentProfileRevision &&
      `agent ${a.profileRevision} → ${a.currentProfileRevision}`,
  ].filter((v): v is string => Boolean(v));
}

/** Recovery displays lifecycle and revision facts without implying admission. */
export function recoveryAssignmentFacts(a: Data["assignments"][number]) {
  const stale = staleRevisions(a);
  return {
    lifecycle: `Assignment state: ${a.state}. This does not confirm admission.`,
    destination: a.resultDestination ?? "Unavailable",
    revisions:
      a.started === false
        ? "The first turn takes current revisions when admitted; there is nothing to apply yet."
        : a.started === undefined
          ? "Whether this assignment has started is unavailable; inspect the assignment before applying revisions."
          : stale.length
            ? `Captured revisions are behind: ${stale.join(", ")}. Apply takes effect on the next turn.`
            : "Captured revisions are current.",
    canInspectApply: a.started === true && stale.length > 0,
  };
}

export function recoveryTaskFacts(
  lead: Data["lead"],
  taskHold: Data["taskHold"],
) {
  return {
    lead: lead
      ? (lead.name ?? "Name unavailable")
      : "No project lead is configured",
    taskHold: taskHold
      ? taskHold.reason === null
        ? "Reason unavailable"
        : sayAgain(taskHoldReasons, taskHold.reason, "item")
      : null,
  };
}
