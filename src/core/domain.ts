import {
  WorkspaceLifecycleStore,
  initializedWorkspaceLifecycle,
} from "./workspace-lifecycle.js";
import { taskPrioritySchema } from "./task-priority.js";
import { type TaskMessage, taskMessageSchema } from "./task-message.js";
import {
  initializeReasoningSummaryStorage,
  eraseReasoningSummaries,
} from "./reasoning-summary-storage.js";
import { UnstackStore } from "./unstack.js";
import { assertCleanupOwnershipAvailableWithinTransaction } from "./project-cleanup-reservations.js";
import { projectDeleteCommandSchema } from "./project-lifecycle.js";
import {
  defaultSandboxLevel,
  earlierSandboxLevelChecks,
  sandboxLevelCheck,
  sandboxLevelSchema,
  type SandboxLevel,
} from "./sandbox-level.js";
import {
  archiveBlockers,
  assertProjectWritable,
  assertTaskProjectWritable,
  ProjectArchiveBlockedError,
  type ProjectLifecycleFacts,
} from "./project-lifecycle.js";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  CommandResultValidationError,
  type DomainCommandOutcome,
  type DomainCommandResultMap,
  parseDomainCommandOutcome,
  parseFreshDomainCommandOutcome,
  parseLinkedRepositoryResult,
} from "./command-results.js";
import {
  discoveryCredentialReference,
  gitLabCredentialReference,
  jiraCredentialReferencesSchema,
  glabReferenceMatchesHost,
} from "./credential-reference.js";
import {
  type ClosureCompletionWait,
  DeliveryStore,
  deliveryPolicySchema,
  withdrawChangeRequestsOnReopen,
} from "./delivery.js";
import { agentAvatarSchema } from "./agent-avatar.js";
import {
  connectorToolListSchema,
  storedConnectorTools,
} from "./connector-tools.js";
import {
  DomainConflictError,
  DomainNotFoundError,
  DomainOperationError,
  DomainPolicyError,
  GitHubRepositoryIdRefusedError,
  ProjectNameTakenError,
  RepositoryVerificationRefusedError,
} from "./domain-errors.js";
import { builtInProject, projectNameKey } from "./project-names.js";
import { StatusMappingStore } from "./status-mapping.js";
import { TaskPublicationStore } from "./task-publication.js";
import { statusMappingSchema } from "./status-mapping-contracts.js";
import {
  defaultProfileRuntime,
  type ExecutionHarness,
  executionHarnessSchema,
  noProfileSkills,
  type ProfileRuntime,
  profileRuntimeSchema,
  type ProfileSkills,
  profileSkillsSchema,
} from "./execution-runtime.js";
import {
  effectiveOwnClosure,
  GitHubSourceStore,
  githubConfigurationCommandSchema,
  githubConfigurationSchema,
  type LinkedRepository,
  linkedRepositorySchema,
  RepositoryVerificationError,
  type RepositoryVerifier,
  readinessSchema,
  selectionSchema,
} from "./github-source.js";
import {
  closedIssuesSchema,
  githubIssueTracker,
  jiraConfigurationSchema,
  jiraReadinessSchema,
  jiraInstanceSchema,
  jiraSelectionSchema,
} from "./github-source-contracts.js";
import {
  gitLabHostSchema,
  linkBaseFields,
  linkBaseIssue,
  repositoriesConfigurationCommandSchema,
  repositoryLinkListSchema,
  setupRepositoriesSchema,
  type StoredRepositoryLink,
} from "./repository-links.js";
import { extractLegacyRepositoryLinks } from "./github-source-migration.js";
import { LeadTextStore } from "./lead-text.js";
import { upgradeReadinessConditions } from "./readiness-condition-migration.js";
import {
  itemIs,
  itemParams,
  migrateSourceStorage,
  sameItem,
} from "./source-storage.js";
import { type Database, transaction, widenCheck } from "./store.js";
import {
  dependencyRecordsTable,
  seedDependencyRecords,
  stackingTables,
  syncDependencyRecords,
  syncDependentsOf,
} from "./dependency-records.js";
import { TaskReviewStore } from "./task-review.js";
import {
  ScheduleStore,
  scheduleTimingSchema,
  schedulesTable,
} from "./schedules.js";

export {
  DomainConflictError,
  DomainNotFoundError,
  DomainOperationError,
  DomainPolicyError,
  GitHubRepositoryIdRefusedError,
  ProjectNameTakenError,
  RepositoryVerificationRefusedError,
  TaskNotOpenError,
} from "./domain-errors.js";

/** Tasks agents may create beneath one root task; fixed for every project. */
export const rootTaskCap = 20;

const id = z.string().uuid();
const label = z.string().trim().min(1).max(512);
const prose = z.string().max(16000);
const summary = z.string().trim().max(120);
const actor = z.enum(["operator", "agent"]);
const commandBase = { key: id, actor };

const commandSchema = z.discriminatedUnion("type", [
  z
    .object({
      ...commandBase,
      type: z.literal("delivery.configure"),
      projectId: id,
      expectedVersion: z.number().int().positive(),
      ...deliveryPolicySchema.shape,
      /** The operator request's digest, recorded so a retry of a per-repository save can be matched. */
      requestDigest: z
        .string()
        .regex(/^[0-9a-f]{64}$/)
        .optional(),
    })
    .strict(),
  z
    .object({
      ...commandBase,
      type: z.literal("status-mapping.configure"),
      projectId: id,
      expectedVersion: z.number().int().positive(),
      /** `null` clears the mapping. */
      mapping: statusMappingSchema.nullable(),
    })
    .strict(),
  z
    .object({
      ...commandBase,
      type: z.literal("project.create"),
      projectId: id,
      name: label,
      leadProfileId: id.nullable(),
      // Guided setup: recorded with the project in one transaction, after verification.
      candidateProfileIds: z
        .array(id)
        .max(128)
        .refine(
          (ids) => new Set(ids).size === ids.length,
          "Duplicate candidate",
        )
        .optional(),
      instructions: prose.optional(),
      repositories: setupRepositoriesSchema.optional(),
      tracker: z.enum(["github", "jira"]).optional(),
      githubProject: z.object({ projectNodeId: label }).strict().optional(),
      // Absent: the new-project default (ADR-1040).
      sandbox: sandboxLevelSchema.optional(),
      // Guided setup's default: the detected GitHub CLI login, stated before creation.
      sourceCredentialRef: z.literal("gh:github.com").optional(),
      // Guided setup's delivery default: the same login for cab's own writes, and branch pushes.
      deliveryDefault: z
        .object({ credentialRef: z.literal("gh:github.com").optional() })
        .strict()
        .optional(),
    })
    .strict()
    .refine(
      (command) => !command.deliveryDefault || command.repositories?.length,
      {
        path: ["deliveryDefault"],
        message: "A delivery default needs repositories",
      },
    )
    .refine(
      (command) =>
        command.tracker !== "jira" ||
        (!command.githubProject && !command.sourceCredentialRef),
      {
        path: ["tracker"],
        message: "Jira setup cannot configure a GitHub task source",
      },
    ),
  projectDeleteCommandSchema,
  z
    .object({
      ...commandBase,
      type: z.literal("project.archive"),
      projectId: id,
      expectedVersion: z.number().int().positive(),
    })
    .strict(),
  z
    .object({
      ...commandBase,
      type: z.literal("project.restore"),
      projectId: id,
      expectedVersion: z.number().int().positive(),
    })
    .strict(),
  z
    .object({
      ...commandBase,
      type: z.literal("project.configure"),
      projectId: id,
      expectedVersion: z.number().int().positive(),
      name: label.optional(),
      paused: z.boolean().optional(),
      instructions: prose.optional(),
      leadProfileId: id.nullable().optional(),
      // Applies to executions admitted afterwards; absent leaves it unchanged.
      diagnosticCapture: z.enum(["enhanced", "baseline"]).optional(),
      reasoningSummaries: z.boolean().optional(),
      // Applies to turns admitted afterwards; absent leaves it unchanged.
      commandNetworkAccess: z.boolean().optional(),
      // Applies to turns admitted afterwards; absent leaves it unchanged.
      localListening: z.boolean().optional(),
      // Applies to turns admitted afterwards; absent leaves it unchanged.
      sandbox: sandboxLevelSchema.optional(),
    })
    .strict(),
  z
    .object({
      ...commandBase,
      type: z.literal("project.reasoning.delete"),
      projectId: id,
      expectedVersion: z.number().int().positive(),
      confirmed: z.literal(true),
    })
    .strict(),
  z
    .object({
      ...commandBase,
      type: z.literal("task.create"),
      projectId: id,
      taskId: id,
      title: label,
      outcome: prose,
      ready: z.boolean().default(false),
      blockerTaskIds: z
        .array(id)
        .max(128)
        .refine(
          (ids) => new Set(ids).size === ids.length,
          "Duplicate dependency",
        )
        .optional(),
      initialAssignment: z
        .object({ assignmentId: id, profileId: id })
        .strict()
        .optional(),
      /** The task whose agent creates this one; required when `actor` is `agent`. */
      agentTaskId: id.optional(),
      priority: taskPrioritySchema.optional(),
      /** A message from a person the task carries, as untrusted data. */
      message: taskMessageSchema.optional(),
    })
    .strict(),
  z
    .object({
      ...commandBase,
      type: z.literal("task.configure"),
      projectId: id,
      taskId: id,
      expectedVersion: z.number().int().positive(),
      title: label.optional(),
      outcome: prose.optional(),
      ready: z.boolean().optional(),
      state: z.enum(["open", "done", "cancelled"]).optional(),
    })
    .strict(),
  z
    .object({
      ...commandBase,
      type: z.literal("profile.create"),
      profileId: id,
      name: label,
      summary: summary.optional(),
      instructions: prose,
      capabilities: prose,
      runtime: profileRuntimeSchema.optional(),
      skills: profileSkillsSchema.optional(),
      starter: z
        .object({
          implementerId: id,
          reviewerId: id,
          reviewerHarness: z.enum(["codex", "claude"]),
        })
        .strict()
        .optional(),
    })
    .strict(),
  z
    .object({
      ...commandBase,
      type: z.literal("profile.configure"),
      profileId: id,
      expectedVersion: z.number().int().positive(),
      name: label.optional(),
      summary: summary.optional(),
      instructions: prose.optional(),
      capabilities: prose.optional(),
      revoked: z.boolean().optional(),
      runtime: profileRuntimeSchema.optional(),
      skills: profileSkillsSchema.optional(),
      // Null clears it. Alone, it changes no revision; see `unrevised`.
      avatar: agentAvatarSchema.nullable().optional(),
      // Never in a revision: a change applies from the agent's next Claude turn.
      connectorTools: connectorToolListSchema.optional(),
      // The stored list the change was based on; a different stored list is a conflict.
      expectedConnectorTools: z.array(z.string().max(128)).max(200).optional(),
    })
    .strict(),
  z
    .object({
      ...commandBase,
      type: z.literal("schedule.create"),
      projectId: id,
      scheduleId: id,
      name: label,
      instructions: prose.min(1),
      /** Null runs each task with the project's default agent. */
      agentProfileId: id.nullable(),
      timing: scheduleTimingSchema,
    })
    .strict(),
  z
    .object({
      ...commandBase,
      type: z.literal("schedule.configure"),
      projectId: id,
      scheduleId: id,
      expectedVersion: z.number().int().positive(),
      name: label.optional(),
      instructions: prose.min(1).optional(),
      agentProfileId: id.nullable().optional(),
      timing: scheduleTimingSchema.optional(),
      paused: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      ...commandBase,
      type: z.literal("schedule.delete"),
      projectId: id,
      scheduleId: id,
      expectedVersion: z.number().int().positive(),
    })
    .strict(),
  z
    .object({
      ...commandBase,
      type: z.literal("permitted-agents.configure"),
      projectId: id,
      expectedVersion: z.number().int().positive(),
      candidateProfileIds: z.array(id),
    })
    .strict(),
  z
    .object({
      ...commandBase,
      type: z.literal("github.configure"),
      projectId: id,
      expectedVersion: z.number().int().positive(),
      ...githubConfigurationCommandSchema.shape,
      credentialRef: githubConfigurationSchema.shape.credentialRef.optional(),
    })
    .strict(),
  z
    .object({
      ...commandBase,
      type: z.literal("jira.configure"),
      projectId: id,
      expectedVersion: z.number().int().positive(),
      ...jiraConfigurationSchema.shape,
      closedIssues: closedIssuesSchema.optional(),
      /** Omitted keeps the saved rule, so commands recorded before it existed still replay. */
      readiness: jiraConfigurationSchema.shape.readiness.optional(),
    })
    .strict(),
  z
    .object({
      ...commandBase,
      type: z.literal("repositories.configure"),
      projectId: id,
      expectedVersion: z.number().int().positive(),
      ...repositoriesConfigurationCommandSchema.shape,
    })
    .strict(),
  z
    .object({
      ...commandBase,
      type: z.literal("github.activate"),
      projectId: id,
      selectionId: label,
      expectedVersion: z.number().int().positive(),
    })
    .strict(),
  z
    .object({
      ...commandBase,
      type: z.literal("github.place"),
      projectId: id,
      taskId: id,
      chosenProjectId: id,
      expectedVersion: z.number().int().positive(),
    })
    .strict(),
  z
    .object({
      ...commandBase,
      type: z.literal("source.review"),
      projectId: id,
      taskId: id,
      expectedVersion: z.number().int().positive(),
      expectedHoldRevision: z.number().int().positive().safe().optional(),
      decision: z.literal("resume-source-hold"),
    })
    .strict(),
  z
    .object({
      ...commandBase,
      type: z.literal("assignment.create"),
      projectId: id,
      taskId: id,
      assignmentId: id,
      profileId: id,
      brief: prose,
      resultDestination: label,
      requesterAssignmentId: id.nullable(),
    })
    .strict(),
  z
    .object({
      ...commandBase,
      type: z.literal("assignment.apply"),
      projectId: id,
      assignmentId: id,
      expectedVersion: z.number().int().positive(),
    })
    .strict(),
  // Hides the task from Needs you until `until` (epoch ms); null ends the snooze. Operator only.
  z
    .object({
      ...commandBase,
      type: z.literal("task.snooze"),
      projectId: id,
      taskId: id,
      until: z.number().int().positive().safe().nullable(),
    })
    .strict(),
  // An agent sets it on its own task or one it created, unless the operator set it.
  z
    .object({
      ...commandBase,
      type: z.literal("task.priority.set"),
      projectId: id,
      taskId: id,
      /** Null, from the operator only, keeps the priority and lets the agent change it again. */
      priority: taskPrioritySchema.nullable(),
      /** The task whose agent sets it; required when `actor` is `agent`. */
      agentTaskId: id.optional(),
    })
    .strict(),
  z
    .object({
      ...commandBase,
      type: z.literal("dependency.add"),
      projectId: id,
      taskId: id,
      blockerTaskId: id,
      expectedVersion: z.number().int().positive(),
      /** The task whose agent changes the edge; required when `actor` is `agent`. */
      agentTaskId: id.optional(),
    })
    .strict(),
  z
    .object({
      ...commandBase,
      type: z.literal("dependency.remove"),
      projectId: id,
      taskId: id,
      blockerTaskId: id,
      expectedVersion: z.number().int().positive(),
      /** The task whose agent changes the edge; required when `actor` is `agent`. */
      agentTaskId: id.optional(),
    })
    .strict(),
  z
    .object({
      ...commandBase,
      type: z.literal("imported-blockers.set"),
      projectId: id,
      taskId: id,
      expectedVersion: z.number().int().positive(),
      state: z.enum(["clear", "blocked", "unknown"]),
    })
    .strict(),
  z
    .object({
      ...commandBase,
      type: z.literal("capacity.configure"),
      globalLimit: z.number().int().positive(),
      minimumLeadSlots: z.number().int().nonnegative(),
      projectOverrides: z
        .record(id, z.number().int().positive().nullable())
        .default({}),
      agentOverrides: z
        .record(id, z.number().int().positive().nullable())
        .default({}),
      // Optional compare-and-swap: omitted, the command hashes and behaves as before.
      expectedCurrent: z
        .object({
          globalLimit: z.number().int().positive(),
          minimumLeadSlots: z.number().int().nonnegative(),
          projectOverrides: z
            .record(id, z.number().int().positive().nullable())
            .default({}),
          agentOverrides: z
            .record(id, z.number().int().positive().nullable())
            .default({}),
        })
        .strict()
        .optional(),
    })
    .strict()
    .refine((command) => command.minimumLeadSlots < command.globalLimit, {
      path: ["minimumLeadSlots"],
      message: "Minimum lead slots must be below the global active-turn cap",
    }),
  z
    .object({
      ...commandBase,
      type: z.literal("discovery.configure"),
      credentialRef: discoveryCredentialReference.nullable(),
    })
    .strict(),
  z
    .object({
      ...commandBase,
      type: z.literal("code-host-credential.configure"),
      codeHost: z.literal("gitlab"),
      host: gitLabHostSchema,
      credentialRef: gitLabCredentialReference.nullable(),
    })
    .strict()
    .refine(glabReferenceMatchesHost, { path: ["credentialRef"] }),
  z
    .object({
      ...commandBase,
      type: z.literal("issue-tracker-credential.configure"),
      issueTracker: z.literal("jira"),
      instance: jiraInstanceSchema,
      /** `null` removes the site's credential. */
      credential: jiraCredentialReferencesSchema.nullable(),
    })
    .strict(),
  z
    .object({
      ...commandBase,
      type: z.literal("claude-token.configure"),
      /** `env:NAME`, or `file:` and an absolute path with no empty, `.` or `..` segment. */
      credentialRef: z
        .string()
        .max(1024)
        .regex(
          /^(?:env:[A-Z][A-Z0-9_]*|file:(?:\/(?!\.{1,2}(?:\/|$))[^/\0\r\n]+)+)$/,
        )
        .nullable(),
    })
    .strict(),
  z
    .object({
      ...commandBase,
      type: z.literal("getting-started.configure"),
      dismissed: z.boolean(),
    })
    .strict(),
  z
    .object({
      ...commandBase,
      type: z.literal("runtime.configure"),
      harness: executionHarnessSchema,
      enabled: z.boolean(),
    })
    .strict(),
]);

function parseCommand(input: unknown) {
  const command = commandSchema.parse(input);
  if (
    command.type === "github.configure" &&
    command.credentialRef === undefined
  )
    delete command.credentialRef;
  return command;
}

export type DomainCommand = z.input<typeof commandSchema>;
export type CapacityConfigureCommand = Extract<
  DomainCommand,
  { type: "capacity.configure" }
>;
export interface CapacityLimits {
  globalLimit: number;
  minimumLeadSlots: number;
  projectOverrides: Record<string, number>;
  agentOverrides: Record<string, number>;
  /** Projects count only non-lead turns; agents count every turn they run. */
  currentUsage: {
    global: number;
    lead: number;
    projects: Record<string, number>;
    agents: Record<string, number>;
  };
}

/**
 * Adds lead slots and agent caps to capacity configuration. A store from before lead
 * slots keeps its global cap and gets one lead slot, or none when its cap is one.
 */
