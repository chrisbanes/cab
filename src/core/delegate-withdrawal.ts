/** Why an unfinished delegate cannot be withdrawn yet. */
export const delegateBlockerCodes = [
  "live-execution",
  "uncertain-execution",
  "held-execution",
  "ownership-hold",
  "open-request",
  "unfinished-delegates",
] as const;
export type DelegateBlocker = (typeof delegateBlockerCodes)[number];

/**
 * Why cab withdrew a delegated assignment still open when delegation was removed. The
 * operator and earlier leads withdrew delegates too; their records stay as history.
 */
export const delegationRemovedReason =
  "Delegation was removed from cab, so this unfinished delegate was withdrawn. Its conversation and results stay as history; the task continues with its own agent.";

export interface DelegateStatus {
  assignmentId: string;
  state: string;
  blockers: DelegateBlocker[];
}

export interface AssignmentWithdrawal {
  assignmentId: string;
  taskId: string;
  actor: "operator" | "lead" | "cab";
  leadAssignmentId: string;
  priorState: "pending" | "running";
  reason: string;
  /** Milliseconds since the epoch. */
  withdrawnAt: number;
}

/** One delegate's line in the report refusal: `<id> <state>; <condition>; <way out>`. */
function blockingDelegateLine(delegate: DelegateStatus): string {
  const id = delegate.assignmentId.slice(0, 8);
  const [first] = delegate.blockers;
  if (!first)
    return `${id} ${delegate.state}; no live execution; cab withdraws it shortly`;
  if (first === "live-execution")
    return `${id} ${delegate.state}; still running; wait for its result`;
  if (first === "open-request")
    return `${id} ${delegate.state}; waiting on its open question or approval; it is answered or declined in the Inbox`;
  if (first === "unfinished-delegates")
    return `${id} ${delegate.state}; has unfinished delegates of its own; cab withdraws it once those are settled`;
  if (first === "ownership-hold")
    return `${id} ${delegate.state}; task ownership or recovery hold; ask the operator to release it (cab recovery release)`;
  return `${id} ${delegate.state}; ${first === "uncertain-execution" ? "uncertain execution" : "held execution"}; the service releases it once it ends or goes quiet (cab recovery get ${delegate.assignmentId}); cab withdraws it then`;
}

/** The lead's report refusal while delegates remain unfinished; capped for the tool reply. */
export class DelegatesUnfinishedError extends Error {
  readonly delegates: Array<DelegateStatus & { withdrawable: boolean }>;

  constructor(delegates: DelegateStatus[]) {
    const shown = delegates.slice(0, 5).map(blockingDelegateLine);
    const more =
      delegates.length > 5 ? [`and ${delegates.length - 5} more`] : [];
    super(
      [
        "Assignment cannot report while delegated assignments are not completed:",
        ...[...shown, ...more].map((line) => `- ${line}`),
      ].join("\n"),
    );
    this.delegates = delegates.map((delegate) => ({
      ...delegate,
      withdrawable: delegate.blockers.length === 0,
    }));
  }
}
