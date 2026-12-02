import type { TaskRead } from "../../src/operator/contracts.js";
import {
  removalEvidenceText,
  removalRecordText,
  trimRecordText,
} from "../../src/operator/workspace-maintenance-copy.js";

type Data = TaskRead["data"];

/** A record's local date and time: removal and trim records can be days old. */
const recordTime = (at: number) =>
  new Date(at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });

/** The Remove workspace confirmation: exactly what goes and what stays. */
export const workspaceRemovalCopy = {
  trigger: "Remove workspace…",
  title: (task: string) => `Remove the workspace of ${task}?`,
  goes: [
    "Each repository's worktree, with its ignored files such as dependencies and build output",
    "The scratch directory",
    "Other files at the workspace root",
    "The workspace's Claude temporary directory",
  ],
  stays: [
    "The branches the agent pushed, and its change requests",
    "Results, readable from their commits",
    "Conversations and item records",
  ],
  irreversible:
    "Removal cannot be undone. cab checks again before deleting anything and refuses if work could be lost. A later turn gets a new workspace.",
  confirm: "Remove workspace",
  sending: "Removing…",
  recorded:
    "Workspace removed. The pushed branches, results and conversations remain.",
  conflict: "Not removed: the item or its workspace changed since it was read.",
  /** Offered only after cab refused for unpushed work it listed, each repository with a base to return to. */
  discard: "Discard unpushed work and remove",
  discardHeading: "Unpushed work a discard deletes",
  discardNote:
    "Discarding deletes these commits with the workspace; they cannot be recovered. Cancel keeps the workspace and its work.",
} as const;

/** The Reconcile workspace removal confirmation: what it finishes or restores, and when it refuses. */
export const workspaceReconcileCopy = {
  trigger: "Reconcile workspace removal…",
  title: (task: string) => `Reconcile the workspace removal of ${task}?`,
  body: "An earlier removal of this workspace stopped part way. cab reads back what it already deleted and checks again everything that remains, then finishes the removal. If it had deleted nothing, the workspace is made ready again instead. It refuses without deleting anything if work could be lost.",
  confirm: "Reconcile",
  sending: "Reconciling…",
  completed:
    "Workspace removed. The pushed branches, results and conversations remain.",
  released: "Nothing had been deleted, so the workspace is ready again.",
  conflict:
    "Not reconciled: the item or its workspace changed since it was read.",
} as const;

/**
 * Whether Remove workspace… is offered: a done or cancelled task whose current workspace is
 * not already removed, nor held by a removal that stopped part way. The service still derives
 * every safety check after confirmation.
 */
export function workspaceRemovalOffered(data: Data): boolean {
  const workspace = data.workspace;
  return (
    (data.task.state === "done" || data.task.state === "cancelled") &&
    !!workspace?.workspaceId &&
    workspace.state !== "removed" &&
    workspace.state !== "removing" &&
    !workspace.heldRemoval
  );
}

/** Whether Reconcile workspace removal… is offered: the current workspace's removal is held. */
export function workspaceReconcileOffered(data: Data): boolean {
  return !!data.workspace?.heldRemoval;
}

/** The task's latest removal (with each repository's evidence) and latest trim, newest records first. */
export function workspaceRecordRows(
  data: Data,
  clock: (at: number) => string = recordTime,
): { text: string; evidence: string[] }[] {
  const records = data.workspace;
  if (!records) return [];
  const names = new Map(
    (data.repositoryNames ?? []).map((r) => [r.repositoryId, r.name]),
  );
  return [
    ...(records.removal
      ? [
          {
            text: removalRecordText(records.removal, clock(records.removal.at)),
            evidence: records.removal.repositories.map((r) =>
              removalEvidenceText(
                r,
                names.get(r.repositoryId) ?? r.repositoryId,
                "item",
              ),
            ),
          },
        ]
      : []),
    ...(records.trim
      ? [
          {
            text: trimRecordText(records.trim, clock(records.trim.at)),
            evidence: [],
          },
        ]
      : []),
  ];
}