export function migrateCapacityLimits(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS scheduler_agent_capacity_limits (
    profileId TEXT PRIMARY KEY, agentLimit INTEGER NOT NULL CHECK(agentLimit > 0)
  )`);
  const columns = db
    .prepare("PRAGMA table_info(scheduler_capacity_limits)")
    .all() as Array<{ name: string }>;
  if (
    columns.length > 0 &&
    !columns.some(({ name }) => name === "minimumLeadSlots")
  ) {
    db.exec(`ALTER TABLE scheduler_capacity_limits ADD COLUMN minimumLeadSlots
      INTEGER NOT NULL DEFAULT 1 CHECK(minimumLeadSlots >= 0)`);
    db.exec(
      "UPDATE scheduler_capacity_limits SET minimumLeadSlots = MIN(1, globalLimit - 1)",
    );
  }
}
type ParsedCommand = z.output<typeof commandSchema>;
type Row = Record<string, string | number | null>;

/** A `profile.configure` that changes only the avatar or the connector tool list. */
function unrevised(
  command: Extract<DomainCommand, { type: "profile.configure" }>,
): boolean {
  const {
    key: _key,
    actor: _actor,
    type: _type,
    profileId: _profileId,
    expectedVersion: _expectedVersion,
    avatar,
    connectorTools,
    expectedConnectorTools: _expectedConnectorTools,
    ...rest
  } = command;
  return (
    (avatar !== undefined || connectorTools !== undefined) &&
    Object.values(rest).every((v) => v === undefined)
  );
}

function present(row: Row, key: string): string | number | null {
  const value = row[key];
  if (value === undefined) throw new Error(`Missing persisted column ${key}`);
  return value;
}

/** A blocker task `b` with its import and source status, and when it still blocks. */
const blockerStatus = `LEFT JOIN imported_tasks i ON i.taskId = b.id
      LEFT JOIN external_item_status s ON ${sameItem("s", "i")}`;
/** The key parameters of an item row carrying `provider`, `instance` and `nodeId`. */
const itemOf = (row: Row): [string, string, string] => [
  String(row.provider),
  String(row.instance),
  String(row.nodeId),
];
const blocks = `((i.taskId IS NULL AND b.state != 'done')
        OR (i.taskId IS NOT NULL AND COALESCE(s.status, 'unknown') != 'closed'))`;

/** Receipt scope: the project, the profile, or an installation-level singleton. */
function scopeOf(command: ParsedCommand): string {
  return "projectId" in command
    ? command.projectId
    : "profileId" in command
      ? `profile:${command.profileId}`
      : command.type === "discovery.configure"
        ? "system:discovery"
        : command.type === "code-host-credential.configure"
          ? `system:code-host-credential:${command.codeHost}:${command.host}`
          : command.type === "issue-tracker-credential.configure"
            ? `system:issue-tracker-credential:${command.issueTracker}:${command.instance}`
            : command.type === "claude-token.configure"
              ? "system:claude-token"
              : command.type === "getting-started.configure"
                ? "system:getting-started"
                : command.type === "runtime.configure"
                  ? `system:runtime:${command.harness}`
                  : "system:capacity";
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`)
      .join(",")}}`;
  return JSON.stringify(value);
}

/**
 * Persisted digest for `command_receipts`, `routing_operations` and in-flight command
 * dedupe. It deliberately differs from the delivery contract's `canonicalMaterial`:
 * explicit `undefined` hashes as the bare text `undefined`, not `null`. Stored receipts
 * keep only this hash, so changing it would break replay of existing keys and cannot be
 * recomputed. Do not swap in `materialDigest`.
 */
function legacyDomainPayloadHash(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex");
}

/** A verified checkout as the stored link its command row names. */
const storedLink = (
  link: LinkRow,
  repository: LinkedRepository,
  projectPath: string | undefined,
): StoredRepositoryLink =>
  link.codeHost === "gitlab"
    ? {
        ...repository,
        codeHost: "gitlab",
        host: link.host,
        projectPath: projectPath as string,
      }
    : { ...repository, codeHost: "github", host: "github.com" };

/** Verified checkouts as stored GitHub links, for the migration and guided setup. */
const asGitHubLinks = (
  repositories: LinkedRepository[],
): StoredRepositoryLink[] =>
  repositories.map((link) => ({
    ...link,
    codeHost: "github",
    host: "github.com",
  }));

type LinkRow = z.output<
  typeof repositoriesConfigurationCommandSchema
>["repositories"][number];

/**
 * The checkout path and GitLab project path of a command row: a row without them keeps
 * those of the saved link with the same repository ID, and a link never changes code host.
 */
function resolvedLink(
  link: LinkRow,
  saved: StoredRepositoryLink[],
  index: number,
): {
  path: string | undefined;
  projectPath: string | undefined;
  base: Pick<StoredRepositoryLink, "baseMode" | "fetchBeforeProvisioning">;
} {
  const kept = saved.find((item) => item.repositoryId === link.repositoryId);
  const keptSameHost =
    kept && kept.codeHost === link.codeHost && kept.host === link.host
      ? kept
      : undefined;
  if (link.path === undefined && kept && !keptSameHost)
    throw new DomainPolicyError(
      "invalid-input",
      "A saved repository link cannot change its code host or host",
      [`repositories.${index}.host`],
    );
  const projectPath =
    link.codeHost === "gitlab"
      ? (link.projectPath ??
        (keptSameHost?.codeHost === "gitlab"
          ? keptSameHost.projectPath
          : undefined))
      : undefined;
  if (link.codeHost === "gitlab" && projectPath === undefined)
    throw new DomainPolicyError(
      "invalid-input",
      "A new GitLab repository link needs its project path",
      [`repositories.${index}.projectPath`],
    );
  // Omitted base fields keep the saved ones, so older clients and replays cannot reset them.
  const baseMode = link.baseMode ?? keptSameHost?.baseMode;
  const fetchBeforeProvisioning =
    link.fetchBeforeProvisioning ?? keptSameHost?.fetchBeforeProvisioning;
  return {
    path: link.path ?? kept?.path,
    projectPath,
    base: {
      ...(baseMode === undefined ? {} : { baseMode }),
      ...(fetchBeforeProvisioning === undefined
        ? {}
        : { fetchBeforeProvisioning }),
    },
  };
}

/** Fail closed: the host injects the verifier that touches the filesystem and Git. */
const unconfiguredVerifier: RepositoryVerifier = () =>
  Promise.reject(new Error("Repository verification is not configured"));

/** Durable S04a command and read boundary. All commands use one SQLite transaction. */
export class DomainStore {
  constructor(
    private readonly db: Database,
    private readonly onChange?: () => void,
    private readonly verifyRepository: RepositoryVerifier = unconfiguredVerifier,
    private readonly lifecycleFacts?: ProjectLifecycleFacts,
  ) {}

  /** Credential references a command selected but has not recorded yet; see select. */
  private readonly selecting: string[] = [];

  /** Helpers exclude these as if recorded: verification Git runs before the command commits. */
  pendingCredentialReferences(): readonly string[] {
    return [...this.selecting];
  }

  /** Marks `credentialRef` selected until `release()`; spans verification through commit. */
  private select(credentialRef: string | null | undefined) {
    if (!credentialRef) return () => {};
    this.selecting.push(credentialRef);
    return () => {
      this.selecting.splice(this.selecting.indexOf(credentialRef), 1);
    };
  }

  /**
   * Databases created before delegate withdrawal carry a CHECK that rejects the `withdrawn`
   * state. SQLite cannot alter a CHECK, so rebuild the table in place, keeping every row and
   * rowid. The stored SQL is recreated verbatim (no rename), so an upgraded schema matches a
   * fresh one and other tables' references stay untouched. `migrate()` recreates the index.
   */
  private allowWithdrawnAssignmentState(): void {
    const stored = this.db
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='domain_assignments'",
      )
      .get() as { sql: string } | undefined;
    if (!stored || stored.sql.includes("'withdrawn'")) return;
    const legacyCheck =
      "CHECK(state IN ('pending','running','completed','held'))";
    if (!stored.sql.includes(legacyCheck))
      throw new Error("Unrecognized assignment schema; migration refused");
    const rebuilt = stored.sql.replace(
      legacyCheck,
      "CHECK(state IN ('pending','running','completed','held','withdrawn'))",
    );
    const columns = (
      this.db.prepare("PRAGMA table_info(domain_assignments)").all() as Array<{
        name: string;
      }>
    )
      .map(({ name }) => `"${name}"`)
      .join(", ");
    const foreignKeys = (
      this.db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number }
    ).foreign_keys;
    this.db.exec("PRAGMA foreign_keys = OFF");
    try {
      transaction(this.db, () => {
        this.db.exec(`CREATE TEMP TABLE domain_assignments_rebuild AS
            SELECT rowid AS rebuildRowid, ${columns} FROM domain_assignments;
          DROP TABLE domain_assignments;
          ${rebuilt};
          INSERT INTO domain_assignments (rowid, ${columns})
            SELECT rebuildRowid, ${columns} FROM temp.domain_assignments_rebuild;
          DROP TABLE temp.domain_assignments_rebuild;`);
        // Only what the rebuild could break: the table and the tables that reference it.
        const references = (
          this.db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
            .all() as Array<{ name: string }>
        )
          .map(({ name }) => name)
          .filter(
            (name) =>
              name === "domain_assignments" ||
              (
                this.db
                  .prepare(`PRAGMA foreign_key_list("${name}")`)
                  .all() as Array<{ table: string }>
              ).some(({ table }) => table === "domain_assignments"),
          );
        for (const name of references)
          if (
            this.db.prepare(`PRAGMA foreign_key_check("${name}")`).all().length
          )
            throw new Error("Assignment state migration broke a foreign key");
      });
    } finally {
      this.db.exec(`PRAGMA foreign_keys = ${foreignKeys}`);
    }
  }

  migrate(): void {
    new TaskReviewStore(this.db).migrate();
    new DeliveryStore(this.db).migrate();
    new StatusMappingStore(this.db).migrate();
    new TaskPublicationStore(this.db).migrate();
    this.allowWithdrawnAssignmentState();
    transaction(this.db, () => {
      this.db.exec(`CREATE TABLE IF NOT EXISTS domain_schema (version INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS domain_projects (
          id TEXT PRIMARY KEY REFERENCES projects(id), name TEXT NOT NULL,
          version INTEGER NOT NULL, paused INTEGER NOT NULL CHECK(paused IN (0,1)),
          archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0,1)),
          leadProfileId TEXT, instructionsRevision INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS project_instruction_revisions (
          projectId TEXT NOT NULL REFERENCES domain_projects(id), revision INTEGER NOT NULL,
          instructions TEXT NOT NULL, PRIMARY KEY(projectId, revision)
        );
        CREATE TABLE IF NOT EXISTS domain_tasks (
          id TEXT PRIMARY KEY REFERENCES tasks(id), projectId TEXT NOT NULL REFERENCES domain_projects(id),
          version INTEGER NOT NULL, outcome TEXT NOT NULL, ready INTEGER NOT NULL CHECK(ready IN (0,1)),
          state TEXT NOT NULL CHECK(state IN ('open','done','cancelled')),
          importedBlockers TEXT NOT NULL CHECK(importedBlockers IN ('clear','blocked','unknown')),
          readinessRule TEXT
        );
        CREATE TABLE IF NOT EXISTS profiles (
          id TEXT PRIMARY KEY, version INTEGER NOT NULL, name TEXT NOT NULL,
          instructions TEXT NOT NULL, capabilities TEXT NOT NULL,
          revoked INTEGER NOT NULL CHECK(revoked IN (0,1)),
          summary TEXT NOT NULL DEFAULT '',
          runtime TEXT NOT NULL DEFAULT '{"harness":"codex"}',
          skills TEXT NOT NULL DEFAULT '{"plugins":[]}'
        );
        CREATE TABLE IF NOT EXISTS profile_revisions (
          profileId TEXT NOT NULL REFERENCES profiles(id), revision INTEGER NOT NULL,
          name TEXT NOT NULL, instructions TEXT NOT NULL, capabilities TEXT NOT NULL,
          revoked INTEGER NOT NULL,
          runtime TEXT NOT NULL DEFAULT '{"harness":"codex"}',
          skills TEXT NOT NULL DEFAULT '{"plugins":[]}',
          PRIMARY KEY(profileId, revision)
        );
        CREATE TABLE IF NOT EXISTS project_routing (
          projectId TEXT PRIMARY KEY REFERENCES domain_projects(id), version INTEGER NOT NULL,
          enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), guidance TEXT NOT NULL,
          credentialRef TEXT, candidateProfileIds TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS project_repository_links (
          projectId TEXT PRIMARY KEY REFERENCES domain_projects(id), version INTEGER NOT NULL,
          links TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS domain_assignments (
          id TEXT PRIMARY KEY, taskId TEXT NOT NULL REFERENCES domain_tasks(id),
          projectId TEXT NOT NULL REFERENCES domain_projects(id), version INTEGER NOT NULL,
          profileId TEXT NOT NULL REFERENCES profiles(id), profileRevision INTEGER NOT NULL,
          instructionsRevision INTEGER NOT NULL, brief TEXT NOT NULL,
          resultDestination TEXT NOT NULL, requesterAssignmentId TEXT,
          resultRecipientAssignmentId TEXT,
          resultRecipientDisposition TEXT NOT NULL DEFAULT 'unresolved'
            CHECK(resultRecipientDisposition IN ('resolved','unresolved')),
          state TEXT NOT NULL CHECK(state IN ('pending','running','completed','held','withdrawn'))
        );
        CREATE TABLE IF NOT EXISTS task_lead_bindings (
          taskId TEXT PRIMARY KEY REFERENCES domain_tasks(id),
          projectId TEXT NOT NULL REFERENCES domain_projects(id),
          profileId TEXT NOT NULL REFERENCES profiles(id),
          profileRevision INTEGER NOT NULL,
          instructionsRevision INTEGER NOT NULL,
          assignmentId TEXT NOT NULL UNIQUE
        );
        CREATE TABLE IF NOT EXISTS local_dependencies (
          taskId TEXT NOT NULL REFERENCES domain_tasks(id), blockerTaskId TEXT NOT NULL REFERENCES domain_tasks(id),
          PRIMARY KEY(taskId, blockerTaskId), CHECK(taskId != blockerTaskId)
        );
        CREATE TABLE IF NOT EXISTS agent_created_tasks (
          taskId TEXT PRIMARY KEY REFERENCES domain_tasks(id),
          rootTaskId TEXT NOT NULL REFERENCES domain_tasks(id),
          creatorTaskId TEXT NOT NULL REFERENCES domain_tasks(id)
        );
        CREATE INDEX IF NOT EXISTS agent_created_tasks_root ON agent_created_tasks(rootTaskId);
        CREATE TABLE IF NOT EXISTS dependency_resumes (
          taskId TEXT PRIMARY KEY REFERENCES domain_tasks(id)
        );
        CREATE TABLE IF NOT EXISTS dependency_edit_versions (
          taskId TEXT NOT NULL REFERENCES domain_tasks(id), version INTEGER NOT NULL,
          PRIMARY KEY(taskId, version)
        );
        CREATE TABLE IF NOT EXISTS creation_cap_refusals (
          taskId TEXT PRIMARY KEY REFERENCES domain_tasks(id),
          generation INTEGER NOT NULL CHECK(generation > 0)
        );
        ${schedulesTable}
        CREATE TABLE IF NOT EXISTS command_receipts (
          scope TEXT NOT NULL, key TEXT NOT NULL, payloadHash TEXT NOT NULL,
          result TEXT NOT NULL, PRIMARY KEY(scope, key)
        );
        CREATE TABLE IF NOT EXISTS scheduler_capacity_limits (
          singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
          globalLimit INTEGER NOT NULL CHECK(globalLimit > 0),
          minimumLeadSlots INTEGER NOT NULL DEFAULT 1 CHECK(minimumLeadSlots >= 0)
        );
        CREATE TABLE IF NOT EXISTS installation_discovery (
          singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
          credentialRef TEXT
        );
        CREATE TABLE IF NOT EXISTS installation_code_host_credentials (
          codeHost TEXT NOT NULL CHECK(codeHost = 'gitlab'), host TEXT NOT NULL,
          credentialRef TEXT NOT NULL, PRIMARY KEY(codeHost, host)
        );
        CREATE TABLE IF NOT EXISTS installation_issue_tracker_credentials (
          issueTracker TEXT NOT NULL CHECK(issueTracker = 'jira'), instance TEXT NOT NULL,
          siteRef TEXT NOT NULL, emailRef TEXT NOT NULL, tokenRef TEXT NOT NULL,
          PRIMARY KEY(issueTracker, instance)
        );
        CREATE TABLE IF NOT EXISTS claude_runtime_credentials (
          singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
          credentialRef TEXT
        );
        CREATE TABLE IF NOT EXISTS installation_runtimes (
          harness TEXT PRIMARY KEY,
          enabled INTEGER NOT NULL CHECK(enabled IN (0, 1))
        );
        CREATE TABLE IF NOT EXISTS installation_getting_started (
          singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
          dismissed INTEGER NOT NULL CHECK(dismissed IN (0, 1))
        );
        CREATE TABLE IF NOT EXISTS project_diagnostic_capture (
          projectId TEXT PRIMARY KEY REFERENCES domain_projects(id),
          mode TEXT NOT NULL CHECK(mode IN ('enhanced', 'baseline'))
        );
        CREATE TABLE IF NOT EXISTS project_command_network_access (
          projectId TEXT PRIMARY KEY REFERENCES domain_projects(id),
          enabled INTEGER NOT NULL CHECK(enabled IN (0, 1))
        );
        CREATE TABLE IF NOT EXISTS project_local_listening (
          projectId TEXT PRIMARY KEY REFERENCES domain_projects(id),
          enabled INTEGER NOT NULL CHECK(enabled IN (0, 1))
        );
        CREATE TABLE IF NOT EXISTS project_reasoning_summaries (
          projectId TEXT PRIMARY KEY REFERENCES domain_projects(id),
          enabled INTEGER NOT NULL CHECK(enabled IN (0, 1))
        );
        CREATE TABLE IF NOT EXISTS project_sandbox_level (
          projectId TEXT PRIMARY KEY REFERENCES domain_projects(id),
          level TEXT NOT NULL CHECK(level IN ('strict', 'escalate-approval', 'escalate-auto-review', 'unsandboxed'))
        );
        CREATE TABLE IF NOT EXISTS scheduler_project_capacity_limits (
          projectId TEXT PRIMARY KEY REFERENCES domain_projects(id),
          projectLimit INTEGER NOT NULL CHECK(projectLimit > 0)
        );
        CREATE TABLE IF NOT EXISTS routing_operations (
          id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES domain_projects(id),
          taskId TEXT NOT NULL REFERENCES domain_tasks(id), taskVersion INTEGER NOT NULL,
          assignmentId TEXT, candidateRevisions TEXT NOT NULL,
          guidanceRevision INTEGER NOT NULL, model TEXT NOT NULL,
          question TEXT NOT NULL, judgment TEXT, disposition TEXT NOT NULL,
          resultDestination TEXT NOT NULL, brief TEXT NOT NULL,
          payloadHash TEXT NOT NULL,
          UNIQUE(projectId, taskId, taskVersion)
        );`);
      // Routing history from before routing was removed; nothing writes these any more. The
      // DDL keeps the spelling it was created with, so upgraded and fresh schemas match.
      this.db.exec(`CREATE TABLE IF NOT EXISTS routing_attempt_operations (
      operationId TEXT PRIMARY KEY,
      projectId TEXT NOT NULL,
      taskId TEXT NOT NULL,
      taskVersion INTEGER NOT NULL CHECK(taskVersion > 0),
      snapshotHash TEXT NOT NULL,
      snapshotJson TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending','routing','assigned','lead-review','stale')),
      attemptsUsed INTEGER NOT NULL DEFAULT 0 CHECK(attemptsUsed BETWEEN 0 AND 2),
      currentAttempt INTEGER,
      outcomeJson TEXT,
      staleReason TEXT,
      createdAt INTEGER NOT NULL,
      updatedAt INTEGER NOT NULL,
      UNIQUE(projectId, taskId, taskVersion)
    );
    CREATE TABLE IF NOT EXISTS routing_attempts (
      operationId TEXT NOT NULL REFERENCES routing_attempt_operations(operationId) ON DELETE CASCADE,
      attempt INTEGER NOT NULL CHECK(attempt > 0),
      ownerId TEXT,
      status TEXT NOT NULL CHECK(status IN ('running','succeeded','failed','timed-out')),
      failureClass TEXT CHECK(failureClass IS NULL OR failureClass IN ('transient','permanent')),
      failureCode TEXT,
      requestedModel TEXT NOT NULL,
      returnedModel TEXT,
      confidence REAL,
      probabilitiesJson TEXT,
      inputTokens INTEGER,
      outputTokens INTEGER,
      startedAt INTEGER NOT NULL,
      finishedAt INTEGER,
      PRIMARY KEY(operationId, attempt)
    );
    CREATE INDEX IF NOT EXISTS routing_attempt_operations_by_task
      ON routing_attempt_operations(projectId, taskId, taskVersion);`);
      // Level 32: the skip-sandbox boolean becomes the sandbox level, then its table goes.
      if (
        this.db
          .prepare(
            "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='project_dangerously_skip_sandbox'",
          )
          .get()
      )
        this.db.exec(`INSERT OR IGNORE INTO project_sandbox_level (projectId, level)
          SELECT projectId, CASE enabled WHEN 1 THEN 'unsandboxed' ELSE 'strict' END
          FROM project_dangerously_skip_sandbox;
          DROP TABLE project_dangerously_skip_sandbox;`);
      // Level 33: the level gains escalate-approval; level 34: escalate-auto-review.
      widenCheck(
        this.db,
        "project_sandbox_level",
        earlierSandboxLevelChecks,
        sandboxLevelCheck,
      );
      const version = this.db
        .prepare("SELECT version FROM domain_schema")
        .get() as Row | undefined;
      if (
        version &&
        version.version !== 1 &&
        version.version !== 2 &&
        version.version !== 3
      )
        throw new Error("Unsupported domain schema version");
      const assignmentColumns = this.db
        .prepare("PRAGMA table_info(domain_assignments)")
        .all() as Row[];
      if (
        !assignmentColumns.some(
          (column) => column.name === "resultRecipientAssignmentId",
        )
      )
        this.db.exec(
          "ALTER TABLE domain_assignments ADD COLUMN resultRecipientAssignmentId TEXT",
        );
      const routingColumns = this.db
        .prepare("PRAGMA table_info(routing_operations)")
        .all() as Row[];
      const profileColumns = this.db
        .prepare("PRAGMA table_info(profiles)")
        .all() as Row[];
      if (!profileColumns.some((column) => column.name === "summary"))
        this.db.exec(
          "ALTER TABLE profiles ADD COLUMN summary TEXT NOT NULL DEFAULT ''",
        );
      // Added by ALTER on every database, so dropping them restores the exact level 43 schema.
      if (
        !(
          this.db.prepare("PRAGMA table_info(domain_tasks)").all() as Row[]
        ).some((column) => column.name === "priority")
      )
        this.db.exec(`
          ALTER TABLE domain_tasks ADD COLUMN priority TEXT NOT NULL DEFAULT 'normal'
            CHECK(priority IN ('low','normal','high','urgent'));
          ALTER TABLE domain_tasks ADD COLUMN prioritySetBy TEXT
            CHECK(prioritySetBy IN ('agent','operator'));
          ALTER TABLE domain_tasks ADD COLUMN snoozedUntil INTEGER;
        `);
      // Added by ALTER after the priority columns, so dropping it restores the exact level 49 schema.
      if (
        !(
          this.db.prepare("PRAGMA table_info(domain_tasks)").all() as Row[]
        ).some((column) => column.name === "message")
      )
        this.db.exec("ALTER TABLE domain_tasks ADD COLUMN message TEXT");
      // Added by ALTER on every database, so dropping it restores the exact level 42 schema.
      if (
        !(
          this.db
            .prepare("PRAGMA table_info(local_dependencies)")
            .all() as Row[]
        ).some((column) => column.name === "agentAdded")
      )
        this.db.exec(
          "ALTER TABLE local_dependencies ADD COLUMN agentAdded INTEGER NOT NULL DEFAULT 0",
        );
      // Added by ALTER on every database, so dropping it restores the exact level 41 schema.
      if (!profileColumns.some((column) => column.name === "avatar"))
        this.db.exec("ALTER TABLE profiles ADD COLUMN avatar TEXT");
      // Added by ALTER on every database, so dropping it restores the exact level 52 schema.
      if (!profileColumns.some((column) => column.name === "connectorTools"))
        this.db.exec(
          "ALTER TABLE profiles ADD COLUMN connectorTools TEXT NOT NULL DEFAULT '[]'",
        );
      // Profiles written before runtime selection all ran on Codex.
      for (const table of ["profiles", "profile_revisions"])
        if (
          !(this.db.prepare(`PRAGMA table_info(${table})`).all() as Row[]).some(
            (column) => column.name === "runtime",
          )
        )
          this.db.exec(
            `ALTER TABLE ${table} ADD COLUMN runtime TEXT NOT NULL DEFAULT '{"harness":"codex"}'`,
          );
      // Profiles written before skill plugins enable none.
      for (const table of ["profiles", "profile_revisions"])
        if (
          !(this.db.prepare(`PRAGMA table_info(${table})`).all() as Row[]).some(
            (column) => column.name === "skills",
          )
        )
          this.db.exec(
            `ALTER TABLE ${table} ADD COLUMN skills TEXT NOT NULL DEFAULT '{"plugins":[]}'`,
          );
      extractLegacyRepositoryLinks(this.db, (json) =>
        asGitHubLinks(z.array(linkedRepositorySchema).parse(json)),
      );
      migrateSourceStorage(this.db);
      this.db.exec(stackingTables);
      // Stacked dependencies written before these columns existed have none yet.
      const stackedColumns = (
        this.db
          .prepare("PRAGMA table_info(stacked_dependencies)")
          .all() as Row[]
      ).map((column) => column.name);
      for (const [name, definition] of [
        ["restackSeq", "INTEGER NOT NULL DEFAULT 0"],
        ["settledHead", "TEXT"],
      ])
        if (!stackedColumns.includes(name))
          this.db.exec(
            `ALTER TABLE stacked_dependencies ADD COLUMN ${name} ${definition}`,
          );
      const seedRecords = !this.one(
        "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'task_dependency_records'",
      );
      this.db.exec(dependencyRecordsTable);
      if (seedRecords) seedDependencyRecords(this.db);
      if (!routingColumns.some((column) => column.name === "brief"))
        this.db.exec(
          "ALTER TABLE routing_operations ADD COLUMN brief TEXT NOT NULL DEFAULT ''",
        );
      if (
        !assignmentColumns.some(
          (column) => column.name === "resultRecipientDisposition",
        )
      )
        this.db.exec(
          "ALTER TABLE domain_assignments ADD COLUMN resultRecipientDisposition TEXT NOT NULL DEFAULT 'unresolved' CHECK(resultRecipientDisposition IN ('resolved','unresolved'))",
        );
      if (!version || version.version === 1) {
        this.db.exec(
          "UPDATE domain_assignments\n" +
            "SET resultRecipientAssignmentId = requesterAssignmentId\n" +
            "WHERE requesterAssignmentId IS NOT NULL\n" +
            "AND EXISTS (SELECT 1 FROM domain_assignments requester\n" +
            "WHERE requester.id = domain_assignments.requesterAssignmentId\n" +
            "AND requester.taskId = domain_assignments.taskId);\n" +
            "UPDATE domain_assignments\n" +
            "SET resultRecipientAssignmentId = resultDestination\n" +
            "WHERE resultRecipientAssignmentId IS NULL\n" +
            "AND resultDestination <> 'lead'\n" +
            "AND EXISTS (SELECT 1 FROM domain_assignments recipient\n" +
            "WHERE recipient.id = domain_assignments.resultDestination\n" +
            "AND recipient.taskId = domain_assignments.taskId);\n" +
            "UPDATE domain_assignments\n" +
            "SET resultRecipientAssignmentId = (SELECT binding.assignmentId\n" +
            "FROM task_lead_bindings binding WHERE binding.taskId = domain_assignments.taskId\n" +
            "AND binding.projectId = domain_assignments.projectId)\n" +
            "WHERE resultRecipientAssignmentId IS NULL AND resultDestination = 'lead';\n" +
            "UPDATE domain_assignments SET resultRecipientDisposition = CASE\n" +
            "WHEN resultRecipientAssignmentId IS NOT NULL THEN 'resolved' ELSE 'unresolved' END;\n" +
            "UPDATE domain_schema SET version = 2",
        );
        if (!version)
          this.db
            .prepare("INSERT INTO domain_schema (version) VALUES (2)")
            .run();
      }
      if (!version || Number(version.version) < 3) {
        this.db.exec(`UPDATE routing_operations
          SET brief = COALESCE((SELECT outcome FROM domain_tasks
            WHERE domain_tasks.id = routing_operations.taskId), '')
          WHERE brief = '';
          UPDATE domain_schema SET version = 3`);
      }
      this.db.exec(
        "CREATE INDEX IF NOT EXISTS domain_assignments_taskId ON domain_assignments(taskId)",
      );
      this.db
        .prepare(
          "INSERT OR IGNORE INTO scheduler_capacity_limits (singleton, globalLimit) VALUES (1, 6)",
        )
        .run();
      initializeReasoningSummaryStorage(this.db);
      migrateCapacityLimits(this.db);
      this.db
        .prepare(
          "INSERT OR IGNORE INTO installation_discovery (singleton, credentialRef) VALUES (1, NULL)",
        )
        .run();
      this.db
        .prepare(
          "INSERT OR IGNORE INTO claude_runtime_credentials (singleton, credentialRef) VALUES (1, NULL)",
        )
        .run();
      this.db
        .prepare(
          "INSERT OR IGNORE INTO installation_getting_started (singleton, dismissed) VALUES (1, 0)",
        )
        .run();
      this.db
        .prepare(
          "INSERT OR IGNORE INTO project_task_sources (projectId, provider, instance, version, credentialRef, selections, readiness) SELECT id, ?, ?, 1, NULL, '[]', ? FROM domain_projects",
        )
        // No readiness rule: a backfilled source filters nothing.
        .run(
          githubIssueTracker.provider,
          githubIssueTracker.instance,
          JSON.stringify(null),
        );
      this.db.exec(
        "INSERT OR IGNORE INTO project_repository_links (projectId, version, links) SELECT id, 1, '[]' FROM domain_projects",
      );
      // Existing Ready flags are taken as evaluated under their project's current rule;
      // `ready` and `version` stay untouched.
      if (
        !(
          this.db.prepare("PRAGMA table_info(domain_tasks)").all() as Row[]
        ).some((column) => column.name === "readinessRule")
      ) {
        this.db.exec("ALTER TABLE domain_tasks ADD COLUMN readinessRule TEXT");
        this.db.exec(`UPDATE domain_tasks
          SET readinessRule = (SELECT c.readiness FROM project_task_sources c
            WHERE c.projectId = domain_tasks.projectId)
          WHERE id IN (SELECT taskId FROM imported_tasks)`);
      }
      if (
        !(
          this.db.prepare("PRAGMA table_info(domain_projects)").all() as Row[]
        ).some((column) => column.name === "archived")
      )
        this.db.exec(
          "ALTER TABLE domain_projects ADD COLUMN archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0,1))",
        );
      upgradeReadinessConditions(this.db);
      new LeadTextStore(this.db).migrate();
      new WorkspaceLifecycleStore(this.db).migrate();
      new WorkspaceLifecycleStore(this.db).importBindings();
    });
  }

  /**
   * Records the built-in project on a fresh or upgraded installation, as project creation would:
   * running (nothing can start before the operator sets its default agent or permitted agents),
   * at the new-project sandbox level, with no default agent, sources or repository links. An
   * existing built-in project is left as it is, so it keeps its level. On upgrade it
   * takes the first free name of "Personal", "Personal 2", ..., so an existing project keeps its
   * name.
   */
  ensureBuiltInProject(): void {
    const projectId = builtInProject.id;
    transaction(this.db, () => {
      if (
        this.one(
          "SELECT 1 AS present FROM domain_projects WHERE id = ?",
          projectId,
        )
      )
        return;
      const taken = new Set(
        (
          this.db.prepare("SELECT name FROM domain_projects").all() as Row[]
        ).map((row) => projectNameKey(String(row.name))),
      );
      let name: string = builtInProject.name;
      for (let n = 2; taken.has(projectNameKey(name)); n++)
        name = `${builtInProject.name} ${n}`;
      this.db
        .prepare(
          "INSERT OR IGNORE INTO projects (id, instructions) VALUES (?, '')",
        )
        .run(projectId);
      this.db
        .prepare(
          "INSERT INTO domain_projects (id, name, version, paused, leadProfileId, instructionsRevision) VALUES (?, ?, 1, 0, NULL, 1)",
        )
        .run(projectId, name);
      this.db
        .prepare(
          "INSERT INTO project_instruction_revisions (projectId, revision, instructions) VALUES (?, 1, '')",
        )
        .run(projectId);
      this.db
        .prepare(
          "INSERT INTO project_routing (projectId, version, enabled, guidance, credentialRef, candidateProfileIds) VALUES (?, 1, 0, '', NULL, '[]')",
        )
        .run(projectId);
      this.db
        .prepare(
          "INSERT INTO project_task_sources (projectId, provider, instance, version, credentialRef, selections, readiness) VALUES (?, ?, ?, 1, NULL, '[]', 'null')",
        )
        .run(
          projectId,
          githubIssueTracker.provider,
          githubIssueTracker.instance,
        );
      this.db
        .prepare(
          "INSERT INTO project_repository_links (projectId, version, links) VALUES (?, 1, '[]')",
        )
        .run(projectId);
      this.db
        .prepare(
          "INSERT INTO project_sandbox_level (projectId, level) VALUES (?, ?)",
        )
        .run(projectId, defaultSandboxLevel);
    });
  }

  /** `within` runs in the command's transaction, after it applies, on a fresh command only. */
  execute<C extends DomainCommand>(
    input: C,
    within?: () => void,
  ): DomainCommandResultMap[C["type"]];
  execute(
    input: DomainCommand,
    within?: () => void,
  ): DomainCommandResultMap[DomainCommand["type"]] {
    const command = parseCommand(input);
    const legacyLinks =
      command.type === "github.configure" && command.repositories !== undefined;
    if (
      legacyLinks ||
      ((command.type === "project.create" ||
        command.type === "repositories.configure") &&
        (command.repositories?.length ?? 0) > 0)
    ) {
      const prior = this.replayed(
        command.projectId,
        command.key,
        legacyDomainPayloadHash(command),
        command.type,
      );
      if (prior !== undefined) return prior.result;
      // Recorded commands replay; a new one carrying links belongs to repositories.configure.
      if (legacyLinks)
        throw new DomainPolicyError(
          "invalid-input",
          "Repository links are configured with repositories.configure",
          ["repositories"],
        );
      throw new Error("Linked repositories require asynchronous verification");
    }
    return this.executeParsed(command, undefined, within).result;
  }

  /** Verifies every link's checkout, then records the project's repository links. */
  async configureRepositories(
    input: Extract<DomainCommand, { type: "repositories.configure" }>,
  ): Promise<DomainCommandResultMap["repositories.configure"]> {
    const command = parseCommand(input);
    if (command.type !== "repositories.configure")
      throw new Error("Expected repository configuration");
    const prior = this.replayed(
      command.projectId,
      command.key,
      legacyDomainPayloadHash(command),
      command.type,
    );
    if (prior !== undefined) {
      if (prior.type !== "repositories.configure")
        throw new CommandResultValidationError(
          "Recorded command result does not match repository configuration",
        );
      return prior.result;
    }
    this.operator(command);
    const { version, links: saved } = this.repositoryLinks(command.projectId);
    this.version({ version }, command.expectedVersion);
    const rows = command.repositories.map((link, index) => ({
      link,
      index,
      ...resolvedLink(link, saved, index),
    }));
    const seen = new Set<string>();
    for (const { link, index, base } of rows) {
      const issue = linkBaseIssue({ ref: link.ref, ...base });
      if (issue)
        throw new DomainPolicyError("invalid-input", issue, [
          `repositories.${index}.baseMode`,
        ]);
    }
    for (const { link, index, projectPath } of rows) {
      // A saved ID is kept: guided setup's provisional `github.com/owner/name` links re-save.
      if (
        link.codeHost === "github" &&
        link.repositoryId.includes("/") &&
        !saved.some((item) => item.repositoryId === link.repositoryId)
      )
        throw new GitHubRepositoryIdRefusedError(index);
      if (link.codeHost !== "gitlab" || projectPath === undefined) continue;
      const key = `${link.host}/${projectPath.toLowerCase()}`;
      if (seen.has(key))
        throw new DomainPolicyError(
          "invalid-input",
          "GitLab repositories must be unique",
          [`repositories.${index}.projectPath`],
        );
      seen.add(key);
    }
    let verified: LinkedRepository[];
    try {
      const settled = await Promise.allSettled(
        // Async, so a missing saved path rejects like a failed verification instead of
        // throwing past `Promise.all` and leaving earlier verifications unhandled.
        rows.map(async ({ link, index, path, projectPath, base }) => {
          if (path === undefined) throw new Error("No saved repository path");
          try {
            return parseLinkedRepositoryResult(
              await this.verifyRepository(
                {
                  repositoryId: link.repositoryId,
                  path,
                  ref: link.ref,
                  ...base,
                },
                link.codeHost === "gitlab" && projectPath !== undefined
                  ? { codeHost: "gitlab", host: link.host, projectPath }
                  : undefined,
              ),
            );
          } catch (error) {
            // The refusal names the row and reason without exposing checkout details.
            if (error instanceof RepositoryVerificationError)
              throw new RepositoryVerificationRefusedError(error.reason, index);
            throw error;
          }
        }),
      );
      // The first failing row in row order is the one reported.
      verified = settled.map((item) => {
        if (item.status === "rejected") throw item.reason;
        return item.value;
      });
    } catch (error) {
      if (
        error instanceof CommandResultValidationError ||
        error instanceof DomainPolicyError
      )
        throw error;
      throw new DomainPolicyError(
        "invalid-input",
        "Repository verification failed",
        ["repositories"],
      );
    }
    const outcome = this.executeParsed(command, verified);
    if (outcome.type !== "repositories.configure")
      throw new CommandResultValidationError(
        "Repository configuration result has the wrong command type",
      );
    return outcome.result;
  }

  /** Guided setup: verify every repository, then record the whole project in one transaction. */
  async createProject(
    input: Extract<DomainCommand, { type: "project.create" }>,
  ): Promise<DomainCommandResultMap["project.create"]> {
    const command = parseCommand(input);
    if (command.type !== "project.create")
      throw new Error("Expected project creation");
    const prior = this.replayed(
      command.projectId,
      command.key,
      legacyDomainPayloadHash(command),
      command.type,
    );
    if (prior !== undefined) {
      if (prior.type !== "project.create")
        throw new CommandResultValidationError(
          "Recorded command result does not match project creation",
        );
      return prior.result;
    }
    this.operator(command);
    // Not authoritative (apply decides in the transaction); it spares probing repositories.
    this.assertProjectNameAvailable(command.name);
    const release = this.select(command.sourceCredentialRef);
    const releaseDelivery = this.select(command.deliveryDefault?.credentialRef);
    try {
      const verified: LinkedRepository[] = [];
      // In order, so the first failing row is the one reported; nothing is recorded on failure.
      for (const [index, link] of (command.repositories ?? []).entries()) {
        try {
          const repository = parseLinkedRepositoryResult(
            await this.verifyRepository(
              {
                repositoryId: link.repositoryId,
                path: link.path,
                ref: link.ref,
                ...linkBaseFields(link),
              },
              link.codeHost === "gitlab"
                ? {
                    codeHost: "gitlab",
                    host: link.host,
                    projectPath: link.projectPath,
                  }
                : { owner: link.owner, name: link.name },
            ),
          );
          verified.push({
            repositoryId: repository.repositoryId,
            path: repository.path,
            ref: repository.ref,
            ...linkBaseFields(link),
            gitCommonDirectory: repository.gitCommonDirectory,
          });
        } catch (error) {
          if (error instanceof CommandResultValidationError) throw error;
          const field =
            error instanceof RepositoryVerificationError &&
            error.reason === "ref-unavailable"
              ? "ref"
              : "path";
          throw new DomainPolicyError(
            "invalid-input",
            "Repository verification failed",
            [`repositories.${index}.${field}`],
          );
        }
      }
      const outcome = this.executeParsed(command, verified);
      if (outcome.type !== "project.create")
        throw new CommandResultValidationError(
          "Project creation result has the wrong command type",
        );
      return outcome.result;
    } finally {
      releaseDelivery();
      release();
    }
  }

  discoveryCredentialReference(): string | null {
    const row = this.one(
      "SELECT credentialRef FROM installation_discovery WHERE singleton = 1",
    );
    return row?.credentialRef ? String(row.credentialRef) : null;
  }

  private codeHostCredentialChanges = 0;
  /** Counts the changes made to code-host credential references since this store opened; never a value. */
  codeHostCredentialEpoch(): number {
    return this.codeHostCredentialChanges;
  }
  /** Installation-level code-host credential references by host; never their values. */
  codeHostCredentials(): {
    codeHost: "gitlab";
    host: string;
    credentialRef: string;
  }[] {
    const rows = this.db
      .prepare(
        "SELECT host, credentialRef FROM installation_code_host_credentials ORDER BY host",
      )
      .all() as Row[];
    return rows.map((row) => ({
      codeHost: "gitlab" as const,
      host: String(row.host),
      credentialRef: String(row.credentialRef),
    }));
  }

  /** Installation-level Jira credential references by site; never their values. */
  issueTrackerCredentials(): {
    issueTracker: "jira";
    instance: string;
    siteRef: string;
    emailRef: string;
    tokenRef: string;
  }[] {
    return (
      this.db
        .prepare(
          "SELECT instance, siteRef, emailRef, tokenRef FROM installation_issue_tracker_credentials ORDER BY instance",
        )
        .all() as Row[]
    ).map((row) => ({
      issueTracker: "jira" as const,
      instance: String(row.instance),
      siteRef: String(row.siteRef),
      emailRef: String(row.emailRef),
      tokenRef: String(row.tokenRef),
    }));
  }

  /** The Claude subscription token's `env:NAME` or `file:/path` reference; never its value. */
  claudeTokenReference(): string | null {
    const row = this.one(
      "SELECT credentialRef FROM claude_runtime_credentials WHERE singleton = 1",
    );
    return row?.credentialRef ? String(row.credentialRef) : null;
  }

  /** The operator's installation-wide setting; a missing row means enabled. */
  runtimeEnabled(harness: ExecutionHarness): boolean {
    return (
      this.one(
        "SELECT enabled FROM installation_runtimes WHERE harness = ?",
        harness,
      )?.enabled !== 0
    );
  }

  /** Enabled harnesses in `executionHarnessSchema` order. */
  enabledRuntimes(): ExecutionHarness[] {
    return executionHarnessSchema.options.filter((h) => this.runtimeEnabled(h));
  }

  /** Whether the operator dismissed the getting-started checklist for this installation. */
  gettingStartedDismissed(): boolean {
    return Boolean(
      this.one(
        "SELECT dismissed FROM installation_getting_started WHERE singleton = 1",
      )?.dismissed,
    );
  }

  recordedCommand<C extends DomainCommand>(
    input: C,
  ): DomainCommandResultMap[C["type"]] | undefined;
  recordedCommand(
    input: DomainCommand,
  ): DomainCommandResultMap[DomainCommand["type"]] | undefined {
    const command = parseCommand(input);
    this.operator(command);
    return this.replayed(
      scopeOf(command),
      command.key,
      legacyDomainPayloadHash(command),
      command.type,
    )?.result;
  }

  /** The stored result for a receipt scope and key, or undefined when unused. */
  recordedResult(scope: string, key: string): unknown;
  recordedResult<C extends DomainCommand["type"]>(
    scope: string,
    key: string,
    type: C,
  ): Extract<DomainCommandOutcome, { type: C }> | undefined;
  recordedResult(
    scope: string,
    key: string,
    type?: DomainCommand["type"],
  ): unknown {
    const row = this.one(
      "SELECT result FROM command_receipts WHERE scope = ? AND key = ?",
      scope,
      id.parse(key),
    );
    if (!row) return undefined;
    const result = this.parseRecordedJson(row.result);
    return type === undefined
      ? result
      : parseDomainCommandOutcome(type, result);
  }

  /** The recorded result for a command key, or undefined when the key is unused. */
  private replayed(
    scope: string,
    key: string,
    hash: string,
    type: DomainCommand["type"],
  ): DomainCommandOutcome | undefined {
    const receipt = this.one(
      "SELECT payloadHash, result FROM command_receipts WHERE scope = ? AND key = ?",
      scope,
      key,
    );
    if (!receipt) return undefined;
    if (receipt.payloadHash !== hash)
      throw new DomainConflictError(
        "Command key already used with different payload",
      );
    return parseDomainCommandOutcome(
      type,
      this.parseRecordedJson(receipt.result),
    );
  }

  private parseRecordedJson(value: unknown): unknown {
    if (typeof value !== "string")
      throw new CommandResultValidationError(
        "Recorded command result is not stored as JSON text",
      );
    try {
      return JSON.parse(value);
    } catch (error) {
      throw new CommandResultValidationError(
        "Recorded command result is not valid JSON",
        { cause: error },
      );
    }
  }

  private executeParsed(
    command: ParsedCommand,
    verifiedRepositories?: LinkedRepository[],
    within?: () => void,
  ): DomainCommandOutcome {
    this.preflightOperatorProjectCommand(command);
    const scope = scopeOf(command);
    const hash = legacyDomainPayloadHash(command);
    const outcome = transaction(this.db, () => {
      const prior = this.replayed(scope, command.key, hash, command.type);
      if (prior !== undefined) return { outcome: prior, recorded: false };
      if (
        command.type === "claude-token.configure" ||
        ((command.type === "profile.create" ||
          command.type === "profile.configure") &&
          command.skills !== undefined)
      )
        throw new DomainPolicyError(
          "invalid-input",
          "Harness authentication and extensions use the service user's native setup; cab selection and token writes are retired",
          [
            command.type === "claude-token.configure"
              ? "credentialRef"
              : "skills",
          ],
        );
      this.assertCommandProjectWritable(command);
      const result = parseFreshDomainCommandOutcome(
        command.type,
        this.apply(command, verifiedRepositories),
      );
      const review = new TaskReviewStore(this.db);
      if (
        command.type === "task.create" ||
        (command.type === "task.configure" &&
          !this.importedTask(command.taskId) &&
          (command.title !== undefined || command.outcome !== undefined))
      )
        review.captureSource(command.taskId);
      // After the source capture, which the assignment's review context cites.
      if (command.type === "task.create" && command.initialAssignment)
        this.ensureLeadAssignmentWithinTransaction(
          command.taskId,
          command.actor,
        );
      if (command.type === "assignment.create")
        review.captureAssignment(
          command.assignmentId,
          command.requesterAssignmentId
            ? `assignment:${command.requesterAssignmentId}`
            : command.actor,
        );
      this.db
        .prepare(
          "INSERT INTO command_receipts (scope, key, payloadHash, result) VALUES (?, ?, ?, ?)",
        )
        .run(scope, command.key, hash, JSON.stringify(result.result));
      within?.();
      return { outcome: result, recorded: true };
    });
    if (outcome.recorded)
      try {
        this.onChange?.();
      } catch (error) {
        throw new DomainOperationError(
          "Command committed but change notification failed",
          { cause: error },
        );
      }
    return outcome.outcome;
  }

  schedules(): ScheduleStore {
    return new ScheduleStore(this.db);
  }

  project(projectId: string): Row {
    return this.required(
      "SELECT p.id, p.name, p.version, p.paused, p.archived, p.leadProfileId, p.instructionsRevision, i.instructions FROM domain_projects p JOIN project_instruction_revisions i ON i.projectId = p.id AND i.revision = p.instructionsRevision WHERE p.id = ?",
      id.parse(projectId),
    );
  }

  deliveryConfiguration(projectId: string) {
    this.project(projectId);
    return new DeliveryStore(this.db).publicConfiguration(projectId);
  }
  statusMapping(projectId: string) {
    this.project(projectId);
    const store = new StatusMappingStore(this.db);
    return {
      ...store.current(projectId),
      availability: store.availability(projectId),
    };
  }
  deliveryCredentialReference(projectId: string): string | null {
    this.project(projectId);
    return new DeliveryStore(this.db).configuration(projectId).credentialRef;
  }
  githubConfiguration(projectId: string): {
    version: number;
    credentialRef: string | null;
    selections: z.output<typeof selectionSchema>[];
    readiness: z.output<typeof readinessSchema> | null;
    closedIssues: z.output<typeof closedIssuesSchema>;
  } {
    this.project(projectId);
    const row = this.required(
      "SELECT provider, version, credentialRef, selections, readiness, closedIssues FROM project_task_sources WHERE projectId = ?",
      id.parse(projectId),
    );
    // A Jira project has no GitHub view, so GitHub sweeps and callers skip it unchanged.
    if (row.provider !== githubIssueTracker.provider)
      return {
        version: Number(row.version),
        credentialRef: null,
        selections: [],
        readiness: null,
        closedIssues: "skip",
      };
    return {
      version: Number(row.version),
      credentialRef:
        row.credentialRef === null ? null : String(row.credentialRef),
      selections: z
        .array(selectionSchema)
        .parse(JSON.parse(String(row.selections))),
      readiness: readinessSchema
        .nullable()
        .parse(JSON.parse(String(row.readiness))),
      closedIssues: closedIssuesSchema.parse(row.closedIssues),
    };
  }

  /** The project's Jira site and JQL selections with the source version, or null for another tracker. */
  jiraConfiguration(projectId: string): {
    version: number;
    instance: string;
    closedIssues: z.output<typeof closedIssuesSchema>;
    selections: z.output<typeof jiraSelectionSchema>[];
    readiness: z.output<typeof jiraReadinessSchema> | null;
  } | null {
    this.project(projectId);
    const row = this.required(
      "SELECT provider, instance, version, selections, readiness, closedIssues FROM project_task_sources WHERE projectId = ?",
      id.parse(projectId),
    );
    return row.provider === "jira"
      ? {
          version: Number(row.version),
          instance: String(row.instance),
          closedIssues: closedIssuesSchema.parse(row.closedIssues),
          selections: z
            .array(jiraSelectionSchema)
            .parse(JSON.parse(String(row.selections))),
          readiness: jiraReadinessSchema
            .nullable()
            .parse(JSON.parse(String(row.readiness))),
        }
      : null;
  }

  /** Whether the project's source has selections or imported tasks, so its tracker cannot change. */
  private sourceInUse(projectId: string): boolean {
    return (
      this.required(
        "SELECT selections FROM project_task_sources WHERE projectId = ?",
        projectId,
      ).selections !== "[]" ||
      this.one(
        "SELECT 1 AS present FROM imported_tasks i JOIN domain_tasks t ON t.id = i.taskId WHERE t.projectId = ? LIMIT 1",
        projectId,
      ) !== undefined
    );
  }

  /** The project's linked repositories with their configuration version; includes paths. */
  repositoryLinks(projectId: string): {
    version: number;
    links: StoredRepositoryLink[];
  } {
    this.project(projectId);
    const row = this.required(
      "SELECT version, links FROM project_repository_links WHERE projectId = ?",
      id.parse(projectId),
    );
    return {
      version: Number(row.version),
      links: repositoryLinkListSchema.parse(JSON.parse(String(row.links))),
    };
  }

  markImportedTask(taskId: string, nodeId: string, repositoryId: string): void {
    this.task(taskId);
    this.db
      .prepare(
        "INSERT INTO imported_tasks (taskId, provider, instance, externalId, containerId) VALUES (?, ?, ?, ?, ?)",
      )
      .run(
        id.parse(taskId),
        githubIssueTracker.provider,
        githubIssueTracker.instance,
        label.parse(nodeId),
        label.parse(repositoryId),
      );
    syncDependentsOf(this.db, taskId);
  }

  /**
   * Checks task.configure authority before key lookup, which must not mask
   * task absence, project mismatch, or provider-owned fields.
   */
  preflightTaskConfigure(
    command: Extract<ParsedCommand, { type: "task.configure" }>,
  ): void {
    this.operator(command);
    const current = this.task(command.taskId);
    if (!this.projectListed(String(current.projectId)))
      throw new DomainNotFoundError();
    this.projectMatch(current, command.projectId);
    if (
      this.importedTask(command.taskId) &&
      (command.title !== undefined ||
        command.outcome !== undefined ||
        command.ready !== undefined)
    )
      throw new DomainPolicyError(
        "forbidden",
        "Imported provider fields and readiness are provider-owned",
      );
    if (
      (command.title !== undefined ||
        command.outcome !== undefined ||
        command.ready !== undefined ||
        command.state !== undefined) &&
      this.publicationSending(command.taskId)
    )
      throw new DomainConflictError("Task is being published to GitHub");
  }

  /** Whether the task is being published: its text, Ready and dependencies are frozen until that ends. */
  publicationSending(taskId: string): boolean {
    return (
      this.one(
        "SELECT 1 AS present FROM task_publications WHERE taskId = ? AND state = 'sending'",
        id.parse(taskId),
      ) !== undefined
    );
  }

  /**
   * Preserves the operator API's project/target checks before command-key
   * lookup. These checks must also run before in-flight admission in
   * DomainCommands, or a reused key can mask a target/project refusal.
   */
  preflightOperatorProjectCommand(command: ParsedCommand): void {
    if (command.type === "task.configure") {
      this.preflightTaskConfigure(command);
      return;
    }
    if (
      command.actor !== "operator" ||
      !("projectId" in command) ||
      !(
        command.type === "assignment.apply" ||
        command.type === "dependency.add" ||
        command.type === "dependency.remove" ||
        command.type === "task.snooze" ||
        command.type === "task.priority.set"
      )
    )
      return;

    if (command.type === "assignment.apply") {
      const assignment = this.assignment(command.assignmentId);
      this.project(command.projectId);
      this.projectMatch(assignment, command.projectId);
      return;
    }

    const task = this.task(command.taskId);
    if (!this.projectListed(String(task.projectId)))
      throw new DomainNotFoundError();
    this.project(command.projectId);
    this.projectMatch(task, command.projectId);
  }

  importedTask(taskId: string): Row | undefined {
    return this.one(
      "SELECT taskId, provider, instance, instance AS providerInstance, externalId AS nodeId, containerId AS repositoryId FROM imported_tasks WHERE taskId = ?",
      id.parse(taskId),
    );
  }

  githubActiveSelectionIds(projectId: string): string[] {
    const config = this.githubConfiguration(projectId);
    return (
      this.db
        .prepare(
          "SELECT selectionId FROM project_active_selections WHERE projectId = ? AND configVersion = ? ORDER BY selectionId",
        )
        .all(id.parse(projectId), config.version) as Row[]
    ).map((row) => String(row.selectionId));
  }

  capacityLimits(): CapacityLimits {
    const config = this.required(
      "SELECT globalLimit, minimumLeadSlots FROM scheduler_capacity_limits WHERE singleton = 1",
    );
    const overrides = (sql: string) =>
      Object.fromEntries(
        (this.db.prepare(sql).all() as Row[]).map((row) => [
          String(row.id),
          Number(row.limit),
        ]),
      ) as Record<string, number>;
    const currentUsage: CapacityLimits["currentUsage"] = {
      global: 0,
      lead: 0,
      projects: {},
      agents: {},
    };
    if (
      this.one(
        "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'execution_capacity_reservations'",
      )
    ) {
      const reservations = this.db
        .prepare(
          "SELECT projectId, agentId, lead, COUNT(*) AS count FROM execution_capacity_reservations GROUP BY projectId, agentId, lead",
        )
        .all() as Row[];
      for (const row of reservations) {
        const count = Number(row.count);
        currentUsage.global += count;
        if (Number(row.lead) === 1) currentUsage.lead += count;
        else if (row.projectId !== null) {
          const project = String(row.projectId);
          currentUsage.projects[project] =
            (currentUsage.projects[project] ?? 0) + count;
        }
        if (row.agentId !== null) {
          const agent = String(row.agentId);
          currentUsage.agents[agent] =
            (currentUsage.agents[agent] ?? 0) + count;
        }
      }
    }
    return {
      globalLimit: Number(config.globalLimit),
      minimumLeadSlots: Number(config.minimumLeadSlots),
      projectOverrides: overrides(
        'SELECT projectId AS id, projectLimit AS "limit" FROM scheduler_project_capacity_limits ORDER BY projectId',
      ),
      agentOverrides: overrides(
        'SELECT profileId AS id, agentLimit AS "limit" FROM scheduler_agent_capacity_limits ORDER BY profileId',
      ),
      currentUsage,
    };
  }

  projects(): Row[] {
    return this.db
      .prepare(
        "SELECT p.id, p.name, p.version, p.paused, p.archived, p.leadProfileId, p.instructionsRevision, i.instructions FROM domain_projects p JOIN project_instruction_revisions i ON i.projectId = p.id AND i.revision = p.instructionsRevision ORDER BY p.name, p.id",
      )
      .all() as Row[];
  }

  /** Refuses a name any project has, ignoring case. */
  private assertProjectNameAvailable(name: string): void {
    const key = projectNameKey(name);
    const taken = (
      this.db
        .prepare("SELECT name FROM domain_projects ORDER BY name, id")
        .all() as Row[]
    ).find((row) => projectNameKey(String(row.name)) === key);
    if (taken) throw new ProjectNameTakenError(String(taken.name));
  }

  /** Whether `projects()` lists this project, by primary key. */
  projectListed(projectId: string): boolean {
    return Boolean(
      this.one(
        "SELECT 1 AS listed FROM domain_projects p JOIN project_instruction_revisions i ON i.projectId = p.id AND i.revision = p.instructionsRevision WHERE p.id = ?",
        id.parse(projectId),
      ),
    );
  }

  /** Bounded catalog membership only; policy-bearing rows are projected separately. */
  taskCatalog(): { id: string; projectId: string; state: string }[] {
    return this.db
      .prepare(
        "SELECT t.id, t.projectId, t.state FROM domain_tasks t JOIN tasks base ON base.id=t.id ORDER BY t.id LIMIT 10001",
      )
      .all() as { id: string; projectId: string; state: string }[];
  }

  tasks(projectId: string): Row[] {
    return this.db
      .prepare(
        "SELECT t.id, t.projectId, t.version, t.outcome, t.ready, t.state, t.importedBlockers, base.title FROM domain_tasks t JOIN tasks base ON base.id = t.id WHERE t.projectId = ? ORDER BY base.title",
      )
      .all(id.parse(projectId)) as Row[];
  }

  profiles(): Row[] {
    return this.db
      .prepare(
        "SELECT id, version, name, summary, capabilities, revoked, avatar FROM profiles ORDER BY name",
      )
      .all() as Row[];
  }

  assignments(taskId: string): Row[] {
    return this.db
      .prepare(
        "SELECT id, taskId, projectId, version, profileId, profileRevision, instructionsRevision, brief, resultDestination, requesterAssignmentId, resultRecipientAssignmentId, resultRecipientDisposition, state FROM domain_assignments WHERE taskId = ? ORDER BY rowid",
      )
      .all(id.parse(taskId)) as Row[];
  }

  pendingAssignments(): Row[] {
    return this.db
      .prepare(
        "SELECT id, taskId, projectId, version, profileId, profileRevision, " +
          "instructionsRevision, brief, resultDestination, requesterAssignmentId, " +
          "resultRecipientAssignmentId, resultRecipientDisposition, state " +
          "FROM domain_assignments WHERE state = 'pending' ORDER BY rowid",
      )
      .all() as Row[];
  }

  readyTasksWithLead(): Row[] {
    return this.db
      .prepare(`SELECT t.id, t.projectId, t.version, p.leadProfileId
        FROM domain_tasks t JOIN domain_projects p ON p.id = t.projectId
        WHERE t.ready = 1 AND t.state = 'open' AND p.leadProfileId IS NOT NULL
        ORDER BY t.rowid`)
      .all() as Row[];
  }

  /** Assignments bound to a project or profile, oldest first, with current revisions. */
  assignmentsBoundTo(
    target: "projectId" | "profileId",
    targetId: string,
    limit: number,
  ): { rows: Row[]; total: number } {
    const where = `a.${target === "projectId" ? "projectId" : "profileId"} = ?`;
    const rows = this.db
      .prepare(`SELECT a.id, a.taskId, a.projectId, a.profileId, a.state,
        a.profileRevision, a.instructionsRevision,
        pr.version AS currentProfileRevision,
        p.instructionsRevision AS currentInstructionsRevision,
        EXISTS(SELECT 1 FROM task_lead_bindings b WHERE b.assignmentId = a.id) AS lead
        FROM domain_assignments a
        JOIN profiles pr ON pr.id = a.profileId
        JOIN domain_projects p ON p.id = a.projectId
        WHERE ${where} ORDER BY a.rowid LIMIT ?`)
      .all(id.parse(targetId), limit) as Row[];
    const count = this.required(
      `SELECT COUNT(*) AS total FROM domain_assignments a WHERE ${where}`,
      targetId,
    );
    return { rows, total: Number(count.total) };
  }

  leadBindings(): Row[] {
    return this.db
      .prepare(`SELECT taskId, projectId, profileId, profileRevision,
        instructionsRevision, assignmentId FROM task_lead_bindings ORDER BY rowid`)
      .all() as Row[];
  }

  ensureLeadBinding(taskId: string): Row | undefined {
    const key = id.parse(taskId);
    const existing = this.db
      .prepare("SELECT * FROM task_lead_bindings WHERE taskId = ?")
      .get(key) as Row | undefined;
    if (existing) return existing;
    const task = this.task(key);
    assertTaskProjectWritable(this.db, key);
    const project = this.project(String(task.projectId));
    const leadProfileId = present(project, "leadProfileId");
    if (!leadProfileId) return undefined;
    const profile = this.activeProfile(String(leadProfileId));
    transaction(this.db, () => {
      this.db
        .prepare(`INSERT OR IGNORE INTO task_lead_bindings
          (taskId, projectId, profileId, profileRevision, instructionsRevision, assignmentId)
          VALUES (?, ?, ?, ?, ?, ?)`)
        .run(
          key,
          present(task, "projectId"),
          leadProfileId,
          present(profile, "version"),
          present(project, "instructionsRevision"),
          randomUUID(),
        );
    });
    return this.db
      .prepare("SELECT * FROM task_lead_bindings WHERE taskId = ?")
      .get(key) as Row;
  }

  ensureLeadAssignment(taskId: string): Row | undefined {
    return transaction(this.db, () => {
      const assignment = this.ensureLeadAssignmentWithinTransaction(
        id.parse(taskId),
      );
      return assignment;
    });
  }

  task(taskId: string): Row {
    return this.required(
      "SELECT t.id, t.projectId, t.version, t.outcome, t.ready, t.state, t.importedBlockers, base.title FROM domain_tasks t JOIN tasks base ON base.id = t.id WHERE t.id = ?",
      id.parse(taskId),
    );
  }

  /**
   * How the Inbox shows a task: its priority, who set it (null while it is the default) and
   * the snooze end, which is null once that time has passed.
   */
  taskInbox(taskId: string, now = Date.now()) {
    const row = this.required(
      "SELECT priority, prioritySetBy, snoozedUntil FROM domain_tasks WHERE id = ?",
      id.parse(taskId),
    );
    const until = row.snoozedUntil === null ? null : Number(row.snoozedUntil);
    return {
      priority: taskPrioritySchema.parse(row.priority),
      prioritySetBy: z
        .enum(["agent", "operator"])
        .nullable()
        .parse(row.prioritySetBy),
      snoozedUntil: until !== null && until > now ? until : null,
    };
  }

  /** The message from a person the task carries; null when it has none. */
  taskMessage(taskId: string): TaskMessage | null {
    const { message } = this.required(
      "SELECT message FROM domain_tasks WHERE id = ?",
      id.parse(taskId),
    );
    return message === null
      ? null
      : taskMessageSchema.parse(JSON.parse(String(message)));
  }

  profile(profileId: string): Row {
    return this.required(
      "SELECT id, version, name, summary, instructions, capabilities, revoked, avatar FROM profiles WHERE id = ?",
      id.parse(profileId),
    );
  }

  assignment(assignmentId: string): Row {
    return this.required(
      "SELECT * FROM domain_assignments WHERE id = ?",
      id.parse(assignmentId),
    );
  }

  instructionRevision(projectId: string, revision: number): string {
    return String(
      this.required(
        "SELECT instructions FROM project_instruction_revisions WHERE projectId = ? AND revision = ?",
        id.parse(projectId),
        revision,
      ).instructions,
    );
  }

  /** The profile's execution runtime, or that of one immutable revision. */
  profileRuntime(profileId: string, revision?: number): ProfileRuntime {
    const row =
      revision === undefined
        ? this.required(
            "SELECT runtime FROM profiles WHERE id = ?",
            id.parse(profileId),
          )
        : this.required(
            "SELECT runtime FROM profile_revisions WHERE profileId = ? AND revision = ?",
            id.parse(profileId),
            revision,
          );
    return profileRuntimeSchema.parse(JSON.parse(String(row.runtime)));
  }

  /** The agent's stored connector tool list and the names the current rule refuses. */
  profileStoredConnectorTools(profileId: string): {
    stored: string[];
    invalid: string[];
  } {
    return storedConnectorTools(
      this.required(
        "SELECT connectorTools FROM profiles WHERE id = ?",
        id.parse(profileId),
      ).connectorTools,
    );
  }

  /** The Claude tools and Codex servers the agent's turns may use; none when the stored list is invalid. */
  profileConnectorTools(profileId: string): string[] {
    const { stored, invalid } = this.profileStoredConnectorTools(profileId);
    return invalid.length > 0 ? [] : stored;
  }

  /** The skill plugins the profile enables, or those of one immutable revision. */
  profileSkills(profileId: string, revision?: number): ProfileSkills {
    const row =
      revision === undefined
        ? this.required(
            "SELECT skills FROM profiles WHERE id = ?",
            id.parse(profileId),
          )
        : this.required(
            "SELECT skills FROM profile_revisions WHERE profileId = ? AND revision = ?",
            id.parse(profileId),
            revision,
          );
    return profileSkillsSchema.parse(JSON.parse(String(row.skills)));
  }

  profileRevision(profileId: string, revision: number): Row {
    return this.required(
      "SELECT profileId, revision, name, instructions, capabilities, revoked FROM profile_revisions WHERE profileId = ? AND revision = ?",
      id.parse(profileId),
      revision,
    );
  }

  assignmentAdmission(assignmentId: string): {
    eligible: boolean;
    reasons: string[];
  };
  assignmentAdmission(
    assignmentId: string,
    expected: {
      taskVersion: number;
      assignmentVersion: number;
      instructionsRevision: number;
      profileRevision: number;
    },
  ): {
    eligible: boolean;
    reasons: string[];
  };
  assignmentAdmission(
    assignmentId: string,
    expected?: {
      taskVersion: number;
      assignmentVersion: number;
      instructionsRevision: number;
      profileRevision: number;
    },
  ): {
    eligible: boolean;
    reasons: string[];
  } {
    const assignment = this.assignment(assignmentId);
    const isLead = this.leadBindings().some(
      (b) => b.taskId === assignment.taskId && b.assignmentId === assignment.id,
    );
    const admission = this.admission(String(assignment.taskId), isLead);
    const reasons = [...admission.reasons];
    const profile = this.profile(String(assignment.profileId));
    const project = this.project(String(assignment.projectId));
    const permitted = this.permittedAgents(
      String(assignment.projectId),
    ).candidateProfileIds;
    if (profile.revoked) reasons.push("profile-revoked");
    if (Number(assignment.profileRevision) !== Number(profile.version))
      reasons.push("assignment-profile-revision-stale");
    if (
      Number(assignment.instructionsRevision) !==
      Number(project.instructionsRevision)
    )
      reasons.push("assignment-instructions-revision-stale");
    // The task keeps its own agent when the default or Permitted agents change.
    if (
      !isLead &&
      project.leadProfileId !== assignment.profileId &&
      !permitted.includes(String(assignment.profileId))
    )
      reasons.push("profile-not-permitted");
    if (assignment.state === "held") reasons.push("assignment-held");
    if (assignment.state === "completed") reasons.push("assignment-completed");
    if (expected) {
      if (Number(assignment.version) !== expected.assignmentVersion)
        reasons.push("assignment-revision-changed");
      if (
        Number(assignment.instructionsRevision) !==
        expected.instructionsRevision
      )
        reasons.push("assignment-instructions-changed");
      if (Number(assignment.profileRevision) !== expected.profileRevision)
        reasons.push("assignment-profile-changed");
      if (
        Number(this.task(String(assignment.taskId)).version) !==
        expected.taskVersion
      )
        reasons.push("task-revision-changed");
    }
    return { eligible: reasons.length === 0, reasons };
  }

  /**
   * Who an instruction edit reaches: for an agent, every project that uses it as lead or
   * permitted agent; and how many open-task assignments are bound to the target.
   */
  instructionTargetImpact(
    projectId: string,
    target: { kind: "project" } | { kind: "profile"; profileId: string },
  ): {
    projects: { projectId: string; name: string; role: "lead" | "permitted" }[];
    openAssignments: number;
  } {
    const open = (where: string, value: string) =>
      Number(
        (
          this.db
            .prepare(
              `SELECT count(*) AS n FROM domain_assignments a JOIN domain_tasks t ON t.id = a.taskId WHERE t.state = 'open' AND ${where}`,
            )
            .get(id.parse(value)) as { n: number }
        ).n,
      );
    if (target.kind === "project")
      return {
        projects: [],
        openAssignments: open("a.projectId = ?", projectId),
      };
    const projects = this.db
      .prepare(
        `SELECT p.id AS projectId, p.name,
          CASE WHEN p.leadProfileId = ?1 THEN 'lead' ELSE 'permitted' END AS role
        FROM domain_projects p LEFT JOIN project_routing r ON r.projectId = p.id
        WHERE p.leadProfileId = ?1
          OR EXISTS (SELECT 1 FROM json_each(coalesce(r.candidateProfileIds, '[]')) WHERE value = ?1)
        ORDER BY p.name, p.id`,
      )
      .all(id.parse(target.profileId)) as {
      projectId: string;
      name: string;
      role: "lead" | "permitted";
    }[];
    return {
      projects,
      openAssignments: open("a.profileId = ?", target.profileId),
    };
  }

  /**
   * The agents a task in the project may be given, besides its default agent. Stored in
   * `project_routing`, whose other columns are history from before routing was removed.
   */
  permittedAgents(projectId: string): {
    projectId: string;
    version: number;
    candidateProfileIds: string[];
  } {
    const row = this.required(
      "SELECT projectId, version, candidateProfileIds FROM project_routing WHERE projectId = ?",
      id.parse(projectId),
    );
    return {
      projectId: String(row.projectId),
      version: Number(row.version),
      candidateProfileIds: z
        .array(id)
        .parse(JSON.parse(String(row.candidateProfileIds))),
    };
  }

  /** Diagnostic capture for new executions; no row means the default, enhanced. */
  diagnosticCaptureMode(projectId: string): "enhanced" | "baseline" {
    const row = this.one(
      "SELECT mode FROM project_diagnostic_capture WHERE projectId = ?",
      id.parse(projectId),
    );
    return row?.mode === "baseline" ? "baseline" : "enhanced";
  }

  /** Opt-in for later turns; no row means off. Runtime capture is not implemented. */
  reasoningSummaries(projectId: string): boolean {
    return (
      this.one(
        "SELECT enabled FROM project_reasoning_summaries WHERE projectId = ?",
        id.parse(projectId),
      )?.enabled === 1
    );
  }

  /** Command network access for new Codex turns; no row means off. */
  commandNetworkAccess(projectId: string): boolean {
    return (
      this.one(
        "SELECT enabled FROM project_command_network_access WHERE projectId = ?",
        id.parse(projectId),
      )?.enabled === 1
    );
  }

  /** Local listening for new Claude Code task turns; no row means off. */
  localListening(projectId: string): boolean {
    return (
      this.one(
        "SELECT enabled FROM project_local_listening WHERE projectId = ?",
        id.parse(projectId),
      )?.enabled === 1
    );
  }

  /**
   * The sandbox level for new task turns. Project creation writes a row; no row (a project
   * created before ADR-1040) means strict.
   */
  sandboxLevel(projectId: string): SandboxLevel {
    return (
      (this.one(
        "SELECT level FROM project_sandbox_level WHERE projectId = ?",
        id.parse(projectId),
      )?.level as SandboxLevel | undefined) ?? "strict"
    );
  }

  /**
   * The TypeSafe credential reference saved before routing was removed. Nothing uses it; it is
   * read only so its value stays redacted.
   */
  routingCredentialReference(projectId: string): string | null {
    const row = this.required(
      "SELECT credentialRef FROM project_routing WHERE projectId = ?",
      id.parse(projectId),
    );
    return row.credentialRef === null ? null : String(row.credentialRef);
  }

  /** The project's permitted agents that are not revoked. */
  permittedProfiles(projectId: string): Row[] {
    return this.permittedAgents(projectId)
      .candidateProfileIds.map((profileId) => this.profile(profileId))
      .filter((profile) => Number(profile.revoked) === 0)
      .map((profile) => ({
        profileId: present(profile, "id"),
        name: present(profile, "name"),
        capabilities: present(profile, "capabilities"),
        profileRevision: present(profile, "version"),
      }));
  }

  dependencies(taskId: string): string[] {
    return this.db
      .prepare(
        "SELECT blockerTaskId FROM local_dependencies WHERE taskId = ? ORDER BY blockerTaskId",
      )
      .all(id.parse(taskId))
      .map((row) => String((row as Row).blockerTaskId));
  }

  hasOwnDeliveryClosure(taskId: string): boolean {
    const external = this.one(
      "SELECT provider, instance, externalId AS nodeId, observedState FROM external_items WHERE taskId=?",
      taskId,
    );
    return (
      external?.observedState === "closed" &&
      Number(
        this.one(
          `SELECT ${effectiveOwnClosure(itemParams)} AS present`,
          ...itemOf(external),
        )?.present,
      ) === 1 &&
      new DeliveryStore(this.db).ownsConfirmedClosure(
        taskId,
        String(external.nodeId),
      )
    );
  }
  /** Provider-closure provenance shared by every task view. */
  providerClosure(
    taskId: string,
  ): "held" | "completed" | "unattributed" | null {
    const row = this.one(
      `SELECT t.state, e.externalId AS nodeId, e.observedState,
        EXISTS (SELECT 1 FROM source_completions p WHERE p.taskId = t.id) AS completed,
        EXISTS (SELECT 1 FROM source_holds h WHERE ${sameItem("h", "e")}
          AND h.active = 1 AND h.reason = 'closure-read-unavailable') AS ownProofPending,
        EXISTS (SELECT 1 FROM source_holds h WHERE ${sameItem("h", "e")}
          AND h.active = 1 AND h.reason = 'closure-attribution-unproved') AS unattributed
      FROM domain_tasks t JOIN external_items e ON e.taskId = t.id WHERE t.id = ?`,
      taskId,
    );
    if (row?.state === "done" && Number(row.completed) === 1)
      return "completed";
    if (row?.state === "open" && Number(row.unattributed) === 1)
      return "unattributed";
    // cab's own closure, proved or awaiting proof, is not provider closure.
    return row?.state === "open" &&
      row.observedState === "closed" &&
      Number(row.ownProofPending) === 0 &&
      !new DeliveryStore(this.db).ownsConfirmedClosure(
        taskId,
        String(row.nodeId),
      )
      ? "held"
      : null;
  }
  /** What a closure-held task waits on before provider closure completes it; null otherwise. */
  providerClosureWait(taskId: string): ClosureCompletionWait | null {
    return this.providerClosure(taskId) === "held"
      ? new DeliveryStore(this.db).closureCompletionWait(taskId)
      : null;
  }
  /** The task's agent: the one bound to it, otherwise its project's default agent. */
  taskAgentId(taskId: string): string | null {
    const bound = this.one(
      "SELECT profileId FROM task_lead_bindings WHERE taskId = ?",
      id.parse(taskId),
    );
    if (bound) return String(bound.profileId);
    const lead = this.project(
      String(this.task(taskId).projectId),
    ).leadProfileId;
    return typeof lead === "string" ? lead : null;
  }

  admission(
    taskId: string,
    deliveryContinuation = false,
  ): { eligible: boolean; reasons: string[] } {
    const task = this.task(taskId);
    const project = this.project(String(task.projectId));
    const reasons: string[] = [
      ...new DeliveryStore(this.db).actionBlockers(taskId),
      // Between a publication's steps no action is unresolved, but the task is still held.
      ...(this.publicationSending(taskId) ? ["task-publication-pending"] : []),
    ];
    if (project.paused) reasons.push("project-paused");
    if (project.archived) reasons.push("project-archived");
    const agentId = this.taskAgentId(taskId);
    const lead = agentId
      ? this.one("SELECT revoked FROM profiles WHERE id = ?", agentId)
      : undefined;
    if (!lead) reasons.push("project-lead-unconfigured");
    else if (lead.revoked) reasons.push("project-lead-revoked");
    const ownClosure =
      deliveryContinuation && this.hasOwnDeliveryClosure(taskId);
    if (!task.ready && !ownClosure) reasons.push("task-unready");
    if (task.state !== "open") reasons.push("task-not-open");
    if (task.importedBlockers !== "clear")
      reasons.push(`imported-blockers-${task.importedBlockers}`);
    const imported = this.importedTask(taskId);
    if (imported) {
      const external = this.one(
        "SELECT provider, instance, externalId AS nodeId FROM external_items WHERE taskId = ?",
        taskId,
      );
      if (!external) reasons.push("source-unknown");
      else {
        const key = itemOf(external);
        if (
          this.one(
            `SELECT 1 AS active FROM source_holds WHERE ${itemIs()} AND active = 1 AND (?=0 OR reason<>'closed')`,
            ...key,
            Number(ownClosure),
          )
        )
          reasons.push("source-hold");
        const memberships = this.db
          .prepare(`SELECT CASE WHEN a.configVersion = c.version THEN s.complete ELSE 0 END AS complete FROM source_memberships m
            LEFT JOIN source_sync_state s ON s.projectId = m.projectId AND s.selectionId = m.selectionId
            LEFT JOIN project_active_selections a ON a.projectId = m.projectId AND a.selectionId = m.selectionId
            JOIN project_task_sources c ON c.projectId = m.projectId
            WHERE ${itemIs("m")} AND m.projectId = ?`)
          .all(...key, String(task.projectId)) as Row[];
        if (memberships.length === 0) {
          const closureOnlyHold =
            ownClosure &&
            this.one(
              `SELECT 1 AS present FROM source_holds WHERE ${itemIs()} AND active=1 AND reason='closed'`,
              ...key,
            );
          const config = this.githubConfiguration(String(task.projectId));
          const closureSelection =
            closureOnlyHold &&
            config.selections.some(
              (selection) =>
                selection.kind === "repository" &&
                selection.repositoryId === imported.repositoryId &&
                this.one(
                  "SELECT 1 AS present FROM project_active_selections a JOIN source_sync_state s ON s.projectId=a.projectId AND s.selectionId=a.selectionId WHERE a.projectId=? AND a.selectionId=? AND a.configVersion=? AND s.complete=1",
                  String(task.projectId),
                  selection.id,
                  config.version,
                ),
            );
          if (!closureSelection) reasons.push("source-withdrawn");
        } else if (memberships.some((membership) => membership.complete !== 1))
          reasons.push("source-unknown");
        const projects = this.db
          .prepare(
            `SELECT DISTINCT projectId FROM source_memberships WHERE ${itemIs()}`,
          )
          .all(...key) as Row[];
        if (
          projects.length > 1 &&
          !this.one(
            `SELECT 1 AS present FROM source_placement_decisions WHERE ${itemIs()}`,
            ...key,
          ) &&
          !this.one(
            "SELECT 1 AS present FROM domain_assignments WHERE taskId = ? LIMIT 1",
            taskId,
          )
        )
          reasons.push("source-placement-conflict");
      }
    }
    if (imported && reasons.includes("imported-blockers-blocked")) {
      const natives = this.db
        .prepare(`SELECT n.status,bi.taskId,bt.projectId FROM imported_tasks d
        JOIN source_native_blockers n ON n.provider=d.provider AND n.instance=d.instance AND n.externalId=d.externalId
        LEFT JOIN imported_tasks bi ON bi.provider=n.provider AND bi.instance=n.instance AND bi.externalId=n.blockerExternalId
        LEFT JOIN domain_tasks bt ON bt.id=bi.taskId WHERE d.taskId=? AND n.status<>'closed'`)
        .all(taskId) as Row[];
      if (
        natives.length > 0 &&
        natives.every(
          (n) =>
            n.status === "open" &&
            n.projectId === task.projectId &&
            typeof n.taskId === "string" &&
            new UnstackStore(this.db).retired(taskId, n.taskId),
        )
      )
        reasons.splice(reasons.indexOf("imported-blockers-blocked"), 1);
    }
    if (this.blockingDependencies(taskId).length)
      reasons.push("local-dependency");
    return { eligible: reasons.length === 0, reasons };
  }

  /** Dependencies that still block: a local task not done, or an imported one whose issue is not closed. */
  blockingDependencies(taskId: string): string[] {
    return (
      this.db
        .prepare(
          `SELECT d.blockerTaskId AS id FROM local_dependencies d
      JOIN domain_tasks b ON b.id = d.blockerTaskId ${blockerStatus}
      WHERE d.taskId = ? AND ${blocks} ORDER BY d.blockerTaskId`,
        )
        .all(taskId) as Row[]
    )
      .map((row) => String(row.id))
      .filter((blocker) => !new UnstackStore(this.db).retired(taskId, blocker));
  }

  /** Whether `taskId` would block a task that depends on it, by the same rule. */
  blocksDependents(taskId: string): boolean {
    return !!this.one(
      `SELECT 1 AS blocks FROM domain_tasks b ${blockerStatus} WHERE b.id = ? AND ${blocks}`,
      taskId,
    );
  }

  projectArchiveBlockersWithinTransaction(projectId: string) {
    return archiveBlockers(this.db, projectId, this.lifecycleFacts);
  }

  private assertCommandProjectWritable(command: ParsedCommand): void {
    if (command.type === "capacity.configure")
      for (const projectId of Object.keys(command.projectOverrides))
        assertProjectWritable(this.db, projectId);
    if (
      !("projectId" in command) ||
      command.type === "project.create" ||
      command.type === "project.archive" ||
      command.type === "project.restore" ||
      command.type === "project.delete"
    )
      return;
    const project = this.project(command.projectId);
    const rename =
      command.type === "project.configure" &&
      command.name !== undefined &&
      Object.keys(command).every((key) =>
        [
          "type",
          "actor",
          "key",
          "projectId",
          "expectedVersion",
          "name",
        ].includes(key),
      );
    if (project.archived && !rename)
      assertProjectWritable(this.db, command.projectId);
    if (command.type === "github.place")
      assertProjectWritable(this.db, command.chosenProjectId);
    if (
      command.type === "dependency.add" ||
      command.type === "dependency.remove"
    )
      assertTaskProjectWritable(this.db, command.blockerTaskId);
  }

  private apply(
    command: ParsedCommand,
    verifiedRepositories?: LinkedRepository[],
  ): unknown {
    this.preflightOperatorProjectCommand(command);
    switch (command.type) {
      case "project.create": {
        this.operator(command);
        if (command.leadProfileId) this.activeProfile(command.leadProfileId);
        for (const profileId of command.candidateProfileIds ?? [])
          this.activeProfile(profileId);
        if (
          this.db
            .prepare(
              "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='project_tombstones'",
            )
            .get() &&
          this.db
            .prepare("SELECT 1 FROM project_tombstones WHERE projectId=?")
            .get(command.projectId)
        )
          throw new DomainConflictError("Deleted project IDs cannot be reused");
        this.assertProjectNameAvailable(command.name);
        const repositories = verifiedRepositories ?? [];
        if ((command.repositories?.length ?? 0) !== repositories.length)
          throw new Error(
            "Repository setup requires asynchronous verification",
          );
        assertCleanupOwnershipAvailableWithinTransaction(
          this.db,
          repositories.flatMap((repository) => [
            repository.path,
            repository.gitCommonDirectory,
          ]),
        );
        this.db
          .prepare("INSERT INTO projects (id, instructions) VALUES (?, '')")
          .run(command.projectId);
        this.db
          .prepare(
            "INSERT INTO domain_projects (id, name, version, paused, leadProfileId, instructionsRevision) VALUES (?, ?, 1, 1, ?, 1)",
          )
          .run(command.projectId, command.name, command.leadProfileId);
        this.db
          .prepare(
            "INSERT INTO project_sandbox_level (projectId, level) VALUES (?, ?)",
          )
          .run(command.projectId, command.sandbox ?? defaultSandboxLevel);
        this.db
          .prepare(
            "INSERT INTO project_instruction_revisions (projectId, revision, instructions) VALUES (?, 1, ?)",
          )
          .run(command.projectId, command.instructions ?? "");
        this.db
          .prepare(
            "INSERT INTO project_routing (projectId, version, enabled, guidance, credentialRef, candidateProfileIds) VALUES (?, 1, 0, '', NULL, ?)",
          )
          .run(
            command.projectId,
            JSON.stringify(command.candidateProfileIds ?? []),
          );
        this.db
          .prepare(
            "INSERT INTO project_task_sources (projectId, provider, instance, version, credentialRef, selections, readiness) VALUES (?, ?, ?, 1, ?, ?, ?)",
          )
          .run(
            command.projectId,
            command.tracker === "jira" ? "jira" : githubIssueTracker.provider,
            // An empty instance records the chosen tracker before a Jira site is configured.
            command.tracker === "jira" ? "" : githubIssueTracker.instance,
            command.tracker === "jira"
              ? null
              : (command.sourceCredentialRef ?? null),
            // A linked GitHub Project is an inactive source: nothing is active until preview.
            JSON.stringify(
              command.tracker !== "jira" && command.githubProject
                ? [
                    {
                      id: "S-1",
                      kind: "project",
                      projectNodeId: command.githubProject.projectNodeId,
                      filter: "",
                    },
                  ]
                : [],
            ),
            // No readiness rule until the operator adds one.
            JSON.stringify(null),
          );
        this.db
          .prepare(
            "INSERT INTO project_repository_links (projectId, version, links) VALUES (?, 1, ?)",
          )
          .run(
            command.projectId,
            JSON.stringify(
              repositories.map((repository, index): StoredRepositoryLink => {
                const row = command.repositories?.[index];
                return row?.codeHost === "gitlab"
                  ? {
                      ...repository,
                      codeHost: "gitlab",
                      host: row.host,
                      projectPath: row.projectPath,
                    }
                  : { ...repository, codeHost: "github", host: "github.com" };
              }),
            ),
          );
        if (command.deliveryDefault)
          new DeliveryStore(this.db).recordDefaultWithinTransaction(
            command.projectId,
            command.deliveryDefault.credentialRef ?? null,
          );
        return this.project(command.projectId);
      }
      case "project.delete":
        throw new DomainConflictError(
          "Project deletion requires service preparation",
        );
      case "project.archive": {
        this.operator(command);
        const current = this.project(command.projectId);
        this.version(current, command.expectedVersion);
        if (current.archived)
          throw new DomainConflictError("Project is already archived");
        const blockers = this.projectArchiveBlockersWithinTransaction(
          command.projectId,
        );
        if (blockers.length) throw new ProjectArchiveBlockedError(blockers);
        this.db
          .prepare(
            "UPDATE domain_projects SET archived = 1, version = version + 1 WHERE id = ?",
          )
          .run(command.projectId);
        return this.project(command.projectId);
      }
      case "project.restore": {
        this.operator(command);
        const current = this.project(command.projectId);
        this.version(current, command.expectedVersion);
        if (!current.archived)
          throw new DomainConflictError("Project is not archived");
        this.db
          .prepare(
            "UPDATE domain_projects SET archived = 0, paused = 1, version = version + 1 WHERE id = ?",
          )
          .run(command.projectId);
        return this.project(command.projectId);
      }
      case "project.configure": {
        this.operator(command);
        const current = this.project(command.projectId);
        this.version(current, command.expectedVersion);
        if (
          command.reasoningSummaries === true &&
          (command.diagnosticCapture ??
            this.diagnosticCaptureMode(command.projectId)) !== "enhanced"
        )
          throw new DomainPolicyError(
            "invalid-input",
            "Reasoning summaries require enhanced diagnostic capture",
            ["reasoningSummaries"],
          );
        if (command.leadProfileId) this.activeProfile(command.leadProfileId);
        // Saving under its own name (or only changing its case) never conflicts with itself.
        if (
          command.name !== undefined &&
          projectNameKey(command.name) !==
            projectNameKey(String(present(current, "name")))
        )
          this.assertProjectNameAvailable(command.name);
        const revision =
          Number(current.instructionsRevision) +
          (command.instructions === undefined ? 0 : 1);
        if (command.instructions !== undefined)
          this.db
            .prepare(
              "INSERT INTO project_instruction_revisions (projectId, revision, instructions) VALUES (?, ?, ?)",
            )
            .run(command.projectId, revision, command.instructions);
        this.db
          .prepare(
            "UPDATE domain_projects SET name = ?, paused = ?, leadProfileId = ?, instructionsRevision = ?, version = version + 1 WHERE id = ?",
          )
          .run(
            command.name ?? present(current, "name"),
            command.paused === undefined
              ? present(current, "paused")
              : Number(command.paused),
            command.leadProfileId === undefined
              ? present(current, "leadProfileId")
              : command.leadProfileId,
            revision,
            command.projectId,
          );
        if (command.diagnosticCapture !== undefined)
          this.db
            .prepare(
              "INSERT INTO project_diagnostic_capture (projectId, mode) VALUES (?, ?) ON CONFLICT(projectId) DO UPDATE SET mode = excluded.mode",
            )
            .run(command.projectId, command.diagnosticCapture);
        if (command.commandNetworkAccess !== undefined)
          this.db
            .prepare(
              "INSERT INTO project_command_network_access (projectId, enabled) VALUES (?, ?) ON CONFLICT(projectId) DO UPDATE SET enabled = excluded.enabled",
            )
            .run(command.projectId, Number(command.commandNetworkAccess));
        if (
          command.reasoningSummaries !== undefined ||
          command.diagnosticCapture === "baseline"
        )
          this.db
            .prepare(
              "INSERT INTO project_reasoning_summaries (projectId, enabled) VALUES (?, ?) ON CONFLICT(projectId) DO UPDATE SET enabled = excluded.enabled",
            )
            .run(
              command.projectId,
              Number(
                command.diagnosticCapture === "baseline"
                  ? false
                  : command.reasoningSummaries,
              ),
            );
        if (command.localListening !== undefined)
          this.db
            .prepare(
              "INSERT INTO project_local_listening (projectId, enabled) VALUES (?, ?) ON CONFLICT(projectId) DO UPDATE SET enabled = excluded.enabled",
            )
            .run(command.projectId, Number(command.localListening));
        if (command.sandbox !== undefined)
          this.db
            .prepare(
              "INSERT INTO project_sandbox_level (projectId, level) VALUES (?, ?) ON CONFLICT(projectId) DO UPDATE SET level = excluded.level",
            )
            .run(command.projectId, command.sandbox);
        return this.project(command.projectId);
      }
      case "project.reasoning.delete": {
        this.operator(command);
        this.version(this.project(command.projectId), command.expectedVersion);
        eraseReasoningSummaries(this.db, command.projectId);
        this.db
          .prepare(
            "UPDATE domain_projects SET version = version + 1 WHERE id = ?",
          )
          .run(command.projectId);
        return this.project(command.projectId);
      }
      case "task.create": {
        this.operatorOrAgent(command);
        this.project(command.projectId);
        // Every task an agent creates counts toward its root's cap; a task no agent created is a root.
        const rootTaskId = command.agentTaskId
          ? this.rootTaskOf(command.agentTaskId)
          : undefined;
        if (rootTaskId && this.createdBeneath(rootTaskId) >= rootTaskCap)
          throw new DomainPolicyError(
            "forbidden",
            `Creation cap reached: ${rootTaskCap} tasks were already created beneath this task's root task.`,
          );
        this.db
          .prepare("INSERT INTO tasks (id, projectId, title) VALUES (?, ?, ?)")
          .run(command.taskId, command.projectId, command.title);
        this.db
          .prepare(
            "INSERT INTO domain_tasks (id, projectId, version, outcome, ready, state, importedBlockers) VALUES (?, ?, 1, ?, ?, 'open', 'clear')",
          )
          .run(
            command.taskId,
            command.projectId,
            command.outcome,
            Number(command.ready),
          );
        for (const blockerTaskId of command.blockerTaskIds ?? []) {
          this.apply({
            type: "dependency.add",
            key: command.key,
            actor: command.actor,
            projectId: command.projectId,
            taskId: command.taskId,
            blockerTaskId,
            expectedVersion: Number(this.task(command.taskId).version),
            agentTaskId: command.agentTaskId,
          });
        }
        if (command.priority)
          this.db
            .prepare(
              "UPDATE domain_tasks SET priority = ?, prioritySetBy = ? WHERE id = ?",
            )
            .run(command.priority, command.actor, command.taskId);
        if (command.message)
          this.db
            .prepare("UPDATE domain_tasks SET message = ? WHERE id = ?")
            .run(JSON.stringify(command.message), command.taskId);
        if (command.agentTaskId)
          this.db
            .prepare(
              "INSERT INTO agent_created_tasks (taskId, rootTaskId, creatorTaskId) VALUES (?, ?, ?)",
            )
            .run(
              command.taskId,
              rootTaskId ?? command.agentTaskId,
              command.agentTaskId,
            );
        // A named agent becomes the task's one agent; without one, the default agent binds
        // when the task first starts.
        if (command.initialAssignment) {
          const { assignmentId, profileId } = command.initialAssignment;
          if (
            this.one(
              "SELECT 1 FROM domain_assignments WHERE id = ? UNION SELECT 1 FROM task_lead_bindings WHERE assignmentId = ?",
              assignmentId,
              assignmentId,
            )
          )
            throw new DomainConflictError("Assignment identity already exists");
          const profile = this.activeProfile(profileId);
          const project = this.project(command.projectId);
          if (
            project.leadProfileId !== profileId &&
            !this.permittedAgents(
              command.projectId,
            ).candidateProfileIds.includes(profileId)
          )
            throw new DomainPolicyError(
              "forbidden",
              "Agent is not permitted for this project. Add it in Permitted agents in project Settings.",
            );
          this.db
            .prepare(
              "INSERT INTO task_lead_bindings (taskId, projectId, profileId, profileRevision, instructionsRevision, assignmentId) VALUES (?, ?, ?, ?, ?, ?)",
            )
            .run(
              command.taskId,
              command.projectId,
              profileId,
              present(profile, "version"),
              present(project, "instructionsRevision"),
              assignmentId,
            );
        }
        return this.task(command.taskId);
      }
      case "task.configure": {
        this.preflightTaskConfigure(command);
        const current = this.task(command.taskId);
        this.version(current, command.expectedVersion);
        if (command.title !== undefined)
          this.db
            .prepare("UPDATE tasks SET title = ? WHERE id = ?")
            .run(command.title, command.taskId);
        this.db
          .prepare(
            "UPDATE domain_tasks SET outcome = ?, ready = ?, state = ?, version = version + 1 WHERE id = ?",
          )
          .run(
            command.outcome ?? present(current, "outcome"),
            command.ready === undefined
              ? present(current, "ready")
              : Number(command.ready),
            command.state ?? present(current, "state"),
            command.taskId,
          );
        if (command.state !== undefined && command.state !== current.state)
          initializedWorkspaceLifecycle(this.db)?.taskStateChanged(
            command.taskId,
            command.state,
          );
        // A manual state change replaces any provider-closure completion.
        if (command.state !== undefined && command.state !== current.state)
          this.db
            .prepare("DELETE FROM source_completions WHERE taskId = ?")
            .run(command.taskId);
        if (command.state === "open" && current.state !== "open")
          withdrawChangeRequestsOnReopen(this.db, command.taskId);
        return this.task(command.taskId);
      }
      case "profile.create": {
        this.operator(command);
        const runtime =
          command.runtime ?? defaultProfileRuntime(this.enabledRuntimes());
        if (command.starter) {
          if (this.one("SELECT id FROM profiles LIMIT 1"))
            throw new DomainPolicyError(
              "invalid-input",
              "Starter profiles require an empty installation",
            );
          if (
            new Set([
              command.profileId,
              command.starter.implementerId,
              command.starter.reviewerId,
            ]).size !== 3
          )
            throw new DomainPolicyError(
              "invalid-input",
              "Starter profile IDs must be distinct",
            );
        }
        const insert = (
          profileId: string,
          name: string,
          summary: string,
          instructions: string,
          capabilities: string,
          runtime: ProfileRuntime,
          skills: ProfileSkills,
        ) => {
          this.db
            .prepare(
              "INSERT INTO profiles (id, version, name, summary, instructions, capabilities, revoked, runtime, skills) VALUES (?, 1, ?, ?, ?, ?, 0, ?, ?)",
            )
            .run(
              profileId,
              name,
              summary,
              instructions,
              capabilities,
              canonical(runtime),
              canonical(skills),
            );
          this.snapshotProfile(profileId);
        };
        insert(
          command.profileId,
          command.name,
          command.summary ?? "",
          command.instructions,
          command.capabilities,
          runtime,
          command.skills ?? noProfileSkills,
        );
        if (command.starter) {
          const defaults = (harness: ExecutionHarness): ProfileRuntime =>
            harness === "claude"
              ? { harness, model: null, reasoningEffort: null }
              : { harness };
          insert(
            command.starter.implementerId,
            "Implementer",
            "Builds scoped changes",
            "Make the smallest complete change that meets the brief.\nValidate in proportion to the change and say what you ran.\nReport what changed, how you verified it, and anything left open.\nAsk the lead when scope or authority is unclear; don't widen the brief.",
            "",
            defaults(runtime.harness),
            noProfileSkills,
          );
          insert(
            command.starter.reviewerId,
            "Reviewer",
            "Independent review",
            "Review the result against its brief; don't change files.\nRank findings by severity, each with evidence (file, line, failing case).\nEnd with a verdict: ship, fix-first or rethink.\nReport gaps you could not check rather than guessing.",
            "",
            defaults(command.starter.reviewerHarness),
            noProfileSkills,
          );
        }
        return this.profile(command.profileId);
      }
      case "profile.configure": {
        this.operator(command);
        const current = this.profile(command.profileId);
        this.version(current, command.expectedVersion);
        // Outside revisions, so running work never goes stale; the next turn reads it.
        if (command.connectorTools !== undefined) {
          // A save based on an older list must not re-grant a tool removed since.
          if (
            command.expectedConnectorTools === undefined ||
            JSON.stringify(command.expectedConnectorTools) !==
              JSON.stringify(
                this.profileStoredConnectorTools(command.profileId).stored,
              )
          )
            throw new DomainConflictError(
              "The agent's connector tool list changed; review the current list",
            );
          this.db
            .prepare("UPDATE profiles SET connectorTools = ? WHERE id = ?")
            .run(JSON.stringify(command.connectorTools), command.profileId);
        }
        if (unrevised(command)) {
          // No revision, so no bound assignment goes stale. Last write wins.
          if (command.avatar !== undefined)
            this.db
              .prepare("UPDATE profiles SET avatar = ? WHERE id = ?")
              .run(
                command.avatar ? canonical(command.avatar) : null,
                command.profileId,
              );
          // Marks the receipt: its version can't tell it from a creation's.
          return { ...this.profile(command.profileId), unrevised: 1 };
        }
        this.db
          .prepare(
            "UPDATE profiles SET version = version + 1, name = ?, summary = ?, instructions = ?, capabilities = ?, revoked = ?, runtime = ?, skills = ?, avatar = ? WHERE id = ?",
          )
          .run(
            command.name ?? present(current, "name"),
            command.summary ?? present(current, "summary"),
            command.instructions ?? present(current, "instructions"),
            command.capabilities ?? present(current, "capabilities"),
            command.revoked === undefined
              ? present(current, "revoked")
              : Number(command.revoked),
            canonical(
              command.runtime ?? this.profileRuntime(command.profileId),
            ),
            canonical(command.skills ?? this.profileSkills(command.profileId)),
            command.avatar === undefined
              ? present(current, "avatar")
              : command.avatar && canonical(command.avatar),
            command.profileId,
          );
        this.snapshotProfile(command.profileId);
        return this.profile(command.profileId);
      }
      case "schedule.create": {
        this.operator(command);
        this.project(command.projectId);
        if (
          this.one("SELECT 1 FROM schedules WHERE id = ?", command.scheduleId)
        )
          throw new DomainConflictError("Schedule identity already exists");
        if (command.agentProfileId)
          this.assertScheduleAgent(command.projectId, command.agentProfileId);
        this.db
          .prepare(
            "INSERT INTO schedules (id, projectId, version, name, instructions, profileId, timing, paused, dueAfter) VALUES (?, ?, 1, ?, ?, ?, ?, 0, NULL)",
          )
          .run(
            command.scheduleId,
            command.projectId,
            command.name,
            command.instructions,
            command.agentProfileId,
            canonical(command.timing),
          );
        return this.scheduleResult(command.scheduleId, false);
      }
      case "schedule.configure":
      case "schedule.delete": {
        this.operator(command);
        const current = this.required(
          "SELECT version, projectId FROM schedules WHERE id = ?",
          command.scheduleId,
        );
        this.projectMatch(current, command.projectId);
        this.version(current, command.expectedVersion);
        if (command.type === "schedule.delete") {
          const result = this.scheduleResult(command.scheduleId, true);
          // Its runs stay: their tasks keep the schedule's id, which no longer resolves.
          this.db
            .prepare("DELETE FROM schedules WHERE id = ?")
            .run(command.scheduleId);
          return result;
        }
        if (command.agentProfileId)
          this.assertScheduleAgent(command.projectId, command.agentProfileId);
        const sets: string[] = ["version = version + 1"];
        const values: (string | number | null)[] = [];
        if (command.name !== undefined) {
          sets.push("name = ?");
          values.push(command.name);
        }
        if (command.instructions !== undefined) {
          sets.push("instructions = ?");
          values.push(command.instructions);
        }
        if (command.agentProfileId !== undefined) {
          sets.push("profileId = ?");
          values.push(command.agentProfileId);
        }
        if (command.timing !== undefined) {
          sets.push("timing = ?");
          values.push(canonical(command.timing));
        }
        if (command.paused !== undefined) {
          sets.push("paused = ?");
          values.push(Number(command.paused));
        }
        // New times, a pause or a resume owe only times after the service next sees it.
        if (command.timing !== undefined || command.paused !== undefined)
          sets.push("dueAfter = NULL");
        this.db
          .prepare(`UPDATE schedules SET ${sets.join(", ")} WHERE id = ?`)
          .run(...values, command.scheduleId);
        return this.scheduleResult(command.scheduleId, false);
      }
      case "permitted-agents.configure": {
        this.operator(command);
        this.project(command.projectId);
        const current = this.required(
          "SELECT version FROM project_routing WHERE projectId = ?",
          command.projectId,
        );
        this.version(current, command.expectedVersion);
        for (const profileId of command.candidateProfileIds)
          this.activeProfile(profileId);
        this.db
          .prepare(
            "UPDATE project_routing SET version = version + 1, candidateProfileIds = ? WHERE projectId = ?",
          )
          .run(
            canonical([...new Set(command.candidateProfileIds)].sort()),
            command.projectId,
          );
        return this.permittedAgents(command.projectId);
      }
      case "delivery.configure": {
        this.operator(command);
        this.project(command.projectId);
        const {
          key: _key,
          actor: _actor,
          type: _type,
          projectId,
          expectedVersion,
          requestDigest,
          ...policy
        } = command;
        const result = new DeliveryStore(this.db).configureWithinTransaction(
          projectId,
          expectedVersion,
          policy,
        );
        return requestDigest ? { ...result, requestDigest } : result;
      }
      case "status-mapping.configure": {
        this.operator(command);
        this.project(command.projectId);
        return new StatusMappingStore(this.db).configureWithinTransaction(
          command.projectId,
          command.expectedVersion,
          command.mapping,
        );
      }
      case "github.configure": {
        this.operator(command);
        const current = this.githubConfiguration(command.projectId);
        this.version({ version: current.version }, command.expectedVersion);
        // Back to GitHub only from an unused Jira source; the GitHub view of a Jira project is empty.
        if (this.jiraConfiguration(command.projectId)) {
          if (this.sourceInUse(command.projectId))
            throw new DomainConflictError("Issue tracker in use");
          this.db
            .prepare(
              "UPDATE project_task_sources SET provider = ?, instance = ? WHERE projectId = ?",
            )
            .run(
              githubIssueTracker.provider,
              githubIssueTracker.instance,
              command.projectId,
            );
        }
        const selections = command.selections.map((selection) => {
          if (!("keep" in selection)) return selection;
          const kept = current.selections.find(
            (saved) => saved.id === selection.id,
          );
          if (!kept) throw new DomainConflictError("Unknown GitHub selection");
          return kept;
        });
        this.db
          .prepare(
            "UPDATE project_task_sources SET version = version + 1, credentialRef = ?, selections = ?, readiness = ?, closedIssues = ? WHERE projectId = ?",
          )
          .run(
            command.credentialRef === undefined
              ? current.credentialRef
              : command.credentialRef,
            JSON.stringify(selections),
            JSON.stringify(command.readiness),
            command.closedIssues ?? current.closedIssues,
            command.projectId,
          );
        const selectionIds = JSON.stringify(
          selections.map((selection) => selection.id),
        );
        const members = this.db
          .prepare(`SELECT DISTINCT e.taskId FROM source_memberships m
            JOIN external_items e ON ${sameItem("e", "m")}
            WHERE m.projectId = ? AND m.selectionId NOT IN (SELECT value FROM json_each(?))`)
          .all(command.projectId, selectionIds) as Row[];
        const affectedTasks = members.map((member) => String(member.taskId));
        for (const table of [
          "source_memberships",
          "source_sync_state",
          "project_active_selections",
        ])
          this.db
            .prepare(
              `DELETE FROM ${table} WHERE projectId = ? AND selectionId NOT IN (SELECT value FROM json_each(?))`,
            )
            .run(command.projectId, selectionIds);
        const sources = new GitHubSourceStore(this.db);
        for (const taskId of affectedTasks) sources.updateReadiness(taskId);
        this.db
          .prepare(
            "UPDATE source_sync_state SET complete = 0, reason = 'configuration-changed' WHERE projectId = ?",
          )
          .run(command.projectId);
        this.db
          .prepare(`UPDATE domain_tasks SET importedBlockers = 'unknown'
            WHERE projectId = ? AND id IN (SELECT taskId FROM imported_tasks)`)
          .run(command.projectId);
        this.db
          .prepare(`UPDATE source_dependency_observations SET complete = 0, reason = 'configuration-changed'
            WHERE (provider, instance, externalId) IN (SELECT provider, instance, externalId FROM imported_tasks WHERE taskId IN
              (SELECT id FROM domain_tasks WHERE projectId = ?))`)
          .run(command.projectId);
        this.db
          .prepare(`UPDATE domain_tasks SET version = version + 1 WHERE projectId IN (SELECT id FROM domain_projects WHERE archived = 0) AND id IN (
            SELECT d.taskId FROM local_dependencies d JOIN imported_tasks i ON i.taskId = d.blockerTaskId
            JOIN domain_tasks b ON b.id = i.taskId JOIN external_item_status s ON ${sameItem("s", "i")}
            WHERE b.projectId = ? AND s.status = 'closed')`)
          .run(command.projectId);
        this.db
          .prepare(`UPDATE external_item_status SET status = 'unknown', reason = 'configuration-changed'
            WHERE (provider, instance, externalId) IN (SELECT i.provider, i.instance, i.externalId FROM imported_tasks i
              JOIN domain_tasks t ON t.id = i.taskId WHERE t.projectId = ?)`)
          .run(command.projectId);
        this.db
          .prepare(
            "UPDATE domain_tasks SET version = version + 1 WHERE projectId = ? AND id IN (SELECT taskId FROM imported_tasks)",
          )
          .run(command.projectId);
        return this.githubConfiguration(command.projectId);
      }
      case "jira.configure": {
        this.operator(command);
        const row = this.required(
          "SELECT provider, instance, version, readiness, closedIssues FROM project_task_sources WHERE projectId = ?",
          command.projectId,
        );
        this.version({ version: Number(row.version) }, command.expectedVersion);
        // A GitHub project's saved rule may hold GitHub-only conditions, so it never carries over.
        const readiness =
          command.readiness === undefined
            ? row.provider === "jira"
              ? jiraReadinessSchema
                  .nullable()
                  .parse(JSON.parse(String(row.readiness)))
              : null
            : command.readiness;
        if (
          (row.provider !== "jira" || row.instance !== command.instance) &&
          this.sourceInUse(command.projectId)
        )
          throw new DomainConflictError("Issue tracker in use");
        if (
          !this.issueTrackerCredentials().some(
            (c) => c.instance === command.instance,
          )
        )
          throw new DomainConflictError("Jira site has no credential");
        const closedIssues =
          command.closedIssues ??
          (row.provider === "jira"
            ? closedIssuesSchema.parse(row.closedIssues)
            : "skip");
        this.db
          .prepare(
            "UPDATE project_task_sources SET provider = 'jira', instance = ?, version = version + 1, credentialRef = NULL, selections = ?, readiness = ?, closedIssues = ? WHERE projectId = ?",
          )
          .run(
            command.instance,
            JSON.stringify(command.selections),
            JSON.stringify(readiness),
            closedIssues,
            command.projectId,
          );
        const selectionIds = JSON.stringify(
          command.selections.map((selection) => selection.id),
        );
        const affectedTasks = (
          this.db
            .prepare(`SELECT DISTINCT e.taskId FROM source_memberships m
              JOIN external_items e ON ${sameItem("e", "m")}
              WHERE m.projectId = ? AND m.selectionId NOT IN (SELECT value FROM json_each(?))`)
            .all(command.projectId, selectionIds) as Row[]
        ).map((member) => String(member.taskId));
        for (const table of ["source_memberships", "source_sync_state"])
          this.db
            .prepare(
              `DELETE FROM ${table} WHERE projectId = ? AND selectionId NOT IN (SELECT value FROM json_each(?))`,
            )
            .run(command.projectId, selectionIds);
        // JQL is validated before the command runs, so every saved selection is active at once.
        this.db
          .prepare("DELETE FROM project_active_selections WHERE projectId = ?")
          .run(command.projectId);
        for (const selection of command.selections)
          this.db
            .prepare(
              "INSERT INTO project_active_selections (projectId, selectionId, configVersion) VALUES (?, ?, ?)",
            )
            .run(command.projectId, selection.id, Number(row.version) + 1);
        const sources = new GitHubSourceStore(this.db);
        for (const taskId of affectedTasks) sources.updateReadiness(taskId);
        this.db
          .prepare(
            "UPDATE source_sync_state SET complete = 0, reason = 'configuration-changed' WHERE projectId = ?",
          )
          .run(command.projectId);
        this.db
          .prepare(
            "UPDATE domain_tasks SET version = version + 1 WHERE projectId = ? AND id IN (SELECT taskId FROM imported_tasks)",
          )
          .run(command.projectId);
        return {
          version: Number(row.version) + 1,
          instance: command.instance,
          selections: command.selections,
          readiness,
          closedIssues,
        };
      }
      case "repositories.configure": {
        this.operator(command);
        const { version, links: saved } = this.repositoryLinks(
          command.projectId,
        );
        this.version({ version }, command.expectedVersion);
        const repositories = verifiedRepositories ?? [];
        if (command.repositories.length !== repositories.length)
          throw new Error(
            "Linked repositories require asynchronous verification",
          );
        assertCleanupOwnershipAvailableWithinTransaction(
          this.db,
          repositories.flatMap((repository) => [
            repository.path,
            repository.gitCommonDirectory,
          ]),
        );
        const links = repositories.map((repository, index) => {
          const row = command.repositories[index] as LinkRow;
          return storedLink(
            row,
            repository,
            resolvedLink(row, saved, index).projectPath,
          );
        });
        this.db
          .prepare(
            "UPDATE project_repository_links SET version = version + 1, links = ? WHERE projectId = ?",
          )
          .run(JSON.stringify(links), command.projectId);
        // Validated as the result before the transaction commits.
        return { version: version + 1, repositories: links };
      }
      case "github.activate": {
        this.operator(command);
        const config = this.githubConfiguration(command.projectId);
        this.version({ version: config.version }, command.expectedVersion);
        if (
          !config.selections.some(
            (selection) =>
              typeof selection === "object" &&
              selection !== null &&
              "id" in selection &&
              selection.id === command.selectionId,
          )
        )
          throw new DomainConflictError("Unknown GitHub selection");
        // Same transaction as the upsert, so concurrent activations see one first.
        const alreadyActive = Boolean(
          this.one(
            "SELECT 1 AS present FROM project_active_selections WHERE projectId = ? AND selectionId = ? AND configVersion = ?",
            command.projectId,
            command.selectionId,
            config.version,
          ),
        );
        this.db
          .prepare(
            "INSERT INTO project_active_selections (projectId, selectionId, configVersion) VALUES (?, ?, ?) ON CONFLICT(projectId, selectionId) DO UPDATE SET configVersion = excluded.configVersion",
          )
          .run(command.projectId, command.selectionId, config.version);
        return {
          projectId: command.projectId,
          selectionId: command.selectionId,
          configVersion: config.version,
          active: true,
          alreadyActive,
        };
      }
      case "github.place": {
        this.operator(command);
        const task = this.task(command.taskId);
        this.projectMatch(task, command.projectId);
        this.version(task, command.expectedVersion);
        const imported = this.importedTask(command.taskId);
        if (!imported) throw new DomainConflictError("Task is not imported");
        const membership = this.one(
          `SELECT 1 AS present FROM source_memberships WHERE ${itemIs()} AND projectId = ?`,
          ...itemOf(imported),
          command.chosenProjectId,
        );
        if (!membership)
          throw new DomainConflictError(
            "Chosen project has no source membership",
          );
        if (
          this.one(
            "SELECT 1 AS present FROM domain_assignments WHERE taskId = ? LIMIT 1",
            command.taskId,
          )
        )
          throw new DomainConflictError(
            "Assigned imported task cannot transfer projects",
          );
        if (command.projectId !== command.chosenProjectId) {
          if (
            this.one(
              "SELECT 1 AS present FROM local_dependencies WHERE taskId = ? OR blockerTaskId = ? LIMIT 1",
              command.taskId,
              command.taskId,
            )
          )
            throw new DomainConflictError(
              "Imported task with local dependencies cannot transfer projects",
            );
          this.db
            .prepare("DELETE FROM task_lead_bindings WHERE taskId = ?")
            .run(command.taskId);
          this.db
            .prepare("UPDATE tasks SET projectId = ? WHERE id = ?")
            .run(command.chosenProjectId, command.taskId);
          this.db
            .prepare("UPDATE domain_tasks SET projectId = ? WHERE id = ?")
            .run(command.chosenProjectId, command.taskId);
        }
        this.db
          .prepare(
            "INSERT INTO source_placement_decisions (provider, instance, externalId, projectId) VALUES (?, ?, ?, ?) ON CONFLICT(provider, instance, externalId) DO UPDATE SET projectId = excluded.projectId",
          )
          .run(...itemOf(imported), command.chosenProjectId);
        new GitHubSourceStore(this.db).updateReadiness(command.taskId);
        this.db
          .prepare("UPDATE domain_tasks SET version = version + 1 WHERE id = ?")
          .run(command.taskId);
        return this.task(command.taskId);
      }
      case "source.review": {
        this.operator(command);
        const task = this.task(command.taskId);
        this.projectMatch(task, command.projectId);
        this.version(task, command.expectedVersion);
        const imported = this.importedTask(command.taskId);
        if (!imported) throw new DomainConflictError("Task is not imported");
        const key = itemOf(imported);
        const external = this.one(
          `SELECT observedState FROM external_items WHERE ${itemIs()}`,
          ...key,
        );
        const hold = this.one(
          `SELECT active, generation FROM source_holds WHERE ${itemIs()}`,
          ...key,
        );
        if (!external) throw new DomainConflictError("Source item unavailable");
        if (!hold?.active)
          throw new DomainConflictError("No source hold to resume");
        if (command.expectedHoldRevision !== hold.generation)
          throw new DomainConflictError("Source hold revision changed");
        const reasons = this.admission(command.taskId).reasons;
        if (
          external.observedState !== "open" ||
          reasons.includes("source-unknown") ||
          reasons.includes("source-withdrawn") ||
          reasons.includes("task-unready")
        )
          throw new DomainConflictError(
            "Current complete source/readiness evidence is required",
          );
        this.db
          .prepare(
            "INSERT INTO source_review_decisions (provider, instance, externalId, decision, decidedAt) VALUES (?, ?, ?, ?, ?)",
          )
          .run(...key, command.decision, new Date().toISOString());
        this.db
          .prepare(`UPDATE source_holds SET active = 0 WHERE ${itemIs()}`)
          .run(...key);
        this.db
          .prepare("UPDATE domain_tasks SET version = version + 1 WHERE id = ?")
          .run(command.taskId);
        return this.task(command.taskId);
      }
      case "assignment.create": {
        if (
          this.one(
            "SELECT id FROM domain_assignments WHERE id = ?",
            command.assignmentId,
          )
        )
          throw new DomainConflictError("Assignment identity already exists");
        const task = this.task(command.taskId);
        this.projectMatch(task, command.projectId);
        const profile = this.activeProfile(command.profileId);
        const project = this.project(command.projectId);
        const permitted = this.permittedAgents(
          command.projectId,
        ).candidateProfileIds;
        if (
          project.leadProfileId !== command.profileId &&
          !permitted.includes(command.profileId)
        )
          throw new DomainPolicyError(
            "forbidden",
            "Profile is not permitted for this project. Add it in Permitted agents in project Settings.",
          );
        if (command.requesterAssignmentId) {
          const requester = this.assignment(command.requesterAssignmentId);
          this.projectMatch(requester, command.projectId);
          if (requester.taskId !== command.taskId)
            throw new Error("Requester assignment belongs to another task");
        }
        const resultRecipientAssignmentId =
          command.requesterAssignmentId ??
          this.ensureLeadBindingWithinTransaction(command.taskId);
        this.db
          .prepare(
            "INSERT INTO domain_assignments (id, taskId, projectId, version, profileId, profileRevision, instructionsRevision, brief, resultDestination, requesterAssignmentId, resultRecipientAssignmentId, resultRecipientDisposition, state) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')",
          )
          .run(
            command.assignmentId,
            command.taskId,
            command.projectId,
            command.profileId,
            present(profile, "version"),
            present(project, "instructionsRevision"),
            command.brief,
            command.resultDestination,
            command.requesterAssignmentId,
            resultRecipientAssignmentId,
            resultRecipientAssignmentId ? "resolved" : "unresolved",
          );
        return this.assignment(command.assignmentId);
      }
      case "assignment.apply": {
        this.operator(command);
        const assignment = this.assignment(command.assignmentId);
        this.projectMatch(assignment, command.projectId);
        if (assignment.state === "withdrawn")
          throw new DomainConflictError(
            "A withdrawn assignment takes no further turns",
          );
        this.version(assignment, command.expectedVersion);
        const profile = this.activeProfile(String(assignment.profileId));
        const project = this.project(command.projectId);
        this.db
          .prepare(
            "UPDATE domain_assignments SET version = version + 1, profileRevision = ?, instructionsRevision = ? WHERE id = ?",
          )
          .run(
            present(profile, "version"),
            present(project, "instructionsRevision"),
            command.assignmentId,
          );
        return this.assignment(command.assignmentId);
      }
      // Neither changes the task's version: they fence its text, not how the Inbox shows it.
      case "task.snooze": {
        this.operator(command);
        const task = this.task(command.taskId);
        this.projectMatch(task, command.projectId);
        if (command.until !== null && command.until <= Date.now())
          throw new DomainPolicyError(
            "invalid-input",
            "Snooze until a time in the future",
          );
        if (command.until !== null && task.state !== "open")
          throw new DomainPolicyError(
            "invalid-input",
            "Only an open task can be snoozed",
          );
        this.db
          .prepare("UPDATE domain_tasks SET snoozedUntil = ? WHERE id = ?")
          .run(command.until, command.taskId);
        return task;
      }
      case "task.priority.set": {
        this.operatorOrAgent(command);
        const task = this.task(command.taskId);
        this.projectMatch(task, command.projectId);
        if (command.agentTaskId) {
          if (
            command.taskId !== command.agentTaskId &&
            !this.one(
              "SELECT 1 AS present FROM agent_created_tasks WHERE taskId = ? AND creatorTaskId = ?",
              command.taskId,
              command.agentTaskId,
            )
          )
            throw new DomainPolicyError(
              "forbidden",
              "An agent can set the priority only of its own task or a task it created",
            );
          if (this.taskInbox(command.taskId).prioritySetBy === "operator")
            throw new DomainPolicyError(
              "forbidden",
              "The operator set this task's priority; only the operator can change it",
            );
        }
        if (command.priority === null) {
          if (command.actor !== "operator")
            throw new DomainPolicyError("invalid-input", "Choose a priority");
          this.db
            .prepare(
              "UPDATE domain_tasks SET prioritySetBy = NULL WHERE id = ?",
            )
            .run(command.taskId);
        } else
          this.db
            .prepare(
              "UPDATE domain_tasks SET priority = ?, prioritySetBy = ? WHERE id = ?",
            )
            .run(command.priority, command.actor, command.taskId);
        return task;
      }
      case "dependency.add":
      case "dependency.remove": {
        this.operatorOrAgent(command);
        const task = this.task(command.taskId);
        const blocker = this.task(command.blockerTaskId);
        this.projectMatch(task, command.projectId);
        this.projectMatch(blocker, command.projectId);
        this.version(task, command.expectedVersion);
        if (command.taskId === command.blockerTaskId)
          throw new DomainPolicyError(
            "invalid-input",
            "Task cannot block itself",
          );
        if (command.type === "dependency.remove" && command.agentTaskId) {
          if (command.agentTaskId === command.taskId)
            throw new DomainPolicyError(
              "forbidden",
              "An agent cannot remove a blocker from its own task",
            );
          if (
            this.one(
              "SELECT 1 AS present FROM local_dependencies WHERE taskId = ? AND blockerTaskId = ? AND agentAdded = 0",
              command.taskId,
              command.blockerTaskId,
            )
          )
            throw new DomainPolicyError(
              "forbidden",
              "Only the operator can remove a dependency the operator added",
            );
        }
        if (command.type === "dependency.add") {
          if (command.agentTaskId && blocker.state === "cancelled")
            throw new DomainPolicyError(
              "invalid-input",
              "A cancelled task can't be a blocker: it will never be done",
            );
          if (this.importedTask(command.taskId))
            throw new DomainConflictError(
              "Imported dependent cannot own a local dependency edge",
            );
          if (this.publicationSending(command.taskId))
            throw new DomainConflictError("Task is being published to GitHub");
          const cycle = this.one(
            "WITH RECURSIVE walk(id) AS (SELECT blockerTaskId FROM local_dependencies WHERE taskId = ? UNION SELECT d.blockerTaskId FROM local_dependencies d JOIN walk w ON d.taskId = w.id) SELECT id FROM walk WHERE id = ?",
            command.blockerTaskId,
            command.taskId,
          );
          if (cycle)
            throw new DomainPolicyError(
              "invalid-input",
              "Local dependency cycle",
            );
          this.db
            .prepare(
              "INSERT INTO local_dependencies (taskId, blockerTaskId, agentAdded) VALUES (?, ?, ?)",
            )
            .run(
              command.taskId,
              command.blockerTaskId,
              Number(command.agentTaskId !== undefined),
            );
          // Its agent resumes with the blockers' results once none blocks.
          this.db
            .prepare(
              "INSERT OR IGNORE INTO dependency_resumes (taskId) VALUES (?)",
            )
            .run(command.taskId);
        } else
          this.db
            .prepare(
              "DELETE FROM local_dependencies WHERE taskId = ? AND blockerTaskId = ?",
            )
            .run(command.taskId, command.blockerTaskId);
        syncDependencyRecords(
          this.db,
          command.taskId,
          command.type === "dependency.remove"
            ? command.blockerTaskId
            : undefined,
        );
        this.db
          .prepare("UPDATE domain_tasks SET version = version + 1 WHERE id = ?")
          .run(command.taskId);
        // A never-started first turn takes this version: only its blockers changed.
        this.db
          .prepare(
            "INSERT INTO dependency_edit_versions (taskId, version) SELECT id, version FROM domain_tasks WHERE id = ?",
          )
          .run(command.taskId);
        return this.task(command.taskId);
      }
      case "imported-blockers.set": {
        this.operator(command);
        const task = this.task(command.taskId);
        this.projectMatch(task, command.projectId);
        this.version(task, command.expectedVersion);
        if (this.importedTask(command.taskId))
          throw new DomainConflictError("Imported blockers are provider-owned");
        this.db
          .prepare(
            "UPDATE domain_tasks SET importedBlockers = ?, version = version + 1 WHERE id = ?",
          )
          .run(command.state, command.taskId);
        return this.task(command.taskId);
      }
      case "discovery.configure": {
        this.operator(command);
        this.db
          .prepare(
            "UPDATE installation_discovery SET credentialRef = ? WHERE singleton = 1",
          )
          .run(command.credentialRef);
        // The receipt never carries the reference name.
        return { configured: command.credentialRef !== null };
      }
      case "code-host-credential.configure": {
        this.operator(command);
        this.codeHostCredentialChanges++;
        if (command.credentialRef === null)
          this.db
            .prepare(
              "DELETE FROM installation_code_host_credentials WHERE codeHost = ? AND host = ?",
            )
            .run(command.codeHost, command.host);
        else
          this.db
            .prepare(
              "INSERT INTO installation_code_host_credentials (codeHost, host, credentialRef) VALUES (?, ?, ?) ON CONFLICT(codeHost, host) DO UPDATE SET credentialRef = excluded.credentialRef",
            )
            .run(command.codeHost, command.host, command.credentialRef);
        // The receipt never carries the reference name.
        return { configured: command.credentialRef !== null };
      }
      case "issue-tracker-credential.configure": {
        this.operator(command);
        if (command.credential === null)
          this.db
            .prepare(
              "DELETE FROM installation_issue_tracker_credentials WHERE issueTracker = ? AND instance = ?",
            )
            .run(command.issueTracker, command.instance);
        else
          this.db
            .prepare(
              "INSERT INTO installation_issue_tracker_credentials (issueTracker, instance, siteRef, emailRef, tokenRef) VALUES (?, ?, ?, ?, ?) ON CONFLICT(issueTracker, instance) DO UPDATE SET siteRef = excluded.siteRef, emailRef = excluded.emailRef, tokenRef = excluded.tokenRef",
            )
            .run(
              command.issueTracker,
              command.instance,
              command.credential.siteRef,
              command.credential.emailRef,
              command.credential.tokenRef,
            );
        // The receipt never carries a reference name.
        return { configured: command.credential !== null };
      }
      case "claude-token.configure": {
        this.operator(command);
        this.db
          .prepare(
            "UPDATE claude_runtime_credentials SET credentialRef = ? WHERE singleton = 1",
          )
          .run(command.credentialRef);
        // The receipt never carries the reference name.
        return { configured: command.credentialRef !== null };
      }
      case "getting-started.configure": {
        this.operator(command);
        this.db
          .prepare(
            "UPDATE installation_getting_started SET dismissed = ? WHERE singleton = 1",
          )
          .run(Number(command.dismissed));
        return { dismissed: command.dismissed };
      }
      case "runtime.configure": {
        this.operator(command);
        this.db
          .prepare(
            "INSERT INTO installation_runtimes (harness, enabled) VALUES (?, ?) ON CONFLICT(harness) DO UPDATE SET enabled = excluded.enabled",
          )
          .run(command.harness, Number(command.enabled));
        return { harness: command.harness, enabled: command.enabled };
      }
      case "capacity.configure": {
        this.operator(command);
        const current = this.capacityLimits();
        if (command.expectedCurrent) {
          const expected = command.expectedCurrent;
          const differs = (
            stored: Record<string, number>,
            wanted: Record<string, number | null>,
          ) =>
            Object.entries(wanted).some(
              ([key, limit]) => (stored[key] ?? null) !== limit,
            );
          if (
            current.globalLimit !== expected.globalLimit ||
            current.minimumLeadSlots !== expected.minimumLeadSlots ||
            differs(current.projectOverrides, expected.projectOverrides) ||
            differs(current.agentOverrides, expected.agentOverrides)
          )
            throw new DomainConflictError("Capacity limits changed");
        }
        this.db
          .prepare(
            "UPDATE scheduler_capacity_limits SET globalLimit = ?, minimumLeadSlots = ? WHERE singleton = 1",
          )
          .run(command.globalLimit, command.minimumLeadSlots);
        for (const [table, column, value, limits, check] of [
          [
            "scheduler_project_capacity_limits",
            "projectId",
            "projectLimit",
            command.projectOverrides,
            (key: string) => this.project(key),
          ],
          [
            "scheduler_agent_capacity_limits",
            "profileId",
            "agentLimit",
            command.agentOverrides,
            (key: string) => this.profile(key),
          ],
        ] as const)
          for (const [key, limit] of Object.entries(limits)) {
            check(key);
            if (limit === null)
              this.db
                .prepare(`DELETE FROM ${table} WHERE ${column} = ?`)
                .run(key);
            else
              this.db
                .prepare(`INSERT INTO ${table} (${column}, ${value}) VALUES (?, ?)
                  ON CONFLICT(${column}) DO UPDATE SET ${value} = excluded.${value}`)
                .run(key, limit);
          }
        return this.capacityLimits();
      }
    }
  }

  /** Must run inside the caller's transaction. */
  /**
   * Applies the current profile and instructions revisions to an assignment whose captured
   * ones are stale, as assignment.apply does. The service calls it only for an assignment
   * that has never started a turn; a revoked profile is left for its own wait.
   */
  applyCurrentRevisions(assignmentId: string): Row {
    const assignment = this.assignment(assignmentId);
    assertProjectWritable(this.db, String(assignment.projectId));
    const profile = this.profile(String(assignment.profileId));
    const project = this.project(String(assignment.projectId));
    if (
      !profile.revoked &&
      (Number(assignment.profileRevision) !== Number(profile.version) ||
        Number(assignment.instructionsRevision) !==
          Number(project.instructionsRevision))
    )
      this.db
        .prepare(
          "UPDATE domain_assignments SET version = version + 1, profileRevision = ?, instructionsRevision = ? WHERE id = ?",
        )
        .run(
          present(profile, "version"),
          present(project, "instructionsRevision"),
          assignmentId,
        );
    return this.assignment(assignmentId);
  }

  /** Must run inside the caller's transaction. Reopens a completed assignment at a new version. */
  reopenCompletedAssignment(assignmentId: string): void {
    assertProjectWritable(
      this.db,
      String(this.assignment(assignmentId).projectId),
    );
    this.db
      .prepare(
        "UPDATE domain_assignments SET version = version + 1, state = 'pending' WHERE id = ? AND state = 'completed'",
      )
      .run(id.parse(assignmentId));
  }

  ensureLeadAssignmentWithinTransaction(
    taskId: string,
    supplier = "service:project-lead",
  ): Row | undefined {
    assertTaskProjectWritable(this.db, taskId);
    const assignmentId = this.ensureLeadBindingWithinTransaction(taskId);
    if (!assignmentId) return undefined;
    const existing = this.one(
      "SELECT * FROM domain_assignments WHERE id = ?",
      assignmentId,
    );
    if (existing) return existing;
    const binding = this.required(
      "SELECT taskId, projectId, profileId, profileRevision, instructionsRevision, assignmentId FROM task_lead_bindings WHERE taskId = ?",
      taskId,
    );
    const task = this.task(taskId);
    this.db
      .prepare(`INSERT OR IGNORE INTO domain_assignments
        (id, taskId, projectId, version, profileId, profileRevision,
          instructionsRevision, brief, resultDestination, requesterAssignmentId,
          resultRecipientAssignmentId, resultRecipientDisposition, state)
        VALUES (?, ?, ?, 1, ?, ?, ?, ?, 'lead', NULL, ?, 'resolved', 'pending')`)
      .run(
        assignmentId,
        taskId,
        String(binding.projectId),
        String(binding.profileId),
        Number(binding.profileRevision),
        Number(binding.instructionsRevision),
        `Task: ${task.title}\nOutcome: ${task.outcome}`,
        assignmentId,
      );
    new TaskReviewStore(this.db).captureAssignment(assignmentId, supplier);
    return this.assignment(assignmentId);
  }

  private ensureLeadBindingWithinTransaction(taskId: string): string | null {
    const existing = this.one(
      "SELECT assignmentId FROM task_lead_bindings WHERE taskId = ?",
      taskId,
    );
    if (existing) return String(existing.assignmentId);
    const task = this.task(taskId);
    const project = this.project(String(task.projectId));
    if (typeof project.leadProfileId !== "string") return null;
    const profile = this.activeProfile(project.leadProfileId);
    const assignmentId = randomUUID();
    this.db
      .prepare(
        "INSERT INTO task_lead_bindings " +
          "(taskId, projectId, profileId, profileRevision, instructionsRevision, assignmentId) " +
          "VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        taskId,
        String(task.projectId),
        project.leadProfileId,
        present(profile, "version"),
        present(project, "instructionsRevision"),
        assignmentId,
      );
    return assignmentId;
  }

  private snapshotProfile(profileId: string): void {
    const p = this.profile(profileId);
    this.db
      .prepare(
        "INSERT INTO profile_revisions (profileId, revision, name, instructions, capabilities, revoked, runtime, skills) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        profileId,
        present(p, "version"),
        present(p, "name"),
        present(p, "instructions"),
        present(p, "capabilities"),
        present(p, "revoked"),
        canonical(this.profileRuntime(profileId)),
        canonical(this.profileSkills(profileId)),
      );
  }

  private activeProfile(profileId: string): Row {
    const profile = this.profile(profileId);
    if (profile.revoked)
      throw new DomainPolicyError("forbidden", "Profile revoked");
    return profile;
  }

  private operator(command: { actor: "operator" | "agent" }): void {
    if (command.actor !== "operator")
      throw new DomainPolicyError("forbidden", "Operator authority required");
  }

  /** A schedule's agent must be an active default or permitted agent of its project. */
  private assertScheduleAgent(projectId: string, profileId: string): void {
    this.activeProfile(profileId);
    if (
      this.project(projectId).leadProfileId !== profileId &&
      !this.permittedAgents(projectId).candidateProfileIds.includes(profileId)
    )
      throw new DomainPolicyError(
        "forbidden",
        "Agent is not permitted for this project. Add it in Permitted agents in project Settings.",
      );
  }

  private scheduleResult(scheduleId: string, deleted: boolean) {
    const row = this.required(
      "SELECT id, projectId, version, paused FROM schedules WHERE id = ?",
      scheduleId,
    );
    return { ...row, deleted: Number(deleted) };
  }

  /** The operator, or an agent acting for a task in the command's project. */
  private operatorOrAgent(command: {
    actor: "operator" | "agent";
    projectId: string;
    agentTaskId?: string | undefined;
  }): void {
    if (command.actor === "operator" && command.agentTaskId === undefined)
      return;
    if (command.actor !== "agent" || command.agentTaskId === undefined)
      throw new DomainPolicyError("forbidden", "Operator authority required");
    this.projectMatch(this.task(command.agentTaskId), command.projectId);
  }

  /** The root a task's creation counts toward: itself unless an agent created it. */
  rootTaskOf(taskId: string): string {
    const row = this.one(
      "SELECT rootTaskId FROM agent_created_tasks WHERE taskId = ?",
      id.parse(taskId),
    );
    return row ? String(row.rootTaskId) : taskId;
  }

  /** Whether every revision of a task after `version` came from a dependency edit. */
  onlyDependencyEditsSince(taskId: string, version: number): boolean {
    const current = Number(this.task(taskId).version);
    return (
      Number(
        this.required(
          "SELECT count(*) AS n FROM dependency_edit_versions WHERE taskId = ? AND version > ?",
          id.parse(taskId),
          version,
        ).n,
      ) ===
      current - version
    );
  }

  /** How many tasks agents created beneath a root task, directly or through tasks they created. */
  createdBeneath(rootTaskId: string): number {
    return Number(
      this.required(
        "SELECT count(*) AS n FROM agent_created_tasks WHERE rootTaskId = ?",
        id.parse(rootTaskId),
      ).n,
    );
  }

  private version(row: Row, expected: number): void {
    if (row.version !== expected)
      throw new DomainConflictError("Version conflict");
  }

  private projectMatch(row: Row, projectId: string): void {
    if (row.projectId !== projectId)
      throw new DomainPolicyError(
        "forbidden",
        "Task belongs to another project",
      );
  }

  private one(
    sql: string,
    ...parameters: (string | number | null)[]
  ): Row | undefined {
    const row = this.db.prepare(sql).get(...parameters) as Row | undefined;
    return row ? { ...row } : undefined;
  }

  private required(
    sql: string,
    ...parameters: (string | number | null)[]
  ): Row {
    const row = this.one(sql, ...parameters);
    if (!row) throw new DomainNotFoundError();
    return row;
  }
}

