import { initializedWorkspaceLifecycle } from "../core/workspace-lifecycle.js";
import { initializeReasoningSummaryStorage } from "../core/reasoning-summary-storage.js";
import {
  ProjectArchivedError,
  assertTaskProjectWritable,
  assertOwnedTaskWritable,
  assertOwnedWorkWritable,
  taskAcceptsWrites,
  workAcceptsWrites,
} from "../core/project-lifecycle.js";
import type { ReleaseBlocker } from "../core/recovery-contracts.js";
import { TaskReviewStore } from "../core/task-review.js";
import { canonicalMaterial, materialDigest } from "../core/delivery.js";
import {
  DomainConflictError,
  migrateCapacityLimits,
  TaskNotOpenError,
} from "../core/domain.js";
import { executionIntentStateSchema } from "../core/execution-runtime.js";
import {
  type CommandReceipt,
  commandReceiptSchema,
  leftoverHoldItemSchema,
} from "../operator/contracts.js";
import {
  archivedResumeRejectionSchema,
  historicalPreTurnAdoptionSchema,
  historicalNoTurnAdoptionSchema,
  rejectedRequestHoldReason,
  type ArchivedResumeRejection,
  type HistoricalPreTurnAdoption,
} from "./pre-turn-recovery.js";
import { createDraftingTable } from "./drafting.js";
import {
  releaseCommandSchema,
  releaseResultSchema,
} from "./pre-turn-recovery.js";
import { RecoveryRejectedError } from "./recovery-types.js";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  defaultExecutionHarness,
  type ExecutionHarness,
  executionHarnessSchema,
} from "./execution-harness.js";
import { transaction, type Database, widenCheck } from "../core/store.js";
import {
  earlierSandboxLevelChecks,
  sandboxLevelCheck,
  type SandboxLevel,
} from "../core/sandbox-level.js";
import type { ReconciledAssignmentProof } from "../core/coordination.js";
import type {
  RecoveryRecord,
  RuntimeProcessIdentity,
} from "./recovery-types.js";
import type { ConversationHistoryBinding } from "./conversation-history.js";
import type {
  RuntimeTerminalEvidence,
  RuntimeTerminalFailureEvidence,
  RuntimeTerminalObservation,
  RuntimeThreadQualification,
  RuntimeThreadQualificationEvidence,
} from "./runtime-retention.js";
import { previousHarnessHomeMessage } from "./runtime-retention.js";
import {
  type PreTurnFailureClass,
  type PreTurnStage,
  preTurnRefusalPrefix,
  releasedRefusalReason,
} from "./pre-turn-failure.js";
import type { TurnPlugin } from "./runtime-retention.js";
import { nativeHarnessHome } from "./runtime-retention.js";

export type TaskControlReceipt = Extract<
  CommandReceipt,
  { kind: "task-stop" | "task-resume" }
>;
export type WorkspaceRecheckReceipt = Extract<
  CommandReceipt,
  { kind: "workspace-recheck" }
>;
export type WorkspaceMaintenanceRetryReceipt = Extract<
  CommandReceipt,
  { kind: "workspace-maintenance-retry" }
>;
export type WorkspaceRemoveReceipt = Extract<
  CommandReceipt,
  { kind: "workspace-remove" }
>;
type WorkspaceRemoveCommand = {
  key: string;
  taskId: string;
  workspaceId: string;
  discardUnpushed?:
    | readonly { repositoryId: string; head: string }[]
    | undefined;
};
const workspaceRemoveDigest = (command: WorkspaceRemoveCommand) =>
  materialDigest({
    type: "task.workspace.remove",
    taskId: command.taskId,
    workspaceId: command.workspaceId,
    // Absent unless set, so a request recorded before the option existed keeps its digest.
    ...(command.discardUnpushed
      ? { discardUnpushed: command.discardUnpushed }
      : {}),
  });
const workspaceRemovePending = z
  .object({
    kind: z.literal("workspace-remove-pending"),
    operationId: z.string().uuid(),
  })
  .strict();
export type WorkspaceReconcileReceipt = Extract<
  CommandReceipt,
  { kind: "workspace-reconcile" }
>;
type WorkspaceReconcileCommand = {
  key: string;
  taskId: string;
  workspaceId: string;
};
const workspaceReconcileDigest = (command: WorkspaceReconcileCommand) =>
  materialDigest({
    type: "task.workspace.reconcile",
    taskId: command.taskId,
    workspaceId: command.workspaceId,
  });
const workspaceReconcilePending = z
  .object({
    kind: z.literal("workspace-reconcile-pending"),
    operationId: z.string().uuid(),
  })
  .strict();
export type DraftTurnReceipt = Extract<CommandReceipt, { kind: "draft-turn" }>;
export type StartAgainReceipt = Extract<
  CommandReceipt,
  { kind: "start-again" }
>;
export type TaskResetReceipt = Extract<CommandReceipt, { kind: "task-reset" }>;
export type TaskAllowanceReceipt = Extract<
  CommandReceipt,
  { kind: "task-allowance" }
>;
/** Every `begin` reason the execution allowance sets starts with this. */
export const allowanceWaitPrefix = "Allowance waiting:";
/** Activation needs every admission of the task in the charge ledger. */
export class AllowanceHistoryUnavailableError extends Error {
  constructor() {
    super(
      "This task has admissions from before cab recorded execution charges, so its allowance cannot be turned on",
    );
  }
}

const stopTargetColumns = `(
      taskId TEXT NOT NULL,
      workId TEXT NOT NULL REFERENCES execution_intents(workId),
      threadId TEXT,
      turnId TEXT,
      interruptState TEXT NOT NULL CHECK(interruptState IN ('pending','uncertain','acknowledged','failed','unbound')),
      terminalState TEXT NOT NULL CHECK(terminalState IN ('unknown','completed','failed')),
      reason TEXT,
      requestedAt INTEGER NOT NULL,
      origin TEXT NOT NULL DEFAULT 'operator' CHECK(origin IN ('operator','shutdown')),
      PRIMARY KEY(taskId, workId)
    )`;
// Reason texts earlier builds used as the uncertain-interrupt discriminator.
const legacyUncertainInterruptReason =
  "Codex interrupt request outcome is uncertain";
const legacyFailedInterruptReason = "Codex interrupt request failed";
/** Durable pending effect of a known unfinished execution; it refuses bound recovery. */
const knownSurvivorEffect = "known-survivor";

export type LeftoverHold = z.infer<typeof leftoverHoldItemSchema>;
const leftoverSettlementSchema = z.object({
  outcome: z.enum(["process-gone", "process-present", "unknown", "retired"]),
  detail: z
    .string()
    .transform((value) =>
      z.record(z.string(), z.unknown()).parse(JSON.parse(value)),
    ),
});
export type LeftoverSettlement = z.infer<typeof leftoverSettlementSchema>;
const heldTurnCandidateSchema = z.object({
  workId: z.string().min(1),
  threadId: z.string().min(1),
  turnId: z.string().min(1).nullable(),
  taskId: z.string().uuid(),
  harness: executionHarnessSchema,
});
export type HeldTurnCandidate = z.infer<typeof heldTurnCandidateSchema>;
export type HeldTurnReleaseBasis =
  | "turn-ended"
  | "process-exited"
  | "quiet-period";
const heldTurnReleaseReasons: Record<HeldTurnReleaseBasis, string> = {
  "turn-ended": "the runtime reported the turn ended",
  "process-exited": "its runtime process was verified to have exited",
  "quiet-period": "no runtime event or callback arrived for 30 minutes",
};
const heldTurnReleaseSchema = z.object({
  interruptState: z.enum(["pending", "acknowledged", "failed", "unbound"]),
  interruptRequestedAt: z.number().int(),
  basis: z.enum(["turn-ended", "process-exited", "quiet-period"]).nullable(),
  releasedAt: z.number().int().nullable(),
});
export type HeldTurnReleaseRecord = z.infer<typeof heldTurnReleaseSchema>;

const recoveryReceiptColumns = `(
      id TEXT PRIMARY KEY,
      workId TEXT NOT NULL UNIQUE REFERENCES execution_intents(workId),
      workRevision INTEGER,
      requestSequence INTEGER NOT NULL,
      threadId TEXT,
      turnId TEXT,
      processId TEXT NOT NULL,
      processStartedAt TEXT NOT NULL,
      bootId TEXT NOT NULL,
      terminationMethod TEXT NOT NULL,
      terminationVerifiedAt TEXT NOT NULL,
      effectsState TEXT NOT NULL CHECK(effectsState = 'settled'),
      workspaceDisposition TEXT NOT NULL CHECK(workspaceDisposition IN ('preserved','reconciled')),
      createdAt INTEGER NOT NULL
    )`;

const intentSchema = z.object({
  id: z.string().uuid(),
  workId: z.string().min(1),
  prompt: z.string().min(1),
  workspace: z.string().min(1),
  state: executionIntentStateSchema,
  reason: z.string().nullable(),
  threadId: z.string().nullable(),
  turnId: z.string().nullable(),
  accountType: z.literal("chatgpt"),
  sandbox: z.literal("workspaceWrite"),
  approval: z.literal("never"),
});
export type ExecutionIntent = z.infer<typeof intentSchema>;

export interface TaskExecutionContext {
  taskId: string;
  assignmentId: string;
  assignmentVersion: number;
  instructionsRevision: number;
  profileRevision: number;
}

export interface TaskExecutionBinding extends TaskExecutionContext {
  workId: string;
  conversationRevision: number;
}

export interface TaskExecutionBindingRecord extends TaskExecutionBinding {
  harness: ExecutionHarness;
}

export interface TaskTurnCaptureIdentity extends TaskExecutionBinding {
  profileId: string;
  workRevision: number;
  requestSequence: number;
  taskVersion: number;
}

export interface CoordinationExecutionBinding extends TaskExecutionBinding {
  /** Current task revision for workspace and access-policy checks. */
  taskVersion: number;
  workRevision: number;
  requestSequence: number | null;
  /** Immutable revision admitted by the exact turn request. */
  admittedTaskVersion: number | null;
  profileId: string;
  state: "running" | "completed";
  /** The turn is a read-only draft turn of a pending lead. */
  draftTurn: boolean;
}

export interface NativeTurnPrebinding extends TaskExecutionBinding {
  intentId: string;
  workRevision: number;
  requestSequence: number;
  threadId: string;
  turnId: string;
  runtimeGeneration: string;
  processIdentity: RuntimeProcessIdentity;
}

export type NativeTurnStartReconciliation =
  | { status: "matched" }
  | { status: "absent" }
  | { status: "rejected"; prebinding: NativeTurnPrebinding };

export interface StopTarget {
  taskId: string;
  workId: string;
  threadId: string | null;
  turnId: string | null;
  interruptState:
    | "pending"
    | "uncertain"
    | "acknowledged"
    | "failed"
    | "unbound";
  terminalState: "unknown" | "completed" | "failed";
  reason: string | null;
  /** A shutdown target is transient and never an operator Stop. */
  origin: "operator" | "shutdown";
}

export interface RecoveryExecutionIdentity {
  workId: string;
  workRevision: number | null;
  requestSequence: number;
  threadId: string | null;
  turnId: string | null;
  processIdentity: RuntimeProcessIdentity | null;
}

export interface TaskTurnRequest {
  workId: string;
  assignmentId: string | null;
  assignmentVersion: number | null;
  sequence: number;
  state: "queued" | "active" | "completed" | "held";
}

export interface WorkspaceNormalizationRow {
  cursor: number;
  id: string;
  workId: string;
  workspace: string;
  taskId: string | null;
  workspaceId: string | null;
  workspacePath: string | null;
}

const runtimeTerminalFailureEvidenceSchema = z
  .object({
    classification: z.enum(["transient", "permanent", "unknown"]),
    reasonCode: z.string().min(1).max(64),
    source: z.enum(["harness", "missing"]),
    harnessRetries: z.number().int().nonnegative().safe().nullable(),
  })
  .strict();

/** Rows written before harness-neutral evidence carried Codex field names. */
const legacyRuntimeTerminalFailureEvidenceSchema = z
  .object({
    classification: z.enum(["transient", "permanent", "unknown"]),
    reasonCode: z.enum([
      "contextWindowExceeded",
      "sessionBudgetExceeded",
      "usageLimitExceeded",
      "rateLimitExceeded",
      "flexUnavailable",
      "serverOverloaded",
      "cyberPolicy",
      "misalignmentPolicyViolation",
      "internalServerError",
      "unauthorized",
      "badRequest",
      "threadRollbackFailed",
      "sandboxError",
      "other",
      "unknown",
    ]),
    source: z.enum(["codexErrorInfo", "missing"]),
    codexRetries: z.number().int().nonnegative().safe().nullable(),
  })
  .strict()
  .transform(
    ({ source, codexRetries, ...rest }): RuntimeTerminalFailureEvidence => ({
      ...rest,
      source: source === "codexErrorInfo" ? "harness" : "missing",
      harnessRetries: codexRetries,
    }),
  );

const storedRuntimeTerminalFailureEvidenceSchema =
  runtimeTerminalFailureEvidenceSchema.or(
    legacyRuntimeTerminalFailureEvidenceSchema,
  );

const runtimeTerminalEvidenceRowSchema = z
  .object({
    threadId: z.string().min(1).max(512),
    turnId: z.string().min(1).max(512),
    firstStatus: z.enum(["completed", "failed"]).nullable(),
    conflicted: z
      .number()
      .int()
      .refine((value) => value === 0 || value === 1),
    workId: z.string().min(1).nullable(),
    firstRuntimeGeneration: z.string().min(1).nullable(),
    lastRuntimeGeneration: z.string().min(1).nullable(),
    firstObservedAt: z.number().int().nonnegative().nullable(),
    lastObservedAt: z.number().int().nonnegative().nullable(),
    failureEvidence: z.string().max(256).nullable(),
    harness: executionHarnessSchema,
  })
  .strict();

function parseRuntimeTerminalEvidence(input: unknown): RuntimeTerminalEvidence {
  const row = runtimeTerminalEvidenceRowSchema.parse(input);
  const failure: RuntimeTerminalFailureEvidence | null =
    row.failureEvidence === null
      ? null
      : storedRuntimeTerminalFailureEvidenceSchema.parse(
          JSON.parse(row.failureEvidence),
        );
  if (failure !== null && row.firstStatus !== "failed")
    throw new Error("Runtime terminal failure evidence has no failed status");
  return { ...row, conflicted: row.conflicted === 1, failure };
}

