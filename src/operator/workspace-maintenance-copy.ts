import type { WorkspaceMaintenanceReason } from "../core/inbox-lifecycle.js";
import type { TaskWorkspaceRecords } from "./contracts.js";
import { type TaskNoun, taskWords } from "./task-noun.js";

type Removal = NonNullable<TaskWorkspaceRecords["removal"]>;
type Trim = NonNullable<TaskWorkspaceRecords["trim"]>;

/** What started a removal, as the task page and `task show` name it. */
export const removalTriggerLabels: Record<Removal["trigger"], string> = {
  manual: "manual",
  delivered: "delivered retention",
  merged: "merged retention",
  disk: "disk limit",
};
/** What started a trim. */
export const trimTriggerLabels: Record<Trim["trigger"], string> = {
  manual: "manual",
  idle: "idle limit",
  disk: "disk limit",
};

/** `Workspace removed <time> (<trigger>)`; `time` is already formatted for the surface. */
export const removalRecordText = (removal: Removal, time: string) =>
  `Workspace removed ${time} (${removalTriggerLabels[removal.trigger]})`;
/** `Trimmed <time> (<trigger>)`. */
export const trimRecordText = (trim: Trim, time: string) =>
  `Trimmed ${time} (${trimTriggerLabels[trim.trigger]})`;

/** The evidence that made one repository safe to remove: a pushed head, its untouched base, or the operator's discard. */
export function removalEvidenceText(
  repository: Pick<
    Removal["repositories"][number],
    "kind" | "commit" | "branch"
  > & { discardedHead?: string | undefined },
  name: string,
  noun: TaskNoun,
): string {
  const branch = repository.branch ?? "[branch unavailable]";
  return repository.kind === "pushed"
    ? `${name}: pushed to ${branch} at ${repository.commit}`
    : repository.kind === "discarded"
      ? `${name}: unpushed work${repository.discardedHead ? ` at ${repository.discardedHead}` : ""} discarded by the operator; reprovisions at ${branch} ${repository.commit}`
      : `${name}: no ${taskWords(noun).task} commits beyond ${branch} at ${repository.commit}`;
}

/** Each maintenance blocker's reason, as the Inbox, CLI and notifications name it. */
export const maintenanceReasonLabels = (
  noun: TaskNoun,
): Record<WorkspaceMaintenanceReason, string> => ({
  "task-open": `The ${taskWords(noun).task} is open, so its workspace can only be trimmed`,
  unsettled: `${taskWords(noun).Task} execution is not settled or the workspace is held`,
  uncommitted:
    "Uncommitted work remains: modified tracked files or untracked files that are not ignored",
  "pending-result":
    "A result's uncommitted changes are neither committed nor delivered",
  unpushed:
    "Committed work no registered change request holds; push and register it, or discard it",
  history: "Its history does not provably follow its provisioned base",
  "delivery-unsettled": "A delivery action's outcome is not settled",
  "maintenance-held": `Earlier maintenance stopped part way and is held; reconcile it from the ${taskWords(noun).task} page`,
  "project-read-only": "The project is archived or being deleted",
  "clock-unknown":
    "Its idle or retention time predates cab's records, so cab does not remove or rank it",
  unmeasured: "Its disk usage could not be measured",
  "removal-off": "Automatic removal is off: both retention limits are off",
  refused: `cab refused; the ${taskWords(noun).task} page has the details`,
});

/**
 * A retention blocker's `clock-unknown` row: the shared label also covers unknown idle time,
 * and the disk cap may still remove a workspace of unknown retention time.
 */
export const unknownRetentionText =
  "Its delivered time predates cab's records, so retention never removes it";

export const maintenanceInboxHeadline = "Workspace maintenance needs attention";

/** Decimal gigabytes, as the disk cap is configured. */
export const gigabytes = (bytes: number) =>
  `${(bytes / 1_000_000_000).toFixed(1)} GB`;

/** The item's reason: what is still unresolved after the latest pass, as its blockers show. */
export function maintenanceInboxReason(
  usage: { measuredBytes: number; capBytes: number } | null,
  blockers: readonly {
    condition: "disk-cap" | "retention";
    reason: WorkspaceMaintenanceReason;
  }[],
  noun: TaskNoun,
): string {
  const parts = [
    usage
      ? `${taskWords(noun).Task} workspaces use ${gigabytes(usage.measuredBytes)}, over the ${gigabytes(usage.capBytes)} disk limit`
      : blockers.some((b) => b.reason === "unmeasured")
        ? "the disk usage of some workspaces could not be measured, so the disk limit is unconfirmed"
        : null,
    blockers.some(
      (b) => b.condition === "retention" && b.reason !== "clock-unknown",
    )
      ? "a workspace past its retention was not removed"
      : null,
    blockers.some(
      (b) => b.condition === "retention" && b.reason === "clock-unknown",
    )
      ? "a finished workspace's retention time predates cab's records, so retention never removes it; remove it by hand"
      : null,
  ].filter((part): part is string => part !== null);
  // Every listed workspace may have gone since the pass, as a deleted task's entry is dropped.
  const text = parts.length
    ? parts.join("; ")
    : "no blocking workspace remains; the next pass resolves this item";
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
}

/** The blockers not listed, beyond the stored bound; null when every one is listed. */
export const moreBlockersText = (more: number) =>
  more > 0
    ? `And ${more} more workspace${more === 1 ? "" : "s"} not listed.`
    : null;