/** Shares an in-flight command promise; durable receipts handle later retries. */
export class DomainCommands {
  private readonly inFlight = new Map<
    string,
    {
      hash: string;
      promise: Promise<DomainCommandOutcome>;
      resultPromise: Promise<DomainCommandResultMap[DomainCommand["type"]]>;
    }
  >();

  constructor(private readonly store: DomainStore) {}

  execute<C extends DomainCommand>(
    input: C,
  ): Promise<DomainCommandResultMap[C["type"]]>;
  execute(
    input: DomainCommand,
  ): Promise<DomainCommandResultMap[DomainCommand["type"]]> {
    const command = parseCommand(input);
    if (command.type === "task.configure" || command.actor === "operator") {
      try {
        this.store.preflightOperatorProjectCommand(command);
      } catch (error) {
        return Promise.reject(error);
      }
    }
    const scope = scopeOf(command);
    const key = `${scope}:${command.key}`;
    const hash = legacyDomainPayloadHash(command);
    const existing = this.inFlight.get(key);
    if (existing) {
      if (existing.hash !== hash)
        return Promise.reject(
          new DomainConflictError(
            "Command key already used with different payload",
          ),
        );
      return existing.resultPromise;
    }
    const promise = Promise.resolve().then(async () => {
      const result =
        command.type === "repositories.configure"
          ? await this.store.configureRepositories(command)
          : command.type === "project.create" &&
              (command.repositories?.length ?? 0) > 0
            ? await this.store.createProject(command)
            : this.store.execute(command);
      return parseDomainCommandOutcome(command.type, result);
    });
    const resultPromise = promise.then((outcome) => outcome.result);
    this.inFlight.set(key, { hash, promise, resultPromise });
    void promise.finally(() => this.inFlight.delete(key)).catch(() => {});
    return resultPromise;
  }
}