const turnPluginsSchema = z
  .array(
    z
      .object({
        name: z.string().min(1).max(128),
        skills: z.array(z.string().min(1).max(64)).max(32),
        digest: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .strict(),
  )
  .max(17);

const runtimeThreadQualificationSchema = z
  .object({
    threadId: z.string().min(1).max(512),
    toolDigest: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
    codexVersion: z.string().min(1).max(128).nullable(),
    executableHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
    model: z.string().min(1).max(256).nullable(),
    modelProvider: z.string().min(1).max(256).nullable(),
    reasoningEffort: z.string().max(128).nullable(),
    serviceTier: z.string().max(128).nullable(),
    developerInstructionsDigest: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
    harness: executionHarnessSchema,
    codexHome: z.string().min(1).max(64).nullable(),
  })
  .strict();

export interface PowerEventCursor {
  version: 1;
  value: string;
}

export interface PowerAdmissionState {
  cursor: PowerEventCursor | null;
  held: boolean;
  reason: string | null;
  revision: number;
}

const powerEventCursorSchema = z
  .object({
    version: z.literal(1),
    value: z.string().min(1).max(512),
  })
  .strict();
export const refusedRevisionPrefix =
  "Request refused: captured revisions no longer match (";
const safeRefusedAssignmentRevisionReasons = new Set([
  "assignment-revision-changed",
  "assignment-instructions-changed",
  "assignment-profile-changed",
  "assignment-instructions-revision-stale",
  "assignment-profile-revision-stale",
  "project-paused",
]);
const refusedAssignmentRevisionReasons = new Set(
  [...safeRefusedAssignmentRevisionReasons].filter(
    (reason) => reason !== "project-paused",
  ),
);

export interface FailureResolutionEvidence {
  workId: string;
  workRevision: number | null;
  requestSequence: number;
  threadId: string;
  turnId: string;
  terminalStatus: "failed";
  classification: "transient";
  reasonCode: "serverOverloaded" | "rateLimitExceeded";
  harness: ExecutionHarness;
  source: "harness";
  harnessRetries: number;
  callbacksEnded: true;
  noSurvivor: true;
  effects: "settled";
  nextEligibleAt: number;
}

export interface ShutdownInterruptResolution {
  interruptedWorkId: string;
  requeueWorkId: string;
}

export interface FailedGenerationResolution {
  failedWorkId: string;
  retryWorkId: string;
  retryIndex: number;
  cabRetriesUsed: number;
  harnessRetriesUsed: number;
  nextEligibleAt: number;
}

/** Stored retry rows keep their original Codex-named column values. */
const retryFailureSource: Record<ExecutionHarness, "codexErrorInfo" | null> = {
  codex: "codexErrorInfo",
  // Deliberate: Claude failures are classified and held, never retried (#825).
  claude: null,
};

export function harnessRetrySupported(harness: ExecutionHarness): boolean {
  return retryFailureSource[harness] !== null;
}

const failureResolutionSchema = z
  .object({
    workId: z.string().min(1),
    workRevision: z.number().int().positive().nullable(),
    requestSequence: z.number().int().positive(),
    threadId: z.string().min(1),
    turnId: z.string().min(1),
    terminalStatus: z.literal("failed"),
    classification: z.literal("transient"),
    reasonCode: z.enum(["serverOverloaded", "rateLimitExceeded"]),
    harness: executionHarnessSchema,
    source: z.literal("harness"),
    harnessRetries: z.number().int().nonnegative().safe(),
    callbacksEnded: z.literal(true),
    noSurvivor: z.literal(true),
    effects: z.literal("settled"),
    nextEligibleAt: z.number().int().nonnegative().safe(),
  })
  .strict();

const shutdownResolutionSchema = z
  .object({
    workId: z.string().min(1),
    workRevision: z.number().int().positive().nullable(),
    requestSequence: z.number().int().positive(),
    threadId: z.string().min(1),
    turnId: z.string().min(1),
    harness: executionHarnessSchema,
    callbacksEnded: z.literal(true),
    noSurvivor: z.literal(true),
  })
  .strict();
export type ShutdownResolutionEvidence = z.infer<
  typeof shutdownResolutionSchema
>;

const processIdentitySchema = z.object({
  processId: z.string().min(1).max(128),
  processStartedAt: z.string().min(1).max(128),
  bootId: z.string().min(1).max(128),
});

/** One DDL for a fresh start and the rebuild that adds the owner, so both spell the same schema. */
const archivalHoldsTable = `CREATE TABLE IF NOT EXISTS task_archival_holds (
      taskId TEXT PRIMARY KEY, reason TEXT NOT NULL, ownerToken TEXT
    )`;

// Binds the task id three times: ambiguity hold, writer hold, execution bindings.
const archiveUnblockedClause = `NOT EXISTS (
            SELECT 1 FROM task_writer_ambiguity_holds WHERE taskId = ?
          ) AND NOT EXISTS (
            SELECT 1 FROM task_writer_holds WHERE taskId = ?
          ) AND NOT EXISTS (
            SELECT 1 FROM task_execution_bindings b
            JOIN execution_intents e ON e.workId = b.workId
            WHERE b.taskId = ?
            AND e.state IN ('ready','capacity-waiting','held','submitting','running')
            AND NOT EXISTS (
              SELECT 1 FROM execution_request_refusals r WHERE r.workId = e.workId
            )
          )`;

function recoveryReason(kind: string): string {
  switch (kind) {
    case "exact-live":
      return "The exact original execution was confirmed live";
    case "exact-terminal-completed":
      return "The exact original execution reported completion";
    case "exact-terminal-failed":
      return "The exact original execution reported failure";
    case "historical-only":
      return "Only historical execution information was available";
    case "conflicting":
      return "Execution identity evidence conflicted";
    case "no-proof":
      return "No exact execution identity could be proven";
    case "known-survivor":
      return "Known unfinished execution remains unresolved";
    case "termination-verified":
      return "Original process termination was independently verified";
    case "termination-conflict":
      return "Process termination evidence conflicted with the stored identity";
    case "termination-unknown":
      return "Original process termination could not be verified";
    case "receipt-accepted":
      return "A validated recovery receipt resolved this generation";
    case "retry-enqueued":
      return "A validated transient failure queued one bounded retry generation";
    case "shutdown-requeued":
      return "Planned shutdown interrupted this turn; one fresh generation was queued";
    case "held-turn-released":
      return "cab interrupted this held turn and released its writer and capacity";
    default:
      return "Execution state requires operator attention";
  }
}

/** No method retries an uncertain submission. Callers must create a new work ID. */
export class ExecutionState {
  private readonly hasTurnRequests: boolean;

  constructor(private readonly db: Database) {
    // Harness lookups join it, so it exists even before the drafting store opens.
    createDraftingTable(this.db);
    const allowanceLedgerNew = !this.hasTable("task_execution_charges");
    this.db.exec(`CREATE TABLE IF NOT EXISTS assignment_conversations (
      assignmentId TEXT PRIMARY KEY, revision INTEGER NOT NULL CHECK(revision > 0)
    );
    CREATE TABLE IF NOT EXISTS task_execution_bindings (
      workId TEXT PRIMARY KEY REFERENCES execution_intents(workId),
      taskId TEXT NOT NULL, assignmentId TEXT NOT NULL,
      assignmentVersion INTEGER NOT NULL, instructionsRevision INTEGER NOT NULL,
      profileRevision INTEGER NOT NULL, conversationRevision INTEGER NOT NULL,
      harness TEXT NOT NULL DEFAULT 'codex' CHECK(length(harness) BETWEEN 1 AND 64)
    );
    CREATE INDEX IF NOT EXISTS task_execution_bindings_task
      ON task_execution_bindings(taskId);
    CREATE INDEX IF NOT EXISTS task_execution_bindings_assignment
      ON task_execution_bindings(assignmentId, assignmentVersion);
    CREATE TABLE IF NOT EXISTS task_writer_holds (
      taskId TEXT, reason TEXT NOT NULL,
      holdKind TEXT CHECK(holdKind IS NULL OR holdKind = 'operator-stop')
    );
    CREATE TABLE IF NOT EXISTS task_control_receipts (
      taskId TEXT NOT NULL, key TEXT NOT NULL, payloadHash TEXT NOT NULL,
      receiptJson TEXT NOT NULL, createdAt INTEGER NOT NULL,
      PRIMARY KEY (taskId, key)
    );
    CREATE TABLE IF NOT EXISTS execution_stop_targets ${stopTargetColumns};
    CREATE TABLE IF NOT EXISTS task_writer_ambiguity_holds (
      taskId TEXT PRIMARY KEY, reason TEXT NOT NULL
    );
    ${archivalHoldsTable};
    CREATE TABLE IF NOT EXISTS task_execution_results (
      workId TEXT PRIMARY KEY REFERENCES task_execution_bindings(workId),
      payload TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS task_writer_admissions (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      workId TEXT NOT NULL UNIQUE REFERENCES execution_intents(workId),
      workspace TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS task_work_revisions (
      workId TEXT PRIMARY KEY REFERENCES task_execution_bindings(workId),
      assignmentId TEXT NOT NULL,
      conversationRevision INTEGER NOT NULL,
      workRevision INTEGER NOT NULL CHECK(workRevision > 0),
      UNIQUE(assignmentId, conversationRevision, workRevision)
    );
    CREATE TABLE IF NOT EXISTS task_work_revision_ambiguities (
      workId TEXT PRIMARY KEY REFERENCES task_execution_bindings(workId),
      assignmentId TEXT NOT NULL,
      conversationRevision INTEGER NOT NULL,
      reason TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS task_work_revision_pending (
      workId TEXT PRIMARY KEY REFERENCES task_execution_bindings(workId)
    );
    CREATE TABLE IF NOT EXISTS execution_request_predecessors (
      workId TEXT PRIMARY KEY REFERENCES execution_intents(workId),
      previousWorkId TEXT,
      predecessorKnown INTEGER NOT NULL CHECK(predecessorKnown IN (0, 1))
    );
    CREATE TABLE IF NOT EXISTS execution_request_refusals (
      workId TEXT PRIMARY KEY REFERENCES execution_intents(workId),
      reason TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS execution_pre_turn_refusals (
      workId TEXT PRIMARY KEY REFERENCES execution_intents(workId),
      id TEXT NOT NULL UNIQUE,
      origin TEXT NOT NULL CHECK(origin IN ('runtime','operator-adopted')),
      stage TEXT CHECK(stage IN ('thread','resume','bound')),
      failureClass TEXT CHECK(failureClass IN ('response-rejected','request-rejected','outcome-unknown')),
      threadId TEXT,
      CHECK((origin = 'runtime') = (stage IS NOT NULL AND failureClass IS NOT NULL))
    );
    CREATE TABLE IF NOT EXISTS turn_request_restarts (
      refusedWorkId TEXT PRIMARY KEY REFERENCES execution_intents(workId),
      workId TEXT NOT NULL UNIQUE,
      taskId TEXT NOT NULL,
      key TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS execution_capacity_reservations (
      workId TEXT PRIMARY KEY REFERENCES execution_intents(workId),
      projectId TEXT,
      admittedAt INTEGER NOT NULL DEFAULT (unixepoch()),
      lead INTEGER NOT NULL DEFAULT 0 CHECK(lead IN (0,1)),
      agentId TEXT
    );
    CREATE TABLE IF NOT EXISTS scheduler_capacity_limits (
      singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
      globalLimit INTEGER NOT NULL CHECK(globalLimit > 0),
      minimumLeadSlots INTEGER NOT NULL DEFAULT 1 CHECK(minimumLeadSlots >= 0)
    );
    CREATE TABLE IF NOT EXISTS scheduler_project_capacity_limits (
      projectId TEXT PRIMARY KEY, projectLimit INTEGER NOT NULL CHECK(projectLimit > 0)
    );
    CREATE TABLE IF NOT EXISTS scheduler_agent_capacity_limits (
      profileId TEXT PRIMARY KEY, agentLimit INTEGER NOT NULL CHECK(agentLimit > 0)
    );
    CREATE TABLE IF NOT EXISTS project_command_network_access (
      projectId TEXT PRIMARY KEY, enabled INTEGER NOT NULL CHECK(enabled IN (0, 1))
    );
    CREATE TABLE IF NOT EXISTS execution_intent_network_access (
      intentId TEXT PRIMARY KEY REFERENCES execution_intents(id),
      enabled INTEGER NOT NULL CHECK(enabled IN (0, 1))
    );
    CREATE TABLE IF NOT EXISTS project_local_listening (
      projectId TEXT PRIMARY KEY, enabled INTEGER NOT NULL CHECK(enabled IN (0, 1))
    );
    CREATE TABLE IF NOT EXISTS execution_intent_local_listening (
      intentId TEXT PRIMARY KEY REFERENCES execution_intents(id),
      enabled INTEGER NOT NULL CHECK(enabled IN (0, 1))
    );
    CREATE TABLE IF NOT EXISTS project_diagnostic_capture (
      projectId TEXT PRIMARY KEY, mode TEXT NOT NULL CHECK(mode IN ('enhanced', 'baseline'))
    );
    CREATE TABLE IF NOT EXISTS project_reasoning_summaries (
      projectId TEXT PRIMARY KEY, enabled INTEGER NOT NULL CHECK(enabled IN (0, 1))
    );
    CREATE TABLE IF NOT EXISTS execution_intent_reasoning_summaries (
      intentId TEXT PRIMARY KEY REFERENCES execution_intents(id),
      enabled INTEGER NOT NULL CHECK(enabled IN (0, 1))
    );
    CREATE TABLE IF NOT EXISTS project_sandbox_level (
      projectId TEXT PRIMARY KEY,
      level TEXT NOT NULL CHECK(level IN ('strict', 'escalate-approval', 'escalate-auto-review', 'unsandboxed'))
    );
    CREATE TABLE IF NOT EXISTS execution_intent_sandbox_level (
      intentId TEXT PRIMARY KEY REFERENCES execution_intents(id),
      level TEXT NOT NULL CHECK(level IN ('strict', 'escalate-approval', 'escalate-auto-review', 'unsandboxed'))
    );
    CREATE TABLE IF NOT EXISTS execution_retry_chains (
      chainId TEXT PRIMARY KEY REFERENCES execution_intents(workId),
      cabRetriesUsed INTEGER NOT NULL CHECK(cabRetriesUsed >= 0),
      codexRetriesUsed INTEGER NOT NULL CHECK(codexRetriesUsed >= 0),
      nextEligibleAt INTEGER
    );
    CREATE TABLE IF NOT EXISTS execution_retry_attempts (
      workId TEXT PRIMARY KEY REFERENCES execution_intents(workId),
      chainId TEXT NOT NULL REFERENCES execution_retry_chains(chainId),
      workRevision INTEGER,
      requestSequence INTEGER NOT NULL,
      threadId TEXT NOT NULL,
      turnId TEXT NOT NULL,
      reasonCode TEXT NOT NULL CHECK(reasonCode IN ('serverOverloaded','rateLimitExceeded')),
      failureSource TEXT NOT NULL CHECK(failureSource = 'codexErrorInfo'),
      codexRetries INTEGER NOT NULL CHECK(codexRetries >= 0),
      disposition TEXT NOT NULL CHECK(disposition IN ('retry-queued','budget-exhausted')),
      createdAt INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS execution_retry_generations (
      workId TEXT PRIMARY KEY REFERENCES execution_intents(workId),
      chainId TEXT NOT NULL REFERENCES execution_retry_chains(chainId),
      retryIndex INTEGER NOT NULL CHECK(retryIndex >= 0)
    );
    CREATE TABLE IF NOT EXISTS execution_retry_resolutions (
      failedWorkId TEXT PRIMARY KEY REFERENCES execution_intents(workId),
      retryWorkId TEXT NOT NULL UNIQUE REFERENCES execution_intents(workId),
      chainId TEXT NOT NULL REFERENCES execution_retry_chains(chainId),
      retryIndex INTEGER NOT NULL CHECK(retryIndex > 0),
      workRevision INTEGER,
      requestSequence INTEGER NOT NULL,
      threadId TEXT NOT NULL,
      turnId TEXT NOT NULL,
      reasonCode TEXT NOT NULL CHECK(reasonCode IN ('serverOverloaded','rateLimitExceeded')),
      failureSource TEXT NOT NULL CHECK(failureSource = 'codexErrorInfo'),
      codexRetries INTEGER NOT NULL CHECK(codexRetries >= 0),
      cabRetriesUsed INTEGER NOT NULL CHECK(cabRetriesUsed >= 0),
      codexRetriesUsed INTEGER NOT NULL CHECK(codexRetriesUsed >= 0),
      nextEligibleAt INTEGER NOT NULL,
      createdAt INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS execution_shutdown_resolutions (
      interruptedWorkId TEXT PRIMARY KEY REFERENCES execution_intents(workId),
      requeueWorkId TEXT NOT NULL UNIQUE REFERENCES execution_intents(workId),
      workRevision INTEGER,
      requestSequence INTEGER NOT NULL,
      threadId TEXT NOT NULL,
      turnId TEXT NOT NULL,
      harness TEXT NOT NULL,
      createdAt INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS execution_held_turn_releases (
      workId TEXT PRIMARY KEY REFERENCES execution_intents(workId),
      taskId TEXT NOT NULL,
      threadId TEXT NOT NULL,
      turnId TEXT,
      harness TEXT NOT NULL,
      interruptState TEXT NOT NULL
        CHECK(interruptState IN ('pending','acknowledged','failed','unbound')),
      interruptRequestedAt INTEGER NOT NULL,
      basis TEXT CHECK(basis IN ('turn-ended','process-exited','quiet-period')),
      releasedAt INTEGER,
      CHECK((basis IS NULL) = (releasedAt IS NULL))
    );
    -- Level 39: what settled a closed task's leftover execution. process-gone and retired are
    -- final and freed its writer and capacity; process-present and unknown are rechecked.
    CREATE TABLE IF NOT EXISTS closed_task_leftover_settlements (
      workId TEXT PRIMARY KEY,
      taskId TEXT NOT NULL,
      outcome TEXT NOT NULL
        CHECK(outcome IN ('process-gone','process-present','unknown','retired')),
      detail TEXT NOT NULL CHECK(length(detail) <= 4096),
      recordedAt INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS execution_recovery_identities (
      workId TEXT PRIMARY KEY REFERENCES execution_intents(workId),
      workRevision INTEGER,
      requestSequence INTEGER NOT NULL CHECK(requestSequence > 0),
      processId TEXT,
      processStartedAt TEXT,
      bootId TEXT,
      threadId TEXT,
      turnId TEXT,
      runtimeGeneration TEXT,
      terminalEvidenceObserved INTEGER NOT NULL DEFAULT 0
        CHECK(terminalEvidenceObserved IN (0,1)),
      inspectionKind TEXT,
      terminalStatus TEXT CHECK(terminalStatus IS NULL OR terminalStatus IN ('completed','failed')),
      CHECK((processId IS NULL AND processStartedAt IS NULL AND bootId IS NULL)
        OR (processId IS NOT NULL AND processStartedAt IS NOT NULL AND bootId IS NOT NULL))
    );
    CREATE TABLE IF NOT EXISTS runtime_terminal_evidence (
      threadId TEXT NOT NULL CHECK(length(threadId) BETWEEN 1 AND 512),
      turnId TEXT NOT NULL CHECK(length(turnId) BETWEEN 1 AND 512),
      firstStatus TEXT CHECK(firstStatus IS NULL OR firstStatus IN ('completed','failed')),
      conflicted INTEGER NOT NULL DEFAULT 0 CHECK(conflicted IN (0,1)),
      workId TEXT REFERENCES execution_intents(workId),
      firstRuntimeGeneration TEXT,
      lastRuntimeGeneration TEXT,
      firstObservedAt INTEGER,
      lastObservedAt INTEGER,
      failureEvidence TEXT CHECK(failureEvidence IS NULL OR length(failureEvidence) <= 256),
      harness TEXT NOT NULL DEFAULT 'codex' CHECK(length(harness) BETWEEN 1 AND 64),
      PRIMARY KEY(threadId, turnId),
      CHECK((firstStatus IS NULL AND firstRuntimeGeneration IS NULL AND
        firstObservedAt IS NULL) OR (firstStatus IS NOT NULL AND
        firstRuntimeGeneration IS NOT NULL AND lastRuntimeGeneration IS NOT NULL AND
        firstObservedAt IS NOT NULL AND lastObservedAt IS NOT NULL)),
      CHECK((lastRuntimeGeneration IS NULL AND lastObservedAt IS NULL) OR
        (lastRuntimeGeneration IS NOT NULL AND lastObservedAt IS NOT NULL))
    );
    CREATE TABLE IF NOT EXISTS runtime_thread_qualification (
      threadId TEXT PRIMARY KEY CHECK(length(threadId) BETWEEN 1 AND 512),
      toolDigest TEXT,
      codexVersion TEXT,
      executableHash TEXT,
      model TEXT,
      modelProvider TEXT,
      reasoningEffort TEXT,
      serviceTier TEXT,
      developerInstructionsDigest TEXT,
      harness TEXT NOT NULL DEFAULT 'codex' CHECK(length(harness) BETWEEN 1 AND 64),
      codexHome TEXT
    );
    CREATE TABLE IF NOT EXISTS execution_turn_skill_plugins (
      workId TEXT NOT NULL REFERENCES execution_intents(workId),
      turnId TEXT NOT NULL CHECK(length(turnId) BETWEEN 1 AND 512),
      plugins TEXT NOT NULL CHECK(length(plugins) <= 65536),
      PRIMARY KEY(workId, turnId)
    );
    CREATE TABLE IF NOT EXISTS runtime_retention_migrations (
      migrationId TEXT PRIMARY KEY
    );
    CREATE INDEX IF NOT EXISTS execution_intents_thread_turn_idx
      ON execution_intents(threadId, turnId);
    CREATE INDEX IF NOT EXISTS execution_intents_thread_state_idx
      ON execution_intents(threadId, state, turnId);
    CREATE TABLE IF NOT EXISTS execution_recovery_observations (
      id TEXT PRIMARY KEY,
      workId TEXT NOT NULL REFERENCES execution_intents(workId),
      kind TEXT NOT NULL,
      reason TEXT NOT NULL,
      recordedAt INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS execution_pending_effects (
      workId TEXT NOT NULL REFERENCES execution_intents(workId),
      effectKey TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','settled')),
      reason TEXT,
      PRIMARY KEY(workId, effectKey)
    );
    CREATE TABLE IF NOT EXISTS execution_recovery_receipts ${recoveryReceiptColumns};
    CREATE TABLE IF NOT EXISTS execution_power_supervision (
      singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
      cursor TEXT,
      wakeHeld INTEGER NOT NULL DEFAULT 0 CHECK(wakeHeld IN (0,1)),
      reason TEXT,
      revision INTEGER NOT NULL DEFAULT 0 CHECK(revision >= 0)
    );
    CREATE TABLE IF NOT EXISTS execution_power_reconciliation_pending (
      workId TEXT PRIMARY KEY REFERENCES execution_intents(workId),
      revision INTEGER NOT NULL CHECK(revision > 0)
    );
    INSERT OR IGNORE INTO execution_power_supervision (singleton) VALUES (1);
    INSERT OR IGNORE INTO scheduler_capacity_limits (singleton, globalLimit)
      VALUES (1, 6)`);
    // Level 32: an admitted skip-sandbox boolean becomes the admitted level, then its table goes.
    if (this.hasTable("execution_intent_dangerously_skip_sandbox"))
      transaction(this.db, () =>
        this.db.exec(`INSERT OR IGNORE INTO execution_intent_sandbox_level (intentId, level)
          SELECT intentId, CASE enabled WHEN 1 THEN 'unsandboxed' ELSE 'strict' END
          FROM execution_intent_dangerously_skip_sandbox;
          DROP TABLE execution_intent_dangerously_skip_sandbox;`),
      );
    // Level 33: the level gains escalate-approval; level 34: escalate-auto-review.
    transaction(this.db, () => {
      for (const table of [
        "project_sandbox_level",
        "execution_intent_sandbox_level",
      ]) {
        widenCheck(
          this.db,
          table,
          earlierSandboxLevelChecks,
          sandboxLevelCheck,
        );
      }
    });
    const recoveryIdentityColumns = this.db
      .prepare("PRAGMA table_info(execution_recovery_identities)")
      .all() as Array<{ name: string }>;
    if (
      !recoveryIdentityColumns.some(({ name }) => name === "runtimeGeneration")
    )
      this.db.exec(
        "ALTER TABLE execution_recovery_identities ADD COLUMN runtimeGeneration TEXT",
      );
    if (
      !recoveryIdentityColumns.some(
        ({ name }) => name === "terminalEvidenceObserved",
      )
    )
      this.db.exec(`ALTER TABLE execution_recovery_identities
        ADD COLUMN terminalEvidenceObserved INTEGER NOT NULL DEFAULT 0
        CHECK(terminalEvidenceObserved IN (0,1))`);
    for (const table of [
      "task_execution_bindings",
      "runtime_terminal_evidence",
      "runtime_thread_qualification",
    ]) {
      const columns = this.db
        .prepare(`PRAGMA table_info(${table})`)
        .all() as Array<{ name: string }>;
      // Rows written before harness selection existed were all Codex executions.
      if (!columns.some(({ name }) => name === "harness"))
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN harness TEXT NOT NULL
          DEFAULT 'codex' CHECK(length(harness) BETWEEN 1 AND 64)`);
    }
    // Rows that exist now were started under the previous Codex home and stay null.
    if (
      !(
        this.db
          .prepare("PRAGMA table_info(runtime_thread_qualification)")
          .all() as Array<{ name: string }>
      ).some(({ name }) => name === "codexHome")
    )
      this.db.exec(
        "ALTER TABLE runtime_thread_qualification ADD COLUMN codexHome TEXT",
      );
    this.migrateCapacityClassification();
    this.migrateRuntimeRetention();
    this.migratePreTurnReceipts();
    this.migrateStopInterruptState();
    // Targets written before shutdown targets existed were all operator Stops.
    if (
      !(
        this.db.prepare("PRAGMA table_info(execution_stop_targets)").all() as {
          name: string;
        }[]
      ).some(({ name }) => name === "origin")
    )
      this.db.exec(`ALTER TABLE execution_stop_targets ADD COLUMN origin TEXT
        NOT NULL DEFAULT 'operator' CHECK(origin IN ('operator','shutdown'))`);
    this.migrateTaskStopHoldKind();
    // Earlier builds kept Stop targets after a receipt reconciled their work.
    this.db.exec(`DELETE FROM execution_stop_targets
      WHERE workId IN (SELECT workId FROM execution_intents WHERE state = 'reconciled')`);
    // A hold written before holds carried an owner stays tokenless: no operation can release it.
    if (
      !(
        this.db.prepare("PRAGMA table_info(task_archival_holds)").all() as {
          name: string;
        }[]
      ).some(({ name }) => name === "ownerToken")
    )
      transaction(this.db, () =>
        this.db.exec(`ALTER TABLE task_archival_holds RENAME TO task_archival_holds_untokened;
          ${archivalHoldsTable};
          INSERT INTO task_archival_holds (taskId, reason)
            SELECT taskId, reason FROM task_archival_holds_untokened;
          DROP TABLE task_archival_holds_untokened;`),
      );
    // Workspace recovery runs before this state is opened. Keep an archival hold when bounded Git
    // work recorded unresolved filesystem effects, when its removal is unfinished, or when it
    // has no owner (written by an earlier build) and so nothing can prove it may be released.
    const workspaceColumns = this.db
      .prepare("PRAGMA table_info(task_workspace_bindings)")
      .all() as Array<{ name: string }>;
    const kept = ["task_archival_holds.ownerToken IS NULL"];
    if (workspaceColumns.some(({ name }) => name === "gitUncertain"))
      kept.push(`EXISTS (SELECT 1 FROM task_workspace_bindings binding
        WHERE binding.taskId = task_archival_holds.taskId AND binding.gitUncertain = 1)`);
    if (
      this.db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_maintenance_operations'",
        )
        .get()
    )
      // Only a removal's: a held trim releases its hold, as running trim again is idempotent.
      kept.push(`task_archival_holds.ownerToken IN (
        SELECT operationId FROM workspace_maintenance_operations
        WHERE json_extract(data, '$.kind') = 'remove'
          AND json_extract(data, '$.state') IN ('active', 'held'))`);
    this.db.exec(
      `DELETE FROM task_archival_holds WHERE NOT (${kept.join(" OR ")})`,
    );
    this.db.exec(`INSERT OR IGNORE INTO task_writer_ambiguity_holds (taskId, reason)
      SELECT taskId, reason FROM task_writer_holds
      WHERE reason = 'Legacy work revision order is ambiguous'
        AND holdKind IS NULL;
    DELETE FROM task_writer_holds
      WHERE reason = 'Legacy work revision order is ambiguous'
        AND holdKind IS NULL`);
    this.db.exec(`INSERT OR IGNORE INTO execution_request_predecessors
      (workId, previousWorkId, predecessorKnown)
      SELECT workId, NULL, 0 FROM execution_intents`);
    this.db.exec(`INSERT OR IGNORE INTO task_work_revisions
      (workId, assignmentId, conversationRevision, workRevision)
      SELECT b.workId, b.assignmentId, b.conversationRevision,
        ROW_NUMBER() OVER (
          PARTITION BY b.assignmentId, b.conversationRevision
          ORDER BY a.sequence
        )
      FROM task_writer_admissions a
      JOIN task_execution_bindings b ON b.workId = a.workId;
    INSERT OR IGNORE INTO task_work_revision_pending (workId)
      SELECT b.workId FROM task_execution_bindings b
      JOIN execution_intents e ON e.workId = b.workId
      WHERE e.state = 'ready' AND NOT EXISTS (
        SELECT 1 FROM task_work_revisions disposition
        WHERE disposition.workId = b.workId
      )`);
    this.db.exec(`INSERT OR IGNORE INTO task_work_revisions
      (workId, assignmentId, conversationRevision, workRevision)
      SELECT b.workId, b.assignmentId, b.conversationRevision, 1
      FROM task_execution_bindings b
      JOIN execution_intents e ON e.workId = b.workId
      WHERE NOT EXISTS (
        SELECT 1 FROM task_work_revisions existing
        WHERE existing.workId = b.workId
      ) AND NOT EXISTS (
        SELECT 1 FROM task_work_revision_pending pending
        WHERE pending.workId = b.workId
      ) AND e.state IN ('submitting', 'running', 'completed') AND (
        SELECT COUNT(*) FROM task_execution_bindings onlyBinding
        WHERE onlyBinding.assignmentId = b.assignmentId
        AND onlyBinding.conversationRevision = b.conversationRevision
      ) = 1;
    INSERT OR IGNORE INTO task_work_revision_ambiguities
      (workId, assignmentId, conversationRevision, reason)
      SELECT b.workId, b.assignmentId, b.conversationRevision,
        'Legacy work revision order is ambiguous'
      FROM task_execution_bindings b
      WHERE EXISTS (
        SELECT 1 FROM task_execution_bindings missing
        WHERE missing.assignmentId = b.assignmentId
        AND missing.conversationRevision = b.conversationRevision
        AND NOT EXISTS (
          SELECT 1 FROM task_work_revisions disposition
          WHERE disposition.workId = missing.workId
        ) AND NOT EXISTS (
          SELECT 1 FROM task_work_revision_pending pending
          WHERE pending.workId = missing.workId
        )
      );
    UPDATE execution_intents SET state = 'held',
      reason = 'Legacy work revision order is ambiguous'
      WHERE workId IN (SELECT workId FROM task_work_revision_ambiguities);
    INSERT OR IGNORE INTO task_writer_ambiguity_holds (taskId, reason)
      SELECT DISTINCT b.taskId, 'Legacy work revision order is ambiguous'
      FROM task_execution_bindings b
      JOIN task_work_revision_ambiguities a ON a.workId = b.workId;
    UPDATE execution_intents SET state = 'held',
      reason = 'Legacy predecessor identity is unknown'
      WHERE state = 'ready' AND workId IN (
        SELECT b.workId FROM task_execution_bindings b
        JOIN execution_request_predecessors p ON p.workId = b.workId
        WHERE p.predecessorKnown = 0
      )`);
    this.db.exec(`INSERT OR IGNORE INTO execution_capacity_reservations
        (workId, projectId, lead, agentId)
      SELECT e.workId, (
        SELECT a.projectId FROM task_execution_bindings b
        JOIN domain_assignments a ON a.id = b.assignmentId
        WHERE b.workId = e.workId
      ), ${this.capacityLeadSql("e.workId")}, ${this.capacityAgentSql("e.workId")}
      FROM execution_intents e
      JOIN task_writer_admissions admitted ON admitted.workId = e.workId
      WHERE e.state IN ('held','submitting','running')`);
    // Level 37: the charge ledger starts empty, so a task admitted before it cannot prove
    // its history; the same transaction records those tasks.
    if (allowanceLedgerNew)
      transaction(this.db, () =>
        this.db.exec(`CREATE TABLE task_execution_charges (
          workId TEXT PRIMARY KEY REFERENCES execution_intents(workId),
          taskId TEXT NOT NULL, chargedAt INTEGER NOT NULL, correctedAt INTEGER
        );
        CREATE INDEX task_execution_charges_task ON task_execution_charges(taskId);
        CREATE TABLE task_execution_allowances (
          taskId TEXT PRIMARY KEY,
          total INTEGER CHECK(total IS NULL OR total >= 0),
          version INTEGER NOT NULL CHECK(version > 0)
        );
        CREATE TABLE task_execution_allowance_unprovable (taskId TEXT PRIMARY KEY);
        INSERT OR IGNORE INTO task_execution_allowance_unprovable (taskId)
          SELECT DISTINCT b.taskId FROM task_execution_bindings b
          LEFT JOIN execution_intents e ON e.workId = b.workId
          WHERE e.workId IS NULL
            OR e.state NOT IN ('ready', 'capacity-waiting')
            OR EXISTS (SELECT 1 FROM task_work_revisions r WHERE r.workId = b.workId)
            OR EXISTS (
              SELECT 1 FROM task_work_revision_ambiguities a WHERE a.workId = b.workId
            );`),
      );
    initializeReasoningSummaryStorage(this.db);
    this.hasTurnRequests =
      this.db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'turn_requests'",
        )
        .get() !== undefined;
    if (this.hasTurnRequests) {
      // Restart lineage belongs to requests, including ones that never acquired an intent.
      const restartForeignKey = this.db
        .prepare("PRAGMA foreign_key_list(turn_request_restarts)")
        .get() as { table: string };
      if (restartForeignKey.table === "execution_intents")
        transaction(this.db, () => {
          this.db.exec(`CREATE TABLE turn_request_restarts_next (
          refusedWorkId TEXT PRIMARY KEY REFERENCES turn_requests(workId),
          workId TEXT NOT NULL UNIQUE, taskId TEXT NOT NULL, key TEXT NOT NULL
        );
        INSERT INTO turn_request_restarts_next SELECT * FROM turn_request_restarts;
        DROP TABLE turn_request_restarts;
        ALTER TABLE turn_request_restarts_next RENAME TO turn_request_restarts;`);
        });
      this.db.exec(`CREATE TABLE IF NOT EXISTS assignment_request_refusals (
        workId TEXT PRIMARY KEY REFERENCES turn_requests(workId),
        reason TEXT NOT NULL
      )`);
      this.db.exec(`INSERT OR IGNORE INTO execution_recovery_identities
        (workId, workRevision, requestSequence, processId, processStartedAt,
          bootId, threadId, turnId)
        SELECT e.workId, revision.workRevision, request.sequence, NULL, NULL, NULL,
          e.threadId, e.turnId
        FROM execution_intents e
        JOIN turn_requests request ON request.workId = e.workId
        LEFT JOIN task_work_revisions revision ON revision.workId = e.workId
        WHERE e.state IN ('held','submitting','running')
        AND EXISTS (SELECT 1 FROM task_writer_admissions admission WHERE admission.workId = e.workId);
      `);
      const unresolvedAssignments = this.db
        .prepare(`SELECT binding.workId
          FROM task_execution_bindings binding
          JOIN execution_intents intent ON intent.workId = binding.workId
          WHERE intent.state IN ('held','submitting','running')`)
        .all() as { workId: string }[];
      const recordPendingAssignmentResult = this.db.prepare(
        `INSERT OR IGNORE INTO execution_pending_effects
          (workId, effectKey, state, reason)
        VALUES (?, 'assignment-result', 'pending',
          'Assignment result has not been committed')`,
      );
      for (const { workId } of unresolvedAssignments)
        if (!this.refusedBeforeStart(workId))
          recordPendingAssignmentResult.run(workId);
    }
  }

  stopTask(taskId: string): StopTarget[] {
    assertOwnedTaskWritable(this.db, taskId);
    const id = z.string().uuid().parse(taskId);
    transaction(this.db, () => this.holdTask(id));
    return this.stopTargets(id);
  }

  /**
   * Records a receipted Stop or Resume atomically with its hold change. The receipt is
   * scoped to the task: a same-content retry replays it with no effect, other content
   * under the same key conflicts, and a supplied version must match the task's.
   */
  controlTask(command: {
    type: "task.stop" | "task.resume";
    key: string;
    taskId: string;
    expectedVersion?: number | undefined;
  }): { receipt: TaskControlReceipt; replayed: boolean } {
    const id = z.string().uuid().parse(command.taskId);
    const key = z.string().uuid().parse(command.key);
    const payloadHash = materialDigest({
      type: command.type,
      taskId: id,
      expectedVersion: command.expectedVersion ?? null,
    });
    return transaction(this.db, () => {
      const stored = this.db
        .prepare(
          "SELECT payloadHash, receiptJson FROM task_control_receipts WHERE taskId = ? AND key = ?",
        )
        .get(id, key) as
        | { payloadHash: string; receiptJson: string }
        | undefined;
      if (stored) {
        if (stored.payloadHash !== payloadHash)
          throw new DomainConflictError("Request key reused for other content");
        return {
          receipt: JSON.parse(stored.receiptJson) as TaskControlReceipt,
          replayed: true,
        };
      }
      if (command.expectedVersion !== undefined) {
        const row = this.db
          .prepare("SELECT version FROM domain_tasks WHERE id = ?")
          .get(id) as { version: number } | undefined;
        if (row?.version !== command.expectedVersion)
          throw new DomainConflictError("Task version conflict");
      }
      const base = { key, recorded: true as const, taskId: id };
      let receipt: TaskControlReceipt;
      if (command.type === "task.stop") {
        receipt = {
          ...base,
          kind: "task-stop",
          cancellationRequested: this.holdTask(id).active,
        };
      } else {
        const { cleared, requeued } = this.releaseStop(id);
        receipt = {
          ...base,
          kind: "task-resume",
          stopCleared: cleared,
          requeued,
        };
      }
      this.db
        .prepare(
          "INSERT INTO task_control_receipts (taskId, key, payloadHash, receiptJson, createdAt) VALUES (?, ?, ?, ?, ?)",
        )
        .run(id, key, payloadHash, JSON.stringify(receipt), Date.now());
      return { receipt, replayed: false };
    });
  }

  /**
   * The stored receipt of a workspace recheck under this key, read before any Git runs;
   * other content under the same key conflicts.
   */
  workspaceRecheckReplay(command: {
    key: string;
    taskId: string;
  }): WorkspaceRecheckReceipt | undefined {
    const id = z.string().uuid().parse(command.taskId);
    const key = z.string().uuid().parse(command.key);
    const stored = this.db
      .prepare(
        "SELECT payloadHash, receiptJson FROM task_control_receipts WHERE taskId = ? AND key = ?",
      )
      .get(id, key) as { payloadHash: string; receiptJson: string } | undefined;
    if (!stored) return undefined;
    if (
      stored.payloadHash !==
      materialDigest({ type: "task.workspace.recheck", taskId: id })
    )
      throw new DomainConflictError("Request key reused for other content");
    return JSON.parse(stored.receiptJson) as WorkspaceRecheckReceipt;
  }

  /** Records a recheck that left the workspace ready; a concurrent same-key record wins. */
  recordWorkspaceRecheck(
    command: { key: string; taskId: string },
    released: boolean,
  ): { receipt: WorkspaceRecheckReceipt; replayed: boolean } {
    return transaction(this.db, () => {
      const stored = this.workspaceRecheckReplay(command);
      if (stored) return { receipt: stored, replayed: true };
      const receipt: WorkspaceRecheckReceipt = {
        kind: "workspace-recheck",
        key: command.key,
        recorded: true,
        taskId: command.taskId,
        released,
      };
      this.db
        .prepare(
          "INSERT INTO task_control_receipts (taskId, key, payloadHash, receiptJson, createdAt) VALUES (?, ?, ?, ?, ?)",
        )
        .run(
          receipt.taskId,
          receipt.key,
          materialDigest({
            type: "task.workspace.recheck",
            taskId: receipt.taskId,
          }),
          JSON.stringify(receipt),
          Date.now(),
        );
      return { receipt, replayed: false };
    });
  }

  /** The stored receipt of a maintenance retry under this key; other content conflicts. */
  workspaceMaintenanceRetryReplay(command: {
    key: string;
    taskId: string;
    workspaceId: string;
  }): WorkspaceMaintenanceRetryReceipt | undefined {
    const id = z.string().uuid().parse(command.taskId);
    const key = z.string().uuid().parse(command.key);
    const stored = this.db
      .prepare(
        "SELECT payloadHash, receiptJson FROM task_control_receipts WHERE taskId = ? AND key = ?",
      )
      .get(id, key) as { payloadHash: string; receiptJson: string } | undefined;
    if (!stored) return undefined;
    if (stored.payloadHash !== maintenanceRetryDigest(command))
      throw new DomainConflictError("Request key reused for other content");
    return JSON.parse(stored.receiptJson) as WorkspaceMaintenanceRetryReceipt;
  }

  /** Records a maintenance retry request; a concurrent same-key record wins. */
  recordWorkspaceMaintenanceRetry(command: {
    key: string;
    taskId: string;
    workspaceId: string;
  }): { receipt: WorkspaceMaintenanceRetryReceipt; replayed: boolean } {
    return transaction(this.db, () => {
      const stored = this.workspaceMaintenanceRetryReplay(command);
      if (stored) return { receipt: stored, replayed: true };
      const receipt: WorkspaceMaintenanceRetryReceipt = {
        kind: "workspace-maintenance-retry",
        key: command.key,
        recorded: true,
        taskId: command.taskId,
        workspaceId: command.workspaceId,
      };
      this.db
        .prepare(
          "INSERT INTO task_control_receipts (taskId, key, payloadHash, receiptJson, createdAt) VALUES (?, ?, ?, ?, ?)",
        )
        .run(
          receipt.taskId,
          receipt.key,
          maintenanceRetryDigest(command),
          JSON.stringify(receipt),
          Date.now(),
        );
      return { receipt, replayed: false };
    });
  }

  /**
   * The removal request stored under this key: its receipt, or the operation it reserved before
   * any effect. Other content under the same key conflicts.
   */
  workspaceRemovalRequest(
    command: WorkspaceRemoveCommand,
  ):
    | { receipt: WorkspaceRemoveReceipt }
    | { pending: { operationId: string } }
    | undefined {
    const id = z.string().uuid().parse(command.taskId);
    const key = z.string().uuid().parse(command.key);
    const stored = this.db
      .prepare(
        "SELECT payloadHash, receiptJson FROM task_control_receipts WHERE taskId = ? AND key = ?",
      )
      .get(id, key) as { payloadHash: string; receiptJson: string } | undefined;
    if (!stored) return undefined;
    if (stored.payloadHash !== workspaceRemoveDigest(command))
      throw new DomainConflictError("Request key reused for other content");
    const value = JSON.parse(stored.receiptJson) as unknown;
    const pending = workspaceRemovePending.safeParse(value);
    if (pending.success)
      return { pending: { operationId: pending.data.operationId } };
    const receipt = commandReceiptSchema.parse(value);
    if (receipt.kind !== "workspace-remove")
      throw new DomainConflictError("Request key reused for other content");
    return { receipt };
  }

  /** Persists the request and its operation before removal runs, replacing only a pending one. */
  reserveWorkspaceRemoval(
    command: WorkspaceRemoveCommand,
    operationId: string,
  ): void {
    transaction(this.db, () => {
      const stored = this.workspaceRemovalRequest(command);
      if (stored && "receipt" in stored)
        throw new DomainConflictError("Removal request already recorded");
      this.db
        .prepare(
          "INSERT OR REPLACE INTO task_control_receipts (taskId, key, payloadHash, receiptJson, createdAt) VALUES (?, ?, ?, ?, ?)",
        )
        .run(
          command.taskId,
          command.key,
          workspaceRemoveDigest(command),
          JSON.stringify({ kind: "workspace-remove-pending", operationId }),
          Date.now(),
        );
    });
  }

  /** Frees a reserved request whose removal stopped before deleting anything. */
  releaseWorkspaceRemoval(command: WorkspaceRemoveCommand): void {
    this.db
      .prepare(
        "DELETE FROM task_control_receipts WHERE taskId = ? AND key = ? AND payloadHash = ? AND json_extract(receiptJson, '$.kind') = 'workspace-remove-pending'",
      )
      .run(command.taskId, command.key, workspaceRemoveDigest(command));
  }

  /** Records the receipt of the reserved removal once its operation completed. */
  completeWorkspaceRemoval(
    command: WorkspaceRemoveCommand,
    operation: {
      operationId: string;
      completedAt: number | null;
      repositories:
        | {
            repositoryId: string;
            kind: "pushed" | "base" | "discarded";
            commit: string;
          }[]
        | null;
    },
  ): WorkspaceRemoveReceipt {
    return transaction(this.db, () => {
      const stored = this.workspaceRemovalRequest(command);
      if (stored && "receipt" in stored) return stored.receipt;
      if (stored?.pending.operationId !== operation.operationId)
        throw new DomainConflictError("Removal request identity changed");
      const receipt: WorkspaceRemoveReceipt = {
        kind: "workspace-remove",
        key: command.key,
        recorded: true,
        taskId: command.taskId,
        workspaceId: command.workspaceId,
        operationId: operation.operationId,
        removedAt: z.number().int().nonnegative().parse(operation.completedAt),
        repositories: (operation.repositories ?? []).map(
          ({ repositoryId, kind, commit }) => ({ repositoryId, kind, commit }),
        ),
      };
      this.db
        .prepare(
          "UPDATE task_control_receipts SET receiptJson = ? WHERE taskId = ? AND key = ?",
        )
        .run(JSON.stringify(receipt), command.taskId, command.key);
      return receipt;
    });
  }

  /**
   * The reconcile request stored under this key: its receipt, or the held removal it reserved
   * before running. Other content under the same key conflicts.
   */
  workspaceReconcileRequest(
    command: WorkspaceReconcileCommand,
  ):
    | { receipt: WorkspaceReconcileReceipt }
    | { pending: { operationId: string } }
    | undefined {
    const id = z.string().uuid().parse(command.taskId);
    const key = z.string().uuid().parse(command.key);
    const stored = this.db
      .prepare(
        "SELECT payloadHash, receiptJson FROM task_control_receipts WHERE taskId = ? AND key = ?",
      )
      .get(id, key) as { payloadHash: string; receiptJson: string } | undefined;
    if (!stored) return undefined;
    if (stored.payloadHash !== workspaceReconcileDigest(command))
      throw new DomainConflictError("Request key reused for other content");
    const value = JSON.parse(stored.receiptJson) as unknown;
    const pending = workspaceReconcilePending.safeParse(value);
    if (pending.success)
      return { pending: { operationId: pending.data.operationId } };
    const receipt = commandReceiptSchema.parse(value);
    if (receipt.kind !== "workspace-reconcile")
      throw new DomainConflictError("Request key reused for other content");
    return { receipt };
  }

  /** Persists the request and the held removal it continues before it runs. */
  reserveWorkspaceReconcile(
    command: WorkspaceReconcileCommand,
    operationId: string,
  ): void {
    transaction(this.db, () => {
      const stored = this.workspaceReconcileRequest(command);
      if (stored && "receipt" in stored)
        throw new DomainConflictError("Reconcile request already recorded");
      this.db
        .prepare(
          "INSERT OR REPLACE INTO task_control_receipts (taskId, key, payloadHash, receiptJson, createdAt) VALUES (?, ?, ?, ?, ?)",
        )
        .run(
          command.taskId,
          command.key,
          workspaceReconcileDigest(command),
          JSON.stringify({ kind: "workspace-reconcile-pending", operationId }),
          Date.now(),
        );
    });
  }

  /** Frees a reserved reconcile that refused or was held again, so its key may be resent. */
  releaseWorkspaceReconcile(command: WorkspaceReconcileCommand): void {
    this.db
      .prepare(
        "DELETE FROM task_control_receipts WHERE taskId = ? AND key = ? AND payloadHash = ? AND json_extract(receiptJson, '$.kind') = 'workspace-reconcile-pending'",
      )
      .run(command.taskId, command.key, workspaceReconcileDigest(command));
  }

  /** Records the receipt of the reserved reconcile once its operation completed or was released. */
  completeWorkspaceReconcile(
    command: WorkspaceReconcileCommand,
    operation: {
      operationId: string;
      state: string;
      completedAt: number | null;
      repositories:
        | {
            repositoryId: string;
            kind: "pushed" | "base" | "discarded";
            commit: string;
          }[]
        | null;
    },
    at: number,
  ): WorkspaceReconcileReceipt {
    return transaction(this.db, () => {
      const stored = this.workspaceReconcileRequest(command);
      if (stored && "receipt" in stored) return stored.receipt;
      if (stored?.pending.operationId !== operation.operationId)
        throw new DomainConflictError("Reconcile request identity changed");
      const completed = operation.state === "completed";
      const receipt: WorkspaceReconcileReceipt = {
        kind: "workspace-reconcile",
        key: command.key,
        recorded: true,
        taskId: command.taskId,
        workspaceId: command.workspaceId,
        operationId: operation.operationId,
        outcome: completed ? "completed" : "released",
        at: z
          .number()
          .int()
          .nonnegative()
          .parse(completed ? operation.completedAt : at),
        repositories: (operation.repositories ?? []).map(
          ({ repositoryId, kind, commit }) => ({ repositoryId, kind, commit }),
        ),
      };
      this.db
        .prepare(
          "UPDATE task_control_receipts SET receiptJson = ? WHERE taskId = ? AND key = ?",
        )
        .run(JSON.stringify(receipt), command.taskId, command.key);
      return receipt;
    });
  }

  /**
   * Runs `record` and stores its receipt in one transaction, so a refusal or failure leaves
   * nothing behind. Same key and content replays the receipt; other content under the key,
   * or a stale task version, conflicts.
   */
  private recordReceipted<R extends { kind: string }>(
    material: {
      type: string;
      taskId: string;
      /** The task version; required unless `fenceTaskVersion` is false. */
      expectedVersion?: number;
      [field: string]: unknown;
    },
    keyValue: string,
    receiptOf: (base: { key: string; recorded: true; taskId: string }) => R,
    /** False when `expectedVersion` fences another record, which `receiptOf` checks. */
    fenceTaskVersion = true,
  ): { receipt: R; replayed: boolean } {
    const id = z.string().uuid().parse(material.taskId);
    const key = z.string().uuid().parse(keyValue);
    const payloadHash = materialDigest({ ...material, taskId: id });
    return transaction(this.db, () => {
      const stored = this.db
        .prepare(
          "SELECT payloadHash, receiptJson FROM task_control_receipts WHERE taskId = ? AND key = ?",
        )
        .get(id, key) as
        | { payloadHash: string; receiptJson: string }
        | undefined;
      if (stored) {
        if (stored.payloadHash !== payloadHash)
          throw new DomainConflictError("Request key reused for other content");
        return { receipt: JSON.parse(stored.receiptJson) as R, replayed: true };
      }
      assertOwnedTaskWritable(this.db, id);
      const row = this.db
        .prepare("SELECT version FROM domain_tasks WHERE id = ?")
        .get(id) as { version: number } | undefined;
      if (
        !row ||
        (fenceTaskVersion && row.version !== material.expectedVersion)
      )
        throw new DomainConflictError("Task version conflict");
      const receipt = receiptOf({ key, recorded: true, taskId: id });
      this.db
        .prepare(
          "INSERT INTO task_control_receipts (taskId, key, payloadHash, receiptJson, createdAt) VALUES (?, ?, ?, ?, ?)",
        )
        .run(id, key, payloadHash, JSON.stringify(receipt), Date.now());
      return { receipt, replayed: false };
    });
  }

  recordDraftTurn(
    command: {
      key: string;
      taskId: string;
      expectedVersion: number;
      message: string;
    },
    record: () => { leadAssignmentId: string; workId: string },
  ): { receipt: DraftTurnReceipt; replayed: boolean } {
    return this.recordReceipted(
      {
        type: "task.draft-turn",
        taskId: command.taskId,
        expectedVersion: command.expectedVersion,
        message: command.message,
      },
      command.key,
      (base) => ({ kind: "draft-turn" as const, ...base, ...record() }),
    );
  }

  /** Queues a new request in place of the refused `command.workId`; the refusal stays in history. */
  recordStartAgain(
    command: {
      key: string;
      taskId: string;
      expectedVersion: number;
      workId: string;
    },
    record: () => { assignmentId: string; workId: string },
  ): { receipt: StartAgainReceipt; replayed: boolean } {
    return this.recordReceipted(
      {
        type: "task.start-again",
        taskId: command.taskId,
        expectedVersion: command.expectedVersion,
        workId: command.workId,
      },
      command.key,
      (base) => {
        const { assignmentId, workId } = record();
        return {
          kind: "start-again" as const,
          ...base,
          assignmentId,
          refusedWorkId: command.workId,
          workId,
        };
      },
    );
  }

  recordTaskReset(
    command: { key: string; taskId: string; expectedVersion: number },
    record: () => Omit<
      TaskResetReceipt,
      "kind" | "key" | "recorded" | "taskId"
    >,
  ): { receipt: TaskResetReceipt; replayed: boolean } {
    return this.recordReceipted(
      {
        type: "task.reset",
        taskId: command.taskId,
        expectedVersion: command.expectedVersion,
      },
      command.key,
      (base) => ({ kind: "task-reset" as const, ...base, ...record() }),
    );
  }

  /**
   * Sets or removes (`total: null`) the task's absolute execution allowance. It is fenced on
   * the allowance's own version, so unrelated task edits never conflict with it, and it
   * revokes nothing that is already admitted.
   */
  setTaskAllowance(command: {
    key: string;
    taskId: string;
    expectedAllowanceVersion: number;
    total: number | null;
  }): { receipt: TaskAllowanceReceipt; replayed: boolean } {
    const total =
      command.total === null
        ? null
        : z.number().int().nonnegative().safe().parse(command.total);
    const expected = z
      .number()
      .int()
      .nonnegative()
      .safe()
      .parse(command.expectedAllowanceVersion);
    return this.recordReceipted(
      {
        type: "task.allowance.set",
        taskId: command.taskId,
        expectedAllowanceVersion: expected,
        total,
      },
      command.key,
      (base) => {
        const before = this.allowanceFacts(command.taskId);
        if (before.version !== expected)
          throw new DomainConflictError("Allowance version conflict");
        if (total !== null && before.total === null && !before.provable)
          throw new AllowanceHistoryUnavailableError();
        const { version } = this.db
          .prepare(`INSERT INTO task_execution_allowances (taskId, total, version)
            VALUES (?, ?, 1) ON CONFLICT(taskId)
            DO UPDATE SET total = excluded.total, version = version + 1
            RETURNING version`)
          .get(command.taskId, total) as { version: number };
        return {
          kind: "task-allowance" as const,
          ...base,
          previousTotal: before.total,
          total,
          version,
          charged: before.charged,
          remaining:
            total === null ? null : Math.max(0, total - before.charged),
          overBy: total === null ? null : Math.max(0, before.charged - total),
        };
      },
      false,
    );
  }

  /** The task's allowance as the operator surfaces read it. */
  taskAllowance(taskId: string) {
    const facts = this.allowanceFacts(taskId);
    const on = facts.total !== null;
    const state = on
      ? facts.provable
        ? ("on" as const)
        : ("inconsistent" as const)
      : facts.provable
        ? ("off" as const)
        : ("history-unavailable" as const);
    const remaining =
      facts.total === null ? null : Math.max(0, facts.total - facts.charged);
    const gating = state === "inconsistent" || remaining === 0;
    return {
      state,
      total: facts.total,
      version: facts.version,
      charged: facts.charged,
      corrected: facts.corrected,
      remaining,
      provisional: (
        this.db
          .prepare(`SELECT COUNT(*) AS n FROM task_execution_charges c
            JOIN execution_intents e ON e.workId = c.workId
            WHERE c.taskId = ? AND c.correctedAt IS NULL
              AND e.state = 'submitting' AND e.turnId IS NULL`)
          .get(taskId) as { n: number }
      ).n,
      // Every queued bound generation waits on the gate while it applies, whatever reason
      // another check last recorded, so a capacity or preflight wait never hides it.
      heldWorkIds: gating
        ? (
            this.db
              .prepare(`SELECT e.workId FROM execution_intents e
                JOIN task_execution_bindings b ON b.workId = e.workId
                WHERE b.taskId = ? AND e.state IN ('ready','capacity-waiting')
                ORDER BY e.rowid`)
              .all(taskId) as { workId: string }[]
          ).map(({ workId }) => workId)
        : [],
      overBy:
        facts.total === null ? null : Math.max(0, facts.charged - facts.total),
    };
  }

  /** Why `begin` must not admit this bound generation, if the allowance holds it. */
  private allowanceWaitReason(workId: string): string | undefined {
    const binding = this.taskBinding(workId);
    if (
      !binding ||
      !this.db
        .prepare(
          "SELECT 1 FROM task_execution_allowances WHERE taskId = ? AND total IS NOT NULL",
        )
        .get(binding.taskId)
    )
      return undefined;
    const facts = this.allowanceFacts(binding.taskId);
    if (facts.total === null) return undefined;
    if (!facts.provable) return `${allowanceWaitPrefix} accounting unavailable`;
    return facts.charged >= facts.total
      ? `${allowanceWaitPrefix} the task's execution allowance is used`
      : undefined;
  }

  private allowanceFacts(taskId: string) {
    const row = this.db
      .prepare(
        "SELECT total, version FROM task_execution_allowances WHERE taskId = ?",
      )
      .get(taskId) as { total: number | null; version: number } | undefined;
    const counts = this.db
      .prepare(`SELECT COUNT(*) AS charges,
          COALESCE(SUM(correctedAt IS NOT NULL), 0) AS corrected
        FROM task_execution_charges WHERE taskId = ?`)
      .get(taskId) as { charges: number; corrected: number };
    // Every bound admission writes its work revision and charge together, so a revision
    // without a charge means the ledger cannot account for that admission.
    const unprovable =
      this.db
        .prepare(`SELECT 1 FROM task_execution_allowance_unprovable WHERE taskId = ?
          UNION ALL
          SELECT 1 FROM task_execution_bindings b
          JOIN task_work_revisions r ON r.workId = b.workId
          WHERE b.taskId = ? AND NOT EXISTS (
            SELECT 1 FROM task_execution_charges c WHERE c.workId = b.workId
          ) LIMIT 1`)
        .get(taskId, taskId) !== undefined;
    return {
      total: row?.total ?? null,
      version: row?.version ?? 0,
      charged: counts.charges - counts.corrected,
      corrected: counts.corrected,
      provable: !unprovable,
    };
  }

  /** Links a refused request to the request that replaced it; the refusal itself stays. */
  recordRestart(
    refusedWorkId: string,
    workId: string,
    taskId: string,
    key: string,
  ): void {
    this.db
      .prepare(
        "INSERT INTO turn_request_restarts (refusedWorkId, workId, taskId, key) VALUES (?, ?, ?, ?)",
      )
      .run(refusedWorkId, workId, taskId, key);
  }

  /** A completed draft turn expects no result, so its result effect is not left pending. */
  settleDraftTurnEffects(): void {
    if (!this.hasTurnRequests) return;
    this.db.exec(`UPDATE execution_pending_effects
      SET state = 'settled', reason = 'Draft turns record no result'
      WHERE effectKey = 'assignment-result' AND state = 'pending'
        AND workId IN (
          SELECT request.workId FROM turn_requests request
          JOIN execution_intents intent ON intent.workId = request.workId
          WHERE request.draftTurn = 1 AND intent.state = 'completed' AND ${this.liveWorkSql("request.workId")})`);
  }

  /** Must run inside a transaction. */
  private holdTask(id: string): { active: number } {
    const task = this.db
      .prepare("SELECT state FROM domain_tasks WHERE id = ?")
      .get(id) as { state: string } | undefined;
    if (task && task.state !== "open") throw new TaskNotOpenError(task.state);
    this.db
      .prepare(
        "INSERT OR IGNORE INTO task_writer_holds (taskId, reason, holdKind) VALUES (?, 'Task stopped', 'operator-stop')",
      )
      .run(id);
    const active = this.db
      .prepare(`SELECT e.workId, e.threadId, e.turnId FROM execution_intents e
          JOIN task_execution_bindings b ON b.workId = e.workId
          WHERE b.taskId = ? AND (
            e.state IN ('submitting','running') OR (
              e.state = 'held' AND EXISTS (
                SELECT 1 FROM execution_capacity_reservations r
                WHERE r.workId = e.workId
              )
            )
          )`)
      .all(id) as Array<{
      workId: string;
      threadId: string | null;
      turnId: string | null;
    }>;
    const insertTarget = this.db.prepare(`INSERT INTO execution_stop_targets
        (taskId, workId, threadId, turnId, interruptState, terminalState, reason, requestedAt, origin)
        VALUES (?, ?, ?, ?, ?, 'unknown', NULL, ?, 'operator')
        ON CONFLICT(taskId, workId) DO UPDATE SET origin = 'operator'`);
    for (const item of active)
      insertTarget.run(
        id,
        item.workId,
        item.threadId,
        item.turnId,
        item.threadId && item.turnId ? "pending" : "unbound",
        Date.now(),
      );
    this.db
      .prepare(`UPDATE execution_intents SET state = 'held', reason = 'Task stopped', holdKind = 'operator-stop'
          WHERE workId IN (SELECT workId FROM task_execution_bindings WHERE taskId = ?)
          AND state IN ('submitting','running')`)
      .run(id);
    this.db
      .prepare(`UPDATE execution_intents SET reason = 'Task stopped', holdKind = 'operator-stop'
          WHERE workId IN (SELECT workId FROM task_execution_bindings WHERE taskId = ?)
          AND state IN ('ready','capacity-waiting')`)
      .run(id);
    if (this.hasTurnRequests) {
      this.db
        .prepare(`UPDATE turn_requests SET state = 'held', reason = 'Task stopped', holdKind = 'operator-stop'
            WHERE workId IN (SELECT workId FROM execution_stop_targets WHERE taskId = ?)
            AND state = 'active'`)
        .run(id);
      this.db
        .prepare(`UPDATE turn_requests SET reason = 'Task stopped', holdKind = 'operator-stop'
            WHERE workId IN (SELECT workId FROM task_execution_bindings WHERE taskId = ?)
            AND state = 'queued'`)
        .run(id);
    }
    return { active: active.length };
  }

  stopTargets(taskId: string): StopTarget[] {
    return this.db
      .prepare(
        "SELECT * FROM execution_stop_targets WHERE taskId = ? ORDER BY requestedAt, workId",
      )
      .all(z.string().uuid().parse(taskId))
      .map((row) => stopTargetSchema.parse(row));
  }

  /**
   * Records a transient shutdown Stop target for each task-bound execution that
   * is submitting or running and has no target yet. Returns only the rows added.
   */
  beginShutdownInterrupts(): StopTarget[] {
    return transaction(this.db, () =>
      (
        this.db
          .prepare(`INSERT OR IGNORE INTO execution_stop_targets
            (taskId, workId, threadId, turnId, interruptState, terminalState,
              reason, requestedAt, origin)
            SELECT b.taskId, e.workId, e.threadId, e.turnId,
              CASE WHEN e.threadId IS NOT NULL AND e.turnId IS NOT NULL
                THEN 'pending' ELSE 'unbound' END,
              'unknown', NULL, ?, 'shutdown'
            FROM execution_intents e
            JOIN task_execution_bindings b ON b.workId = e.workId
            WHERE e.state IN ('submitting','running') AND ${this.liveWorkSql("e.workId")}
              AND NOT EXISTS (
                SELECT 1 FROM execution_stop_targets t WHERE t.workId = e.workId)
            RETURNING *`)
          .all(Date.now()) as unknown[]
      ).map((row) => stopTargetSchema.parse(row)),
    );
  }

  private hasTable(name: string): boolean {
    return (
      this.db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
        )
        .get(name) !== undefined
    );
  }

  /** The batch's work ID is unique, so a queued batch follows its successor work. */
  private moveQueuedDeliveryBatch(fromWorkId: string, toWorkId: string): void {
    if (this.hasTable("coordination_delivery_batches"))
      this.db
        .prepare(`UPDATE coordination_delivery_batches SET deliveryWorkId = ?
          WHERE deliveryWorkId = ? AND state = 'queued'`)
        .run(toWorkId, fromWorkId);
  }

  /**
   * Once per store: a queued inbox batch left under a work that a retry replaced follows that
   * work's newest generation (completing if it already completed), as a retry now carries it.
   * A batch whose newest generation is missing, ambiguous or in another state is left alone.
   */
  repairRetriedDeliveryBatches(): void {
    const marker = "retried-delivery-batches-v1";
    if (!this.hasTable("coordination_delivery_batches")) return;
    const done = () =>
      this.db
        .prepare(
          "SELECT 1 FROM runtime_retention_migrations WHERE migrationId = ?",
        )
        .get(marker) !== undefined;
    if (done()) return;
    transaction(this.db, () => {
      if (done()) return;
      const stuck = this.db
        .prepare(`SELECT batchId, deliveryWorkId, taskId, recipientAssignmentId
          FROM coordination_delivery_batches
          WHERE state = 'queued' AND deliveryWorkId IN
            (SELECT failedWorkId FROM execution_retry_resolutions)`)
        .all() as {
        batchId: string;
        deliveryWorkId: string;
        taskId: string;
        recipientAssignmentId: string;
      }[];
      // Works that replaced another and were never replaced themselves.
      const leaves = this.db
        .prepare(`SELECT successor.workId, intent.state, binding.taskId, binding.assignmentId
          FROM (SELECT retryWorkId AS workId FROM execution_retry_resolutions
            UNION SELECT requeueWorkId FROM execution_shutdown_resolutions) successor
          JOIN execution_intents intent ON intent.workId = successor.workId
          JOIN task_execution_bindings binding ON binding.workId = successor.workId
          WHERE successor.workId NOT IN (SELECT failedWorkId FROM execution_retry_resolutions)
            AND successor.workId NOT IN (SELECT interruptedWorkId FROM execution_shutdown_resolutions)`)
        .all() as {
        workId: string;
        state: string;
        taskId: string;
        assignmentId: string;
      }[];
      for (const batch of stuck) {
        if (!taskAcceptsWrites(this.db, batch.taskId)) continue;
        const newest = leaves.filter(
          (leaf) =>
            leaf.taskId === batch.taskId &&
            leaf.assignmentId === batch.recipientAssignmentId &&
            this.workLineage(leaf.workId).includes(batch.deliveryWorkId),
        );
        const leaf = newest.length === 1 ? newest[0] : undefined;
        if (leaf?.state === "completed")
          this.db
            .prepare(`UPDATE coordination_delivery_batches
              SET state = 'completed', completedAt = unixepoch()
              WHERE batchId = ? AND state = 'queued'`)
            .run(batch.batchId);
        else if (
          leaf &&
          [
            "ready",
            "capacity-waiting",
            "held",
            "submitting",
            "running",
          ].includes(leaf.state)
        )
          this.db
            .prepare(`UPDATE coordination_delivery_batches SET deliveryWorkId = ?
              WHERE batchId = ? AND state = 'queued'
                AND NOT EXISTS (SELECT 1 FROM coordination_delivery_batches
                  WHERE deliveryWorkId = ?)`)
            .run(leaf.workId, batch.batchId, leaf.workId);
      }
      this.db
        .prepare(
          "INSERT INTO runtime_retention_migrations (migrationId) VALUES (?)",
        )
        .run(marker);
    });
  }

  /**
   * This work, then the works it replaced as a transient-failure retry or a planned-shutdown
   * requeue, back to the request that was first queued. Material bound to that request (its
   * inbox batch, reporting repair or explicit prompt) belongs to every successor.
   */
  workLineage(workId: string): string[] {
    const lineage = [workId];
    for (;;) {
      const current = lineage.at(-1) as string;
      const row = this.db
        .prepare(`SELECT failedWorkId AS workId FROM execution_retry_resolutions WHERE retryWorkId = ?
          UNION ALL SELECT interruptedWorkId FROM execution_shutdown_resolutions WHERE requeueWorkId = ?`)
        .get(current, current) as { workId: string } | undefined;
      if (!row || lineage.includes(row.workId)) return lineage;
      lineage.push(row.workId);
    }
  }

  /** The shutdown resolution that queued this work as its interrupted generation's successor. */
  shutdownRequeue(
    workId: string,
  ): { interruptedWorkId: string; requeueWorkId: string } | undefined {
    const row = this.db
      .prepare(`SELECT interruptedWorkId, requeueWorkId
        FROM execution_shutdown_resolutions WHERE requeueWorkId = ?`)
      .get(workId) as
      | { interruptedWorkId: string; requeueWorkId: string }
      | undefined;
    return row && { ...row };
  }

  stopTarget(workId: string): StopTarget | undefined {
    const row = this.db
      .prepare("SELECT * FROM execution_stop_targets WHERE workId = ?")
      .get(z.string().min(1).parse(workId));
    return row === undefined ? undefined : stopTargetSchema.parse(row);
  }

  bindStopIdentity(workId: string, threadId: string, turnId?: string): void {
    assertOwnedWorkWritable(this.db, workId);
    const target = this.stopTarget(workId);
    if (!target) return;
    if (
      (target.threadId && target.threadId !== threadId) ||
      (turnId && target.turnId && target.turnId !== turnId)
    ) {
      this.db
        .prepare(
          "UPDATE execution_stop_targets SET interruptState = 'failed', reason = 'Conflicting late execution identity' WHERE workId = ?",
        )
        .run(workId);
      return;
    }
    if (turnId)
      this.db
        .prepare(`UPDATE execution_stop_targets SET threadId = ?, turnId = ?,
          interruptState = CASE WHEN interruptState = 'unbound' THEN 'pending' ELSE interruptState END
          WHERE workId = ?`)
        .run(threadId, turnId, workId);
    else
      this.db
        .prepare(
          "UPDATE execution_stop_targets SET threadId = ? WHERE workId = ?",
        )
        .run(threadId, workId);
  }

  claimStopInterrupt(workId: string): boolean {
    assertOwnedWorkWritable(this.db, workId);
    return (
      this.db
        .prepare(`UPDATE execution_stop_targets
        SET interruptState = 'uncertain', reason = NULL
        WHERE workId = ? AND interruptState = 'pending' AND threadId IS NOT NULL
        AND turnId IS NOT NULL RETURNING workId`)
        .get(workId) !== undefined
    );
  }

  recordStopInterrupt(workId: string, result: "acknowledged" | "failed"): void {
    assertOwnedWorkWritable(this.db, workId);
    this.db
      .prepare(`UPDATE execution_stop_targets SET interruptState = ?, reason = NULL
        WHERE workId = ? AND interruptState = 'uncertain'`)
      .run(result, workId);
  }

  recordStopTerminal(
    workId: string,
    threadId: string,
    turnId: string,
    status: "completed" | "failed",
  ): void {
    assertOwnedWorkWritable(this.db, workId);
    this.db
      .prepare(`UPDATE execution_stop_targets SET terminalState = ?
        WHERE workId = ? AND threadId = ? AND turnId = ?`)
      .run(status, workId, threadId, turnId);
    const identity = this.recoveryIdentity(workId);
    if (identity?.threadId === threadId && identity.turnId === turnId)
      this.recordRecoveryObservation(
        workId,
        status === "completed"
          ? "exact-terminal-completed"
          : "exact-terminal-failed",
        status,
      );
  }

  recordStopAnomaly(workId: string | undefined, reason: string): void {
    if (workId) assertOwnedWorkWritable(this.db, workId);
    // An anomaly settles an uncertain interrupt as failed, so a late
    // acknowledgement cannot release it.
    const settle = `reason = ?, interruptState = CASE WHEN interruptState = 'uncertain'
      THEN 'failed' ELSE interruptState END`;
    if (workId)
      this.db
        .prepare(`UPDATE execution_stop_targets SET ${settle} WHERE workId = ?`)
        .run(reason, workId);
    else
      this.db
        .prepare(
          `UPDATE execution_stop_targets SET ${settle} WHERE interruptState != 'acknowledged' AND ${this.liveWorkSql("execution_stop_targets.workId")}`,
        )
        .run(reason);
  }

  resumeTask(taskId: string): void {
    assertOwnedTaskWritable(this.db, taskId);
    const id = z.string().uuid().parse(taskId);
    transaction(this.db, () => this.releaseStop(id));
  }

  /** Clears only the operator Stop; must run inside a transaction. */
  private releaseStop(id: string): { cleared: boolean; requeued: number } {
    const cleared = this.db
      .prepare(
        "DELETE FROM task_writer_holds WHERE taskId = ? AND holdKind = 'operator-stop'",
      )
      .run(id) as { changes: number };
    const requeued = this.db
      .prepare(`UPDATE execution_intents SET state = 'ready', reason = NULL, holdKind = NULL
          WHERE workId IN (SELECT workId FROM task_execution_bindings WHERE taskId = ?)
          AND state IN ('ready','capacity-waiting') AND holdKind = 'operator-stop'`)
      .run(id) as { changes: number };
    if (this.hasTurnRequests)
      this.db
        .prepare(`UPDATE turn_requests SET reason = NULL, holdKind = NULL WHERE state = 'queued'
            AND workId IN (SELECT workId FROM task_execution_bindings WHERE taskId = ?)
            AND holdKind = 'operator-stop'`)
        .run(id);
    return { cleared: cleared.changes > 0, requeued: Number(requeued.changes) };
  }

  /** The operator Stop, independent of any other hold that `taskHold` reports first. */
  isTaskStopped(taskId: string): boolean {
    return (
      this.db
        .prepare(
          "SELECT 1 FROM task_writer_holds WHERE taskId = ? AND holdKind = 'operator-stop'",
        )
        .get(taskId) !== undefined
    );
  }

  /** True when any independent or unrecognized task hold remains alongside Stop. */
  hasNonStopTaskHold(taskId: string): boolean {
    return (
      this.db
        .prepare(`SELECT 1 WHERE
          EXISTS (SELECT 1 FROM task_writer_holds WHERE taskId = ? AND holdKind IS NOT 'operator-stop')
          OR EXISTS (SELECT 1 FROM task_writer_ambiguity_holds WHERE taskId = ?)
          OR EXISTS (SELECT 1 FROM task_archival_holds WHERE taskId = ?)`)
        .get(taskId, taskId, taskId) !== undefined
    );
  }

  taskHold(taskId: string): string | undefined {
    return this.firstTaskHoldReason(taskId, false);
  }

  /** How many turns of the task's assignments (not read-only draft turns) have bound to a runtime turn. */
  taskStartedTurnCount(taskId: string): number {
    if (!this.hasTurnRequests) return 0;
    return Number(
      (
        this.db
          .prepare(
            `SELECT COUNT(*) AS count FROM turn_requests request JOIN execution_intents intent ON intent.workId = request.workId
          WHERE request.taskId = ? AND request.draftTurn = 0 AND request.kind = 'assignment'
            AND intent.turnId IS NOT NULL`,
          )
          .get(taskId) as { count: number }
      ).count,
    );
  }

  /** The reason of a task hold other than the operator Stop, which the task shows on its own line. */
  nonStopTaskHoldReason(taskId: string): string | undefined {
    return this.firstTaskHoldReason(taskId, true);
  }

  private firstTaskHoldReason(
    taskId: string,
    excludeStop: boolean,
  ): string | undefined {
    const row = this.db
      .prepare(`SELECT COALESCE(NULLIF(reason, ''), 'Task held') AS reason
        FROM (
          SELECT reason, 0 AS priority FROM task_writer_ambiguity_holds WHERE taskId = ?
          UNION ALL
          SELECT reason, CASE WHEN holdKind = 'operator-stop' THEN 2 ELSE 1 END
            FROM task_writer_holds
            WHERE taskId = ? AND (? = 0 OR holdKind IS NOT 'operator-stop')
          UNION ALL
          SELECT reason, 3 AS priority FROM task_archival_holds WHERE taskId = ?
        ) ORDER BY priority LIMIT 1`)
      .get(taskId, taskId, excludeStop ? 1 : 0, taskId) as
      | { reason: string }
      | undefined;
    return row?.reason;
  }

  private archivalEffects: string | undefined;
  /**
   * The archival-hold condition for unresolved workspace effects (Git-uncertain, or a removal
   * still in progress), as the state open keeps those holds. Kept once both tables exist.
   */
  private archivalEffectsSql(): string {
    if (this.archivalEffects) return this.archivalEffects;
    const removals = this.hasTable("workspace_maintenance_operations")
      ? `OR hold.ownerToken IN (SELECT operationId FROM workspace_maintenance_operations
          WHERE json_extract(data, '$.kind') = 'remove'
            AND json_extract(data, '$.state') IN ('active', 'held'))`
      : "";
    const gitUncertain = (
      this.db
        .prepare("PRAGMA table_info(task_workspace_bindings)")
        .all() as Array<{ name: string }>
    ).some(({ name }) => name === "gitUncertain")
      ? `OR EXISTS (SELECT 1 FROM task_workspace_bindings binding
          WHERE binding.taskId = hold.taskId AND binding.gitUncertain = 1)`
      : "";
    const sql = `(0 ${gitUncertain} ${removals})`;
    if (removals && gitUncertain) this.archivalEffects = sql;
    return sql;
  }

  /** Task holds other than Stop, each a leftover once the task is done or cancelled. */
  nonStopTaskHolds(taskId: string): LeftoverHold[] {
    const id = z.string().uuid().parse(taskId);
    return z.array(leftoverHoldItemSchema).parse(
      this.db
        .prepare(
          `SELECT 'writer' AS hold, COALESCE(NULLIF(reason, ''), 'Task held') AS reason,
            0 AS workspaceEffects FROM task_writer_holds
          WHERE taskId = ? AND holdKind IS NOT 'operator-stop'
          UNION ALL
          SELECT 'ambiguity', COALESCE(NULLIF(reason, ''), 'Task held'), 0
            FROM task_writer_ambiguity_holds WHERE taskId = ?
          UNION ALL
          SELECT 'archival', COALESCE(NULLIF(reason, ''), 'Task held'),
            ${this.archivalEffectsSql()} FROM task_archival_holds hold WHERE taskId = ?
          ORDER BY 1, 2`,
        )
        .all(id, id, id)
        .map((row) => ({
          ...(row as object),
          workspaceEffects:
            (row as { workspaceEffects: number }).workspaceEffects === 1,
        })),
    );
  }

  /**
   * Held work that still holds a writer admission. With `recoveryIdentity`, only work with a
   * recovery identity counts, as the open-task rule requires; held work can lack one (legacy
   * intents, or `begin` without a request sequence).
   */
  heldWriterWorkForTask(
    taskId: string,
    options?: { recoveryIdentity?: boolean },
  ): Array<{ workId: string; assignmentId: string }> {
    return this.db
      .prepare(`SELECT DISTINCT intent.workId, binding.assignmentId
      FROM task_writer_admissions admission
      JOIN execution_intents intent ON intent.workId = admission.workId
      JOIN task_execution_bindings binding ON binding.workId = intent.workId
      ${options?.recoveryIdentity ? "JOIN execution_recovery_identities identity ON identity.workId = intent.workId" : ""}
      WHERE binding.taskId = ? AND intent.state = 'held'
      ORDER BY intent.rowid`)
      .all(taskId) as Array<{ workId: string; assignmentId: string }>;
  }

  /** Whether the work still holds a writer admission or a capacity reservation. */
  workHoldsOwnership(workId: string): boolean {
    return (
      this.db
        .prepare(`SELECT 1 WHERE
          EXISTS (SELECT 1 FROM task_writer_admissions WHERE workId = ?)
          OR EXISTS (SELECT 1 FROM execution_capacity_reservations WHERE workId = ?)`)
        .get(workId, workId) !== undefined
    );
  }

  /** What the closed-task exit check or an operator retirement recorded for this work. */
  leftoverSettlement(workId: string): LeftoverSettlement | undefined {
    const row = this.db
      .prepare(
        "SELECT outcome, detail FROM closed_task_leftover_settlements WHERE workId = ?",
      )
      .get(workId);
    return row === undefined ? undefined : leftoverSettlementSchema.parse(row);
  }

  /**
   * Held work on a done or cancelled task that still holds writer or capacity and has no final
   * settlement: what the closed-task exit check verifies. A process found present or unknown is
   * rechecked once `recheckAfterMs` has passed since that verdict.
   */
  leftoverExitCandidates(
    recheckAfterMs = 0,
    /** Only this work: the in-transaction recheck before a verdict is written. */
    onlyWorkId?: string,
  ): Array<{
    workId: string;
    taskId: string;
    identity: RuntimeProcessIdentity | null;
  }> {
    return (
      this.db
        .prepare(`SELECT intent.workId, binding.taskId, identity.processId,
          identity.processStartedAt, identity.bootId
        FROM execution_intents intent
        JOIN task_execution_bindings binding ON binding.workId = intent.workId
        JOIN domain_tasks task ON task.id = binding.taskId
        LEFT JOIN execution_recovery_identities identity ON identity.workId = intent.workId
        WHERE intent.state = 'held' AND task.state IN ('done','cancelled')
          AND (EXISTS (SELECT 1 FROM task_writer_admissions a WHERE a.workId = intent.workId)
            OR EXISTS (SELECT 1 FROM execution_capacity_reservations c WHERE c.workId = intent.workId))
          AND NOT EXISTS (SELECT 1 FROM closed_task_leftover_settlements s
            WHERE s.workId = intent.workId AND (s.outcome IN ('process-gone','retired')
              OR s.recordedAt > ?))
          AND (? IS NULL OR intent.workId = ?)
        ORDER BY intent.rowid`)
        .all(
          Date.now() - recheckAfterMs,
          onlyWorkId ?? null,
          onlyWorkId ?? null,
        ) as Array<{
        workId: string;
        taskId: string;
        processId: string | null;
        processStartedAt: string | null;
        bootId: string | null;
      }>
    ).map((row) => ({
      workId: row.workId,
      taskId: row.taskId,
      identity:
        row.processId && row.processStartedAt && row.bootId
          ? {
              processId: row.processId,
              processStartedAt: row.processStartedAt,
              bootId: row.bootId,
            }
          : null,
    }));
  }

  /**
   * Records one exit-check verdict for held work on a closed task. `process-gone` frees its
   * writer, capacity and Stop target in the same transaction; a final settlement is never
   * downgraded. False, changing nothing, when the work is no longer a candidate.
   */
  recordLeftoverExitCheck(
    workId: string,
    outcome: "process-gone" | "process-present" | "unknown",
    reason: string,
  ): boolean {
    return transaction(this.db, () => {
      const [candidate] = this.leftoverExitCandidates(0, workId);
      if (!candidate) return false;
      this.writeLeftoverSettlement(candidate.taskId, workId, outcome, {
        reason,
      });
      return true;
    });
  }

  /**
   * Retires a closed task's leftovers under one request key: `apply` re-reads the listing and
   * checks its digest inside the transaction, and the receipt it returns is replayed.
   */
  recordLeftoverRetirement<R extends { kind: string }>(
    command: { key: string; taskId: string; digest: string; reason: string },
    apply: (base: { key: string; recorded: true; taskId: string }) => R,
  ): { receipt: R; replayed: boolean } {
    return this.recordReceipted(
      {
        type: "recovery.retire",
        taskId: command.taskId,
        digest: command.digest,
        reason: command.reason,
      },
      command.key,
      apply,
      false,
    );
  }

  /** Inside `recordLeftoverRetirement`: settles the listed work and deletes the listed holds. */
  retireLeftoverRows(
    taskId: string,
    workIds: readonly string[],
    holds: readonly LeftoverHold[],
    detail: Record<string, unknown>,
  ): void {
    for (const workId of workIds)
      this.writeLeftoverSettlement(taskId, workId, "retired", detail);
    for (const hold of holds) {
      const table = {
        writer: "task_writer_holds",
        ambiguity: "task_writer_ambiguity_holds",
        archival: "task_archival_holds",
      }[hold.hold];
      this.db
        .prepare(
          `DELETE FROM ${table} WHERE taskId = ?
          AND COALESCE(NULLIF(reason, ''), 'Task held') = ?
          ${hold.hold === "writer" ? "AND holdKind IS NOT 'operator-stop'" : ""}`,
        )
        .run(taskId, hold.reason);
    }
  }

  private writeLeftoverSettlement(
    taskId: string,
    workId: string,
    outcome: LeftoverSettlement["outcome"],
    detail: Record<string, unknown>,
  ): void {
    const json = JSON.stringify(detail);
    this.db
      .prepare(
        `INSERT INTO closed_task_leftover_settlements (workId, taskId, outcome, detail, recordedAt)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(workId) DO UPDATE SET outcome = excluded.outcome,
          detail = excluded.detail, recordedAt = excluded.recordedAt
        WHERE closed_task_leftover_settlements.outcome NOT IN ('process-gone','retired')`,
      )
      .run(workId, taskId, outcome, json, Date.now());
    if (outcome === "process-gone" || outcome === "retired")
      for (const table of [
        "execution_capacity_reservations",
        "task_writer_admissions",
        "execution_stop_targets",
      ])
        this.db.prepare(`DELETE FROM ${table} WHERE workId = ?`).run(workId);
  }

  /** Acquires the archival hold for `ownerToken`, the durable identity of the operation using it. */
  beginArchive(taskId: string, ownerToken: string): boolean {
    assertOwnedTaskWritable(this.db, taskId);
    const id = z.string().uuid().parse(taskId);
    const owner = z.string().uuid().parse(ownerToken);
    return transaction(this.db, () => {
      const acquired =
        this.db
          .prepare(`INSERT INTO task_archival_holds (taskId, reason, ownerToken)
          SELECT ?, 'Workspace maintenance in progress', ?
          WHERE NOT EXISTS (
            SELECT 1 FROM task_archival_holds WHERE taskId = ?
          ) AND ${archiveUnblockedClause} RETURNING taskId`)
          .get(id, owner, id, id, id, id) !== undefined;
      return acquired;
    });
  }

  /** No writer or ambiguity hold and no unfinished bound execution: a safe stopping point. */
  taskExecutionSettled(taskId: string): boolean {
    const id = z.string().uuid().parse(taskId);
    return (
      this.db
        .prepare(`SELECT 1 WHERE ${archiveUnblockedClause}`)
        .get(id, id, id) !== undefined
    );
  }

  isArchiveHeld(taskId: string): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM task_archival_holds WHERE taskId = ?")
        .get(z.string().uuid().parse(taskId)) !== undefined
    );
  }

  /** The hold is still `ownerToken`'s and execution is still settled. */
  confirmArchive(taskId: string, ownerToken: string): boolean {
    const id = z.string().uuid().parse(taskId);
    const owner = z.string().uuid().parse(ownerToken);
    // One statement, so it is atomic inside a caller's transaction too.
    return (
      this.db
        .prepare(`SELECT 1 FROM task_archival_holds archival
          WHERE archival.taskId = ? AND archival.ownerToken = ?
          AND ${archiveUnblockedClause}`)
        .get(id, owner, id, id, id) !== undefined
    );
  }

  /** Releases only the hold `ownerToken` owns; another or a tokenless hold stays. */
  endArchive(taskId: string, ownerToken: string): void {
    assertOwnedTaskWritable(this.db, taskId);
    this.db
      .prepare(
        "DELETE FROM task_archival_holds WHERE taskId = ? AND ownerToken = ?",
      )
      .run(
        z.string().uuid().parse(taskId),
        z.string().uuid().parse(ownerToken),
      );
  }

  bindTask(
    workId: string,
    context: TaskExecutionContext,
    harness: ExecutionHarness = defaultExecutionHarness,
  ): TaskExecutionBindingRecord {
    const requestedHarness = executionHarnessSchema.parse(harness);
    const input = z
      .object({
        taskId: z.string().uuid(),
        assignmentId: z.string().uuid(),
        assignmentVersion: z.number().int().positive(),
        instructionsRevision: z.number().int().positive(),
        profileRevision: z.number().int().positive(),
      })
      .parse(context);
    assertTaskProjectWritable(this.db, input.taskId);
    this.db
      .prepare(
        "INSERT OR IGNORE INTO assignment_conversations (assignmentId, revision) VALUES (?, 1)",
      )
      .run(input.assignmentId);
    const revision = Number(
      (
        this.db
          .prepare(
            "SELECT revision FROM assignment_conversations WHERE assignmentId = ?",
          )
          .get(input.assignmentId) as { revision: number }
      ).revision,
    );
    // A conversation keeps the harness that started it; never fall back. This work's own
    // binding counts only once it got past waiting for admission: until then a re-captured
    // profile revision may move it to another runtime.
    const own = this.awaitingAdmission(workId)
      ? undefined
      : this.db
          .prepare(
            "SELECT harness FROM task_execution_bindings WHERE workId = ?",
          )
          .get(workId);
    const inherited = (own ??
      this.db
        .prepare(`SELECT harness FROM task_execution_bindings
        WHERE assignmentId = ? AND conversationRevision = ? AND workId != ?
        ORDER BY rowid LIMIT 1`)
        .get(input.assignmentId, revision, workId)) as
      | { harness: unknown }
      | undefined;
    const executionHarness = inherited
      ? executionHarnessSchema.parse(inherited.harness)
      : requestedHarness;
    this.db
      .prepare(`INSERT OR IGNORE INTO task_execution_bindings
      (workId, taskId, assignmentId, assignmentVersion, instructionsRevision, profileRevision, conversationRevision, harness)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        workId,
        input.taskId,
        input.assignmentId,
        input.assignmentVersion,
        input.instructionsRevision,
        input.profileRevision,
        revision,
        executionHarness,
      );
    const binding = this.taskBinding(workId);
    if (
      binding?.taskId === input.taskId &&
      binding.assignmentId === input.assignmentId &&
      (binding.assignmentVersion !== input.assignmentVersion ||
        binding.instructionsRevision !== input.instructionsRevision ||
        binding.profileRevision !== input.profileRevision ||
        binding.harness !== executionHarness)
    )
      this.db
        .prepare(`UPDATE task_execution_bindings
        SET assignmentVersion = ?, instructionsRevision = ?,
          profileRevision = ?, harness = ?
        WHERE workId = ? AND taskId = ? AND assignmentId = ?
        AND EXISTS (
          SELECT 1 FROM execution_intents e
          WHERE e.workId = task_execution_bindings.workId
            AND e.state IN ('ready','capacity-waiting') AND e.threadId IS NULL
        ) AND NOT EXISTS (
          SELECT 1 FROM task_writer_admissions a
          WHERE a.workId = task_execution_bindings.workId
        ) AND NOT EXISTS (
          SELECT 1 FROM task_work_revisions revision
          WHERE revision.workId = task_execution_bindings.workId
        )`)
        .run(
          input.assignmentVersion,
          input.instructionsRevision,
          input.profileRevision,
          executionHarness,
          workId,
          input.taskId,
          input.assignmentId,
        );
    const current = this.taskBinding(workId);
    if (
      !current ||
      Object.entries({
        ...input,
        workId,
        conversationRevision: revision,
        harness: executionHarness,
      }).some(
        ([key, value]) =>
          current[key as keyof TaskExecutionBindingRecord] !== value,
      )
    )
      throw new Error(
        "Work ID already bound to another task or assignment revision",
      );
    new TaskReviewStore(this.db).captureAssignment(
      input.assignmentId,
      "service:work-preparation",
      workId,
    );
    this.db
      .prepare(`INSERT OR IGNORE INTO task_work_revision_pending (workId)
      SELECT b.workId FROM task_execution_bindings b
      JOIN execution_intents e ON e.workId = b.workId
      WHERE b.workId = ? AND e.state = 'ready' AND NOT EXISTS (
        SELECT 1 FROM task_work_revisions disposition
        WHERE disposition.workId = b.workId
      )`)
      .run(workId);
    return current;
  }

  /** Whether any task's execution has started a turn; intents are never deleted. */
  taskTurnStarted(): boolean {
    return (
      this.db
        .prepare(
          "SELECT 1 AS started FROM execution_intents i JOIN task_execution_bindings b ON b.workId = i.workId WHERE i.turnId IS NOT NULL LIMIT 1",
        )
        .get() !== undefined
    );
  }

  /** Command network access the turn was admitted with; null when no admission recorded it. */
  commandNetworkAccess(intentId: string): boolean | null {
    const row = this.db
      .prepare(
        "SELECT enabled FROM execution_intent_network_access WHERE intentId = ?",
      )
      .get(intentId) as { enabled: number } | undefined;
    return row ? row.enabled === 1 : null;
  }

  /** Local listening the turn was admitted with; null when no admission recorded it. */
  localListening(intentId: string): boolean | null {
    const row = this.db
      .prepare(
        "SELECT enabled FROM execution_intent_local_listening WHERE intentId = ?",
      )
      .get(intentId) as { enabled: number } | undefined;
    return row ? row.enabled === 1 : null;
  }

  /** The turn's admitted opt-in; null for historical or not yet admitted turns. */
  reasoningSummaries(intentId: string): boolean | null {
    const row = this.db
      .prepare(
        "SELECT enabled FROM execution_intent_reasoning_summaries WHERE intentId = ?",
      )
      .get(intentId) as { enabled: number } | undefined;
    return row ? row.enabled === 1 : null;
  }

  reasoningSummaryAdmission(intentId: string) {
    try {
      const row = this.db
        .prepare(`SELECT enabled, captureMode, generation
      FROM execution_intent_reasoning_summaries WHERE intentId = ?`)
        .get(intentId);
      const parsed = z
        .object({
          enabled: z.union([z.literal(0), z.literal(1)]),
          captureMode: z.enum(["enhanced", "baseline"]).nullable(),
          generation: z.number().int().nonnegative().safe().nullable(),
        })
        .nullable()
        .safeParse(row ?? null);
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  /** Sandbox level the turn was admitted with; null when no admission recorded it. */
  sandboxLevel(intentId: string): SandboxLevel | null {
    const row = this.db
      .prepare(
        "SELECT level FROM execution_intent_sandbox_level WHERE intentId = ?",
      )
      .get(intentId) as { level: SandboxLevel } | undefined;
    return row?.level ?? null;
  }

  /**
   * The level admitting this intent now would record: only a task turn that is not a draft turn
   * takes its project's level, in either harness. Admission uses the same condition.
   */
  applicableSandboxLevel(intentId: string, projectId: string): SandboxLevel {
    const work = this.db
      .prepare("SELECT workId FROM execution_intents WHERE id = ?")
      .get(intentId) as { workId: string } | undefined;
    if (!work) return "strict";
    const row = this.db
      .prepare(`SELECT p.level FROM project_sandbox_level p
        JOIN task_execution_bindings b ON b.workId = ?
        WHERE p.projectId = ?
        ${this.hasTurnRequests ? "AND NOT EXISTS (SELECT 1 FROM turn_requests r WHERE r.workId = ? AND r.draftTurn = 1)" : ""}`)
      .get(
        work.workId,
        projectId,
        ...(this.hasTurnRequests ? [work.workId] : []),
      ) as { level: SandboxLevel } | undefined;
    // An unbound turn has no task binding row, so it stays strict.
    return row?.level ?? "strict";
  }

  /** The harness a work item runs on: its task binding, else its drafting run, else the default. */
  workHarness(workId: string): ExecutionHarness {
    const bound = this.taskBinding(workId)?.harness;
    if (bound) return bound;
    const drafting = workId.startsWith("drafting:")
      ? (this.db
          .prepare("SELECT harness FROM drafting_runs WHERE runId = ?")
          .get(workId.slice("drafting:".length)) as
          | { harness: unknown }
          | undefined)
      : undefined;
    return drafting
      ? executionHarnessSchema.parse(drafting.harness)
      : defaultExecutionHarness;
  }

  taskBinding(workId: string): TaskExecutionBindingRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM task_execution_bindings WHERE workId = ?")
      .get(workId) as (TaskExecutionBinding & { harness: unknown }) | undefined;
    return (
      row && { ...row, harness: executionHarnessSchema.parse(row.harness) }
    );
  }

  taskTurnCaptureIdentity(workId: string): TaskTurnCaptureIdentity | undefined {
    if (!this.hasTurnRequests) return undefined;
    const rows = this.db
      .prepare(`SELECT binding.workId, binding.taskId, binding.assignmentId,
        binding.assignmentVersion, binding.instructionsRevision,
        binding.profileRevision, binding.conversationRevision,
        assignment.profileId, revision.workRevision,
        request.sequence AS requestSequence,
        request.taskVersion AS taskVersion
        FROM task_execution_bindings binding
        JOIN task_work_revisions revision ON revision.workId = binding.workId
        JOIN turn_requests request ON request.workId = binding.workId
          AND request.kind = 'assignment'
          AND request.taskId = binding.taskId
          AND request.assignmentId = binding.assignmentId
          AND request.assignmentVersion = binding.assignmentVersion
          AND request.instructionsRevision = binding.instructionsRevision
          AND request.profileRevision = binding.profileRevision
          AND request.state = 'active'
        JOIN execution_intents intent ON intent.workId = binding.workId
          AND intent.state = 'submitting'
        JOIN domain_assignments assignment ON assignment.id = binding.assignmentId
          AND assignment.taskId = binding.taskId
          AND assignment.version = binding.assignmentVersion
          AND assignment.instructionsRevision = binding.instructionsRevision
          AND assignment.profileRevision = binding.profileRevision
        WHERE binding.workId = ? LIMIT 2`)
      .all(workId) as Array<Record<string, unknown>>;
    if (rows.length !== 1) return undefined;
    return z
      .object({
        workId: z.string().min(1),
        taskId: z.string().min(1),
        assignmentId: z.string().min(1),
        assignmentVersion: z.number().int().positive(),
        instructionsRevision: z.number().int().positive(),
        profileRevision: z.number().int().positive(),
        conversationRevision: z.number().int().positive(),
        profileId: z.string().min(1),
        workRevision: z.number().int().positive(),
        requestSequence: z.number().int().positive(),
        taskVersion: z.number().int().positive(),
      })
      .parse(rows[0]);
  }

  /** Historical diagnostic binding only; it does not authorize commands or recovery. */
  conversationHistoryBinding(
    workId: string,
    threadId: string,
    turnId: string,
  ): ConversationHistoryBinding | undefined {
    const rows = this.db
      .prepare(`SELECT binding.workId, binding.taskId, binding.assignmentId,
        binding.assignmentVersion, binding.instructionsRevision,
        binding.profileRevision, binding.conversationRevision,
        revision.workRevision, intent.threadId, intent.turnId
        FROM task_execution_bindings binding
        JOIN execution_intents intent ON intent.workId = binding.workId
        JOIN task_work_revisions revision ON revision.workId = binding.workId
        WHERE binding.workId = ? AND intent.threadId = ? AND intent.turnId = ?
          AND (SELECT COUNT(*) FROM execution_intents duplicate
            WHERE duplicate.threadId = intent.threadId
              AND duplicate.turnId = intent.turnId) = 1
        LIMIT 2`)
      .all(workId, threadId, turnId) as Array<Record<string, unknown>>;
    if (rows.length !== 1) return undefined;
    return z
      .object({
        workId: z.string().min(1),
        taskId: z.string().min(1),
        assignmentId: z.string().min(1),
        assignmentVersion: z.number().int().positive(),
        instructionsRevision: z.number().int().positive(),
        profileRevision: z.number().int().positive(),
        conversationRevision: z.number().int().positive(),
        workRevision: z.number().int().positive(),
        threadId: z.string().min(1),
        turnId: z.string().min(1),
      })
      .parse(rows[0]);
  }

  private readonly nativePrebindings = new Map<string, NativeTurnPrebinding>();
  runtimeQuestionBinding(
    threadId: string,
    turnId: string,
  ): CoordinationExecutionBinding | undefined {
    const binding = this.coordinationBinding(threadId, turnId);
    return binding?.state === "running" ? binding : undefined;
  }
  nativeTurnPrebinding(
    threadId: string,
    turnId: string,
    runtimeGeneration: string,
  ): NativeTurnPrebinding | undefined {
    const matches = this.db
      .prepare(`SELECT * FROM execution_intents
        WHERE threadId = ? AND state = 'submitting' AND turnId IS NULL
        ORDER BY rowid LIMIT 2`)
      .all(z.string().min(1).max(512).parse(threadId))
      .map((row) => intentSchema.parse(row));
    if (matches.length !== 1) return undefined;
    const intent = matches[0];
    if (!intent) return undefined;
    const binding = this.taskBinding(intent.workId);
    const recovery = this.recoveryIdentity(intent.workId);
    if (
      !binding ||
      !recovery?.processIdentity ||
      recovery.workRevision === null ||
      this.taskHold(binding.taskId) ||
      this.powerAdmissionState().held ||
      this.stopTarget(intent.workId)
    )
      return undefined;
    return {
      ...binding,
      intentId: intent.id,
      workRevision: recovery.workRevision,
      requestSequence: recovery.requestSequence,
      threadId,
      turnId,
      runtimeGeneration,
      processIdentity: recovery.processIdentity,
    };
  }
  prebindNativeTurn(input: NativeTurnPrebinding): boolean {
    return transaction(this.db, () => {
      const current = this.nativeTurnPrebinding(
        input.threadId,
        input.turnId,
        input.runtimeGeneration,
      );
      if (!current || JSON.stringify(current) !== JSON.stringify(input)) {
        return false;
      }
      const bound = this.bindTurn(
        input.intentId,
        input.turnId,
        input.runtimeGeneration,
      );
      if (bound && !this.runtimeQuestionBinding(input.threadId, input.turnId))
        throw new Error("Native prebinding revisions changed");
      if (bound)
        this.nativePrebindings.set(input.workId, Object.freeze({ ...input }));
      return bound;
    });
  }
  reconcileNativeTurnStartResponse(input: {
    intentId: string;
    workId: string;
    threadId: string;
    turnId: string;
    runtimeGeneration: string | undefined;
  }): NativeTurnStartReconciliation {
    const proof = this.nativePrebindings.get(input.workId);
    if (!proof) return { status: "absent" };
    this.nativePrebindings.delete(input.workId);
    const intent = this.byWorkId(input.workId);
    const binding = this.runtimeQuestionBinding(input.threadId, input.turnId);
    const recovery = this.recoveryIdentity(input.workId);
    if (
      !intent ||
      intent.id !== input.intentId ||
      intent.state !== "running" ||
      !binding ||
      !recovery ||
      (
        [
          "workId",
          "taskId",
          "assignmentId",
          "assignmentVersion",
          "instructionsRevision",
          "profileRevision",
          "conversationRevision",
        ] as const
      ).some((key) => binding[key] !== proof[key]) ||
      proof.runtimeGeneration !== input.runtimeGeneration ||
      proof.threadId !== input.threadId ||
      proof.turnId !== input.turnId ||
      proof.workRevision !== recovery.workRevision ||
      proof.requestSequence !== recovery.requestSequence ||
      JSON.stringify(proof.processIdentity) !==
        JSON.stringify(recovery.processIdentity) ||
      this.taskHold(binding.taskId) ||
      this.powerAdmissionState().held ||
      this.stopTarget(input.workId)
    )
      return { status: "rejected", prebinding: proof };
    return { status: "matched" };
  }

  coordinationBinding(
    threadId: string,
    turnId: string,
  ): CoordinationExecutionBinding | undefined {
    const requestJoin = this.hasTurnRequests
      ? `LEFT JOIN turn_requests request ON request.workId = binding.workId
        AND request.kind = 'assignment' AND request.taskId = binding.taskId
        AND request.assignmentId = binding.assignmentId
        AND request.assignmentVersion = binding.assignmentVersion
        AND request.instructionsRevision = binding.instructionsRevision
        AND request.profileRevision = binding.profileRevision`
      : "";
    const rows = this.db
      .prepare(`SELECT binding.workId, binding.taskId, task.version AS taskVersion,
      binding.assignmentId, binding.assignmentVersion,
      binding.instructionsRevision, binding.profileRevision,
      binding.conversationRevision, revision.workRevision,
      assignment.profileId,
      ${this.hasTurnRequests ? "request.sequence" : "NULL"} AS requestSequence,
      ${this.hasTurnRequests ? "request.taskVersion" : "NULL"} AS admittedTaskVersion,
      ${this.hasTurnRequests ? "request.draftTurn" : "0"} AS draftTurn,
      intent.state
      FROM task_execution_bindings binding
      JOIN execution_intents intent ON intent.workId = binding.workId
      JOIN task_work_revisions revision ON revision.workId = binding.workId
      JOIN domain_tasks task ON task.id = binding.taskId
      JOIN assignment_conversations conversation
        ON conversation.assignmentId = binding.assignmentId
      JOIN domain_assignments assignment ON assignment.id = binding.assignmentId
        AND assignment.taskId = binding.taskId
        AND assignment.instructionsRevision = binding.instructionsRevision
        AND assignment.profileRevision = binding.profileRevision
      ${requestJoin}
      WHERE intent.threadId = ? AND intent.turnId = ?
        AND intent.state IN ('running','completed')
        AND assignment.version = binding.assignmentVersion
        AND conversation.revision = binding.conversationRevision
        AND NOT EXISTS (
          SELECT 1 FROM task_work_revision_ambiguities ambiguous
          WHERE ambiguous.assignmentId = binding.assignmentId
            AND ambiguous.conversationRevision = binding.conversationRevision
        )
        AND NOT EXISTS (
          SELECT 1 FROM task_work_revisions newer
          WHERE newer.assignmentId = revision.assignmentId
            AND newer.conversationRevision = revision.conversationRevision
            AND newer.workRevision > revision.workRevision
        )
      LIMIT 2`)
      .all(threadId, turnId) as Array<
      Omit<CoordinationExecutionBinding, "draftTurn"> & { draftTurn: number }
    >;
    if (rows.length > 1)
      throw new Error("Coordination callback matches ambiguous work");
    const [row] = rows;
    return row && { ...row, draftTurn: row.draftTurn === 1 };
  }

  /**
   * Whether the work is still waiting for admission: no execution yet, or one that is
   * ready or capacity-waiting with no thread, owning no writer or capacity reservation.
   */
  awaitingAdmission(workId: string): boolean {
    const intent = this.byWorkId(workId);
    return (
      !intent ||
      ((intent.state === "ready" || intent.state === "capacity-waiting") &&
        !intent.threadId)
    );
  }

  /** Whether any execution bound to the assignment got past waiting for admission. */
  assignmentHasStartedExecution(assignmentId: string): boolean {
    return (
      this.db
        .prepare(`SELECT 1 AS present FROM task_execution_bindings binding
          JOIN execution_intents intent ON intent.workId = binding.workId
          WHERE binding.assignmentId = ?
            AND (intent.state NOT IN ('ready','capacity-waiting')
              OR intent.threadId IS NOT NULL)
          LIMIT 1`)
        .get(assignmentId) !== undefined
    );
  }

  latestCompletedAssignmentWork(assignmentId: string): string | undefined {
    const row = this.db
      .prepare(`SELECT binding.workId
      FROM task_execution_bindings binding
      JOIN execution_intents intent ON intent.workId = binding.workId
      JOIN task_work_revisions revision ON revision.workId = binding.workId
      JOIN assignment_conversations conversation
        ON conversation.assignmentId = binding.assignmentId
        AND conversation.revision = binding.conversationRevision
      WHERE binding.assignmentId = ? AND intent.state = 'completed'
        AND intent.threadId IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM task_work_revision_ambiguities ambiguous
          WHERE ambiguous.assignmentId = binding.assignmentId
            AND ambiguous.conversationRevision = binding.conversationRevision
        )
      ORDER BY revision.workRevision DESC LIMIT 1`)
      .get(z.string().uuid().parse(assignmentId)) as
      | { workId: string }
      | undefined;
    return row?.workId;
  }

  assignmentHasUnfinishedExecution(assignmentId: string): boolean {
    return (
      this.db
        .prepare(`SELECT 1 FROM task_execution_bindings binding
      JOIN execution_intents intent ON intent.workId = binding.workId
      WHERE binding.assignmentId = ?
        AND intent.state IN ('ready','capacity-waiting','held','submitting','running')
        AND NOT EXISTS (
          SELECT 1 FROM execution_request_refusals refusal
          WHERE refusal.workId = intent.workId
        ) LIMIT 1`)
        .get(z.string().uuid().parse(assignmentId)) !== undefined
    );
  }

  /**
   * Witness-only proof that an assignment request was refused before it ran: the exact held
   * request and intent still match their immutable refusal, and nothing records a turn,
   * writer admission, capacity reservation, pending effect or stop target. A refusal at
   * admission also records no thread or recovery identity; a pre-turn refusal may keep the
   * idle thread it bound and its turn-less recovery identity. It does not look at the
   * refusal's reasons or the work identity; admission applies again when the work is requeued.
   */
  /** No execution/binding/capture may have existed for this request-only refusal. */
  private uncapturedAssignmentRequest(workId: string) {
    if (!this.hasTurnRequests) return undefined;
    return this.db
      .prepare(`SELECT request.workId AS id, request.taskId, request.assignmentId,
      request.assignmentVersion, request.state, request.reason,
      (request.taskVersion <> task.version OR request.assignmentVersion <> assignment.version
        OR request.instructionsRevision <> assignment.instructionsRevision
        OR request.profileRevision <> assignment.profileRevision
        OR request.instructionsRevision <> project.instructionsRevision
        OR request.profileRevision <> profile.version) AS stale
      FROM turn_requests request
      JOIN domain_tasks task ON task.id=request.taskId AND task.projectId=request.projectId
      JOIN domain_assignments assignment ON assignment.id=request.assignmentId
        AND assignment.taskId=request.taskId AND assignment.projectId=request.projectId
      JOIN domain_projects project ON project.id=request.projectId
      JOIN profiles profile ON profile.id=assignment.profileId
      WHERE request.workId=? AND request.kind='assignment' AND request.draftTurn=0
        AND request.state IN ('queued','held')
        AND request.taskVersion IS NOT NULL AND request.assignmentVersion IS NOT NULL
        AND request.instructionsRevision IS NOT NULL AND request.profileRevision IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM execution_intents WHERE workId=request.workId)
        AND NOT EXISTS (SELECT 1 FROM task_execution_bindings WHERE workId=request.workId)
        AND NOT EXISTS (SELECT 1 FROM task_work_revisions WHERE workId=request.workId)
        AND NOT EXISTS (SELECT 1 FROM task_writer_admissions WHERE workId=request.workId)
        AND NOT EXISTS (SELECT 1 FROM execution_capacity_reservations WHERE workId=request.workId)
        AND NOT EXISTS (SELECT 1 FROM execution_recovery_identities WHERE workId=request.workId)
        AND NOT EXISTS (SELECT 1 FROM execution_recovery_observations WHERE workId=request.workId)
        AND NOT EXISTS (SELECT 1 FROM execution_recovery_receipts WHERE workId=request.workId)
        AND NOT EXISTS (SELECT 1 FROM execution_stop_targets WHERE workId=request.workId)
        AND NOT EXISTS (SELECT 1 FROM execution_pending_effects WHERE workId=request.workId AND state='pending')`)
      .get(workId) as
      | {
          id: string;
          taskId: string;
          assignmentId: string;
          assignmentVersion: number;
          state: string;
          reason: string | null;
          stale: number;
        }
      | undefined;
  }

  /** Refusal history is stable after later task edits; absence of execution is checked on every read. */
  requestOnlyRefusal(workId: string) {
    const request = this.uncapturedAssignmentRequest(workId);
    if (request?.state !== "held") return undefined;
    const refusal = this.db
      .prepare("SELECT reason FROM assignment_request_refusals WHERE workId=?")
      .get(workId) as { reason: string } | undefined;
    if (!refusal || request.reason !== refusal.reason) return undefined;
    return {
      id: request.id,
      taskId: request.taskId,
      assignmentId: request.assignmentId,
      assignmentVersion: request.assignmentVersion,
      draftTurn: 0,
      preTurn: false,
      refusalReason: refusal.reason,
    };
  }

  refuseUncapturedRevision(workId: string): boolean {
    return transaction(this.db, () => {
      if (this.requestOnlyRefusal(workId)) return true;
      const request = this.uncapturedAssignmentRequest(workId);
      if (!request?.stale || !workAcceptsWrites(this.db, workId)) return false;
      assertOwnedWorkWritable(this.db, workId);
      const reason =
        "Request refused: prepared against older task or assignment revisions and never ran. Start again when independent holds allow it.";
      this.db
        .prepare(
          "INSERT INTO assignment_request_refusals (workId,reason) VALUES (?,?)",
        )
        .run(workId, reason);
      this.db
        .prepare(
          "UPDATE turn_requests SET state='held',reason=? WHERE workId=?",
        )
        .run(reason, workId);
      if (!this.requestOnlyRefusal(workId))
        throw new Error("Request-only refusal proof changed");
      return true;
    });
  }

  /** Stale captures are terminal refusals only on the same no-admission proof used by Start again. */
  refuseStaleRevision(workId: string, reasons: string[]): boolean {
    if (this.refuseUncapturedRevision(workId)) return true;
    if (!this.hasTurnRequests || !workAcceptsWrites(this.db, workId))
      return false;
    const stale = reasons.filter((reason) =>
      [
        "task-revision-changed",
        "assignment-revision-changed",
        "assignment-instructions-changed",
        "assignment-profile-changed",
        "assignment-instructions-revision-stale",
        "assignment-profile-revision-stale",
      ].includes(reason),
    );
    if (!stale.length) return false;
    try {
      return transaction(this.db, () => {
        const intent = this.byWorkId(workId);
        const request = this.db
          .prepare(
            "SELECT kind,draftTurn,state FROM turn_requests WHERE workId=?",
          )
          .get(workId) as
          | { kind: string; draftTurn: number; state: string }
          | undefined;
        if (
          !intent ||
          !["ready", "capacity-waiting", "held"].includes(intent.state) ||
          intent.threadId !== null ||
          intent.turnId !== null ||
          request?.kind !== "assignment" ||
          request.draftTurn !== 0 ||
          !["queued", "held"].includes(request.state) ||
          this.db
            .prepare(`SELECT 1 FROM execution_recovery_observations WHERE workId=?
              UNION ALL SELECT 1 FROM execution_recovery_receipts WHERE workId=? LIMIT 1`)
            .get(workId, workId)
        )
          return false;
        const reason = `${refusedRevisionPrefix}${stale.join(", ")})`;
        this.db
          .prepare(
            "UPDATE execution_intents SET state='held',reason=? WHERE workId=?",
          )
          .run(reason, workId);
        this.db
          .prepare(
            "UPDATE turn_requests SET state='held',reason=? WHERE workId=?",
          )
          .run(reason, workId);
        this.db
          .prepare(
            "INSERT OR IGNORE INTO execution_request_refusals(workId,reason) VALUES (?,?)",
          )
          .run(workId, reason);
        this.db
          .prepare(
            "UPDATE execution_pending_effects SET state='settled',reason='Request refused before admission' WHERE workId=? AND effectKey='assignment-result'",
          )
          .run(workId);
        if (!this.refusedBeforeStart(workId))
          throw new PreTurnRefusalUnprovenError();
        return true;
      });
    } catch (error) {
      if (error instanceof PreTurnRefusalUnprovenError) return false;
      throw error;
    }
  }

  refusedBeforeStart(workId: string): boolean {
    return this.refusedBeforeStartRow(workId) !== undefined;
  }

  private refusedBeforeStartRow(workId: string) {
    const id = z.string().min(1).max(512).parse(workId);
    if (!this.hasTurnRequests) return undefined;
    const uncaptured = this.requestOnlyRefusal(id);
    if (uncaptured) return uncaptured;
    const row = this.db
      .prepare(`SELECT request.kind, request.draftTurn, request.taskId, request.projectId,
        request.assignmentId, request.taskVersion, request.assignmentVersion,
        request.instructionsRevision, request.profileRevision,
        request.state AS requestState, request.reason AS requestReason,
        intent.state AS intentState, intent.reason AS intentReason,
        intent.threadId, intent.turnId,
        binding.taskId AS bindingTaskId,
        binding.assignmentId AS bindingAssignmentId,
        binding.assignmentVersion AS bindingAssignmentVersion,
        binding.instructionsRevision AS bindingInstructionsRevision,
        binding.profileRevision AS bindingProfileRevision,
        refusal.reason AS refusalReason,
        preTurn.workId IS NOT NULL AS preTurnRefused,
        preTurn.threadId AS preTurnThreadId,
        EXISTS (SELECT 1 FROM task_writer_admissions admission
          WHERE admission.workId = intent.workId) AS hasWriterAdmission,
        EXISTS (SELECT 1 FROM execution_capacity_reservations capacity
          WHERE capacity.workId = intent.workId) AS hasCapacityReservation,
        -- A pre-turn refusal keeps the identity it was admitted with: no turn, its own thread.
        EXISTS (SELECT 1 FROM execution_recovery_identities recovery
          WHERE recovery.workId = intent.workId AND (preTurn.workId IS NULL
            OR recovery.turnId IS NOT NULL
            OR recovery.threadId IS NOT preTurn.threadId)) AS hasRecoveryIdentity,
        EXISTS (SELECT 1 FROM execution_pending_effects effect
          WHERE effect.workId = intent.workId AND effect.state = 'pending')
          AS hasPendingEffect,
        EXISTS (SELECT 1 FROM execution_stop_targets stop
          WHERE stop.workId = intent.workId) AS hasStopTarget
        FROM turn_requests request
        JOIN execution_intents intent ON intent.workId = request.workId
        JOIN task_execution_bindings binding ON binding.workId = intent.workId
        JOIN execution_request_refusals refusal ON refusal.workId = intent.workId
        LEFT JOIN execution_pre_turn_refusals preTurn ON preTurn.workId = intent.workId
        JOIN domain_tasks task ON task.id = request.taskId
          AND task.projectId = request.projectId
        JOIN domain_assignments assignment ON assignment.id = request.assignmentId
          AND assignment.taskId = request.taskId
          AND assignment.projectId = request.projectId
        WHERE request.workId = ?`)
      .get(id) as
      | {
          kind: string;
          draftTurn: number;
          taskId: string | null;
          projectId: string | null;
          assignmentId: string | null;
          taskVersion: number | null;
          assignmentVersion: number | null;
          instructionsRevision: number | null;
          profileRevision: number | null;
          requestState: string;
          requestReason: string | null;
          intentState: string;
          intentReason: string | null;
          threadId: string | null;
          turnId: string | null;
          bindingTaskId: string;
          bindingAssignmentId: string;
          bindingAssignmentVersion: number;
          bindingInstructionsRevision: number;
          bindingProfileRevision: number;
          refusalReason: string;
          preTurnRefused: number;
          preTurnThreadId: string | null;
          hasWriterAdmission: number;
          hasCapacityReservation: number;
          hasRecoveryIdentity: number;
          hasPendingEffect: number;
          hasStopTarget: number;
        }
      | undefined;
    if (
      row?.kind !== "assignment" ||
      !row.taskId ||
      !row.projectId ||
      !row.assignmentId ||
      row.taskVersion === null ||
      row.assignmentVersion === null ||
      row.instructionsRevision === null ||
      row.profileRevision === null ||
      row.requestState !== "held" ||
      row.intentState !== "held" ||
      !row.refusalReason ||
      row.requestReason !== row.refusalReason ||
      row.intentReason !== row.refusalReason ||
      row.bindingTaskId !== row.taskId ||
      row.bindingAssignmentId !== row.assignmentId ||
      row.bindingAssignmentVersion !== row.assignmentVersion ||
      row.bindingInstructionsRevision !== row.instructionsRevision ||
      row.bindingProfileRevision !== row.profileRevision ||
      row.threadId !== (row.preTurnRefused ? row.preTurnThreadId : null) ||
      row.turnId !== null ||
      row.hasWriterAdmission !== 0 ||
      row.hasCapacityReservation !== 0 ||
      row.hasRecoveryIdentity !== 0 ||
      row.hasPendingEffect !== 0 ||
      row.hasStopTarget !== 0 ||
      (row.preTurnRefused
        ? !row.refusalReason.startsWith(preTurnRefusalPrefix)
        : !row.refusalReason.startsWith(refusedRevisionPrefix) ||
          !row.refusalReason.endsWith(")"))
    )
      return undefined;
    return {
      id,
      preTurn: row.preTurnRefused !== 0,
      draftTurn: row.draftTurn,
      taskId: row.taskId,
      assignmentId: row.assignmentId,
      assignmentVersion: row.assignmentVersion,
      refusalReason: row.refusalReason,
    };
  }

  /**
   * A revision refusal is ignorable only when it is `refusedBeforeStart`, its reasons are
   * the safe revision changes, and it identifies canonical initial work or a durable inbox
   * event. A draft turn refused before any turn was sent also qualifies: its message was
   * never delivered. Current assignment eligibility is checked by admission/delivery
   * withdrawal, not here, so this historical proof remains stable after later completion.
   */
  isNeverAdmittedRefusedAssignmentWork(workId: string): boolean {
    if (
      this.db
        .prepare(`SELECT 1 FROM sqlite_master
          WHERE type = 'table' AND name = 'coordination_inbox_events'`)
        .get() === undefined
    )
      return false;
    const row = this.refusedBeforeStartRow(workId);
    if (!row) return false;
    if (this.requestOnlyRefusal(workId)) return false;
    // A pre-turn refusal sent no turn: a draft turn's message was never delivered, so it is
    // given back like an admission refusal. Other work was admitted and is not withdrawn.
    if (row.preTurn) return row.draftTurn === 1;
    const id = row.id;
    const initial = id === `assignment:${row.assignmentId}:initial`;
    const refusal = row.refusalReason;
    const reasons = refusal.slice(refusedRevisionPrefix.length, -1).split(", ");
    // A refused draft turn is history on the same evidence; its stale task is the extra reason.
    // One that only resumes a conversation from the previous Codex home gives its message back
    // too, so a Draft task is not stranded; the Ready initial turn is refused the same way.
    if (row.draftTurn === 1)
      return (
        reasons.some(
          (reason) =>
            refusedAssignmentRevisionReasons.has(reason) ||
            reason === "task-revision-changed" ||
            reason === previousHarnessHomeMessage,
        ) &&
        reasons.every(
          (reason) =>
            safeRefusedAssignmentRevisionReasons.has(reason) ||
            reason === "task-revision-changed" ||
            reason === previousHarnessHomeMessage,
        )
      );
    if (
      reasons.length === 0 ||
      !reasons.some(
        (reason) =>
          refusedAssignmentRevisionReasons.has(reason) ||
          (initial && reason === "task-revision-changed"),
      ) ||
      reasons.some(
        (reason) =>
          !safeRefusedAssignmentRevisionReasons.has(reason) &&
          !(initial && reason === "task-revision-changed"),
      )
    )
      return false;

    if (initial) return true;

    const eventPrefix = `assignment:${row.assignmentId}:v${row.assignmentVersion}:inbox:`;
    if (!id.startsWith(eventPrefix)) return false;
    const eventId = id.slice(eventPrefix.length);
    if (!z.string().uuid().safeParse(eventId).success) return false;
    return (
      this.db
        .prepare(`SELECT 1 FROM coordination_inbox_events event
          WHERE event.eventId = ? AND event.taskId = ?
            AND event.recipientAssignmentId = ? LIMIT 1`)
        .get(eventId, row.taskId, row.assignmentId) !== undefined
    );
  }

  /** Rebuild only the recognized receipt schema without changing legacy material. */
  private migrateRuntimeRetention(): void {
    if (
      this.db
        .prepare(
          "SELECT 1 FROM runtime_retention_migrations WHERE migrationId = ?",
        )
        .get("runtime-retention-v1")
    ) {
      this.migrateRuntimeFailureEvidence();
      return;
    }
    transaction(this.db, () => {
      if (
        !this.db
          .prepare(
            "SELECT 1 FROM runtime_retention_migrations WHERE migrationId = ?",
          )
          .get("runtime-retention-v1")
      ) {
        this.db.exec(`INSERT INTO runtime_terminal_evidence
          (threadId, turnId, firstStatus, conflicted, workId,
            firstRuntimeGeneration, lastRuntimeGeneration,
            firstObservedAt, lastObservedAt)
          SELECT threadId, turnId, NULL,
            CASE WHEN COUNT(*) = 1 THEN 0 ELSE 1 END,
            CASE WHEN COUNT(*) = 1 THEN MIN(workId) ELSE NULL END,
            NULL, NULL, NULL, NULL
          FROM execution_intents
          WHERE threadId IS NOT NULL AND turnId IS NOT NULL
          GROUP BY threadId, turnId;
          INSERT OR IGNORE INTO runtime_thread_qualification (threadId)
          SELECT DISTINCT threadId FROM execution_intents
          WHERE threadId IS NOT NULL;
          INSERT INTO runtime_retention_migrations (migrationId)
          VALUES ('runtime-retention-v1')`);
      }
    });
    this.migrateRuntimeFailureEvidence();
  }

  private migrateRuntimeFailureEvidence(): void {
    transaction(this.db, () => {
      const columns = this.db
        .prepare("PRAGMA table_info(runtime_terminal_evidence)")
        .all() as Array<{ name: string }>;
      if (!columns.some(({ name }) => name === "failureEvidence"))
        this.db.exec(
          "ALTER TABLE runtime_terminal_evidence ADD COLUMN failureEvidence TEXT",
        );
      // Operator reads look up a work's latest terminal turn.
      this.db.exec(
        "CREATE INDEX IF NOT EXISTS runtime_terminal_evidence_work_idx ON runtime_terminal_evidence(workId, lastObservedAt)",
      );
      this.db
        .prepare(
          "INSERT OR IGNORE INTO runtime_retention_migrations (migrationId) VALUES (?)",
        )
        .run("runtime-retention-v2-failure-evidence");
    });
  }

  private noteBoundRuntimeTurn(id: string, turnId: string): void {
    const row = this.db
      .prepare("SELECT workId, threadId FROM execution_intents WHERE id = ?")
      .get(id) as { workId: string; threadId: string | null } | undefined;
    if (!row?.threadId) return;
    const evidence = this.db
      .prepare(
        "SELECT * FROM runtime_terminal_evidence WHERE threadId = ? AND turnId = ?",
      )
      .get(row.threadId, turnId);
    if (evidence === undefined) return;
    const parsed = parseRuntimeTerminalEvidence(evidence);
    // Another harness's evidence never marks this work; it stays conflicted.
    if (parsed.harness !== this.workHarness(row.workId)) {
      this.db
        .prepare(
          "UPDATE runtime_terminal_evidence SET conflicted = 1 WHERE threadId = ? AND turnId = ?",
        )
        .run(row.threadId, turnId);
      return;
    }
    const matches = this.db
      .prepare(
        "SELECT workId FROM execution_intents WHERE threadId = ? AND turnId = ? LIMIT 2",
      )
      .all(row.threadId, turnId) as Array<{ workId: string }>;
    const ambiguous = matches.length !== 1 || matches[0]?.workId !== row.workId;
    this.db
      .prepare(
        `UPDATE runtime_terminal_evidence SET
          workId = COALESCE(workId, ?), conflicted = CASE WHEN ? THEN 1 ELSE conflicted END
          WHERE threadId = ? AND turnId = ?`,
      )
      .run(row.workId, Number(ambiguous), row.threadId, turnId);
    this.db
      .prepare(`UPDATE execution_recovery_identities SET terminalEvidenceObserved = 1
        WHERE workId = ? AND threadId = ? AND turnId = ?`)
      .run(row.workId, row.threadId, turnId);
    if (parsed.workId !== null && parsed.workId !== row.workId)
      this.db
        .prepare(
          "UPDATE runtime_terminal_evidence SET conflicted = 1 WHERE threadId = ? AND turnId = ?",
        )
        .run(row.threadId, turnId);
    this.recordWorkspaceTurnEnd(row.threadId, turnId);
  }

  private recordWorkspaceTurnEnd(threadId: string, turnId: string): void {
    const raw = this.db
      .prepare(
        "SELECT * FROM runtime_terminal_evidence WHERE threadId=? AND turnId=?",
      )
      .get(threadId, turnId);
    if (!raw) return;
    const evidence = parseRuntimeTerminalEvidence(raw);
    if (
      !evidence.conflicted &&
      evidence.workId &&
      evidence.firstStatus &&
      evidence.firstObservedAt !== null
    )
      initializedWorkspaceLifecycle(this.db)?.recordTurnEnd(
        evidence.workId,
        threadId,
        turnId,
        evidence.firstObservedAt,
      );
  }

  /** Bounded failure classification of a work's latest terminal turn when it failed, else null. */
  terminalFailure(workId: string): {
    classification: "transient" | "permanent" | "unknown";
    reasonCode: string;
  } | null {
    const row = this.db
      .prepare(
        "SELECT * FROM runtime_terminal_evidence WHERE workId = ? AND firstStatus IS NOT NULL ORDER BY lastObservedAt DESC LIMIT 1",
      )
      .get(workId) as { firstStatus?: unknown } | undefined;
    if (row?.firstStatus !== "failed") return null;
    const unknown = {
      classification: "unknown",
      reasonCode: "unknown",
    } as const;
    try {
      const failure = parseRuntimeTerminalEvidence(row).failure;
      return failure
        ? {
            classification: failure.classification,
            reasonCode: /^[A-Za-z0-9_.:-]{1,64}$/.test(failure.reasonCode)
              ? failure.reasonCode
              : "unknown",
          }
        : unknown;
    } catch {
      return unknown;
    }
  }

  runtimeTerminal(
    threadId: string,
    turnId: string,
    runtimeGeneration: string,
  ): RuntimeTerminalEvidence | null {
    const key = {
      threadId: z.string().min(1).max(512).parse(threadId),
      turnId: z.string().min(1).max(512).parse(turnId),
      runtimeGeneration: z.string().min(1).max(128).parse(runtimeGeneration),
    };
    const row = this.db
      .prepare(
        "SELECT * FROM runtime_terminal_evidence WHERE threadId = ? AND turnId = ?",
      )
      .get(key.threadId, key.turnId);
    if (row === undefined) {
      const matches = this.db
        .prepare(`SELECT identity.runtimeGeneration,
          identity.terminalEvidenceObserved
          FROM execution_intents intent
          LEFT JOIN execution_recovery_identities identity
            ON identity.workId = intent.workId
          WHERE intent.threadId = ? AND intent.turnId = ? LIMIT 2`)
        .all(key.threadId, key.turnId) as Array<{
        runtimeGeneration: string | null;
        terminalEvidenceObserved: number | null;
      }>;
      if (
        matches.length > 0 &&
        (matches.length !== 1 ||
          matches[0]?.runtimeGeneration !== key.runtimeGeneration ||
          matches[0]?.terminalEvidenceObserved !== 0)
      )
        throw new Error(
          "Runtime terminal evidence is missing for a bound turn",
        );
      return null;
    }
    const evidence = parseRuntimeTerminalEvidence(row);
    const matches = this.db
      .prepare(`SELECT intent.workId, identity.runtimeGeneration,
        identity.terminalEvidenceObserved
        FROM execution_intents intent
        LEFT JOIN execution_recovery_identities identity
          ON identity.workId = intent.workId
        WHERE intent.threadId = ? AND intent.turnId = ? LIMIT 2`)
      .all(key.threadId, key.turnId) as Array<{
      workId: string;
      runtimeGeneration: string | null;
      terminalEvidenceObserved: number | null;
    }>;
    if (matches.length > 1)
      throw new Error("Runtime terminal binding is ambiguous");
    if (
      (matches.length === 1 && evidence.workId !== matches[0]?.workId) ||
      (matches.length === 1 && evidence.workId === null) ||
      (matches.length === 0 && evidence.workId !== null) ||
      (matches.length === 1 &&
        evidence.firstStatus !== null &&
        matches[0]?.terminalEvidenceObserved !== 1)
    )
      throw new Error("Runtime terminal evidence binding is inconsistent");
    return evidence;
  }

  runtimeTerminalForWait(
    threadId: string,
    turnId: string,
    runtimeGeneration: string,
  ): RuntimeTerminalEvidence | null {
    const evidence = this.runtimeTerminal(threadId, turnId, runtimeGeneration);
    if (evidence) {
      if (evidence.workId === null)
        throw new Error("Runtime terminal evidence is not bound to work");
      return evidence;
    }
    this.assertRuntimeTerminalCanWait(threadId, turnId, runtimeGeneration);
    return null;
  }

  private assertRuntimeTerminalCanWait(
    threadId: string,
    turnId: string,
    runtimeGeneration: string,
  ): void {
    const rows = this.db
      .prepare(`SELECT intent.workId, identity.runtimeGeneration,
        identity.terminalEvidenceObserved
        FROM execution_intents intent
        LEFT JOIN execution_recovery_identities identity
          ON identity.workId = intent.workId
        WHERE intent.threadId = ? AND intent.turnId = ? LIMIT 2`)
      .all(threadId, turnId) as Array<{
      workId: string;
      runtimeGeneration: string | null;
      terminalEvidenceObserved: number | null;
    }>;
    if (
      rows.length !== 1 ||
      rows[0]?.runtimeGeneration !== runtimeGeneration ||
      rows[0]?.terminalEvidenceObserved !== 0
    )
      throw new Error("Runtime terminal evidence is missing for a bound turn");
  }

  recordRuntimeTerminal(
    input: RuntimeTerminalObservation,
    harness: ExecutionHarness = defaultExecutionHarness,
  ): RuntimeTerminalEvidence {
    const frozen = this.db
      .prepare(
        "SELECT workId FROM execution_intents WHERE threadId=? AND turnId=?",
      )
      .all(input.threadId, input.turnId) as { workId: string }[];
    if (frozen.some((row) => !workAcceptsWrites(this.db, row.workId))) {
      const prior = this.db
        .prepare(
          "SELECT * FROM runtime_terminal_evidence WHERE threadId=? AND turnId=?",
        )
        .get(input.threadId, input.turnId);
      if (prior) return parseRuntimeTerminalEvidence(prior);
      throw new ProjectArchivedError();
    }
    const executionHarness = executionHarnessSchema.parse(harness);
    const value = z
      .object({
        threadId: z.string().min(1).max(512),
        turnId: z.string().min(1).max(512),
        status: z.enum(["completed", "failed"]),
        runtimeGeneration: z.string().min(1).max(128),
        failure: runtimeTerminalFailureEvidenceSchema.optional(),
      })
      .strict()
      .parse(input);
    if (value.status === "completed" && value.failure !== undefined)
      throw new Error("Completed terminal cannot carry failure evidence");
    const failureEvidence =
      value.status === "failed"
        ? JSON.stringify(
            value.failure ?? {
              classification: "unknown",
              reasonCode: "unknown",
              source: "missing",
              harnessRetries: null,
            },
          )
        : null;
    const observedAt = Date.now();
    if (!Number.isSafeInteger(observedAt) || observedAt < 0)
      throw new Error("Runtime terminal evidence timestamp unavailable");
    transaction(this.db, () => {
      const matches = this.db
        .prepare(
          `SELECT intent.workId, identity.runtimeGeneration,
            identity.terminalEvidenceObserved
          FROM execution_intents intent
          LEFT JOIN execution_recovery_identities identity ON identity.workId = intent.workId
          WHERE intent.threadId = ? AND intent.turnId = ? LIMIT 2`,
        )
        .all(value.threadId, value.turnId) as Array<{
        workId: string;
        runtimeGeneration: string | null;
        terminalEvidenceObserved: number | null;
      }>;
      const workId = matches.length === 1 ? (matches[0]?.workId ?? null) : null;
      const ambiguous = matches.length > 1;
      const rawPrior = this.db
        .prepare(
          "SELECT * FROM runtime_terminal_evidence WHERE threadId = ? AND turnId = ?",
        )
        .get(value.threadId, value.turnId);
      if (rawPrior === undefined) {
        if (matches.length > 0 && matches.length !== 1)
          throw new Error("Runtime terminal binding is ambiguous");
        if (
          matches.length === 1 &&
          (matches[0]?.runtimeGeneration !== value.runtimeGeneration ||
            matches[0]?.terminalEvidenceObserved !== 0)
        )
          throw new Error(
            "Runtime terminal evidence is missing for a bound turn",
          );
        this.db
          .prepare(`INSERT INTO runtime_terminal_evidence
            (threadId, turnId, firstStatus, conflicted, workId,
              firstRuntimeGeneration, lastRuntimeGeneration,
              firstObservedAt, lastObservedAt, failureEvidence, harness)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(
            value.threadId,
            value.turnId,
            value.status,
            Number(ambiguous),
            workId,
            value.runtimeGeneration,
            value.runtimeGeneration,
            observedAt,
            observedAt,
            failureEvidence,
            executionHarness,
          );
        if (matches.length === 1) {
          const marked = this.db
            .prepare(`UPDATE execution_recovery_identities
              SET terminalEvidenceObserved = 1
              WHERE workId = ? AND runtimeGeneration = ?
                AND terminalEvidenceObserved = 0`)
            .run(workId, value.runtimeGeneration) as { changes: number };
          if (marked.changes !== 1)
            throw new Error("Runtime terminal evidence binding changed");
        }
      } else {
        const prior = parseRuntimeTerminalEvidence(rawPrior);
        if (prior.harness !== executionHarness)
          throw new Error("Runtime terminal evidence harness conflicts");
        const bindingMismatch =
          (matches.length > 1 && prior.workId !== null) ||
          (workId !== null && prior.workId !== null && workId !== prior.workId);
        const conflict =
          prior.conflicted ||
          prior.firstStatus === null ||
          prior.firstStatus !== value.status ||
          ambiguous ||
          bindingMismatch;
        this.db
          .prepare(`UPDATE runtime_terminal_evidence SET
            conflicted = ?, workId = COALESCE(workId, ?),
            lastRuntimeGeneration = ?, lastObservedAt = ?
            WHERE threadId = ? AND turnId = ?`)
          .run(
            Number(conflict),
            workId,
            value.runtimeGeneration,
            observedAt,
            value.threadId,
            value.turnId,
          );
        if (matches.length === 1 && workId !== null)
          this.db
            .prepare(`UPDATE execution_recovery_identities
              SET terminalEvidenceObserved = 1
              WHERE workId = ? AND threadId = ? AND turnId = ?`)
            .run(workId, value.threadId, value.turnId);
      }
      this.recordWorkspaceTurnEnd(value.threadId, value.turnId);
    });
    const record = this.db
      .prepare(
        "SELECT * FROM runtime_terminal_evidence WHERE threadId = ? AND turnId = ?",
      )
      .get(value.threadId, value.turnId);
    if (record === undefined)
      throw new Error("Runtime terminal evidence is unavailable");
    return parseRuntimeTerminalEvidence(record);
  }

  /** The skill plugins a turn ran with, as digests; no path is recorded. */
  recordTurnSkillPlugins(
    workId: string,
    turnId: string,
    plugins: readonly TurnPlugin[],
  ): void {
    assertOwnedWorkWritable(this.db, workId);
    this.db
      .prepare(
        "INSERT OR IGNORE INTO execution_turn_skill_plugins (workId, turnId, plugins) VALUES (?, ?, ?)",
      )
      .run(
        z.string().min(1).max(512).parse(workId),
        z.string().min(1).max(512).parse(turnId),
        JSON.stringify(turnPluginsSchema.parse(plugins)),
      );
  }

  /** The recorded plugins of the execution's turn; empty when it ran with none. */
  turnSkillPlugins(workId: string): TurnPlugin[] {
    const row = this.db
      .prepare(
        "SELECT plugins FROM execution_turn_skill_plugins WHERE workId = ? ORDER BY rowid DESC LIMIT 1",
      )
      .get(z.string().min(1).max(512).parse(workId)) as
      | { plugins: string }
      | undefined;
    return row ? turnPluginsSchema.parse(JSON.parse(row.plugins)) : [];
  }

  private assertThreadWritable(threadId: string): void {
    const rows = this.db
      .prepare("SELECT workId FROM execution_intents WHERE threadId=?")
      .all(threadId) as { workId: string }[];
    for (const row of rows) assertOwnedWorkWritable(this.db, row.workId);
  }

  registerRuntimeThreadTools(
    threadId: string,
    toolDigest: string,
    harness: ExecutionHarness = defaultExecutionHarness,
  ): void {
    this.assertThreadWritable(threadId);
    const executionHarness = executionHarnessSchema.parse(harness);
    const id = z.string().min(1).max(512).parse(threadId);
    const digest = z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .parse(toolDigest);
    const inserted = this.db
      .prepare(
        "INSERT OR IGNORE INTO runtime_thread_qualification (threadId, toolDigest, harness, codexHome) VALUES (?, ?, ?, ?)",
      )
      .run(id, digest, executionHarness, nativeHarnessHome) as {
      changes: number;
    };
    if (inserted.changes === 0) {
      const existing = this.runtimeThreadQualification(id);
      if (
        !existing ||
        existing.toolDigest !== digest ||
        existing.harness !== executionHarness
      )
        throw new Error("Runtime thread tool baseline conflicts");
    }
  }

  runtimeThreadQualification(
    threadId: string,
  ): RuntimeThreadQualification | null {
    const row = this.db
      .prepare(
        "SELECT threadId, toolDigest, codexVersion, executableHash, model, modelProvider, reasoningEffort, serviceTier, developerInstructionsDigest, harness, codexHome FROM runtime_thread_qualification WHERE threadId = ?",
      )
      .get(z.string().min(1).max(512).parse(threadId));
    return row === undefined
      ? null
      : runtimeThreadQualificationSchema.parse(row);
  }

  recordRuntimeThreadQualification(
    input: RuntimeThreadQualificationEvidence,
  ): void {
    const value = z
      .object({
        threadId: z.string().min(1).max(512),
        toolDigest: z.string().regex(/^[a-f0-9]{64}$/),
        codexVersion: z.string().min(1).max(128),
        executableHash: z.string().regex(/^[a-f0-9]{64}$/),
        model: z.string().min(1).max(256),
        modelProvider: z.string().min(1).max(256),
        reasoningEffort: z.string().max(128).nullable(),
        serviceTier: z.string().max(128).nullable(),
        developerInstructionsDigest: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .strict()
      .parse(input);
    this.assertThreadWritable(value.threadId);
    const prior = this.runtimeThreadQualification(value.threadId);
    if (!prior || prior.toolDigest !== value.toolDigest)
      throw new Error("Runtime thread tool baseline unavailable");
    const qualification = {
      codexVersion: value.codexVersion,
      executableHash: value.executableHash,
      model: value.model,
      modelProvider: value.modelProvider,
      reasoningEffort: value.reasoningEffort,
      serviceTier: value.serviceTier,
      developerInstructionsDigest: value.developerInstructionsDigest,
    };
    const existing = {
      codexVersion: prior.codexVersion,
      executableHash: prior.executableHash,
      model: prior.model,
      modelProvider: prior.modelProvider,
      reasoningEffort: prior.reasoningEffort,
      serviceTier: prior.serviceTier,
      developerInstructionsDigest: prior.developerInstructionsDigest,
    };
    if (Object.values(existing).some((field) => field !== null)) {
      if (JSON.stringify(existing) !== JSON.stringify(qualification))
        throw new Error("Runtime thread qualification baseline conflicts");
      return;
    }
    this.db
      .prepare(`UPDATE runtime_thread_qualification SET
        codexVersion = ?, executableHash = ?, model = ?, modelProvider = ?,
        reasoningEffort = ?, serviceTier = ?, developerInstructionsDigest = ?
        WHERE threadId = ? AND toolDigest = ? AND codexVersion IS NULL`)
      .run(
        value.codexVersion,
        value.executableHash,
        value.model,
        value.modelProvider,
        value.reasoningEffort,
        value.serviceTier,
        value.developerInstructionsDigest,
        value.threadId,
        value.toolDigest,
      );
    const after = this.runtimeThreadQualification(value.threadId);
    if (
      !after ||
      JSON.stringify(after) !==
        JSON.stringify({
          threadId: value.threadId,
          toolDigest: value.toolDigest,
          ...qualification,
          harness: prior.harness,
          codexHome: prior.codexHome,
        })
    )
      throw new Error("Runtime thread qualification could not be persisted");
  }

  /**
   * Converts reason-text uncertain interrupts into typed `uncertain` state.
   * Forward-only: builds that predate `uncertain` cannot parse migrated rows.
   */
  private migrateStopInterruptState(): void {
    const stored = this.db
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='execution_stop_targets'",
      )
      .get() as { sql: string };
    if (stored.sql.includes("'uncertain'")) return;
    transaction(this.db, () => {
      const columns =
        "taskId, workId, threadId, turnId, interruptState, terminalState, reason, requestedAt";
      this.db.exec(
        `CREATE TABLE execution_stop_targets_typed ${stopTargetColumns}`,
      );
      this.db
        .prepare(`INSERT INTO execution_stop_targets_typed (${columns})
          SELECT taskId, workId, threadId, turnId,
            CASE WHEN interruptState = 'failed' AND reason = ? THEN 'uncertain' ELSE interruptState END,
            terminalState,
            CASE WHEN interruptState = 'failed' AND reason IN (?, ?) THEN NULL ELSE reason END,
            requestedAt
          FROM execution_stop_targets`)
        .run(
          legacyUncertainInterruptReason,
          legacyUncertainInterruptReason,
          legacyFailedInterruptReason,
        );
      this.db.exec(`DROP TABLE execution_stop_targets;
        ALTER TABLE execution_stop_targets_typed RENAME TO execution_stop_targets;`);
      if (this.db.prepare("PRAGMA foreign_key_check").all().length)
        throw new Error("Stop target migration broke a foreign key");
    });
  }

  /** Converts only the known legacy Stop reason, once, while preserving display text. */
  private migrateTaskStopHoldKind(): void {
    const hasTurnRequests =
      this.db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='turn_requests'",
        )
        .get() !== undefined;
    const tables = ["task_writer_holds", "execution_intents"];
    if (hasTurnRequests) tables.push("turn_requests");
    const tablesMissingHoldKind = tables.filter(
      (table) =>
        !(
          this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
            name: string;
          }>
        ).some(({ name }) => name === "holdKind"),
    );
    const holdColumns = this.db
      .prepare("PRAGMA table_info(task_writer_holds)")
      .all() as Array<{ name: string; pk: number }>;
    const taskIdPrimaryKey =
      holdColumns.filter(({ pk }) => pk > 0).length === 1 &&
      holdColumns.find(({ name }) => name === "taskId")?.pk === 1;
    const holdKindIndex = this.db
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type='index' AND name='task_writer_holds_task_kind'",
      )
      .get() as { sql: string } | undefined;
    const indexSql = holdKindIndex?.sql
      ?.toLowerCase()
      .replaceAll('"', "")
      .replaceAll(/\s/g, "");
    if (
      tablesMissingHoldKind.length === 0 &&
      !taskIdPrimaryKey &&
      indexSql?.includes("coalesce(holdkind,'unknown')")
    )
      return;

    transaction(this.db, () => {
      for (const table of tablesMissingHoldKind)
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN holdKind TEXT
          CHECK(holdKind IS NULL OR holdKind = 'operator-stop')`);
      if (tablesMissingHoldKind.includes("task_writer_holds"))
        this.db.exec(`UPDATE task_writer_holds SET holdKind = 'operator-stop'
          WHERE reason = 'Task stopped'`);
      if (tablesMissingHoldKind.includes("execution_intents"))
        this.db.exec(`UPDATE execution_intents SET holdKind = 'operator-stop'
          WHERE reason = 'Task stopped' AND EXISTS (
          SELECT 1 FROM task_execution_bindings binding
          JOIN task_writer_holds hold ON hold.taskId = binding.taskId
          WHERE binding.workId = execution_intents.workId
            AND hold.holdKind = 'operator-stop'
        )`);
      if (tablesMissingHoldKind.includes("turn_requests"))
        this.db.exec(`UPDATE turn_requests SET holdKind = 'operator-stop'
          WHERE reason = 'Task stopped' AND EXISTS (
            SELECT 1 FROM task_execution_bindings binding
            JOIN task_writer_holds hold ON hold.taskId = binding.taskId
            WHERE binding.workId = turn_requests.workId
              AND hold.holdKind = 'operator-stop'
          )`);

      // Earlier schemas keyed this table only by taskId, which prevented an
      // independent ownership hold and operator Stop from coexisting. Rebuild
      // the table transactionally while preserving every stored row and its
      // display reason, then enforce one row per task and hold kind. This also
      // runs for the already-typed schema introduced before this migration.
      const currentHoldColumns = this.db
        .prepare("PRAGMA table_info(task_writer_holds)")
        .all() as Array<{ name: string; pk: number }>;
      const stillHasTaskIdPrimaryKey =
        currentHoldColumns.filter(({ pk }) => pk > 0).length === 1 &&
        currentHoldColumns.find(({ name }) => name === "taskId")?.pk === 1;
      if (stillHasTaskIdPrimaryKey) {
        this.db.exec("DROP INDEX IF EXISTS task_writer_holds_task_kind");
        this.db.exec(`CREATE TABLE task_writer_holds_rebuild (
          taskId TEXT, reason TEXT NOT NULL,
          holdKind TEXT CHECK(holdKind IS NULL OR holdKind = 'operator-stop')
        )`);
        this.db.exec(`INSERT INTO task_writer_holds_rebuild (taskId, reason, holdKind)
          SELECT taskId, reason, holdKind FROM task_writer_holds`);
        this.db.exec("DROP TABLE task_writer_holds");
        this.db.exec(
          "ALTER TABLE task_writer_holds_rebuild RENAME TO task_writer_holds",
        );
      }
      this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS task_writer_holds_task_kind
        ON task_writer_holds(taskId, COALESCE(holdKind, 'unknown'))`);
    });
  }

  private migratePreTurnReceipts(): void {
    const columns = this.db
      .prepare("PRAGMA table_info(execution_recovery_receipts)")
      .all() as Array<{ name: string; notnull: number }>;
    const stored = this.db
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='execution_recovery_receipts'",
      )
      .get() as { sql: string };
    const normalize = (sql: string) =>
      sql
        .replace(
          /"execution_recovery_receipts"/g,
          "execution_recovery_receipts",
        )
        .split(/('(?:[^']|'')*')/)
        .map((part) =>
          part.startsWith("'") ? part : part.replace(/\s+/g, "").toUpperCase(),
        )
        .join("");
    const current = `CREATE TABLE execution_recovery_receipts ${recoveryReceiptColumns}`;
    const legacy = current
      .replace("threadId TEXT,", "threadId TEXT NOT NULL,")
      .replace("turnId TEXT,", "turnId TEXT NOT NULL,");
    const names = [
      "id",
      "workId",
      "workRevision",
      "requestSequence",
      "threadId",
      "turnId",
      "processId",
      "processStartedAt",
      "bootId",
      "terminationMethod",
      "terminationVerifiedAt",
      "effectsState",
      "workspaceDisposition",
      "createdAt",
    ];
    if (
      ![normalize(current), normalize(legacy)].includes(
        normalize(stored.sql),
      ) ||
      JSON.stringify(columns.map((c) => c.name)) !== JSON.stringify(names) ||
      this.db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE tbl_name='execution_recovery_receipts' AND type IN ('index','trigger') AND sql IS NOT NULL",
        )
        .get()
    )
      throw new Error(
        "Unrecognized recovery receipt schema; migration refused",
      );
    if (
      columns.some(
        (c) =>
          (c.name === "threadId" || c.name === "turnId") && c.notnull === 1,
      )
    ) {
      const foreignKeys = (
        this.db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number }
      ).foreign_keys;
      this.db.exec("PRAGMA foreign_keys = OFF");
      let started = false;
      try {
        this.db.exec("BEGIN IMMEDIATE");
        started = true;
        this.db.exec(`CREATE TABLE execution_recovery_receipts_nullable ${recoveryReceiptColumns};
          INSERT INTO execution_recovery_receipts_nullable SELECT * FROM execution_recovery_receipts;
          DROP TABLE execution_recovery_receipts;
          ALTER TABLE execution_recovery_receipts_nullable RENAME TO execution_recovery_receipts;`);
        if (this.db.prepare("PRAGMA foreign_key_check").all().length)
          throw new Error("Pre-turn receipt migration broke a foreign key");
        this.db.exec("COMMIT");
        started = false;
      } catch (error) {
        if (started) this.db.exec("ROLLBACK");
        throw error;
      } finally {
        this.db.exec(`PRAGMA foreign_keys = ${foreignKeys}`);
      }
    }
    this.db.exec(`CREATE TABLE IF NOT EXISTS execution_pre_turn_rejections (
      id TEXT PRIMARY KEY, workId TEXT NOT NULL UNIQUE REFERENCES execution_intents(workId),
      source TEXT NOT NULL CHECK(source IN ('runtime','operator-adopted')),
      contextMaterial TEXT NOT NULL, evidenceMaterial TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS execution_pre_turn_receipts (
      receiptId TEXT PRIMARY KEY REFERENCES execution_recovery_receipts(id),
      workId TEXT NOT NULL UNIQUE REFERENCES execution_intents(workId),
      witnessId TEXT NOT NULL UNIQUE REFERENCES execution_pre_turn_rejections(id), witnessMaterial TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS execution_no_turn_submissions (
      id TEXT PRIMARY KEY, workId TEXT NOT NULL UNIQUE REFERENCES execution_intents(workId),
      contextMaterial TEXT NOT NULL, evidenceMaterial TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS execution_no_turn_receipts (
      receiptId TEXT PRIMARY KEY REFERENCES execution_recovery_receipts(id),
      workId TEXT NOT NULL UNIQUE REFERENCES execution_intents(workId),
      witnessId TEXT NOT NULL UNIQUE REFERENCES execution_no_turn_submissions(id), witnessMaterial TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS execution_pre_turn_commands (
      commandKey TEXT PRIMARY KEY, scope TEXT NOT NULL, payloadMaterial TEXT NOT NULL, result TEXT NOT NULL
    );`);
  }

  preTurnCommandReplay(
    scope: string,
    command: { key: string },
  ): Record<string, string | number> | undefined {
    const row = this.db
      .prepare(
        "SELECT scope,payloadMaterial,result FROM execution_pre_turn_commands WHERE commandKey = ?",
      )
      .get(command.key) as
      | { scope: string; payloadMaterial: string; result: string }
      | undefined;
    if (!row) return undefined;
    if (
      row.scope !== scope ||
      row.payloadMaterial !== canonicalMaterial(command)
    )
      throw new RecoveryRejectedError(
        "Pre-turn command key was reused with different material",
      );
    return JSON.parse(row.result) as Record<string, string | number>;
  }
  /** One recorded recovery command by key, for read-only receipt readback. */
  preTurnCommandRecord(
    key: string,
  ): { scope: string; payloadMaterial: string; result: string } | undefined {
    return this.db
      .prepare(
        "SELECT scope,payloadMaterial,result FROM execution_pre_turn_commands WHERE commandKey = ?",
      )
      .get(key) as
      | { scope: string; payloadMaterial: string; result: string }
      | undefined;
  }
  private recordPreTurnCommand(
    scope: string,
    command: { key: string },
    result: unknown,
  ): void {
    const material = command as {
      workId?: string;
      assignmentId?: string;
      receipt?: { workId?: string };
    };
    const workId = material.workId ?? material.receipt?.workId;
    if (workId) assertOwnedWorkWritable(this.db, workId);
    if (material.assignmentId) {
      const owner = this.db
        .prepare("SELECT taskId FROM domain_assignments WHERE id=?")
        .get(material.assignmentId) as { taskId: string } | undefined;
      if (owner) assertOwnedTaskWritable(this.db, owner.taskId);
    }
    this.db
      .prepare(
        "INSERT INTO execution_pre_turn_commands (commandKey,scope,payloadMaterial,result) VALUES (?,?,?,?)",
      )
      .run(
        command.key,
        scope,
        canonicalMaterial(command),
        JSON.stringify(result),
      );
  }
  private preTurnContext(
    workId: string,
  ): Record<string, string | number | null> | undefined {
    if (!this.hasTurnRequests) return undefined;
    return this.db
      .prepare(`SELECT request.workId, revision.workRevision, request.sequence AS requestSequence,
      request.taskId, request.projectId, request.assignmentId, request.taskVersion, request.assignmentVersion,
      request.instructionsRevision, request.profileRevision, binding.conversationRevision,
      identity.processId, identity.processStartedAt, identity.bootId, intent.workspace,
      admission.sequence AS writerSequence, predecessor.workId AS predecessorWorkId,
      predecessor.threadId AS predecessorThreadId, predecessor.turnId AS predecessorTurnId
    FROM turn_requests request JOIN execution_intents intent ON intent.workId=request.workId
    JOIN execution_recovery_identities identity ON identity.workId=request.workId
    JOIN task_work_revisions revision ON revision.workId=request.workId
    JOIN task_execution_bindings binding ON binding.workId=request.workId
    JOIN task_writer_admissions admission ON admission.workId=request.workId
    JOIN execution_request_predecessors link ON link.workId=request.workId AND link.predecessorKnown=1
    JOIN execution_intents predecessor ON predecessor.workId=request.previousWorkId AND predecessor.workId=link.previousWorkId
    JOIN task_execution_bindings priorBinding ON priorBinding.workId=predecessor.workId
    WHERE request.workId=? AND request.kind='assignment'
      AND intent.state IN ('submitting','held','reconciled')
      AND intent.threadId IS NULL AND intent.turnId IS NULL AND identity.threadId IS NULL AND identity.turnId IS NULL
      AND identity.workRevision=revision.workRevision AND identity.requestSequence=request.sequence
      AND identity.processId IS NOT NULL AND identity.processStartedAt IS NOT NULL AND identity.bootId IS NOT NULL
      AND binding.taskId=request.taskId AND binding.assignmentId=request.assignmentId
      AND binding.assignmentVersion=request.assignmentVersion AND binding.instructionsRevision=request.instructionsRevision
      AND binding.profileRevision=request.profileRevision AND revision.assignmentId=request.assignmentId
      AND revision.conversationRevision=binding.conversationRevision AND admission.workspace=intent.workspace
      AND predecessor.state='completed' AND predecessor.threadId IS NOT NULL AND predecessor.turnId IS NOT NULL
      AND priorBinding.taskId=binding.taskId AND priorBinding.assignmentId=binding.assignmentId
      AND priorBinding.conversationRevision=binding.conversationRevision`)
      .get(workId) as Record<string, string | number | null> | undefined;
  }
  private noTurnContext(
    workId: string,
  ): Record<string, string | number | null> | undefined {
    if (!this.hasTurnRequests) return undefined;
    return this.db
      .prepare(`SELECT request.workId, revision.workRevision, request.sequence AS requestSequence,
      request.taskId, request.projectId, request.assignmentId, request.taskVersion, request.assignmentVersion,
      request.instructionsRevision, request.profileRevision, binding.conversationRevision,
      identity.processId, identity.processStartedAt, identity.bootId, intent.workspace,
      admission.sequence AS writerSequence, link.previousWorkId AS predecessorWorkId,
      link.predecessorKnown
    FROM turn_requests request JOIN execution_intents intent ON intent.workId=request.workId
    JOIN execution_recovery_identities identity ON identity.workId=request.workId
    JOIN task_work_revisions revision ON revision.workId=request.workId
    JOIN task_execution_bindings binding ON binding.workId=request.workId
    JOIN task_writer_admissions admission ON admission.workId=request.workId
    JOIN execution_request_predecessors link ON link.workId=request.workId AND link.predecessorKnown=1
    WHERE request.workId=? AND request.kind='assignment'
      AND intent.state IN ('submitting','held','reconciled')
      AND intent.threadId IS NULL AND intent.turnId IS NULL AND identity.threadId IS NULL AND identity.turnId IS NULL
      AND identity.workRevision=revision.workRevision AND identity.requestSequence=request.sequence
      AND identity.processId IS NOT NULL AND identity.processStartedAt IS NOT NULL AND identity.bootId IS NOT NULL
      AND binding.taskId=request.taskId AND binding.assignmentId=request.assignmentId
      AND binding.assignmentVersion=request.assignmentVersion AND binding.instructionsRevision=request.instructionsRevision
      AND binding.profileRevision=request.profileRevision AND revision.assignmentId=request.assignmentId
      AND revision.conversationRevision=binding.conversationRevision AND admission.workspace=intent.workspace
      AND request.previousWorkId IS NULL AND link.previousWorkId IS NULL`)
      .get(workId) as Record<string, string | number | null> | undefined;
  }
  /**
   * The exact identity each recovery command binds for one work, read with the same
   * joins the commands re-check; undefined when the work has no execution intent.
   */
  recoveryMaterial(workId: string):
    | {
        bound: RecoveryExecutionIdentity | undefined;
        preTurn: Record<string, string | number | null> | undefined;
        noTurn: Record<string, string | number | null> | undefined;
        intent: { state: string; reason: string | null };
        request: { state: string; reason: string | null } | undefined;
        assignmentId: string | null;
      }
    | undefined {
    const intent = this.db
      .prepare("SELECT state, reason FROM execution_intents WHERE workId=?")
      .get(workId) as { state: string; reason: string | null } | undefined;
    if (!intent) return undefined;
    const request = this.hasTurnRequests
      ? (this.db
          .prepare(
            "SELECT state, reason, assignmentId FROM turn_requests WHERE workId=?",
          )
          .get(workId) as
          | {
              state: string;
              reason: string | null;
              assignmentId: string | null;
            }
          | undefined)
      : undefined;
    return {
      bound: this.recoveryIdentity(workId),
      preTurn: this.preTurnContext(workId),
      noTurn: this.noTurnContext(workId),
      intent: { state: intent.state, reason: intent.reason },
      request: request && { state: request.state, reason: request.reason },
      assignmentId:
        this.taskBinding(workId)?.assignmentId ?? request?.assignmentId ?? null,
    };
  }
  /** What conversation replacement re-checks, read without changing anything. */
  replacementFacts(assignmentId: string) {
    const conversation = this.db
      .prepare(
        "SELECT revision FROM assignment_conversations WHERE assignmentId=?",
      )
      .get(assignmentId) as { revision: number } | undefined;
    return {
      conversationRevision: conversation?.revision ?? 1,
      unresolvedExecution: this.assignmentHasUnresolvedExecution(assignmentId),
    };
  }
  private noTurnWitnessForWork(workId: string):
    | {
        id: string;
        workId: string;
        contextMaterial: string;
        evidenceMaterial: string;
      }
    | undefined {
    const witness = this.db
      .prepare("SELECT * FROM execution_no_turn_submissions WHERE workId=?")
      .get(workId) as
      | {
          id: string;
          workId: string;
          contextMaterial: string;
          evidenceMaterial: string;
        }
      | undefined;
    const context = this.noTurnContext(workId);
    if (
      !witness ||
      !context ||
      canonicalMaterial(context) !== witness.contextMaterial
    )
      return undefined;
    try {
      const value = historicalNoTurnAdoptionSchema.parse(
        JSON.parse(witness.evidenceMaterial),
      );
      if (
        value.workId !== workId ||
        value.workRevision !== context.workRevision ||
        value.requestSequence !== context.requestSequence ||
        value.conversationRevision !== context.conversationRevision ||
        value.writerSequence !== context.writerSequence ||
        value.processIdentity.processId !== context.processId ||
        value.processIdentity.processStartedAt !== context.processStartedAt ||
        value.processIdentity.bootId !== context.bootId
      )
        return undefined;
      const replay = this.preTurnCommandReplay("adopt-no-turn", value);
      if (replay?.witnessId !== witness.id || replay.workId !== workId)
        return undefined;
      return witness;
    } catch {
      return undefined;
    }
  }
  private witnessForWork(workId: string):
    | {
        id: string;
        workId: string;
        source: "runtime" | "operator-adopted";
        contextMaterial: string;
        evidenceMaterial: string;
      }
    | undefined {
    const witness = this.db
      .prepare("SELECT * FROM execution_pre_turn_rejections WHERE workId=?")
      .get(workId) as
      | {
          id: string;
          workId: string;
          source: "runtime" | "operator-adopted";
          contextMaterial: string;
          evidenceMaterial: string;
        }
      | undefined;
    const context = this.preTurnContext(workId);
    if (
      !witness ||
      !context ||
      canonicalMaterial(context) !== witness.contextMaterial
    )
      return undefined;
    try {
      const evidence = JSON.parse(witness.evidenceMaterial);
      const value =
        witness.source === "runtime"
          ? archivedResumeRejectionSchema.parse(evidence)
          : historicalPreTurnAdoptionSchema.parse(evidence);
      const threadId =
        "threadId" in value ? value.threadId : value.predecessorThreadId;
      if (
        threadId !== context.predecessorThreadId ||
        value.processIdentity.processId !== context.processId ||
        value.processIdentity.processStartedAt !== context.processStartedAt ||
        value.processIdentity.bootId !== context.bootId
      )
        return undefined;
      if (witness.source === "operator-adopted") {
        const replay = this.preTurnCommandReplay(
          "adopt",
          value as HistoricalPreTurnAdoption,
        );
        if (replay?.witnessId !== witness.id || replay.workId !== workId)
          return undefined;
      }
      return witness;
    } catch {
      return undefined;
    }
  }
  capturePreTurnRejection(
    workId: string,
    rejection: ArchivedResumeRejection,
  ): boolean {
    const value = archivedResumeRejectionSchema.parse(rejection);
    return transaction(this.db, () => {
      const context = this.preTurnContext(workId);
      const intent = this.db
        .prepare("SELECT id,state FROM execution_intents WHERE workId=?")
        .get(workId) as { id: string; state: string } | undefined;
      if (
        !context ||
        intent?.state !== "submitting" ||
        value.threadId !== context.predecessorThreadId ||
        value.processIdentity.processId !== context.processId ||
        value.processIdentity.processStartedAt !== context.processStartedAt ||
        value.processIdentity.bootId !== context.bootId
      )
        return false;
      this.db
        .prepare(
          "INSERT INTO execution_pre_turn_rejections (id,workId,source,contextMaterial,evidenceMaterial) VALUES (?,?,'runtime',?,?)",
        )
        .run(
          randomUUID(),
          workId,
          canonicalMaterial(context),
          canonicalMaterial(value),
        );
      this.hold(intent.id, rejectedRequestHoldReason(value.error));
      return true;
    });
  }
  /** Recheck the distinct bound-turn or pre-turn proof on every use. */
  reconciledAssignmentProof(
    workId: string,
    /** Withdrawal only: an operator Stop alone does not hold the proof. */
    options: { allowOperatorStop?: boolean } = {},
  ): ReconciledAssignmentProof | undefined {
    if (!this.hasTurnRequests) return undefined;
    const row = this.db
      .prepare(`SELECT receipt.*, request.taskId, request.projectId,
        request.assignmentId, request.taskVersion, request.assignmentVersion,
        request.instructionsRevision, request.profileRevision,
        binding.conversationRevision, intent.workspace, admission.sequence AS writerSequence
      FROM execution_recovery_receipts receipt
      JOIN execution_intents intent ON intent.workId = receipt.workId
      JOIN turn_requests request ON request.workId = receipt.workId
      JOIN execution_recovery_identities identity ON identity.workId = receipt.workId
      JOIN task_execution_bindings binding ON binding.workId = receipt.workId
      JOIN task_work_revisions revision ON revision.workId = receipt.workId
      JOIN task_writer_admissions admission ON admission.workId = receipt.workId
      JOIN domain_tasks task ON task.id = request.taskId AND task.projectId = request.projectId
      JOIN domain_assignments assignment ON assignment.id = request.assignmentId
        AND assignment.taskId = request.taskId AND assignment.projectId = request.projectId
      WHERE receipt.workId = ? AND intent.state = 'reconciled'
        AND request.kind = 'assignment' AND request.state = 'held'
        AND request.reason = 'Execution reconciled; no automatic successor'
        AND request.sequence = receipt.requestSequence
        AND identity.requestSequence = receipt.requestSequence
        AND revision.workRevision = receipt.workRevision
        AND identity.workRevision = receipt.workRevision
        AND revision.assignmentId = request.assignmentId
        AND revision.conversationRevision = binding.conversationRevision
        AND binding.taskId = request.taskId AND binding.assignmentId = request.assignmentId
        AND binding.assignmentVersion = request.assignmentVersion
        AND binding.instructionsRevision = request.instructionsRevision
        AND binding.profileRevision = request.profileRevision
        AND intent.threadId IS receipt.threadId AND identity.threadId IS receipt.threadId
        AND intent.turnId IS receipt.turnId AND identity.turnId IS receipt.turnId
        AND identity.processId = receipt.processId
        AND identity.processStartedAt = receipt.processStartedAt
        AND identity.bootId = receipt.bootId
        AND admission.workspace = intent.workspace
        AND receipt.effectsState = 'settled'
        AND receipt.workspaceDisposition IN ('preserved','reconciled')
        AND receipt.terminationMethod = 'mac-pid-absent-same-boot'
        AND NOT EXISTS (SELECT 1 FROM execution_capacity_reservations WHERE workId = receipt.workId)
        AND NOT EXISTS (SELECT 1 FROM execution_pending_effects WHERE workId = receipt.workId AND state = 'pending')
        -- allowOperatorStop: another turn the Stop interrupted and that ended failed does not
        -- hold this proof; its own target, or any uncertain one, still does.
        AND NOT EXISTS (SELECT 1 FROM execution_stop_targets WHERE taskId = request.taskId AND terminalState != 'completed'
          AND (? = 0 OR workId = receipt.workId OR terminalState = 'unknown'))
        AND NOT EXISTS (SELECT 1 FROM task_writer_holds WHERE taskId = request.taskId
          AND (? = 0 OR holdKind IS NOT 'operator-stop'))
        AND NOT EXISTS (SELECT 1 FROM task_writer_ambiguity_holds WHERE taskId = request.taskId)
        AND NOT EXISTS (SELECT 1 FROM task_archival_holds WHERE taskId = request.taskId)
        AND NOT EXISTS (SELECT 1 FROM task_work_revision_ambiguities WHERE assignmentId = request.assignmentId)
        AND NOT EXISTS (SELECT 1 FROM execution_request_refusals WHERE workId = receipt.workId)`)
      .get(
        z.string().min(1).max(512).parse(workId),
        Number(options.allowOperatorStop === true),
        Number(options.allowOperatorStop === true),
      ) as Record<string, string | number | null> | undefined;
    if (
      !row ||
      !z
        .string()
        .datetime({ offset: true })
        .safeParse(row.terminationVerifiedAt).success
    )
      return undefined;
    const discriminator = this.db
      .prepare("SELECT * FROM execution_pre_turn_receipts WHERE receiptId=?")
      .get(String(row.id)) as
      | {
          receiptId: string;
          workId: string;
          witnessId: string;
          witnessMaterial: string;
        }
      | undefined;
    const noTurnDiscriminator = this.db
      .prepare("SELECT * FROM execution_no_turn_receipts WHERE receiptId=?")
      .get(String(row.id)) as
      | {
          receiptId: string;
          workId: string;
          witnessId: string;
          witnessMaterial: string;
        }
      | undefined;
    let material = JSON.stringify(row);
    if (row.threadId === null && row.turnId === null) {
      const preTurnWitness = this.witnessForWork(workId);
      const noTurnWitness = this.noTurnWitnessForWork(workId);
      const witness = noTurnWitness ?? preTurnWitness;
      const proofDiscriminator = noTurnDiscriminator ?? discriminator;
      const mixed =
        Boolean(noTurnDiscriminator && discriminator) ||
        Boolean(noTurnWitness && preTurnWitness) ||
        Boolean(
          noTurnDiscriminator &&
            this.db
              .prepare(
                "SELECT 1 FROM execution_pre_turn_rejections WHERE workId=?",
              )
              .get(workId),
        ) ||
        Boolean(
          discriminator &&
            this.db
              .prepare(
                "SELECT 1 FROM execution_no_turn_submissions WHERE workId=?",
              )
              .get(workId),
        );
      const conversation = this.db
        .prepare(
          "SELECT revision FROM assignment_conversations WHERE assignmentId=?",
        )
        .get(String(row.assignmentId)) as { revision: number } | undefined;
      if (
        !witness ||
        mixed ||
        !proofDiscriminator ||
        Boolean(noTurnWitness) !== Boolean(noTurnDiscriminator) ||
        proofDiscriminator.workId !== workId ||
        proofDiscriminator.witnessId !== witness.id ||
        proofDiscriminator.witnessMaterial !== canonicalMaterial(witness) ||
        (conversation?.revision ?? 1) <= Number(row.conversationRevision)
      )
        return undefined;
      material = noTurnWitness
        ? JSON.stringify({ receipt: row, noTurnWitness, noTurnDiscriminator })
        : JSON.stringify({ receipt: row, witness, discriminator });
    } else if (
      row.threadId === null ||
      row.turnId === null ||
      discriminator ||
      noTurnDiscriminator ||
      this.db
        .prepare("SELECT 1 FROM execution_no_turn_submissions WHERE workId=?")
        .get(workId) ||
      this.db
        .prepare("SELECT 1 FROM execution_pre_turn_rejections WHERE workId=?")
        .get(workId)
    )
      return undefined;
    return {
      workId,
      receiptId: String(row.id),
      taskId: String(row.taskId),
      assignmentId: String(row.assignmentId),
      assignmentVersion: Number(row.assignmentVersion),
      material,
    };
  }

  /**
   * A known unfinished execution: its durable survivor marker and the holds it imposes commit
   * together, so no committed hold lacks the evidence that refuses recovery after a restart.
   * Only the recovery it refuses settles the marker.
   */
  holdKnownSurvivor(input: {
    workId: string;
    reason: string;
    /** A reconciled or released generation whose successor may already run. */
    continuation: boolean;
    holdIds: readonly string[];
  }): void {
    assertOwnedWorkWritable(this.db, input.workId);
    const reason = z.string().min(1).max(1000).parse(input.reason);
    transaction(this.db, () => {
      this.db
        .prepare(`INSERT INTO execution_pending_effects (workId, effectKey, state, reason)
        VALUES (?, ?, 'pending', ?)
        ON CONFLICT(workId, effectKey) DO UPDATE SET state = 'pending', reason = excluded.reason`)
        .run(
          z.string().min(1).max(512).parse(input.workId),
          knownSurvivorEffect,
          reason,
        );
      if (input.continuation)
        this.holdReconciledContinuationSurvivor(input.workId, reason);
      for (const id of input.holdIds) this.holdTerminalConflict(id, reason);
    });
  }

  /** A post-continuation survivor invalidates recovery without rewriting its history. */
  holdReconciledContinuationSurvivor(workId: string, reason: string): void {
    assertOwnedWorkWritable(this.db, workId);
    this.db
      .prepare(`INSERT OR IGNORE INTO task_writer_ambiguity_holds (taskId, reason)
      SELECT binding.taskId, ? FROM task_execution_bindings binding
      JOIN execution_intents intent ON intent.workId = binding.workId
      WHERE binding.workId = ? AND (
        (intent.state = 'reconciled' AND EXISTS (
          SELECT 1 FROM coordination_recovery_continuations audit
          WHERE audit.workId = binding.workId))
        OR (intent.state = 'resolved-failed' AND EXISTS (
          SELECT 1 FROM execution_held_turn_releases release
          WHERE release.workId = binding.workId AND release.basis IS NOT NULL)))`)
      .run(
        z.string().min(1).max(1000).parse(reason),
        z.string().min(1).max(512).parse(workId),
      );
  }

  /**
   * The task's work that is queued, running or held other than a request refused before it
   * ran, or that holds writer, capacity or effect state. Unless something else resolved it
   * (see `CoordinationStore.isHistoricalWorkResolved`), it may still be live.
   */
  unsettledTaskWorkIds(taskId: string): string[] {
    if (!this.hasTurnRequests) return [];
    const rows = this.db
      .prepare(`SELECT request.workId, request.state FROM turn_requests request
          WHERE request.taskId = ? AND request.state IN ('queued','active','held')
          UNION
          SELECT intent.workId, intent.state FROM task_execution_bindings binding
          JOIN execution_intents intent ON intent.workId = binding.workId
          WHERE binding.taskId = ? AND (
            intent.state IN ('ready','capacity-waiting','held','submitting','running')
            OR (intent.state NOT IN ('completed','reconciled','resolved-failed') AND (
              EXISTS (SELECT 1 FROM task_writer_admissions a WHERE a.workId = intent.workId)
              OR EXISTS (SELECT 1 FROM execution_capacity_reservations c WHERE c.workId = intent.workId)
              OR EXISTS (SELECT 1 FROM execution_pending_effects e
                WHERE e.workId = intent.workId AND e.state = 'pending'))))`)
      .all(taskId, taskId) as { workId: string; state: string }[];
    return [
      ...new Set(
        rows
          .filter(
            ({ workId, state }) =>
              !(state === "held" && this.startAgainTarget(workId)),
          )
          .map(({ workId }) => workId),
      ),
    ];
  }

  /** Whether a bound, unrefused generation of the assignment is still unresolved. */
  assignmentHasUnresolvedExecution(assignmentId: string): boolean {
    return (
      this.db
        .prepare(`SELECT 1 FROM task_execution_bindings b
      JOIN execution_intents e ON e.workId = b.workId
      WHERE b.assignmentId = ? AND e.state IN ('ready','capacity-waiting','held','submitting','running')
      AND NOT EXISTS (
        SELECT 1 FROM execution_request_refusals r WHERE r.workId = e.workId
      ) LIMIT 1`)
        .get(assignmentId) !== undefined
    );
  }

  replaceConversation(assignmentId: string): number {
    const owner = this.db
      .prepare("SELECT taskId FROM domain_assignments WHERE id = ?")
      .get(assignmentId) as { taskId: string } | undefined;
    if (owner) assertOwnedTaskWritable(this.db, owner.taskId);
    const id = z.string().uuid().parse(assignmentId);
    if (this.assignmentHasUnresolvedExecution(id))
      throw new RecoveryRejectedError("Assignment has unresolved execution");
    this.db
      .prepare(
        "INSERT OR IGNORE INTO assignment_conversations (assignmentId, revision) VALUES (?, 1)",
      )
      .run(id);
    this.db
      .prepare(
        "UPDATE assignment_conversations SET revision = revision + 1 WHERE assignmentId = ?",
      )
      .run(id);
    return Number(
      (
        this.db
          .prepare(
            "SELECT revision FROM assignment_conversations WHERE assignmentId = ?",
          )
          .get(id) as { revision: number }
      ).revision,
    );
  }

  isCurrentResult(workId: string): boolean {
    return (
      this.db
        .prepare(`SELECT 1 FROM task_execution_bindings b
      JOIN execution_intents e ON e.workId = b.workId
      JOIN assignment_conversations c ON c.assignmentId = b.assignmentId
      JOIN domain_assignments a ON a.id = b.assignmentId
      JOIN task_work_revisions w ON w.workId = b.workId
      WHERE b.workId = ? AND e.state = 'completed' AND
        c.revision = b.conversationRevision AND a.version = b.assignmentVersion
        AND NOT EXISTS (
          SELECT 1 FROM task_work_revision_ambiguities ambiguous
          WHERE ambiguous.assignmentId = b.assignmentId
          AND ambiguous.conversationRevision = b.conversationRevision
        )
        AND NOT EXISTS (
          SELECT 1 FROM task_work_revisions newer
          WHERE newer.assignmentId = w.assignmentId
          AND newer.conversationRevision = w.conversationRevision
          AND newer.workRevision > w.workRevision
        )
      LIMIT 1`)
        .get(workId) !== undefined
    );
  }

  recordResult(workId: string, payload: string): boolean {
    assertOwnedWorkWritable(this.db, workId);
    const value = z.string().max(16000).parse(payload);
    const inserted = this.db
      .prepare(`INSERT OR IGNORE INTO task_execution_results (workId, payload)
      SELECT b.workId, ? FROM task_execution_bindings b
      JOIN execution_intents e ON e.workId = b.workId
      JOIN assignment_conversations c ON c.assignmentId = b.assignmentId
      JOIN domain_assignments a ON a.id = b.assignmentId
      JOIN task_work_revisions w ON w.workId = b.workId
      WHERE b.workId = ? AND e.state = 'completed'
      AND c.revision = b.conversationRevision AND a.version = b.assignmentVersion
      AND NOT EXISTS (
        SELECT 1 FROM task_work_revision_ambiguities ambiguous
        WHERE ambiguous.assignmentId = b.assignmentId
        AND ambiguous.conversationRevision = b.conversationRevision
      )
      AND NOT EXISTS (
        SELECT 1 FROM task_work_revisions newer
        WHERE newer.assignmentId = w.assignmentId
        AND newer.conversationRevision = w.conversationRevision
        AND newer.workRevision > w.workRevision
      )
      RETURNING workId`)
      .get(value, workId);
    if (inserted) {
      this.db
        .prepare(`UPDATE execution_pending_effects
        SET state = 'settled', reason = NULL WHERE workId = ? AND effectKey = 'assignment-result'`)
        .run(workId);
      return true;
    }
    const existing = this.db
      .prepare("SELECT payload FROM task_execution_results WHERE workId = ?")
      .get(workId) as { payload: string } | undefined;
    if (existing && existing.payload !== value)
      throw new Error("Result already recorded with different content");
    return existing !== undefined && this.isCurrentResult(workId);
  }

  create(
    workId: string,
    prompt: string,
    workspace: string,
    previousWorkId?: string,
  ): ExecutionIntent {
    const input = z
      .object({
        workId: z.string().min(1),
        prompt: z.string().min(1),
        workspace: z.string().min(1),
        previousWorkId: z.string().min(1).nullable(),
      })
      .parse({
        workId,
        prompt,
        workspace,
        previousWorkId: previousWorkId ?? null,
      });
    const existing = this.byWorkId(input.workId);
    if (existing) {
      if (
        existing.prompt !== input.prompt ||
        existing.workspace !== input.workspace
      )
        throw new Error("Work ID already used with different content");
      const predecessor = this.db
        .prepare(`SELECT previousWorkId, predecessorKnown
        FROM execution_request_predecessors WHERE workId = ?`)
        .get(input.workId) as
        | { previousWorkId: string | null; predecessorKnown: number }
        | undefined;
      if (predecessor?.predecessorKnown !== 1)
        throw new Error("Work ID has unknown legacy predecessor identity");
      if (predecessor.previousWorkId !== input.previousWorkId)
        throw new Error("Work ID already used with different predecessor");
      return existing;
    }
    assertOwnedWorkWritable(this.db, input.workId);
    const id = randomUUID();
    transaction(this.db, () => {
      this.db
        .prepare(
          "INSERT INTO execution_intents (id, workId, prompt, workspace, state, reason, threadId, turnId, accountType, sandbox, approval) VALUES (?, ?, ?, ?, 'ready', NULL, NULL, NULL, 'chatgpt', 'workspaceWrite', 'never')",
        )
        .run(id, input.workId, input.prompt, input.workspace);
      this.db
        .prepare(`INSERT INTO execution_request_predecessors
        (workId, previousWorkId, predecessorKnown) VALUES (?, ?, 1)`)
        .run(input.workId, input.previousWorkId);
    });
    return this.get(id);
  }

  get(id: string): ExecutionIntent {
    return intentSchema.parse(
      this.db.prepare("SELECT * FROM execution_intents WHERE id = ?").get(id),
    );
  }

  byWorkId(workId: string): ExecutionIntent | undefined {
    const row = this.db
      .prepare("SELECT * FROM execution_intents WHERE workId = ?")
      .get(workId);
    return row === undefined ? undefined : intentSchema.parse(row);
  }

  workspaceNormalizationPage(
    afterRowId: number,
    limit = 64,
  ): WorkspaceNormalizationRow[] {
    const cursor = z.number().int().nonnegative().safe().parse(afterRowId);
    const pageSize = z.number().int().min(1).max(128).parse(limit);
    return this.db
      .prepare(`SELECT intent.rowid AS cursor, intent.id, intent.workId,
        intent.workspace, binding.taskId, workspace.workspaceId,
        workspace.path AS workspacePath
        FROM execution_intents intent
        LEFT JOIN task_execution_bindings binding ON binding.workId = intent.workId
        LEFT JOIN task_workspace_bindings workspace ON workspace.taskId = binding.taskId
        WHERE intent.rowid > ? ORDER BY intent.rowid LIMIT ?`)
      .all(cursor, pageSize)
      .map((row) => {
        const value = z
          .object({
            cursor: z.number().int().positive().safe(),
            id: z.string().uuid(),
            workId: z.string().min(1),
            workspace: z.string().min(1),
            taskId: z.string().uuid().nullable(),
            workspaceId: z.string().uuid().nullable(),
            workspacePath: z.string().min(1).nullable(),
          })
          .strict()
          .parse(row);
        return value;
      });
  }

  /** Bound harnesses of the executions on a thread; a thread has one owner. */
  runtimeIdentityHarnesses(threadId: string): ExecutionHarness[] {
    return (
      this.db
        .prepare(`SELECT DISTINCT COALESCE(binding.harness, drafting.harness, ?) AS harness
        FROM execution_intents intent
        LEFT JOIN task_execution_bindings binding
          ON binding.workId = intent.workId
        LEFT JOIN drafting_runs drafting
          ON intent.workId LIKE 'drafting:%' AND drafting.runId = substr(intent.workId, 10)
        WHERE intent.threadId = ?`)
        .all(
          defaultExecutionHarness,
          z.string().min(1).max(512).parse(threadId),
        ) as Array<{ harness: unknown }>
    ).map(({ harness }) => executionHarnessSchema.parse(harness));
  }

  executionsForRuntimeIdentity(
    threadId: string,
    turnId: string,
  ): ExecutionIntent[] {
    return this.db
      .prepare(`SELECT * FROM execution_intents
        WHERE threadId = ? AND (turnId = ? OR turnId IS NULL)
        ORDER BY rowid LIMIT 16`)
      .all(
        z.string().min(1).max(512).parse(threadId),
        z.string().min(1).max(512).parse(turnId),
      )
      .map((row) => intentSchema.parse(row));
  }

  executionsForTerminalIdentity(
    threadId: string,
    turnId: string,
  ): ExecutionIntent[] {
    return this.db
      .prepare(`SELECT * FROM execution_intents
        WHERE threadId = ? AND turnId = ? ORDER BY rowid`)
      .all(
        z.string().min(1).max(512).parse(threadId),
        z.string().min(1).max(512).parse(turnId),
      )
      .map((row) => intentSchema.parse(row));
  }

  activeExecutions(): ExecutionIntent[] {
    return this.db
      .prepare(`SELECT * FROM execution_intents
        WHERE state IN ('submitting','running') ORDER BY rowid`)
      .all()
      .map((row) => intentSchema.parse(row));
  }

  /** Distinct tasks with unfinished work bound to this harness: what a disable makes wait. */
  boundTaskCount(harness: ExecutionHarness): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(DISTINCT b.taskId) AS count
        FROM task_execution_bindings b JOIN execution_intents e ON e.workId = b.workId
        WHERE b.harness = ?
          AND e.state IN ('ready','capacity-waiting','held','submitting','running')`,
      )
      .get(harness) as { count: number };
    return row.count;
  }

  /** Whether an execution this harness owns may still need its runtime, held ones included. */
  hasRuntimeOwnedExecution(harness: ExecutionHarness): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM execution_intents e
          LEFT JOIN task_execution_bindings b ON b.workId = e.workId
          LEFT JOIN drafting_runs d
            ON e.workId LIKE 'drafting:%' AND d.runId = substr(e.workId, 10)
          WHERE e.state IN ('submitting','running','held')
            AND COALESCE(b.harness, d.harness, 'codex') = ? LIMIT 1`,
        )
        .get(harness) !== undefined
    );
  }

  activeOrLastCompleted(lastCompletedWorkId?: string): ExecutionIntent[] {
    const rows = this.db
      .prepare(`SELECT * FROM execution_intents
        WHERE state IN ('submitting','running')
          OR (state = 'completed' AND workId = ?)
        ORDER BY rowid`)
      .all(lastCompletedWorkId ?? "")
      .map((row) => intentSchema.parse(row));
    return rows;
  }

  hasCompetingTaskExecution(taskId: string, excludingWorkId: string): boolean {
    return (
      this.db
        .prepare(`SELECT 1 FROM task_execution_bindings binding
          JOIN execution_intents intent ON intent.workId = binding.workId
          WHERE binding.taskId = ? AND intent.workId <> ?
            AND intent.state IN ('submitting','running','held') LIMIT 1`)
        .get(z.string().uuid().parse(taskId), excludingWorkId) !== undefined
    );
  }

  holdReadyOnStartupFailure(reason: string): void {
    this.db
      .prepare(`UPDATE execution_intents SET state = 'held', reason = ?
        WHERE state = 'ready' AND ${this.liveWorkSql("execution_intents.workId")}`)
      .run(z.string().min(1).max(1024).parse(reason));
    if (this.hasTurnRequests)
      this.db
        .prepare(`UPDATE turn_requests SET state = 'held', reason = ?
          WHERE state = 'queued' AND ${this.liveWorkSql("turn_requests.workId")}`)
        .run(reason);
  }

  list(): ExecutionIntent[] {
    return this.db
      .prepare("SELECT * FROM execution_intents ORDER BY rowid")
      .all()
      .map((row) => intentSchema.parse(row));
  }

  hasTaskWorkspaceEvidence(taskId: string): boolean {
    const id = z.string().uuid().parse(taskId);
    if (
      this.db
        .prepare(
          "SELECT 1 FROM task_execution_bindings WHERE taskId = ? LIMIT 1",
        )
        .get(id)
    )
      return true;
    return Boolean(
      this.hasTurnRequests &&
        this.db
          .prepare(`SELECT 1 FROM turn_requests WHERE taskId = ?
            AND (workspace IS NOT NULL OR previousWorkId IS NOT NULL) LIMIT 1`)
          .get(id),
    );
  }

  taskTurnRequests(taskId: string): TaskTurnRequest[] {
    if (!this.hasTurnRequests) return [];
    return this.db
      .prepare(`SELECT workId, assignmentId, assignmentVersion, sequence, state
        FROM turn_requests
        WHERE taskId = ? AND kind = 'assignment'
        ORDER BY sequence`)
      .all(z.string().uuid().parse(taskId))
      .map((row) => {
        const value = z
          .object({
            workId: z.string().min(1),
            assignmentId: z.string().uuid().nullable(),
            assignmentVersion: z.number().int().positive().nullable(),
            sequence: z.number().int().positive(),
            state: z.enum(["queued", "active", "completed", "held"]),
          })
          .parse(row);
        return value;
      });
  }

  recoveryIdentity(workId: string): RecoveryExecutionIdentity | undefined {
    const row = this.db
      .prepare(`SELECT identity.workId, identity.workRevision, identity.requestSequence,
      COALESCE(identity.threadId, intent.threadId) AS threadId,
      COALESCE(identity.turnId, intent.turnId) AS turnId,
      processId, processStartedAt, bootId
      FROM execution_recovery_identities identity
      JOIN execution_intents intent ON intent.workId = identity.workId
      WHERE identity.workId = ?`)
      .get(z.string().min(1).parse(workId)) as
      | Record<string, unknown>
      | undefined;
    if (!row) return undefined;
    const processIdentity =
      row.processId === null
        ? null
        : processIdentitySchema.parse({
            processId: row.processId,
            processStartedAt: row.processStartedAt,
            bootId: row.bootId,
          });
    return {
      workId: z.string().min(1).parse(row.workId),
      workRevision: z
        .number()
        .int()
        .positive()
        .nullable()
        .parse(row.workRevision),
      requestSequence: z.number().int().positive().parse(row.requestSequence),
      threadId: z.string().min(1).nullable().parse(row.threadId),
      turnId: z.string().min(1).nullable().parse(row.turnId),
      processIdentity,
    };
  }

  admittedWorkIds(): string[] {
    return (
      this.db
        .prepare(`SELECT intent.workId
      FROM task_writer_admissions admission
      JOIN execution_intents intent ON intent.workId = admission.workId
      WHERE intent.state IN ('held','submitting','running')
      ORDER BY admission.sequence`)
        .all() as Array<{ workId: string }>
    ).map((row) => row.workId);
  }

  powerAdmissionState(): PowerAdmissionState {
    const row = this.db
      .prepare(`SELECT cursor, wakeHeld, reason, revision
      FROM execution_power_supervision WHERE singleton = 1`)
      .get() as
      | {
          cursor: string | null;
          wakeHeld: number;
          reason: string | null;
          revision: number;
        }
      | undefined;
    if (!row) throw new Error("Power admission state is unavailable");
    let cursor: PowerEventCursor | null = null;
    let invalidCursor = false;
    if (row.cursor !== null) {
      try {
        cursor = powerEventCursorSchema.parse(JSON.parse(row.cursor));
      } catch {
        invalidCursor = true;
      }
    }
    return {
      cursor,
      held: row.wakeHeld === 1 || invalidCursor,
      reason: row.reason,
      revision: row.revision,
    };
  }

  holdPowerAdmission(reason: string): number {
    const safeReason = z.string().trim().min(1).max(200).parse(reason);
    return transaction(this.db, () => {
      const revision =
        (
          this.db
            .prepare(`SELECT revision FROM execution_power_supervision
        WHERE singleton = 1`)
            .get() as { revision: number }
        ).revision + 1;
      this.db
        .prepare(`UPDATE execution_power_supervision
        SET wakeHeld = 1, reason = ?, revision = ? WHERE singleton = 1`)
        .run(safeReason, revision);
      this.db
        .prepare(`INSERT INTO execution_power_reconciliation_pending (workId, revision)
        SELECT intent.workId, ? FROM task_writer_admissions admission
        JOIN execution_intents intent ON intent.workId = admission.workId
        WHERE ${this.liveWorkSql("intent.workId")} AND intent.state IN ('held','submitting','running')
        ON CONFLICT(workId) DO UPDATE SET revision = excluded.revision`)
        .run(revision);
      return revision;
    });
  }

  setPowerCursorBaseline(cursor: PowerEventCursor): boolean {
    const value = powerEventCursorSchema.parse(cursor);
    return transaction(this.db, () => {
      const state = this.db
        .prepare(`SELECT wakeHeld FROM execution_power_supervision
        WHERE singleton = 1`)
        .get() as { wakeHeld: number };
      const active = this.db
        .prepare(`SELECT 1 FROM task_writer_admissions admission
        JOIN execution_intents intent ON intent.workId = admission.workId
        WHERE intent.state IN ('held','submitting','running') LIMIT 1`)
        .get();
      const accepted = state.wakeHeld === 0 && active === undefined;
      if (accepted)
        this.db
          .prepare(`UPDATE execution_power_supervision
        SET cursor = ?, reason = NULL WHERE singleton = 1`)
          .run(JSON.stringify(value));
      return accepted;
    });
  }

  /**
   * Replaces `expected` with `cursor` while admission is unheld and no hold has
   * landed since `expectedRevision`. Unlike the baseline, it accepts admitted work.
   */
  advancePowerCursor(
    expected: PowerEventCursor,
    cursor: PowerEventCursor,
    expectedRevision: number,
  ): boolean {
    const previous = JSON.stringify(powerEventCursorSchema.parse(expected));
    const value = JSON.stringify(powerEventCursorSchema.parse(cursor));
    const revision = z.number().int().nonnegative().parse(expectedRevision);
    return transaction(this.db, () => {
      const state = this.db
        .prepare(`SELECT cursor, wakeHeld, revision FROM execution_power_supervision
        WHERE singleton = 1`)
        .get() as { cursor: string | null; wakeHeld: number; revision: number };
      const accepted =
        state.wakeHeld === 0 &&
        state.revision === revision &&
        state.cursor === previous;
      if (accepted)
        this.db
          .prepare(`UPDATE execution_power_supervision
        SET cursor = ? WHERE singleton = 1`)
          .run(value);
      return accepted;
    });
  }

  completePowerReconciliation(
    cursor: PowerEventCursor,
    expectedRevision: number,
  ): boolean {
    const value = powerEventCursorSchema.parse(cursor);
    const revision = z.number().int().positive().parse(expectedRevision);
    return transaction(this.db, () => {
      const state = this.db
        .prepare(`SELECT wakeHeld, revision FROM execution_power_supervision
        WHERE singleton = 1`)
        .get() as { wakeHeld: number; revision: number };
      const pending = this.db
        .prepare(`SELECT 1 FROM execution_power_reconciliation_pending LIMIT 1`)
        .get();
      const accepted =
        state.wakeHeld === 1 &&
        state.revision === revision &&
        pending === undefined;
      if (accepted)
        this.db
          .prepare(`UPDATE execution_power_supervision
        SET cursor = ?, wakeHeld = 0, reason = NULL WHERE singleton = 1 AND revision = ?`)
          .run(JSON.stringify(value), revision);
      return accepted;
    });
  }

  powerReconciliationPending(): number {
    return (
      this.db
        .prepare(`SELECT COUNT(*) AS count
      FROM execution_power_reconciliation_pending`)
        .get() as { count: number }
    ).count;
  }

  recordRecoveryObservation(
    workId: string,
    kind: string,
    terminalStatus?: "completed" | "failed",
  ): void {
    assertOwnedWorkWritable(this.db, workId);
    const safeKind = z
      .enum([
        "exact-live",
        "exact-terminal-completed",
        "exact-terminal-failed",
        "historical-only",
        "conflicting",
        "no-proof",
        "unknown",
        "known-survivor",
        "termination-verified",
        "termination-conflict",
        "termination-unknown",
        "receipt-accepted",
        "retry-enqueued",
      ])
      .parse(kind);
    transaction(this.db, () => {
      const identity = this.db
        .prepare("SELECT 1 FROM execution_recovery_identities WHERE workId = ?")
        .get(z.string().min(1).parse(workId));
      const admitted = this.db
        .prepare("SELECT 1 FROM task_writer_admissions WHERE workId = ?")
        .get(workId);
      if (!identity && !admitted)
        throw new Error("Execution recovery identity is unavailable");
      const parsedTerminal =
        terminalStatus === undefined
          ? undefined
          : z.enum(["completed", "failed"]).parse(terminalStatus);
      if (
        safeKind === "exact-terminal-completed" ||
        safeKind === "exact-terminal-failed"
      )
        this.db
          .prepare(`UPDATE execution_recovery_identities
          SET inspectionKind = ?, terminalStatus = ? WHERE workId = ?`)
          .run(
            safeKind,
            parsedTerminal ??
              (safeKind.endsWith("completed") ? "completed" : "failed"),
            workId,
          );
      this.db
        .prepare(`INSERT INTO execution_recovery_observations
        (id, workId, kind, reason, recordedAt) VALUES (?, ?, ?, ?, ?)`)
        .run(
          randomUUID(),
          workId,
          safeKind,
          recoveryReason(safeKind),
          Date.now(),
        );
      this.db
        .prepare(`DELETE FROM execution_power_reconciliation_pending
        WHERE workId = ?`)
        .run(workId);
    });
  }

  /** Every recoverable execution; a drafting run has no recovery page, so it is left out. */
  recoveryView(): RecoveryRecord[] {
    return this.recoveryRecords(`SELECT workId FROM execution_recovery_identities
      ${
        this.hasTurnRequests
          ? "WHERE workId NOT IN (SELECT workId FROM turn_requests WHERE kind = 'drafting')"
          : ""
      }
      ORDER BY rowid`);
  }

  /** `recoveryView()` rows bound to one assignment version, optionally one work. */
  recoveryFor(
    assignmentId: string,
    assignmentVersion: number,
    workId?: string,
  ): RecoveryRecord[] {
    if (!Number.isSafeInteger(assignmentVersion)) return [];
    return this.recoveryRecords(
      `SELECT identity.workId FROM execution_recovery_identities identity
      JOIN task_execution_bindings binding ON binding.workId = identity.workId
      WHERE binding.assignmentId = ? AND binding.assignmentVersion = ?
      ${workId === undefined ? "" : "AND binding.workId = ?"}
      ORDER BY identity.rowid`,
      assignmentId,
      assignmentVersion,
      ...(workId === undefined ? [] : [workId]),
    );
  }

  /** `recoveryView()` rows bound to one task, plus one optional (possibly unbound) work. */
  recoveryForTask(taskId: string, alsoWorkId?: string): RecoveryRecord[] {
    return this.recoveryRecords(
      `SELECT identity.workId FROM execution_recovery_identities identity
      WHERE identity.workId IN (
        SELECT workId FROM task_execution_bindings WHERE taskId = ?
        UNION SELECT ?)
      ORDER BY identity.rowid`,
      taskId,
      alsoWorkId ?? null,
    );
  }

  /**
   * The rows `recoveryForTask(taskId)` would load (without `alsoWorkId`), counted
   * up to `limit`, reading at most `limit` index entries.
   */
  recoveryCountForTaskUpTo(taskId: string, limit: number): number {
    return Number(
      (
        this.db
          .prepare(`SELECT COUNT(*) AS count FROM
          (SELECT 1 FROM task_execution_bindings binding
          JOIN execution_recovery_identities identity ON identity.workId = binding.workId
          WHERE binding.taskId = ? LIMIT ?)`)
          .get(taskId, limit) as { count: number }
      ).count,
    );
  }

  /** One task's intents with their bindings, in intent order. */
  taskExecutions(
    taskId: string,
  ): { intent: ExecutionIntent; binding: TaskExecutionBindingRecord }[] {
    return (
      this.db
        .prepare(`SELECT binding.workId FROM task_execution_bindings binding
        JOIN execution_intents intent ON intent.workId = binding.workId
        WHERE binding.taskId = ? ORDER BY intent.rowid`)
        .all(taskId) as Array<{ workId: string }>
    ).flatMap(({ workId }) => {
      const intent = this.byWorkId(workId),
        binding = this.taskBinding(workId);
      return intent && binding ? [{ intent, binding }] : [];
    });
  }

  private recoveryRecords(
    sql: string,
    ...parameters: (string | number | null)[]
  ): RecoveryRecord[] {
    const workIds = (
      this.db.prepare(sql).all(...parameters) as Array<{ workId: string }>
    ).map((row) => row.workId);
    return workIds.map((workId) => {
      const row = this.db
        .prepare(`SELECT intent.state, intent.reason,
        COALESCE(identity.threadId, intent.threadId) AS threadId,
        COALESCE(identity.turnId, intent.turnId) AS turnId,
        identity.workRevision, identity.requestSequence,
        identity.processId, identity.processStartedAt, identity.bootId
        FROM execution_intents intent
        JOIN execution_recovery_identities identity ON identity.workId = intent.workId
        WHERE intent.workId = ?`)
        .get(workId) as Record<string, unknown>;
      const requestRow = this.hasTurnRequests
        ? (this.db
            .prepare(
              "SELECT state, reason, assignmentId FROM turn_requests WHERE workId = ?",
            )
            .get(workId) as Record<string, unknown> | undefined)
        : undefined;
      const bindingRow = this.db
        .prepare(`SELECT taskId, assignmentId,
        assignmentVersion, instructionsRevision, profileRevision
        FROM task_execution_bindings WHERE workId = ?`)
        .get(workId) as Record<string, unknown> | undefined;
      const effectRows = this.db
        .prepare(`SELECT state FROM execution_pending_effects
        WHERE workId = ? AND state = 'pending' ORDER BY effectKey`)
        .all(workId) as Array<{ state: string }>;
      const observationRows = this.db
        .prepare(`SELECT kind FROM execution_recovery_observations
        WHERE workId = ? ORDER BY recordedAt, rowid`)
        .all(workId) as Array<{ kind: string }>;
      const holdRow = this.db
        .prepare(`SELECT (
          SELECT h.reason FROM task_writer_holds h
          WHERE h.taskId = binding.taskId
          ORDER BY CASE WHEN h.holdKind = 'operator-stop' THEN 1 ELSE 0 END,
            h.rowid LIMIT 1
        ) AS reason, (
          SELECT h.holdKind FROM task_writer_holds h
          WHERE h.taskId = binding.taskId
          ORDER BY CASE WHEN h.holdKind = 'operator-stop' THEN 1 ELSE 0 END,
            h.rowid LIMIT 1
        ) AS holdKind,
        EXISTS (SELECT 1 FROM task_writer_admissions admission WHERE admission.workId = ?) AS writer,
        EXISTS (SELECT 1 FROM execution_capacity_reservations reservation WHERE reservation.workId = ?) AS capacity,
        EXISTS (SELECT 1 FROM task_writer_holds present WHERE present.taskId = binding.taskId) AS present,
        EXISTS (SELECT 1 FROM task_writer_holds stop WHERE stop.taskId = binding.taskId
          AND stop.holdKind = 'operator-stop') AS stop
        FROM task_execution_bindings binding WHERE binding.workId = ?`)
        .get(workId, workId, workId) as
        | {
            reason: string | null;
            holdKind: string | null;
            writer: number;
            capacity: number;
            present: number;
            stop: number;
          }
        | undefined;
      const writerAndCapacity = this.db
        .prepare(`SELECT
        EXISTS (SELECT 1 FROM task_writer_admissions WHERE workId = ?) AS writer,
        EXISTS (SELECT 1 FROM execution_capacity_reservations WHERE workId = ?) AS capacity`)
        .get(workId, workId) as { writer: number; capacity: number };
      const uncertainty =
        row.state === "held" && writerAndCapacity.writer === 1;
      const receiptRow = this.db
        .prepare(`SELECT id, workspaceDisposition
        FROM execution_recovery_receipts WHERE workId = ?`)
        .get(workId) as
        | { id: string; workspaceDisposition: string }
        | undefined;
      const processIdentity =
        row.processId === null
          ? null
          : processIdentitySchema.parse({
              processId: row.processId,
              processStartedAt: row.processStartedAt,
              bootId: row.bootId,
            });
      const taskReason =
        holdRow?.holdKind === "operator-stop"
          ? holdRow.reason
          : holdRow?.present === 1
            ? recoveryReason("unknown")
            : null;
      const preTurnWitness = this.witnessForWork(workId);
      const noTurnWitness = this.noTurnWitnessForWork(workId);
      return {
        workId,
        ...(noTurnWitness
          ? {
              noTurnSubmission: {
                id: noTurnWitness.id,
                source: "operator-adopted" as const,
                idleThreadMayExist: true as const,
              },
            }
          : {}),
        ...(preTurnWitness
          ? {
              preTurnRejection: {
                id: preTurnWitness.id,
                source: preTurnWitness.source,
                predecessorThreadId: String(
                  (
                    JSON.parse(preTurnWitness.contextMaterial) as {
                      predecessorThreadId: string;
                    }
                  ).predecessorThreadId,
                ),
              },
            }
          : {}),
        generation: {
          workRevision: z
            .number()
            .int()
            .positive()
            .nullable()
            .parse(row.workRevision),
          requestSequence: z
            .number()
            .int()
            .positive()
            .parse(row.requestSequence),
        },
        intent: {
          state: z.string().parse(row.state),
          reason: row.reason === null ? null : recoveryReason("unknown"),
          threadId: z.string().min(1).nullable().parse(row.threadId),
          turnId: z.string().min(1).nullable().parse(row.turnId),
        },
        request: requestRow
          ? {
              state: z.string().parse(requestRow.state),
              reason:
                requestRow.reason === null ? null : recoveryReason("unknown"),
              assignmentId: z
                .string()
                .min(1)
                .nullable()
                .parse(requestRow.assignmentId),
            }
          : null,
        binding: bindingRow
          ? {
              taskId: z.string().uuid().parse(bindingRow.taskId),
              assignmentId: z.string().uuid().parse(bindingRow.assignmentId),
              assignmentVersion: z
                .number()
                .int()
                .positive()
                .parse(bindingRow.assignmentVersion),
              instructionsRevision: z
                .number()
                .int()
                .positive()
                .parse(bindingRow.instructionsRevision),
              profileRevision: z
                .number()
                .int()
                .positive()
                .parse(bindingRow.profileRevision),
            }
          : null,
        processIdentity,
        pendingEffects: effectRows.map((effect) => ({
          state: effect.state,
          reason: "Assignment result has not been committed",
        })),
        observations: observationRows.map((observation) => ({
          kind: observation.kind,
          reason: recoveryReason(observation.kind),
        })),
        holds: {
          task: taskReason,
          writer:
            writerAndCapacity.writer === 1 &&
            ["held", "submitting", "running"].includes(String(row.state)),
          capacity: writerAndCapacity.capacity === 1,
          uncertainty,
          stop: holdRow?.stop === 1,
        },
        receipt: receiptRow
          ? {
              id: receiptRow.id,
              workspaceDisposition: receiptRow.workspaceDisposition,
            }
          : null,
      };
    });
  }

  /**
   * The durable checks a release reruns in its transaction: a held assignment generation
   * whose saved thread and turn are null. cab saves the thread binding before it calls
   * `startTurn`, so such a generation never sent a turn, whatever its hold reason says.
   */
  releaseBlockers(workId: string): ReleaseBlocker[] {
    if (!this.hasTurnRequests) return ["context-unavailable"];
    const binding = this.taskBinding(workId);
    const record =
      binding &&
      this.recoveryFor(
        binding.assignmentId,
        binding.assignmentVersion,
        workId,
      )[0];
    const request = this.db
      .prepare("SELECT kind FROM turn_requests WHERE workId=?")
      .get(workId) as { kind: string } | undefined;
    // The release command binds the work revision, so a generation without one can't be released.
    if (
      !binding ||
      !record ||
      request?.kind !== "assignment" ||
      record.generation.workRevision === null
    )
      return ["context-unavailable"];
    const identity = this.db
      .prepare(
        "SELECT threadId, turnId FROM execution_recovery_identities WHERE workId=?",
      )
      .get(workId) as { threadId: string | null; turnId: string | null };
    const held = this.heldGenerationFacts(record);
    const blocked: ReleaseBlocker[] = [];
    if (held.reconciled) blocked.push("already-reconciled");
    else if (held.notHeld) blocked.push("not-held");
    if (!record.holds.capacity) blocked.push("ownership-released");
    if (record.intent.threadId !== null || identity.threadId !== null)
      blocked.push("thread-bound");
    if (record.intent.turnId !== null || identity.turnId !== null)
      blocked.push("turn-bound");
    if (
      record.holds.stop ||
      this.stopTarget(workId) !== undefined ||
      this.taskHold(binding.taskId) !== undefined ||
      held.pendingEffects
    )
      blocked.push("independent-hold");
    if (held.knownSurvivor) blocked.push("known-survivor");
    if (!this.projectWorkWritable(workId)) blocked.push("project-archived");
    return blocked;
  }

  /**
   * Releases a held generation that never sent a turn: the same refusal a pre-turn
   * failure records, so Start again applies with no operator evidence. Reruns
   * `releaseBlockers` and `extra` inside the transaction and refuses unless the result
   * passes the proof Start again reads. With a command, it is bound to the generation the
   * operator read and replays by key.
   */
  releaseUnboundHold(
    workId: string,
    extra: readonly ReleaseBlocker[],
    command?: z.infer<typeof releaseCommandSchema>,
  ): { id: string; workId: string; state: "refused" } {
    const value = command && releaseCommandSchema.parse(command);
    if (value) {
      const replay = this.preTurnCommandReplay("release", value);
      if (replay) return releaseResultSchema.parse(replay);
    }
    return transaction(this.db, () => {
      assertOwnedWorkWritable(this.db, workId);
      const blocked = [...new Set([...this.releaseBlockers(workId), ...extra])];
      if (blocked.length)
        throw new RecoveryRejectedError(
          `Release blocked: ${blocked.join(", ")}`,
        );
      if (value) {
        const current = this.db
          .prepare(`SELECT revision.workRevision, request.sequence, binding.assignmentId
            FROM turn_requests request
            JOIN task_execution_bindings binding ON binding.workId=request.workId
            LEFT JOIN task_work_revisions revision ON revision.workId=request.workId
            WHERE request.workId=?`)
          .get(workId) as
          | {
              workRevision: number | null;
              sequence: number;
              assignmentId: string;
            }
          | undefined;
        if (
          value.workId !== workId ||
          current?.assignmentId !== value.assignmentId ||
          current.workRevision !== value.workRevision ||
          current.sequence !== value.requestSequence
        )
          throw new RecoveryRejectedError(
            "Release does not match the held generation read",
          );
      }
      const result = { id: randomUUID(), workId, state: "refused" as const };
      const held = this.db
        .prepare("SELECT reason FROM execution_intents WHERE workId = ?")
        .get(workId) as { reason: string | null };
      const reason = releasedRefusalReason(held.reason);
      this.db
        .prepare(
          "UPDATE execution_intents SET reason = ? WHERE workId = ? AND state = 'held'",
        )
        .run(reason, workId);
      // The table admits only a runtime-staged origin or this stage-less one; the reason names a release.
      this.recordPreTurnRefusalWithin(
        workId,
        reason,
        {
          origin: "operator-adopted",
          stage: null,
          failureClass: null,
          threadId: null,
        },
        result.id,
      );
      if (!this.refusedBeforeStart(workId))
        throw new RecoveryRejectedError(
          "Release cannot refuse this generation before it ran",
        );
      if (value) this.recordPreTurnCommand("release", value, result);
      return result;
    });
  }

  /** Held generations with no saved thread or turn: the candidates startup tries to release. */
  unboundHeldWorkIds(): string[] {
    if (!this.hasTurnRequests) return [];
    return (
      this.db
        .prepare(`SELECT intent.workId FROM execution_intents intent
          JOIN turn_requests request ON request.workId = intent.workId
          WHERE intent.state = 'held' AND request.kind = 'assignment'
            AND intent.threadId IS NULL AND intent.turnId IS NULL
            -- Refused generations stay held for history but no longer hold capacity.
            AND EXISTS (SELECT 1 FROM execution_capacity_reservations capacity
              WHERE capacity.workId = intent.workId)
          ORDER BY intent.rowid`)
        .all() as { workId: string }[]
    ).map((r) => r.workId);
  }

  /**
   * Held task-assignment generations with a saved thread that still hold capacity: the
   * turns held-turn release interrupts and then releases.
   */
  heldTurnReleaseCandidates(): HeldTurnCandidate[] {
    if (!this.hasTurnRequests) return [];
    return this.db
      .prepare(
        `SELECT intent.workId, intent.threadId, intent.turnId,
          binding.taskId, binding.harness
        FROM execution_intents intent
        JOIN turn_requests request ON request.workId = intent.workId
        JOIN task_execution_bindings binding ON binding.workId = intent.workId
        WHERE intent.state = 'held' AND request.state = 'held'
          AND request.kind = 'assignment' AND request.draftTurn = 0
          AND intent.threadId IS NOT NULL
          AND EXISTS (SELECT 1 FROM execution_capacity_reservations capacity
            WHERE capacity.workId = intent.workId)
        ORDER BY intent.rowid`,
      )
      .all()
      .map((row) => heldTurnCandidateSchema.parse(row));
  }

  /**
   * What keeps a held turn from being interrupted or released: anything other than the
   * turn itself that holds it. Independent holds win.
   */
  heldTurnBlockers(workId: string): string[] {
    const binding = this.taskBinding(workId);
    const record =
      binding &&
      this.recoveryFor(
        binding.assignmentId,
        binding.assignmentVersion,
        workId,
      )[0];
    if (!binding || !record) return ["context-unavailable"];
    const held = this.heldGenerationFacts(record);
    const blocked: string[] = [];
    if (held.reconciled) blocked.push("already-reconciled");
    else if (held.notHeld) blocked.push("not-held");
    if (!record.holds.capacity) blocked.push("ownership-released");
    if (!record.intent.threadId) blocked.push("thread-unbound");
    // A Stop holds the task until Resume; the Stop target it leaves is released with the turn.
    if (
      record.holds.stop ||
      this.taskHold(binding.taskId) !== undefined ||
      held.pendingEffects ||
      (this.hasTable("coordination_completion_requests") &&
        this.db
          .prepare(
            `SELECT 1 FROM coordination_completion_requests
            WHERE leadWorkId = ? AND status = 'pending'`,
          )
          .get(workId) !== undefined)
    )
      blocked.push("independent-hold");
    if (held.knownSurvivor) blocked.push("known-survivor");
    if (!this.projectWorkWritable(workId)) blocked.push("project-archived");
    return blocked;
  }

  /** The runtime reported this exact thread and turn ended, durably or on inspection. */
  heldTurnEnded(candidate: HeldTurnCandidate): boolean {
    if (candidate.turnId === null) return false;
    if (
      this.recoveryInspectionKind(candidate.workId)?.startsWith(
        "exact-terminal",
      )
    )
      return true;
    return (
      this.db
        .prepare(
          `SELECT 1 FROM runtime_terminal_evidence
          WHERE threadId = ? AND turnId = ? AND workId = ?
            AND firstStatus IS NOT NULL AND conflicted = 0`,
        )
        .get(candidate.threadId, candidate.turnId, candidate.workId) !==
      undefined
    );
  }

  /** Records the one interrupt of a held turn; a turn bound later updates it. */
  recordHeldTurnInterrupt(
    candidate: HeldTurnCandidate,
    interruptState: "pending" | "acknowledged" | "failed" | "unbound",
  ): void {
    assertOwnedWorkWritable(this.db, candidate.workId);
    this.db
      .prepare(
        `INSERT INTO execution_held_turn_releases
        (workId, taskId, threadId, turnId, harness, interruptState, interruptRequestedAt)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(workId) DO UPDATE SET turnId = excluded.turnId,
          interruptState = excluded.interruptState
        WHERE basis IS NULL`,
      )
      .run(
        candidate.workId,
        candidate.taskId,
        candidate.threadId,
        candidate.turnId,
        candidate.harness,
        interruptState,
        Date.now(),
      );
  }

  heldTurnRelease(workId: string): HeldTurnReleaseRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT interruptState, interruptRequestedAt, basis, releasedAt
        FROM execution_held_turn_releases WHERE workId = ?`,
      )
      .get(workId);
    return row === undefined ? undefined : heldTurnReleaseSchema.parse(row);
  }

  /**
   * Releases a held turn's writer and capacity without requeueing it, so Start again
   * continues the task. Reruns every blocker and the exact thread and turn inside the
   * transaction; returns false, changing nothing, when anything else holds it now.
   */
  releaseHeldTurn(
    workId: string,
    basis: HeldTurnReleaseBasis,
    extra: readonly string[],
  ): boolean {
    return transaction(this.db, () => {
      assertOwnedWorkWritable(this.db, workId);
      const current = this.db
        .prepare(
          `SELECT intent.threadId = release.threadId
            AND intent.turnId IS release.turnId AS same
          FROM execution_intents intent
          JOIN execution_held_turn_releases release ON release.workId = intent.workId
          WHERE intent.workId = ? AND release.basis IS NULL`,
        )
        .get(workId) as { same: number } | undefined;
      if (
        current?.same !== 1 ||
        extra.length > 0 ||
        this.heldTurnBlockers(workId).length > 0
      )
        return false;
      const reason = `Held turn released: ${heldTurnReleaseReasons[basis]}`;
      this.db
        .prepare(
          `UPDATE execution_intents SET state = 'resolved-failed', reason = ?
          WHERE workId = ? AND state = 'held'`,
        )
        .run(reason, workId);
      this.db
        .prepare(
          "UPDATE turn_requests SET reason = ? WHERE workId = ? AND state = 'held'",
        )
        .run(reason, workId);
      this.db
        .prepare(
          `UPDATE execution_pending_effects SET state = 'settled',
          reason = 'Superseded by held-turn release'
          WHERE workId = ? AND effectKey = 'assignment-result'`,
        )
        .run(workId);
      for (const table of [
        "execution_capacity_reservations",
        "task_writer_admissions",
        "execution_stop_targets",
      ])
        this.db.prepare(`DELETE FROM ${table} WHERE workId = ?`).run(workId);
      const now = Date.now();
      this.db
        .prepare(
          `UPDATE execution_held_turn_releases SET basis = ?, releasedAt = ?
          WHERE workId = ?`,
        )
        .run(basis, now, workId);
      this.db
        .prepare(
          `INSERT INTO execution_recovery_observations
          (id, workId, kind, reason, recordedAt)
          VALUES (?, ?, 'held-turn-released', ?, ?)`,
        )
        .run(randomUUID(), workId, recoveryReason("held-turn-released"), now);
      return true;
    });
  }

  /**
   * A released held turn that nothing has held since: a Start again target, as a request
   * refused before it ran is. Late activity records a known survivor, which ends it.
   */
  heldTurnReleased(workId: string): boolean {
    if (!this.hasTurnRequests) return false;
    return (
      this.db
        .prepare(
          `SELECT 1 FROM execution_held_turn_releases release
          JOIN execution_intents intent ON intent.workId = release.workId
          JOIN turn_requests request ON request.workId = release.workId
          WHERE release.workId = ? AND release.basis IS NOT NULL
            AND intent.state = 'resolved-failed' AND request.state = 'held'
            AND request.kind = 'assignment' AND request.draftTurn = 0
            AND NOT EXISTS (SELECT 1 FROM task_writer_admissions a WHERE a.workId = release.workId)
            AND NOT EXISTS (SELECT 1 FROM execution_capacity_reservations c WHERE c.workId = release.workId)
            AND NOT EXISTS (SELECT 1 FROM execution_stop_targets t WHERE t.workId = release.workId)
            AND NOT EXISTS (SELECT 1 FROM execution_pending_effects e
              WHERE e.workId = release.workId AND e.state = 'pending')`,
        )
        .get(z.string().min(1).max(512).parse(workId)) !== undefined
    );
  }

  /** Released held turns with a saved turn, for activity matching kept in memory. */
  releasedHeldTurns(): { harness: string; threadId: string; turnId: string }[] {
    if (!this.hasTurnRequests) return [];
    return (
      this.db
        .prepare(`SELECT workId, harness, threadId, turnId
          FROM execution_held_turn_releases
          WHERE basis IS NOT NULL AND turnId IS NOT NULL`)
        .all() as {
        workId: string;
        harness: string;
        threadId: string;
        turnId: string;
      }[]
    )
      .filter((row) => this.heldTurnReleased(row.workId))
      .map(({ harness, threadId, turnId }) => ({ harness, threadId, turnId }));
  }

  /** A held request Start again may queue afresh: refused before it ran, or a released held turn. */
  startAgainTarget(workId: string): boolean {
    return this.refusedBeforeStart(workId) || this.heldTurnReleased(workId);
  }

  /**
   * The held-generation facts both release paths check, so a new hold or effect kind
   * changes both: settled, still held, pending effects other than its result, and a
   * known survivor.
   */
  private heldGenerationFacts(record: RecoveryRecord) {
    const effects = this.db
      .prepare(
        "SELECT effectKey FROM execution_pending_effects WHERE workId=? AND state='pending' AND effectKey<>'assignment-result'",
      )
      .all(record.workId) as { effectKey: string }[];
    return {
      reconciled:
        Boolean(record.receipt) || record.intent.state === "reconciled",
      notHeld:
        record.intent.state !== "held" || record.request?.state !== "held",
      pendingEffects: effects.some((e) => e.effectKey !== knownSurvivorEffect),
      knownSurvivor:
        effects.some((e) => e.effectKey === knownSurvivorEffect) ||
        record.observations.some((o) => o.kind === "known-survivor"),
    };
  }

  writerAndSuccessors(workId: string): ExecutionIntent[] {
    const admission = this.db
      .prepare(
        "SELECT sequence, workspace FROM task_writer_admissions WHERE workId = ?",
      )
      .get(workId) as { sequence: number; workspace: string } | undefined;
    if (!admission) {
      const writer = this.byWorkId(workId);
      return writer
        ? this.db
            .prepare(`SELECT * FROM execution_intents
              WHERE workspace = ?
                AND state IN ('completed','submitting','running')
              ORDER BY rowid`)
            .all(writer.workspace)
            .map((row) => intentSchema.parse(row))
        : [];
    }
    return this.db
      .prepare(`SELECT e.* FROM task_writer_admissions a
      JOIN execution_intents e ON e.workId = a.workId
      WHERE a.workspace = ? AND a.sequence >= ? ORDER BY a.sequence`)
      .all(admission.workspace, admission.sequence)
      .map((row) => intentSchema.parse(row));
  }

  setWorkspaceKey(id: string, workspace: string): void {
    assertOwnedWorkWritable(this.db, this.get(id).workId);
    this.db
      .prepare("UPDATE execution_intents SET workspace = ? WHERE id = ?")
      .run(workspace, id);
  }

  /** An interrupted service cannot prove a send failed or a writer stopped. */
  projectWorkWritable(workId: string): boolean {
    return workAcceptsWrites(this.db, workId);
  }

  private liveWorkSql(column: string): string {
    const tables = [
      "turn_requests",
      "task_execution_bindings",
      "domain_projects",
      "domain_tasks",
    ];
    if (
      !tables.every((name) =>
        this.db
          .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?")
          .get(name),
      )
    )
      return "1";
    return `NOT EXISTS (SELECT 1 FROM turn_requests r JOIN domain_projects p ON p.id=r.projectId WHERE r.workId=${column} AND p.archived=1)
      AND NOT EXISTS (SELECT 1 FROM task_execution_bindings b JOIN domain_tasks t ON t.id=b.taskId JOIN domain_projects p ON p.id=t.projectId WHERE b.workId=${column} AND p.archived=1)`;
  }

  /** 1 for a lead turn (a task's lead assignment, draft turns included, or a drafting run). */
  private capacityLeadSql(workId: string): string {
    const lead =
      this.hasTable("task_lead_bindings") &&
      this.hasTable("task_execution_bindings")
        ? `EXISTS (SELECT 1 FROM task_execution_bindings b
            JOIN task_lead_bindings l ON l.taskId = b.taskId AND l.assignmentId = b.assignmentId
            WHERE b.workId = ${workId})`
        : "0";
    const drafting = this.hasTable("turn_requests")
      ? `EXISTS (SELECT 1 FROM turn_requests r WHERE r.workId = ${workId} AND r.kind = 'drafting')`
      : "0";
    return `(${lead} OR ${drafting})`;
  }

  /** The agent (profile) a turn runs as; null for direct work. */
  private capacityAgentSql(workId: string): string {
    const assignment = this.hasTable("domain_assignments")
      ? `(SELECT a.profileId FROM task_execution_bindings b
          JOIN domain_assignments a ON a.id = b.assignmentId WHERE b.workId = ${workId})`
      : "NULL";
    const drafting = this.hasTable("drafting_runs")
      ? `(SELECT d.profileId FROM drafting_runs d WHERE 'drafting:' || d.runId = ${workId})`
      : "NULL";
    return `COALESCE(${assignment}, ${drafting})`;
  }

  /** Stores from before lead slots: classify held reservations once. */
  private migrateCapacityClassification(): void {
    const columns = (
      this.db
        .prepare("PRAGMA table_info(execution_capacity_reservations)")
        .all() as Array<{ name: string }>
    ).map(({ name }) => name);
    // One transaction, so an interrupted upgrade never leaves one column or unclassified rows.
    if (!columns.includes("lead"))
      transaction(this.db, () => {
        this.db.exec(`ALTER TABLE execution_capacity_reservations
          ADD COLUMN lead INTEGER NOT NULL DEFAULT 0 CHECK(lead IN (0,1))`);
        this.db.exec(
          "ALTER TABLE execution_capacity_reservations ADD COLUMN agentId TEXT",
        );
        this.db.exec(`UPDATE execution_capacity_reservations
          SET lead = ${this.capacityLeadSql("execution_capacity_reservations.workId")},
            agentId = ${this.capacityAgentSql("execution_capacity_reservations.workId")}`);
      });
    migrateCapacityLimits(this.db);
  }

  /**
   * Why capacity holds this work, or undefined when it may start. Lead turns may use any
   * free slot; other turns leave the unused lead slots free and count against a project
   * override. An agent override covers every turn of that agent.
   */
  private capacityWaitReason(
    workId: string,
    projectId: string | null,
  ): string | undefined {
    const turn = this.db
      .prepare(
        `WITH turn(workId) AS (SELECT ?) SELECT ${this.capacityLeadSql("turn.workId")} AS lead,
          ${this.capacityAgentSql("turn.workId")} AS agentId FROM turn`,
      )
      .get(workId) as {
      lead: number;
      agentId: string | null;
    };
    // The singleton row is seeded with the store and never deleted.
    const { globalLimit, minimumLeadSlots } = this.db
      .prepare(
        "SELECT globalLimit, minimumLeadSlots FROM scheduler_capacity_limits WHERE singleton = 1",
      )
      .get() as { globalLimit: number; minimumLeadSlots: number };
    const usage = this.db
      .prepare(
        `SELECT COUNT(*) AS total, COALESCE(SUM(lead), 0) AS lead,
          COALESCE(SUM(agentId = ?), 0) AS agent,
          COALESCE(SUM(projectId = ? AND lead = 0), 0) AS project
        FROM execution_capacity_reservations`,
      )
      .get(turn.agentId, projectId) as {
      total: number;
      lead: number;
      agent: number;
      project: number;
    };
    if (usage.total >= globalLimit)
      return `Capacity waiting: global active-turn limit (${globalLimit})`;
    const held = Math.max(0, minimumLeadSlots - usage.lead);
    if (turn.lead !== 1 && usage.total >= globalLimit - held)
      return `Capacity waiting: held for lead turns (${minimumLeadSlots})`;
    const agentLimit =
      turn.agentId === null
        ? undefined
        : (
            this.db
              .prepare(
                "SELECT agentLimit FROM scheduler_agent_capacity_limits WHERE profileId = ?",
              )
              .get(turn.agentId) as { agentLimit: number } | undefined
          )?.agentLimit;
    if (agentLimit !== undefined && usage.agent >= agentLimit)
      return `Capacity waiting: agent active-turn limit (${agentLimit})`;
    const projectLimit =
      turn.lead === 1 || projectId === null
        ? undefined
        : (
            this.db
              .prepare(
                "SELECT projectLimit FROM scheduler_project_capacity_limits WHERE projectId = ?",
              )
              .get(projectId) as { projectLimit: number } | undefined
          )?.projectLimit;
    if (projectLimit !== undefined && usage.project >= projectLimit)
      return `Capacity waiting: project active-turn limit (${projectLimit})`;
    return undefined;
  }

  holdUnfinishedOnOpen(): void {
    // An unresolved shutdown target must leave exactly today's restart hold.
    this.db.exec(
      `DELETE FROM execution_stop_targets WHERE origin = 'shutdown' AND ${this.liveWorkSql("execution_stop_targets.workId")}`,
    );
    const held = this.db
      .prepare(
        `UPDATE execution_intents SET state = 'held', reason = 'service restarted with unresolved execution' WHERE state IN ('submitting','running') AND ${this.liveWorkSql("execution_intents.workId")} RETURNING workId`,
      )
      .all() as { workId: string }[];
    if (this.hasTurnRequests)
      for (const row of held)
        this.db
          .prepare(
            "UPDATE turn_requests SET state = 'held', reason = 'service restarted with unresolved execution' WHERE workId = ?",
          )
          .run(row.workId);
  }

  begin(
    id: string,
    options: {
      projectId: string | null;
      requestSequence?: number;
      processIdentity?: RuntimeProcessIdentity | null;
      validate?: () => string[];
      refuse?: (reasons: string[]) => boolean;
    } = {
      projectId: null,
    },
  ): boolean {
    assertOwnedWorkWritable(this.db, this.get(id).workId);
    return transaction(this.db, () => {
      const reasons = options.validate?.() ?? [];
      if (reasons.length > 0) {
        const refused = options.refuse?.(reasons) ?? false;
        const reason = refused
          ? `Request refused: captured revisions no longer match (${reasons.join(", ")})`
          : `Admission waiting: ${reasons.join(", ")}`;
        this.db
          .prepare(
            `UPDATE execution_intents SET state = ?, reason = ?
           WHERE id = ? AND state IN ('ready','capacity-waiting')`,
          )
          .run(refused ? "held" : "ready", reason, id);
        if (refused) {
          const intent = this.db
            .prepare("SELECT workId FROM execution_intents WHERE id = ?")
            .get(id) as { workId: string } | undefined;
          if (intent) {
            this.db
              .prepare(
                "INSERT OR REPLACE INTO execution_request_refusals (workId, reason) VALUES (?, ?)",
              )
              .run(intent.workId, reason);
            if (this.hasTurnRequests)
              this.db
                .prepare(
                  "UPDATE turn_requests SET state = 'held', reason = ? WHERE workId = ? AND state = 'queued'",
                )
                .run(reason, intent.workId);
          }
        } else if (this.hasTurnRequests) {
          const intent = this.db
            .prepare("SELECT workId FROM execution_intents WHERE id = ?")
            .get(id) as { workId: string } | undefined;
          if (intent)
            this.db
              .prepare(
                "UPDATE turn_requests SET reason = ? WHERE workId = ? AND state = 'queued'",
              )
              .run(reason, intent.workId);
        }
        return false;
      }
      const pending = this.db
        .prepare("SELECT workId, state FROM execution_intents WHERE id = ?")
        .get(id) as { state: string; workId: string } | undefined;
      if (
        !pending ||
        (pending.state !== "ready" && pending.state !== "capacity-waiting")
      ) {
        return false;
      }
      const powerGate = this.db
        .prepare(`SELECT wakeHeld FROM execution_power_supervision
        WHERE singleton = 1`)
        .get() as { wakeHeld: number } | undefined;
      if (powerGate?.wakeHeld === 1) {
        const reason = "Admission waiting: power-event reconciliation";
        this.db
          .prepare(`UPDATE execution_intents
          SET state = 'capacity-waiting', reason = ?
          WHERE id = ? AND state IN ('ready','capacity-waiting')`)
          .run(reason, id);
        if (this.hasTurnRequests)
          this.db
            .prepare(`UPDATE turn_requests SET reason = ?
            WHERE workId = ? AND state = 'queued'`)
            .run(reason, pending.workId);
        return false;
      }
      const capacityReason = this.capacityWaitReason(
        pending.workId,
        options.projectId,
      );
      if (capacityReason) {
        this.db
          .prepare(
            "UPDATE execution_intents SET state = 'capacity-waiting', reason = ? WHERE id = ? AND state IN ('ready','capacity-waiting')",
          )
          .run(capacityReason, id);
        if (this.hasTurnRequests)
          this.db
            .prepare(
              "UPDATE turn_requests SET reason = ? WHERE workId = ? AND state = 'queued'",
            )
            .run(capacityReason, pending.workId);
        return false;
      }
      const allowanceReason = this.allowanceWaitReason(pending.workId);
      if (allowanceReason) {
        this.db
          .prepare(
            "UPDATE execution_intents SET state = 'ready', reason = ? WHERE id = ? AND state IN ('ready','capacity-waiting')",
          )
          .run(allowanceReason, id);
        if (this.hasTurnRequests)
          this.db
            .prepare(
              "UPDATE turn_requests SET reason = ? WHERE workId = ? AND state = 'queued'",
            )
            .run(allowanceReason, pending.workId);
        return false;
      }
      const admitted =
        this.db
          .prepare(
            `UPDATE execution_intents SET state = 'submitting', reason = NULL
           WHERE id = ? AND state IN ('ready','capacity-waiting')
           AND NOT EXISTS (
             SELECT 1 FROM task_execution_bindings b JOIN task_writer_holds h ON h.taskId = b.taskId
             WHERE b.workId = execution_intents.workId
           )
           AND NOT EXISTS (
             SELECT 1 FROM task_execution_bindings b
             JOIN task_writer_ambiguity_holds h ON h.taskId = b.taskId
             WHERE b.workId = execution_intents.workId
           )
           AND NOT EXISTS (
             SELECT 1 FROM task_execution_bindings b
             JOIN task_archival_holds h ON h.taskId = b.taskId
             WHERE b.workId = execution_intents.workId
           )
           AND NOT EXISTS (
             SELECT 1 FROM execution_intents AS other
             WHERE other.workspace = execution_intents.workspace
             AND other.id != execution_intents.id
             AND other.state IN ('held','submitting','running')
             AND NOT EXISTS (
               SELECT 1 FROM execution_request_refusals r WHERE r.workId = other.workId
             )
           ) RETURNING id`,
          )
          .get(id) !== undefined;
      if (admitted) {
        const workId = (
          this.db
            .prepare("SELECT workId FROM execution_intents WHERE id = ?")
            .get(id) as { workId: string }
        ).workId;
        // Only a Codex task turn can run with command network access and only a Claude
        // task turn with local listening: drafting runs have no binding and stay off, as
        // does the other harness. Writes execution_intent_network_access and
        // execution_intent_local_listening.
        for (const [intentTable, projectTable, harness] of [
          [
            "execution_intent_network_access",
            "project_command_network_access",
            "codex",
          ],
          [
            "execution_intent_local_listening",
            "project_local_listening",
            "claude",
          ],
        ] as const)
          this.db
            .prepare(`INSERT OR REPLACE INTO ${intentTable} (intentId, enabled)
          SELECT ?, EXISTS (
            SELECT 1 FROM ${projectTable} p
            JOIN task_execution_bindings b ON b.workId = ?
            WHERE p.projectId = ? AND p.enabled = 1 AND b.harness = '${harness}')
            ${
              // A draft turn never gets any of the expansions.
              this.hasTurnRequests
                ? "AND NOT EXISTS (SELECT 1 FROM turn_requests r WHERE r.workId = ? AND r.draftTurn = 1)"
                : ""
            }`)
            .run(
              id,
              workId,
              options.projectId,
              ...(this.hasTurnRequests ? [workId] : []),
            );
        this.db
          .prepare(`INSERT OR REPLACE INTO execution_intent_reasoning_summaries
            (intentId, enabled, captureMode, generation)
          SELECT ?, EXISTS (
            SELECT 1 FROM project_reasoning_summaries p
            JOIN task_execution_bindings b ON b.workId = ?
            WHERE p.projectId = ? AND p.enabled = 1),
            COALESCE((SELECT mode FROM project_diagnostic_capture WHERE projectId = ?), 'enhanced'),
            COALESCE((SELECT generation FROM project_reasoning_summaries WHERE projectId = ?), 0)
          ${this.hasTurnRequests ? "AND NOT EXISTS (SELECT 1 FROM turn_requests r WHERE r.workId = ? AND r.draftTurn = 1)" : ""}`)
          .run(
            id,
            workId,
            options.projectId,
            options.projectId,
            options.projectId,
            ...(this.hasTurnRequests ? [workId] : []),
          );
        // A task turn takes the project's level; draft turns and drafting runs stay strict.
        this.db
          .prepare(
            "INSERT OR REPLACE INTO execution_intent_sandbox_level (intentId, level) VALUES (?, ?)",
          )
          .run(
            id,
            options.projectId === null
              ? "strict"
              : this.applicableSandboxLevel(id, options.projectId),
          );
        const retryGeneration = this.db
          .prepare(`SELECT chainId FROM execution_retry_generations
          WHERE workId = ?`)
          .get(workId) as { chainId: string } | undefined;
        if (!retryGeneration) {
          this.db
            .prepare(`INSERT INTO execution_retry_chains
            (chainId, cabRetriesUsed, codexRetriesUsed, nextEligibleAt)
            VALUES (?, 0, 0, NULL)`)
            .run(workId);
          this.db
            .prepare(`INSERT INTO execution_retry_generations
            (workId, chainId, retryIndex) VALUES (?, ?, 0)`)
            .run(workId, workId);
        }
        this.db
          .prepare(`INSERT INTO task_writer_admissions (workId, workspace)
          SELECT workId, workspace FROM execution_intents WHERE id = ?`)
          .run(id);
        this.db
          .prepare(`WITH turn(workId) AS (SELECT ?)
          INSERT INTO execution_capacity_reservations (workId, projectId, lead, agentId)
          SELECT turn.workId, ?, ${this.capacityLeadSql("turn.workId")},
            ${this.capacityAgentSql("turn.workId")} FROM turn`)
          .run(workId, options.projectId);
        const taskBinding = this.taskBinding(workId);
        if (taskBinding) {
          // Plain INSERT: a second charge for one generation is a defect and rolls back.
          this.db
            .prepare(`INSERT INTO task_execution_charges (workId, taskId, chargedAt)
              VALUES (?, ?, ?)`)
            .run(workId, taskBinding.taskId, Date.now());
          // A draft turn only checks the lead is still pending: it never activates it.
          const draftTurn =
            this.hasTurnRequests &&
            this.db
              .prepare(
                "SELECT 1 FROM turn_requests WHERE workId = ? AND draftTurn = 1",
              )
              .get(workId) !== undefined;
          const activated = this.db
            .prepare(`UPDATE domain_assignments
            SET state = ${draftTurn ? "state" : "'running'"}
            WHERE id = ? AND taskId = ? AND version = ?
              AND state IN (${draftTurn ? "'pending'" : "'pending', 'running'"})
              AND EXISTS (
                SELECT 1 FROM task_execution_bindings binding
                WHERE binding.workId = ?
                  AND binding.assignmentId = domain_assignments.id
                  AND binding.taskId = domain_assignments.taskId
                  AND binding.assignmentVersion = domain_assignments.version
              ) RETURNING id`)
            .get(
              taskBinding.assignmentId,
              taskBinding.taskId,
              taskBinding.assignmentVersion,
              workId,
            ) as { id: string } | undefined;
          if (!activated)
            throw new Error(
              "Assignment admission no longer matches its bound version",
            );
        }
        if (this.hasTurnRequests)
          this.db
            .prepare(
              "UPDATE turn_requests SET state = 'active', reason = NULL WHERE workId = ? AND state = 'queued'",
            )
            .run(workId);
        this.db
          .prepare(`INSERT INTO task_work_revisions
          (workId, assignmentId, conversationRevision, workRevision)
          SELECT b.workId, b.assignmentId, b.conversationRevision,
            COALESCE((
              SELECT MAX(existing.workRevision) FROM task_work_revisions existing
              WHERE existing.assignmentId = b.assignmentId
              AND existing.conversationRevision = b.conversationRevision
            ), 0) + 1
          FROM task_execution_bindings b
          JOIN execution_intents e ON e.workId = b.workId
          WHERE e.id = ?`)
          .run(id);
        this.db
          .prepare(`DELETE FROM task_work_revision_pending
          WHERE workId = (SELECT workId FROM execution_intents WHERE id = ?) `)
          .run(id);
        if (options.requestSequence !== undefined) {
          const requestSequence = z
            .number()
            .int()
            .positive()
            .parse(options.requestSequence);
          const workRevision =
            (
              this.db
                .prepare(
                  "SELECT workRevision FROM task_work_revisions WHERE workId = ?",
                )
                .get(pending.workId) as { workRevision: number } | undefined
            )?.workRevision ?? null;
          const processIdentity = options.processIdentity
            ? processIdentitySchema.parse(options.processIdentity)
            : null;
          this.db
            .prepare(`INSERT INTO execution_recovery_identities
            (workId, workRevision, requestSequence, processId, processStartedAt,
              bootId, threadId, turnId, inspectionKind, terminalStatus)
            VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL)`)
            .run(
              pending.workId,
              workRevision,
              requestSequence,
              processIdentity?.processId ?? null,
              processIdentity?.processStartedAt ?? null,
              processIdentity?.bootId ?? null,
            );
          this.db
            .prepare(`INSERT OR IGNORE INTO execution_pending_effects
            (workId, effectKey, state, reason)
            SELECT ?, 'assignment-result', 'pending',
              'Assignment result has not been committed'
            WHERE EXISTS (SELECT 1 FROM task_execution_bindings WHERE workId = ?)`)
            .run(pending.workId, pending.workId);
        }
      } else {
        const intent = this.db
          .prepare(
            "SELECT workId, workspace, state FROM execution_intents WHERE id = ?",
          )
          .get(id) as
          | { state: string; workId: string; workspace: string }
          | undefined;
        if (intent?.state === "ready" || intent?.state === "capacity-waiting") {
          const binding = this.db
            .prepare(
              "SELECT taskId FROM task_execution_bindings WHERE workId = ?",
            )
            .get(intent.workId) as { taskId: string } | undefined;
          const taskHold = binding ? this.taskHold(binding.taskId) : undefined;
          const unresolved = this.db
            .prepare(`SELECT state, reason FROM execution_intents
              WHERE workspace = ? AND id != ? AND state IN ('held','submitting','running')
              ORDER BY rowid LIMIT 1`)
            .get(intent.workspace, id) as
            | { state: string; reason: string | null }
            | undefined;
          const reason = taskHold
            ? `Admission waiting: ${taskHold}`
            : unresolved?.state === "held"
              ? `Workspace has unresolved execution${unresolved.reason ? `: ${unresolved.reason}` : ""}`
              : "Waiting for workspace writer";
          this.db
            .prepare(
              "UPDATE execution_intents SET state = 'ready', reason = ? WHERE id = ?",
            )
            .run(reason, id);
          if (this.hasTurnRequests)
            this.db
              .prepare(
                "UPDATE turn_requests SET reason = ? WHERE workId = ? AND state = 'queued'",
              )
              .run(reason, intent.workId);
        }
      }
      return admitted;
    });
  }

  /** Records a per-turn process identity before that turn's prompt is released. */
  recordTurnProcess(
    threadId: string,
    processIdentity: RuntimeProcessIdentity,
  ): boolean {
    const identity = processIdentitySchema.parse(processIdentity);
    return transaction(this.db, () => {
      const rows = this.db
        .prepare(`SELECT identity.workId FROM execution_recovery_identities identity
          JOIN execution_intents intent ON intent.workId = identity.workId
          WHERE identity.threadId = ? AND identity.turnId IS NULL
            AND identity.processId IS NULL AND intent.state = 'submitting'
            AND intent.threadId = ? AND intent.turnId IS NULL LIMIT 2`)
        .all(threadId, threadId) as Array<{ workId: string }>;
      const workId = rows.length === 1 ? rows[0]?.workId : undefined;
      if (!workId) return false;
      assertOwnedWorkWritable(this.db, workId);
      this.db
        .prepare(`UPDATE execution_recovery_identities
          SET processId = ?, processStartedAt = ?, bootId = ? WHERE workId = ?`)
        .run(
          identity.processId,
          identity.processStartedAt,
          identity.bootId,
          workId,
        );
      return true;
    });
  }

  bindThread(id: string, threadId: string): boolean {
    assertOwnedWorkWritable(this.db, this.get(id).workId);
    if (
      this.db
        .prepare(
          "UPDATE execution_intents SET threadId = ? WHERE id = ? AND state = 'submitting' AND threadId IS NULL RETURNING id",
        )
        .get(threadId, id) !== undefined
    ) {
      this.db
        .prepare(
          "UPDATE execution_recovery_identities SET threadId = ? WHERE workId = (SELECT workId FROM execution_intents WHERE id = ?)",
        )
        .run(threadId, id);
      return true;
    }
    const held = this.db
      .prepare(`UPDATE execution_intents SET threadId = ? WHERE id = ? AND state = 'held'
        AND threadId IS NULL AND turnId IS NULL AND EXISTS (
          SELECT 1 FROM execution_stop_targets s WHERE s.workId = execution_intents.workId
        ) RETURNING workId`)
      .get(threadId, id) as { workId: string } | undefined;
    if (held) {
      this.db
        .prepare(
          "UPDATE execution_recovery_identities SET threadId = ? WHERE workId = ?",
        )
        .run(threadId, held.workId);
      this.bindStopIdentity(held.workId, threadId);
    }
    return false;
  }

  bindTurn(id: string, turnId: string, runtimeGeneration?: string): boolean {
    assertOwnedWorkWritable(this.db, this.get(id).workId);
    const ownsTransaction = !this.db.isTransaction;
    if (ownsTransaction) this.db.exec("BEGIN IMMEDIATE");
    const finish = (result: boolean): boolean => {
      if (ownsTransaction) this.db.exec("COMMIT");
      return result;
    };
    try {
      if (
        this.db
          .prepare(
            "UPDATE execution_intents SET state = 'running', turnId = ? WHERE id = ? AND state = 'submitting' AND turnId IS NULL RETURNING id",
          )
          .get(turnId, id) !== undefined
      ) {
        this.db
          .prepare(
            "UPDATE execution_recovery_identities SET turnId = ?, runtimeGeneration = COALESCE(?, runtimeGeneration) WHERE workId = (SELECT workId FROM execution_intents WHERE id = ?)",
          )
          .run(turnId, runtimeGeneration ?? null, id);
        this.noteBoundRuntimeTurn(id, turnId);
        return finish(true);
      }
      const stoppedThreadId = this.get(id).threadId;
      if (stoppedThreadId) {
        const stopped = this.db
          .prepare(`UPDATE execution_intents SET turnId = ? WHERE id = ? AND state = 'held'
          AND threadId = ? AND turnId IS NULL AND EXISTS (
            SELECT 1 FROM execution_stop_targets s WHERE s.workId = execution_intents.workId
          ) RETURNING workId`)
          .get(turnId, id, stoppedThreadId) as { workId: string } | undefined;
        if (stopped) {
          this.db
            .prepare(
              "UPDATE execution_recovery_identities SET turnId = ?, runtimeGeneration = COALESCE(?, runtimeGeneration) WHERE workId = ?",
            )
            .run(turnId, runtimeGeneration ?? null, stopped.workId);
          this.noteBoundRuntimeTurn(id, turnId);
          this.bindStopIdentity(stopped.workId, stoppedThreadId, turnId);
          return finish(false);
        }
      }
      // The server may return after a callback has held this submission. Record
      // the server turn identity without reviving the writer or admitting work.
      if (
        this.db
          .prepare(
            "UPDATE execution_intents SET turnId = ? WHERE id = ? AND state = 'held' AND threadId IS NOT NULL AND turnId IS NULL RETURNING id",
          )
          .get(turnId, id) !== undefined
      ) {
        this.db
          .prepare(
            "UPDATE execution_recovery_identities SET turnId = ?, runtimeGeneration = COALESCE(?, runtimeGeneration) WHERE workId = (SELECT workId FROM execution_intents WHERE id = ?)",
          )
          .run(turnId, runtimeGeneration ?? null, id);
        this.noteBoundRuntimeTurn(id, turnId);
        return finish(false);
      }
      this.db
        .prepare(
          "UPDATE execution_intents SET reason = COALESCE(reason, '') || '; conflicting turn/start response: ' || ? WHERE id = ? AND state = 'held' AND turnId IS NOT NULL AND turnId != ?",
        )
        .run(turnId, id, turnId);
      return finish(false);
    } catch (error) {
      if (ownsTransaction && this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  holdPendingTurn(
    id: string,
    threadId: string,
    turnId: string,
    reason: string,
  ): boolean {
    assertOwnedWorkWritable(this.db, this.get(id).workId);
    return (
      this.db
        .prepare(
          "UPDATE execution_intents SET state = 'held', reason = ?, turnId = ? WHERE id = ? AND state IN ('submitting','held') AND threadId = ? AND turnId IS NULL RETURNING id",
        )
        .get(reason, turnId, id, threadId) !== undefined
    );
  }

  /** Returns false when the intent was already settled and stays unheld. */
  hold(id: string, reason: string): boolean {
    assertOwnedWorkWritable(this.db, this.get(id).workId);
    const held = this.db
      .prepare(
        "UPDATE execution_intents SET state = 'held', reason = ? WHERE id = ? AND state NOT IN ('completed','reconciled','resolved-failed') RETURNING workId",
      )
      .get(reason, id) as { workId: string } | undefined;
    // A settled intent keeps its request settled so later inbox delivery is not blocked.
    if (held && this.hasTurnRequests)
      this.db
        .prepare(
          "UPDATE turn_requests SET state = 'held', reason = ? WHERE workId = ?",
        )
        .run(reason, held.workId);
    return held !== undefined;
  }

  /**
   * Records an assignment request that failed before `startTurn` was called as refused
   * before it ran, releasing its writer and capacity so Start again can queue it afresh.
   * cab is the only sender of a turn, so nothing ran; a created or resumed thread may stay
   * idle. Returns false, changing nothing, when anything else holds the execution: it is
   * no longer submitting, a turn or other thread is bound, a Stop or task hold applies, or
   * an effect other than its result is pending. The caller then holds it as before.
   */
  refusePreTurn(
    id: string,
    refusal: {
      stage: PreTurnStage;
      failureClass: PreTurnFailureClass;
      reason: string;
      threadId: string | null;
    },
  ): boolean {
    const workId = this.get(id).workId;
    assertOwnedWorkWritable(this.db, workId);
    if (!this.hasTurnRequests) return false;
    const reason = z.string().min(1).max(4000).parse(refusal.reason);
    try {
      return transaction(this.db, () => {
        const intent = this.db
          .prepare(
            "SELECT state, threadId, turnId FROM execution_intents WHERE id = ?",
          )
          .get(id) as
          | { state: string; threadId: string | null; turnId: string | null }
          | undefined;
        const binding = this.taskBinding(workId);
        if (
          intent?.state !== "submitting" ||
          intent.turnId !== null ||
          intent.threadId !== refusal.threadId ||
          !binding ||
          this.stopTarget(workId) ||
          this.taskHold(binding.taskId) !== undefined ||
          this.db
            .prepare(`SELECT 1 FROM execution_pending_effects
              WHERE workId = ? AND state = 'pending' AND effectKey != 'assignment-result'`)
            .get(workId)
        )
          return false;
        this.db
          .prepare(
            "UPDATE execution_intents SET state = 'held', reason = ? WHERE id = ?",
          )
          .run(reason, id);
        this.recordPreTurnRefusalWithin(workId, reason, {
          origin: "runtime",
          ...refusal,
        });
        // Checked with the same proof Start again reads; anything else rolls back to a hold.
        if (!this.refusedBeforeStart(workId))
          throw new PreTurnRefusalUnprovenError();
        // The only refund, and only once that proof holds: startTurn was never called.
        this.db
          .prepare(`UPDATE task_execution_charges SET correctedAt = ?
            WHERE workId = ? AND correctedAt IS NULL`)
          .run(Date.now(), workId);
        return true;
      });
    } catch (error) {
      if (error instanceof PreTurnRefusalUnprovenError) return false;
      throw error;
    }
  }

  /** Inside the caller's transaction, with the intent already held under `reason`. */
  private recordPreTurnRefusalWithin(
    workId: string,
    reason: string,
    refusal: {
      origin: "runtime" | "operator-adopted";
      stage: PreTurnStage | null;
      failureClass: PreTurnFailureClass | null;
      threadId: string | null;
    },
    id: string = randomUUID(),
  ): void {
    this.db
      .prepare(
        "INSERT INTO execution_request_refusals (workId, reason) VALUES (?, ?)",
      )
      .run(workId, reason);
    this.db
      .prepare(`INSERT INTO execution_pre_turn_refusals
        (workId, id, origin, stage, failureClass, threadId) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(
        workId,
        id,
        refusal.origin,
        refusal.stage,
        refusal.failureClass,
        refusal.threadId,
      );
    this.db
      .prepare(
        "UPDATE turn_requests SET state = 'held', reason = ? WHERE workId = ?",
      )
      .run(reason, workId);
    this.db
      .prepare(`UPDATE execution_pending_effects SET state = 'settled',
        reason = 'Request refused before it ran'
        WHERE workId = ? AND effectKey = 'assignment-result' AND state = 'pending'`)
      .run(workId);
    this.db
      .prepare("DELETE FROM execution_capacity_reservations WHERE workId = ?")
      .run(workId);
    this.db
      .prepare("DELETE FROM task_writer_admissions WHERE workId = ?")
      .run(workId);
  }

  wait(id: string, reason: string): void {
    assertOwnedWorkWritable(this.db, this.get(id).workId);
    this.db
      .prepare(
        "UPDATE execution_intents SET state = 'ready', reason = ? WHERE id = ? AND state IN ('ready','capacity-waiting')",
      )
      .run(reason, id);
    if (this.hasTurnRequests)
      this.db
        .prepare(
          "UPDATE turn_requests SET reason = ? WHERE workId = (SELECT workId FROM execution_intents WHERE id = ?) AND state = 'queued'",
        )
        .run(reason, id);
  }

  holdTerminalConflict(id: string, reason: string): void {
    assertOwnedWorkWritable(this.db, this.get(id).workId);
    this.db
      .prepare(
        "UPDATE execution_intents SET state = 'held', reason = ? WHERE id = ? AND state IN ('submitting','running','completed')",
      )
      .run(reason, id);
    if (this.hasTurnRequests)
      this.db
        .prepare(
          "UPDATE turn_requests SET state = 'held', reason = ? WHERE workId = (SELECT workId FROM execution_intents WHERE id = ?)",
        )
        .run(reason, id);
  }

  resolveFailedGeneration(
    input: FailureResolutionEvidence,
  ): FailedGenerationResolution | undefined {
    const value = failureResolutionSchema.parse(input);
    if (!harnessRetrySupported(value.harness))
      throw new Error(`Retry is not supported for harness: ${value.harness}`);
    if (!this.hasTurnRequests)
      throw new Error("Retry resolution requires durable turn requests");
    return transaction(this.db, () => {
      const committed = this.db
        .prepare(`SELECT * FROM execution_retry_resolutions
        WHERE failedWorkId = ?`)
        .get(value.workId) as
        | {
            failedWorkId: string;
            retryWorkId: string;
            retryIndex: number;
            cabRetriesUsed: number;
            codexRetriesUsed: number;
            workRevision: number | null;
            requestSequence: number;
            threadId: string;
            turnId: string;
            reasonCode: string;
            failureSource: string;
            codexRetries: number;
            nextEligibleAt: number;
          }
        | undefined;
      if (committed) {
        if (
          committed.workRevision !== value.workRevision ||
          committed.requestSequence !== value.requestSequence ||
          committed.threadId !== value.threadId ||
          committed.turnId !== value.turnId ||
          committed.reasonCode !== value.reasonCode ||
          committed.failureSource !== retryFailureSource[value.harness] ||
          committed.codexRetries !== value.harnessRetries
        )
          throw new Error(
            "Retry resolution proof does not match the committed generation",
          );
        return {
          failedWorkId: committed.failedWorkId,
          retryWorkId: committed.retryWorkId,
          retryIndex: committed.retryIndex,
          cabRetriesUsed: committed.cabRetriesUsed,
          harnessRetriesUsed: committed.codexRetriesUsed,
          nextEligibleAt: committed.nextEligibleAt,
        };
      }

      assertOwnedWorkWritable(this.db, value.workId);
      const current = this.db
        .prepare(`SELECT intent.id, intent.state, intent.threadId,
        intent.turnId, intent.workspace, request.requestKey, request.kind,
        request.taskId, request.projectId, request.assignmentId, request.taskVersion,
        request.assignmentVersion, request.instructionsRevision,
        request.profileRevision, request.prompt, request.state AS requestState,
        request.draftTurn, request.draftTaskDigest,
        request.sequence AS requestSequence, identity.workRevision,
        identity.requestSequence AS identitySequence,
        identity.threadId AS identityThreadId, identity.turnId AS identityTurnId,
        identity.inspectionKind, identity.terminalStatus
        FROM execution_intents intent
        JOIN turn_requests request ON request.workId = intent.workId
        JOIN execution_recovery_identities identity ON identity.workId = intent.workId
        WHERE intent.workId = ?`)
        .get(value.workId) as
        | {
            id: string;
            state: string;
            threadId: string | null;
            turnId: string | null;
            workspace: string;
            requestKey: string;
            kind: string;
            taskId: string | null;
            projectId: string | null;
            assignmentId: string | null;
            taskVersion: number | null;
            assignmentVersion: number | null;
            instructionsRevision: number | null;
            profileRevision: number | null;
            prompt: string;
            requestState: string;
            draftTurn: number;
            draftTaskDigest: string | null;
            requestSequence: number;
            workRevision: number | null;
            identitySequence: number;
            identityThreadId: string | null;
            identityTurnId: string | null;
            inspectionKind: string | null;
            terminalStatus: string | null;
          }
        | undefined;
      const actualWorkRevision =
        (
          this.db
            .prepare(`SELECT workRevision FROM task_work_revisions
        WHERE workId = ?`)
            .get(value.workId) as { workRevision: number } | undefined
        )?.workRevision ?? null;
      if (
        current?.state !== "held" ||
        current.requestState !== "held" ||
        current.workRevision !== value.workRevision ||
        actualWorkRevision !== value.workRevision ||
        current.requestSequence !== value.requestSequence ||
        current.identitySequence !== value.requestSequence ||
        current.threadId !== value.threadId ||
        current.identityThreadId !== value.threadId ||
        current.turnId !== value.turnId ||
        current.identityTurnId !== value.turnId ||
        current.inspectionKind !== "exact-terminal-failed" ||
        current.terminalStatus !== "failed"
      )
        throw new Error(
          "Retry resolution evidence does not match the exact failed generation",
        );

      const writer = this.db
        .prepare(`SELECT 1 FROM task_writer_admissions
        WHERE workId = ?`)
        .get(value.workId);
      const reservation = this.db
        .prepare(`SELECT 1 FROM execution_capacity_reservations
        WHERE workId = ?`)
        .get(value.workId);
      if (!writer || !reservation)
        throw new Error(
          "Failed generation no longer owns its exact writer and capacity",
        );

      const independentlyHeld = this.db
        .prepare(`SELECT
        EXISTS (SELECT 1 FROM execution_stop_targets WHERE workId = ?) AS stopped,
        EXISTS (SELECT 1 FROM execution_request_refusals WHERE workId = ?) AS refused,
        EXISTS (SELECT 1 FROM execution_pending_effects
          WHERE workId = ? AND state = 'pending'
          AND NOT (? = 1 AND effectKey = 'assignment-result')) AS pendingEffect,
        EXISTS (SELECT 1 FROM task_execution_bindings binding
          JOIN task_writer_holds hold ON hold.taskId = binding.taskId
          WHERE binding.workId = ?) AS taskHold,
        EXISTS (SELECT 1 FROM task_execution_bindings binding
          JOIN task_writer_ambiguity_holds hold ON hold.taskId = binding.taskId
          WHERE binding.workId = ?) AS ambiguousTaskHold,
        EXISTS (SELECT 1 FROM task_execution_bindings binding
          JOIN task_archival_holds hold ON hold.taskId = binding.taskId
          WHERE binding.workId = ?) AS archivalHold,
        EXISTS (SELECT 1 FROM task_execution_bindings binding
          JOIN task_execution_bindings otherBinding ON otherBinding.taskId = binding.taskId
          JOIN execution_intents other ON other.workId = otherBinding.workId
          JOIN task_writer_admissions otherAdmission ON otherAdmission.workId = other.workId
          WHERE binding.workId = ? AND other.workId != ?
          AND other.state IN ('held','submitting','running')) AS otherTaskWriter,
        EXISTS (SELECT 1 FROM execution_intents other
          JOIN task_writer_admissions otherAdmission ON otherAdmission.workId = other.workId
          WHERE other.workspace = ? AND other.workId != ?
          AND other.state IN ('held','submitting','running')) AS otherWorkspaceWriter`)
        .get(
          value.workId,
          value.workId,
          value.workId,
          current.draftTurn,
          value.workId,
          value.workId,
          value.workId,
          value.workId,
          value.workId,
          current.workspace,
          value.workId,
        ) as {
        stopped: number;
        refused: number;
        pendingEffect: number;
        taskHold: number;
        ambiguousTaskHold: number;
        archivalHold: number;
        otherTaskWriter: number;
        otherWorkspaceWriter: number;
      };
      if (
        !value.callbacksEnded ||
        !value.noSurvivor ||
        independentlyHeld.stopped ||
        independentlyHeld.refused ||
        independentlyHeld.pendingEffect ||
        independentlyHeld.taskHold ||
        independentlyHeld.ambiguousTaskHold ||
        independentlyHeld.archivalHold ||
        independentlyHeld.otherTaskWriter ||
        independentlyHeld.otherWorkspaceWriter
      ) {
        return undefined;
      }

      const generation = this.db
        .prepare(`SELECT chainId, retryIndex
        FROM execution_retry_generations WHERE workId = ?`)
        .get(value.workId) as
        | { chainId: string; retryIndex: number }
        | undefined;
      const chain = generation
        ? (this.db
            .prepare(`SELECT cabRetriesUsed, codexRetriesUsed
            FROM execution_retry_chains WHERE chainId = ?`)
            .get(generation.chainId) as
            | { cabRetriesUsed: number; codexRetriesUsed: number }
            | undefined)
        : undefined;
      if (
        !generation ||
        !chain ||
        generation.retryIndex !== chain.cabRetriesUsed
      )
        throw new Error(
          "Retry accounting state is unavailable or inconsistent",
        );

      const priorAttempt = this.db
        .prepare(`SELECT chainId, workRevision, requestSequence,
        threadId, turnId, reasonCode, failureSource, codexRetries, disposition
        FROM execution_retry_attempts WHERE workId = ?`)
        .get(value.workId) as
        | {
            chainId: string;
            workRevision: number | null;
            requestSequence: number;
            threadId: string;
            turnId: string;
            reasonCode: string;
            failureSource: string;
            codexRetries: number;
            disposition: string;
          }
        | undefined;
      if (priorAttempt) {
        if (
          priorAttempt.chainId !== generation.chainId ||
          priorAttempt.workRevision !== value.workRevision ||
          priorAttempt.requestSequence !== value.requestSequence ||
          priorAttempt.threadId !== value.threadId ||
          priorAttempt.turnId !== value.turnId ||
          priorAttempt.reasonCode !== value.reasonCode ||
          priorAttempt.failureSource !== retryFailureSource[value.harness] ||
          priorAttempt.codexRetries !== value.harnessRetries
        )
          throw new Error(
            "Retry attempt evidence conflicts with the recorded terminal failure",
          );
        return undefined;
      }

      const failureSource = retryFailureSource[value.harness];
      const harnessRetriesUsed = chain.codexRetriesUsed + value.harnessRetries;
      const cabRetriesUsed = chain.cabRetriesUsed + 1;
      if (harnessRetriesUsed + cabRetriesUsed > 2) {
        this.db
          .prepare(`UPDATE execution_retry_chains SET codexRetriesUsed = ?,
          nextEligibleAt = NULL WHERE chainId = ?`)
          .run(harnessRetriesUsed, generation.chainId);
        this.db
          .prepare(`INSERT INTO execution_retry_attempts
          (workId, chainId, workRevision, requestSequence, threadId, turnId,
            reasonCode, failureSource, codexRetries, disposition, createdAt)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'budget-exhausted', ?)`)
          .run(
            value.workId,
            generation.chainId,
            value.workRevision,
            value.requestSequence,
            value.threadId,
            value.turnId,
            value.reasonCode,
            failureSource,
            value.harnessRetries,
            Date.now(),
          );
        return undefined;
      }

      const retryIndex = cabRetriesUsed;
      const retryWorkId = `retry:${generation.chainId}:${retryIndex}`;
      const retryRequestKey = retryWorkId;
      this.db
        .prepare(`INSERT INTO execution_intents
        (id, workId, prompt, workspace, state, reason, threadId, turnId,
          accountType, sandbox, approval)
        VALUES (?, ?, ?, ?, 'ready', NULL, NULL, NULL, 'chatgpt', 'workspaceWrite', 'never')`)
        .run(randomUUID(), retryWorkId, current.prompt, current.workspace);
      this.db
        .prepare(`INSERT INTO execution_request_predecessors
        (workId, previousWorkId, predecessorKnown) VALUES (?, NULL, 1)`)
        .run(retryWorkId);
      this.db
        .prepare(`INSERT INTO task_execution_bindings
        (workId, taskId, assignmentId, assignmentVersion, instructionsRevision,
          profileRevision, conversationRevision, harness)
        SELECT ?, taskId, assignmentId, assignmentVersion, instructionsRevision,
          profileRevision, conversationRevision, harness FROM task_execution_bindings
        WHERE workId = ?`)
        .run(retryWorkId, value.workId);
      this.db
        .prepare(`INSERT INTO turn_requests
        (requestKey, workId, kind, taskId, projectId, assignmentId, taskVersion,
          assignmentVersion, instructionsRevision, profileRevision, prompt,
          workspace, previousWorkId, state, reason, nextEligibleAt, draftTurn,
          draftTaskDigest)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'queued', NULL, ?, ?, ?)`)
        .run(
          retryRequestKey,
          retryWorkId,
          current.kind,
          current.taskId,
          current.projectId,
          current.assignmentId,
          current.taskVersion,
          current.assignmentVersion,
          current.instructionsRevision,
          current.profileRevision,
          current.prompt,
          current.workspace,
          value.nextEligibleAt,
          current.draftTurn,
          current.draftTaskDigest,
        );
      const resolved = this.db
        .prepare(`UPDATE execution_intents SET state = 'resolved-failed',
        reason = ? WHERE workId = ? AND state = 'held' RETURNING workId`)
        .get(
          `Confirmed transient failure (${value.reasonCode}); retry queued`,
          value.workId,
        );
      if (!resolved)
        throw new Error("Failed generation changed before retry resolution");
      if (current.draftTurn === 1)
        this.db
          .prepare(`UPDATE execution_pending_effects SET state = 'settled',
          reason = 'Draft turns record no result'
          WHERE workId = ? AND effectKey = 'assignment-result' AND state = 'pending'`)
          .run(value.workId);
      this.db
        .prepare(`UPDATE turn_requests SET state = 'held',
        reason = 'Confirmed transient failure resolved; retry queued'
        WHERE workId = ? AND state = 'held'`)
        .run(value.workId);
      this.db
        .prepare(`DELETE FROM execution_capacity_reservations WHERE workId = ?`)
        .run(value.workId);
      this.db
        .prepare(`DELETE FROM task_writer_admissions WHERE workId = ?`)
        .run(value.workId);
      this.db
        .prepare(`UPDATE execution_retry_chains SET cabRetriesUsed = ?,
        codexRetriesUsed = ?, nextEligibleAt = ? WHERE chainId = ?`)
        .run(
          cabRetriesUsed,
          harnessRetriesUsed,
          value.nextEligibleAt,
          generation.chainId,
        );
      this.db
        .prepare(`INSERT INTO execution_retry_generations
        (workId, chainId, retryIndex) VALUES (?, ?, ?)`)
        .run(retryWorkId, generation.chainId, retryIndex);
      this.db
        .prepare(`INSERT INTO execution_retry_attempts
        (workId, chainId, workRevision, requestSequence, threadId, turnId,
          reasonCode, failureSource, codexRetries, disposition, createdAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'retry-queued', ?)`)
        .run(
          value.workId,
          generation.chainId,
          value.workRevision,
          value.requestSequence,
          value.threadId,
          value.turnId,
          value.reasonCode,
          failureSource,
          value.harnessRetries,
          Date.now(),
        );
      this.db
        .prepare(`INSERT INTO execution_retry_resolutions
        (failedWorkId, retryWorkId, chainId, retryIndex, workRevision,
          requestSequence, threadId, turnId, reasonCode, failureSource,
          codexRetries, cabRetriesUsed, codexRetriesUsed,
          nextEligibleAt, createdAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          value.workId,
          retryWorkId,
          generation.chainId,
          retryIndex,
          value.workRevision,
          value.requestSequence,
          value.threadId,
          value.turnId,
          value.reasonCode,
          failureSource,
          value.harnessRetries,
          cabRetriesUsed,
          harnessRetriesUsed,
          value.nextEligibleAt,
          Date.now(),
        );
      // The retry carries the failed work's queued inbox batch, as a requeue does.
      this.moveQueuedDeliveryBatch(value.workId, retryWorkId);
      this.db
        .prepare(`INSERT INTO execution_recovery_observations
        (id, workId, kind, reason, recordedAt)
        VALUES (?, ?, 'retry-enqueued', ?, ?)`)
        .run(
          randomUUID(),
          value.workId,
          recoveryReason("retry-enqueued"),
          Date.now(),
        );
      return {
        failedWorkId: value.workId,
        retryWorkId,
        retryIndex,
        cabRetriesUsed,
        harnessRetriesUsed,
        nextEligibleAt: value.nextEligibleAt,
      };
    });
  }

  /**
   * Releases a turn that planned shutdown interrupted, once its exact bound turn
   * reported failed after an acknowledged interrupt: the writer and capacity go,
   * and the same request is requeued as a fresh generation that resumes the
   * thread. Returns undefined, releasing nothing, while any other hold remains.
   * It never touches the transient-retry allowance.
   */
  resolveShutdownInterrupted(
    input: ShutdownResolutionEvidence,
  ): ShutdownInterruptResolution | undefined {
    const value = shutdownResolutionSchema.parse(input);
    if (!this.hasTurnRequests)
      throw new Error("Shutdown resolution requires durable turn requests");
    return transaction(this.db, () => {
      const committed = this.db
        .prepare(`SELECT * FROM execution_shutdown_resolutions
        WHERE interruptedWorkId = ?`)
        .get(value.workId) as
        | {
            interruptedWorkId: string;
            requeueWorkId: string;
            workRevision: number | null;
            requestSequence: number;
            threadId: string;
            turnId: string;
            harness: string;
          }
        | undefined;
      if (committed) {
        if (
          committed.workRevision !== value.workRevision ||
          committed.requestSequence !== value.requestSequence ||
          committed.threadId !== value.threadId ||
          committed.turnId !== value.turnId ||
          committed.harness !== value.harness
        )
          throw new Error(
            "Shutdown resolution proof does not match the committed generation",
          );
        return {
          interruptedWorkId: committed.interruptedWorkId,
          requeueWorkId: committed.requeueWorkId,
        };
      }

      assertOwnedWorkWritable(this.db, value.workId);
      const current = this.db
        .prepare(`SELECT intent.id, intent.state, intent.threadId,
        intent.turnId, intent.workspace, request.kind, request.taskId,
        request.projectId, request.assignmentId, request.taskVersion,
        request.assignmentVersion, request.instructionsRevision,
        request.profileRevision, request.prompt, request.state AS requestState,
        request.draftTurn, request.draftTaskDigest,
        request.sequence AS requestSequence, identity.workRevision,
        identity.requestSequence AS identitySequence,
        identity.threadId AS identityThreadId, identity.turnId AS identityTurnId,
        identity.inspectionKind, identity.terminalStatus,
        binding.harness AS bindingHarness
        FROM execution_intents intent
        JOIN turn_requests request ON request.workId = intent.workId
        JOIN execution_recovery_identities identity ON identity.workId = intent.workId
        JOIN task_execution_bindings binding ON binding.workId = intent.workId
        WHERE intent.workId = ?`)
        .get(value.workId) as
        | {
            id: string;
            state: string;
            threadId: string | null;
            turnId: string | null;
            workspace: string;
            kind: string;
            taskId: string | null;
            projectId: string | null;
            assignmentId: string | null;
            taskVersion: number | null;
            assignmentVersion: number | null;
            instructionsRevision: number | null;
            profileRevision: number | null;
            prompt: string;
            requestState: string;
            draftTurn: number;
            draftTaskDigest: string | null;
            requestSequence: number;
            workRevision: number | null;
            identitySequence: number;
            identityThreadId: string | null;
            identityTurnId: string | null;
            inspectionKind: string | null;
            terminalStatus: string | null;
            bindingHarness: string;
          }
        | undefined;
      const actualWorkRevision =
        (
          this.db
            .prepare(
              "SELECT workRevision FROM task_work_revisions WHERE workId = ?",
            )
            .get(value.workId) as { workRevision: number } | undefined
        )?.workRevision ?? null;
      if (
        current?.state !== "held" ||
        current.requestState !== "held" ||
        current.bindingHarness !== value.harness ||
        current.workRevision !== value.workRevision ||
        actualWorkRevision !== value.workRevision ||
        current.requestSequence !== value.requestSequence ||
        current.identitySequence !== value.requestSequence ||
        current.threadId !== value.threadId ||
        current.identityThreadId !== value.threadId ||
        current.turnId !== value.turnId ||
        current.identityTurnId !== value.turnId ||
        current.inspectionKind !== "exact-terminal-failed" ||
        current.terminalStatus !== "failed"
      )
        throw new Error(
          "Shutdown resolution evidence does not match the exact interrupted generation",
        );

      const owns = this.db
        .prepare(`SELECT
        EXISTS (SELECT 1 FROM task_writer_admissions WHERE workId = ?) AS writer,
        EXISTS (SELECT 1 FROM execution_capacity_reservations WHERE workId = ?) AS capacity`)
        .get(value.workId, value.workId) as {
        writer: number;
        capacity: number;
      };
      if (!owns.writer || !owns.capacity)
        throw new Error(
          "Interrupted generation no longer owns its exact writer and capacity",
        );

      const target = this.stopTarget(value.workId);
      const held = this.db
        .prepare(`SELECT
        EXISTS (SELECT 1 FROM execution_request_refusals WHERE workId = ?) AS refused,
        EXISTS (SELECT 1 FROM execution_pending_effects
          WHERE workId = ? AND state = 'pending'
          AND effectKey != 'assignment-result') AS pendingEffect,
        EXISTS (SELECT 1 FROM task_execution_bindings binding
          JOIN task_writer_holds hold ON hold.taskId = binding.taskId
          WHERE binding.workId = ?) AS taskHold,
        EXISTS (SELECT 1 FROM task_execution_bindings binding
          JOIN task_writer_ambiguity_holds hold ON hold.taskId = binding.taskId
          WHERE binding.workId = ?) AS ambiguousTaskHold,
        EXISTS (SELECT 1 FROM task_execution_bindings binding
          JOIN task_archival_holds hold ON hold.taskId = binding.taskId
          WHERE binding.workId = ?) AS archivalHold,
        EXISTS (SELECT 1 FROM task_execution_bindings binding
          JOIN task_execution_bindings otherBinding ON otherBinding.taskId = binding.taskId
          JOIN execution_intents other ON other.workId = otherBinding.workId
          JOIN task_writer_admissions otherAdmission ON otherAdmission.workId = other.workId
          WHERE binding.workId = ? AND other.workId != ?
          AND other.state IN ('held','submitting','running')) AS otherTaskWriter,
        EXISTS (SELECT 1 FROM execution_intents other
          JOIN task_writer_admissions otherAdmission ON otherAdmission.workId = other.workId
          WHERE other.workspace = ? AND other.workId != ?
          AND other.state IN ('held','submitting','running')) AS otherWorkspaceWriter,
        EXISTS (SELECT 1 FROM turn_requests
          WHERE previousWorkId = ? AND state = 'queued') AS queuedSuccessor`)
        .get(
          value.workId,
          value.workId,
          value.workId,
          value.workId,
          value.workId,
          value.workId,
          value.workId,
          current.workspace,
          value.workId,
          value.workId,
        ) as Record<string, number>;
      const completionPending =
        this.hasTable("coordination_completion_requests") &&
        this.db
          .prepare(`SELECT 1 FROM coordination_completion_requests
          WHERE leadWorkId = ? AND status = 'pending'`)
          .get(value.workId) !== undefined;
      if (
        target?.origin !== "shutdown" ||
        target.interruptState !== "acknowledged" ||
        target.terminalState !== "failed" ||
        target.threadId !== value.threadId ||
        target.turnId !== value.turnId ||
        Object.values(held).some(Boolean) ||
        completionPending
      )
        return undefined;

      const generation = this.db
        .prepare(`SELECT chainId, retryIndex
        FROM execution_retry_generations WHERE workId = ?`)
        .get(value.workId) as
        | { chainId: string; retryIndex: number }
        | undefined;
      if (!generation) throw new Error("Retry accounting state is unavailable");

      const requeueWorkId = `shutdown:${randomUUID()}`;
      this.db
        .prepare(`INSERT INTO execution_intents
        (id, workId, prompt, workspace, state, reason, threadId, turnId,
          accountType, sandbox, approval)
        VALUES (?, ?, ?, ?, 'ready', NULL, NULL, NULL, 'chatgpt', 'workspaceWrite', 'never')`)
        .run(randomUUID(), requeueWorkId, current.prompt, current.workspace);
      this.db
        .prepare(`INSERT INTO execution_request_predecessors
        (workId, previousWorkId, predecessorKnown) VALUES (?, ?, 1)`)
        .run(requeueWorkId, value.workId);
      this.db
        .prepare(`INSERT INTO task_execution_bindings
        (workId, taskId, assignmentId, assignmentVersion, instructionsRevision,
          profileRevision, conversationRevision, harness)
        SELECT ?, taskId, assignmentId, assignmentVersion, instructionsRevision,
          profileRevision, conversationRevision, harness FROM task_execution_bindings
        WHERE workId = ?`)
        .run(requeueWorkId, value.workId);
      this.db
        .prepare(`INSERT INTO turn_requests
        (requestKey, workId, kind, taskId, projectId, assignmentId, taskVersion,
          assignmentVersion, instructionsRevision, profileRevision, prompt,
          workspace, previousWorkId, state, reason, nextEligibleAt, draftTurn,
          draftTaskDigest)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', NULL, NULL, ?, ?)`)
        .run(
          requeueWorkId,
          requeueWorkId,
          current.kind,
          current.taskId,
          current.projectId,
          current.assignmentId,
          current.taskVersion,
          current.assignmentVersion,
          current.instructionsRevision,
          current.profileRevision,
          current.prompt,
          current.workspace,
          value.workId,
          current.draftTurn,
          current.draftTaskDigest,
        );
      this.db
        .prepare(`INSERT INTO execution_retry_generations
        (workId, chainId, retryIndex) VALUES (?, ?, ?)`)
        .run(requeueWorkId, generation.chainId, generation.retryIndex);
      const resolved = this.db
        .prepare(`UPDATE execution_intents SET state = 'resolved-failed',
        reason = 'Interrupted by planned shutdown; requeued'
        WHERE workId = ? AND state = 'held' RETURNING workId`)
        .get(value.workId);
      if (!resolved)
        throw new Error(
          "Interrupted generation changed before shutdown resolution",
        );
      this.db
        .prepare(`UPDATE turn_requests SET
        reason = 'Interrupted by planned shutdown; requeued'
        WHERE workId = ? AND state = 'held'`)
        .run(value.workId);
      this.db
        .prepare(`UPDATE execution_pending_effects SET state = 'settled',
        reason = 'Superseded by shutdown requeue'
        WHERE workId = ? AND effectKey = 'assignment-result'`)
        .run(value.workId);
      for (const table of [
        "execution_capacity_reservations",
        "task_writer_admissions",
        "execution_stop_targets",
      ])
        this.db
          .prepare(`DELETE FROM ${table} WHERE workId = ?`)
          .run(value.workId);
      this.moveQueuedDeliveryBatch(value.workId, requeueWorkId);
      this.db
        .prepare(`INSERT INTO execution_shutdown_resolutions
        (interruptedWorkId, requeueWorkId, workRevision, requestSequence,
          threadId, turnId, harness, createdAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          value.workId,
          requeueWorkId,
          value.workRevision,
          value.requestSequence,
          value.threadId,
          value.turnId,
          value.harness,
          Date.now(),
        );
      this.db
        .prepare(`INSERT INTO execution_recovery_observations
        (id, workId, kind, reason, recordedAt)
        VALUES (?, ?, 'shutdown-requeued', ?, ?)`)
        .run(
          randomUUID(),
          value.workId,
          recoveryReason("shutdown-requeued"),
          Date.now(),
        );
      return { interruptedWorkId: value.workId, requeueWorkId };
    });
  }

  /**
   * Ends a drafting run's request once its runtime is known to have ended (or,
   * for a queued run, never started), releasing any capacity it held. Task
   * executions never pass through here: their release goes through completion
   * or a recovery receipt.
   */
  releaseDraftingExecution(workId: string): boolean {
    assertOwnedWorkWritable(this.db, workId);
    return transaction(this.db, () => {
      const request = this.db
        .prepare(`UPDATE turn_requests SET state = 'completed', reason = NULL
          WHERE workId = ? AND kind = 'drafting' AND state != 'completed' RETURNING workId`)
        .get(workId);
      if (!request) return false;
      this.db
        .prepare(`UPDATE execution_intents SET state = 'resolved-failed',
          reason = 'Drafting run ended' WHERE workId = ?
          AND state IN ('ready','capacity-waiting','submitting','running','held')`)
        .run(workId);
      this.db
        .prepare("DELETE FROM execution_capacity_reservations WHERE workId = ?")
        .run(workId);
      this.db
        .prepare("DELETE FROM task_writer_admissions WHERE workId = ?")
        .run(workId);
      return true;
    });
  }

  /** The recorded inspection of a work item's runtime, if any. */
  recoveryInspectionKind(workId: string): string | null {
    const row = this.db
      .prepare(
        "SELECT inspectionKind FROM execution_recovery_identities WHERE workId = ?",
      )
      .get(workId) as { inspectionKind: string | null } | undefined;
    return row?.inspectionKind ?? null;
  }

  /** `alongside` runs in the same transaction, so a caller's own record commits with it. */
  complete(
    id: string,
    threadId: string,
    turnId: string,
    alongside?: () => void,
  ): void {
    assertOwnedWorkWritable(this.db, this.get(id).workId);
    transaction(this.db, () => {
      const row = this.db
        .prepare(
          "UPDATE execution_intents SET state = 'completed', reason = NULL WHERE id = ? AND state = 'running' AND threadId = ? AND turnId = ? RETURNING workId",
        )
        .get(id, threadId, turnId) as { workId: string } | undefined;
      if (!row)
        throw new Error(
          "Completion identity or state does not match execution binding",
        );
      this.db
        .prepare("DELETE FROM execution_capacity_reservations WHERE workId = ?")
        .run(row.workId);
      this.db
        .prepare(
          "DELETE FROM execution_stop_targets WHERE workId = ? AND origin = 'shutdown'",
        )
        .run(row.workId);
      if (this.hasTurnRequests)
        this.db
          .prepare(
            "UPDATE turn_requests SET state = 'completed', reason = NULL WHERE workId = ?",
          )
          .run(row.workId);
      alongside?.();
    });
  }
}

/** Rolls back a pre-turn refusal that would not read as refused before it ran. */
class PreTurnRefusalUnprovenError extends Error {}

const stopTargetSchema = z.object({
  taskId: z.string().uuid(),
  workId: z.string().min(1),
  threadId: z.string().nullable(),
  turnId: z.string().nullable(),
  interruptState: z.enum([
    "pending",
    "uncertain",
    "acknowledged",
    "failed",
    "unbound",
  ]),
  terminalState: z.enum(["unknown", "completed", "failed"]),
  reason: z.string().nullable(),
  requestedAt: z.number().int(),
  origin: z.enum(["operator", "shutdown"]),
});

function maintenanceRetryDigest(command: {
  taskId: string;
  workspaceId: string;
}): string {
  return materialDigest({
    type: "task.workspace.maintenance.retry",
    taskId: command.taskId,
    workspaceId: command.workspaceId,
  });
}
