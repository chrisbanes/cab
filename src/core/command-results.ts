import { z } from "zod";
import {
  canonicalMaterial,
  recordedGrantSchema,
  recordedPolicySchema,
  retiredIssueStatusGrantSchema,
} from "./delivery.js";
import type { DomainCommand } from "./domain.js";
import { executionHarnessSchema } from "./execution-runtime.js";
import { linkedRepositorySchema } from "./github-source.js";
import {
  githubConfigurationSchema,
  jiraConfigurationSchema,
} from "./github-source-contracts.js";
import { repositoriesConfigurationCommandResultSchema } from "./repository-links.js";
import { statusMappingSchema } from "./status-mapping-contracts.js";

const id = z.string().uuid();
const positiveInteger = z.number().int().positive();
const nonnegativeInteger = z.number().int().nonnegative();
const sqliteFlag = z.union([z.literal(0), z.literal(1)]);

export const projectDeletionCommandResultSchema = z
  .object({
    kind: z.literal("project-deleted"),
    projectId: id,
    deletedAt: z.string().datetime(),
  })
  .strict();

export const projectCommandResultSchema = z
  .object({
    id,
    name: z.string(),
    version: positiveInteger,
    paused: sqliteFlag,
    archived: sqliteFlag,
    leadProfileId: id.nullable(),
    instructionsRevision: positiveInteger,
    instructions: z.string(),
  })
  .strict();

// Existing keyed receipts keep their exact historical shape.
const legacyProjectCommandResultSchema = projectCommandResultSchema
  .extend({ archived: sqliteFlag.optional() })
  .strict();

export const taskCommandResultSchema = z
  .object({
    id,
    projectId: id,
    version: positiveInteger,
    outcome: z.string(),
    ready: sqliteFlag,
    state: z.enum(["open", "done", "cancelled"]),
    importedBlockers: z.enum(["clear", "blocked", "unknown"]),
    title: z.string(),
  })
  .strict();

export const profileCommandResultSchema = z
  .object({
    id,
    version: positiveInteger,
    name: z.string(),
    summary: z.string(),
    instructions: z.string(),
    capabilities: z.string(),
    revoked: sqliteFlag,
    // Avatar JSON; absent from receipts recorded before avatars.
    avatar: z.string().nullable().optional(),
    // An avatar-only change, which saves no revision.
    avatarOnly: z.literal(1).optional(),
    // A change to only the avatar or connector tool list, which saves no revision.
    unrevised: z.literal(1).optional(),
  })
  .strict();

export const assignmentCommandResultSchema = z
  .object({
    id,
    taskId: id,
    projectId: id,
    version: positiveInteger,
    profileId: id,
    profileRevision: positiveInteger,
    instructionsRevision: positiveInteger,
    brief: z.string(),
    resultDestination: z.string(),
    requesterAssignmentId: id.nullable(),
    resultRecipientAssignmentId: id.nullable(),
    resultRecipientDisposition: z.enum(["resolved", "unresolved"]),
    state: z.enum(["pending", "running", "completed", "held", "withdrawn"]),
  })
  .strict();

const legacyProfileCommandResultSchema = profileCommandResultSchema
  .extend({ summary: z.string().optional() })
  .strict();
const legacyAssignmentCommandResultSchema = assignmentCommandResultSchema
  .extend({
    resultRecipientAssignmentId: id.nullable().optional(),
    resultRecipientDisposition: z.enum(["resolved", "unresolved"]).optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      Object.hasOwn(value, "resultRecipientAssignmentId") !==
      Object.hasOwn(value, "resultRecipientDisposition")
    )
      context.addIssue({
        code: "custom",
        message: "Assignment recipient fields must be present together",
      });
  });

export const permittedAgentsCommandResultSchema = z
  .object({
    projectId: id,
    version: positiveInteger,
    candidateProfileIds: z.array(id),
  })
  .strict();

export const scheduleCommandResultSchema = z
  .object({
    id,
    projectId: id,
    version: positiveInteger,
    paused: z.union([z.literal(0), z.literal(1)]),
    deleted: z.union([z.literal(0), z.literal(1)]),
  })
  .strict();

/** A `delivery.configure` result, as recorded now or by an earlier build (with a mode, checks and agents' grants). */
export const deliveryCommandResultSchema = recordedPolicySchema
  .omit({ credentialRef: true })
  .extend({
    grants: z
      .array(z.union([recordedGrantSchema, retiredIssueStatusGrantSchema]))
      .max(256),
    /** The digest of the operator request a per-repository save recorded; never part of a receipt. */
    requestDigest: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    version: positiveInteger,
    credentialConfigured: z.boolean(),
  })
  .strict();

export const statusMappingCommandResultSchema = z
  .object({
    version: positiveInteger,
    mapping: statusMappingSchema.nullable(),
  })
  .strict();

export const githubConfigurationCommandResultSchema = githubConfigurationSchema
  .extend({ version: positiveInteger })
  .strict();
// Receipts recorded before the closed-issue mode omit it, and those recorded before
// repository links moved to the project carry the links.
const legacyGithubConfigurationCommandResultSchema =
  githubConfigurationCommandResultSchema
    .extend({
      closedIssues:
        githubConfigurationCommandResultSchema.shape.closedIssues.optional(),
      repositories: z
        .array(linkedRepositorySchema)
        .max(20)
        .refine(
          (values) =>
            new Set(values.map((value) => value.repositoryId)).size ===
            values.length,
          "Repository IDs must be unique",
        )
        .optional(),
    })
    .strict();

export const jiraConfigurationCommandResultSchema = jiraConfigurationSchema
  .extend({ version: positiveInteger })
  .strict();

const legacyJiraConfigurationCommandResultSchema =
  jiraConfigurationCommandResultSchema
    .extend({
      closedIssues: jiraConfigurationSchema.shape.closedIssues.optional(),
    })
    .strict();

export const githubActivationCommandResultSchema = z
  .object({
    projectId: id,
    selectionId: z.string().trim().min(1).max(512),
    configVersion: positiveInteger,
    active: z.literal(true),
    alreadyActive: z.boolean(),
  })
  .strict();
// Receipts recorded before the prior state was reported omit it.
const legacyGithubActivationCommandResultSchema =
  githubActivationCommandResultSchema
    .extend({ alreadyActive: z.boolean().optional() })
    .strict();

const numericRecord = z.record(id, positiveInteger);
const usageRecord = z.record(id, nonnegativeInteger);
export const capacityCommandResultSchema = z
  .object({
    globalLimit: positiveInteger,
    minimumLeadSlots: nonnegativeInteger,
    projectOverrides: numericRecord,
    agentOverrides: numericRecord,
    currentUsage: z
      .object({
        global: nonnegativeInteger,
        lead: nonnegativeInteger,
        projects: usageRecord,
        agents: usageRecord,
      })
      .strict(),
  })
  .strict();
// Receipts recorded before lead slots and agent caps, when projects defaulted to 2.
const legacyCapacityCommandResultSchema = z.union([
  capacityCommandResultSchema,
  z
    .object({
      globalLimit: positiveInteger,
      defaultProjectLimit: z.literal(2),
      projectOverrides: numericRecord,
      currentUsage: z
        .object({ global: nonnegativeInteger, projects: usageRecord })
        .strict(),
      effectiveProjectLimits: numericRecord,
    })
    .strict(),
]);

export const credentialStatusCommandResultSchema = z
  .object({ configured: z.boolean() })
  .strict();

export const gettingStartedCommandResultSchema = z
  .object({ dismissed: z.boolean() })
  .strict();

export const runtimeEnablementCommandResultSchema = z
  .object({ harness: executionHarnessSchema, enabled: z.boolean() })
  .strict();

export interface DomainCommandResultMap {
  "delivery.configure": z.output<typeof deliveryCommandResultSchema>;
  "status-mapping.configure": z.output<typeof statusMappingCommandResultSchema>;
  "project.create": z.output<typeof legacyProjectCommandResultSchema>;
  "project.configure": z.output<typeof legacyProjectCommandResultSchema>;
  "project.reasoning.delete": z.output<typeof projectCommandResultSchema>;
  "project.archive": z.output<typeof projectCommandResultSchema>;
  "project.restore": z.output<typeof projectCommandResultSchema>;
  "project.delete": z.output<typeof projectDeletionCommandResultSchema>;
  "task.create": z.output<typeof taskCommandResultSchema>;
  "task.configure": z.output<typeof taskCommandResultSchema>;
  "task.snooze": z.output<typeof taskCommandResultSchema>;
  "task.priority.set": z.output<typeof taskCommandResultSchema>;
  "profile.create": z.output<typeof legacyProfileCommandResultSchema>;
  "profile.configure": z.output<typeof legacyProfileCommandResultSchema>;
  "permitted-agents.configure": z.output<
    typeof permittedAgentsCommandResultSchema
  >;
  "schedule.create": z.output<typeof scheduleCommandResultSchema>;
  "schedule.configure": z.output<typeof scheduleCommandResultSchema>;
  "schedule.delete": z.output<typeof scheduleCommandResultSchema>;
  "repositories.configure": z.output<
    typeof repositoriesConfigurationCommandResultSchema
  >;
  "github.configure": z.output<
    typeof legacyGithubConfigurationCommandResultSchema
  >;
  "jira.configure": z.output<typeof legacyJiraConfigurationCommandResultSchema>;
  "github.activate": z.output<typeof legacyGithubActivationCommandResultSchema>;
  "github.place": z.output<typeof taskCommandResultSchema>;
  "source.review": z.output<typeof taskCommandResultSchema>;
  "assignment.create": z.output<typeof legacyAssignmentCommandResultSchema>;
  "assignment.apply": z.output<typeof legacyAssignmentCommandResultSchema>;
  "dependency.add": z.output<typeof taskCommandResultSchema>;
  "dependency.remove": z.output<typeof taskCommandResultSchema>;
  "imported-blockers.set": z.output<typeof taskCommandResultSchema>;
  "capacity.configure": z.output<typeof legacyCapacityCommandResultSchema>;
  "discovery.configure": z.output<typeof credentialStatusCommandResultSchema>;
  "code-host-credential.configure": z.output<
    typeof credentialStatusCommandResultSchema
  >;
  "issue-tracker-credential.configure": z.output<
    typeof credentialStatusCommandResultSchema
  >;
  "claude-token.configure": z.output<
    typeof credentialStatusCommandResultSchema
  >;
  "getting-started.configure": z.output<
    typeof gettingStartedCommandResultSchema
  >;
  "runtime.configure": z.output<typeof runtimeEnablementCommandResultSchema>;
}

type DomainCommandType = DomainCommand["type"];

export type DomainCommandOutcome = {
  [K in DomainCommandType]: { type: K; result: DomainCommandResultMap[K] };
}[DomainCommandType];

export class CommandResultValidationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "CommandResultValidationError";
  }
}

function parseUnchanged<T>(schema: z.ZodType<T>, value: unknown): T {
  try {
    const parsed = schema.parse(value);
    if (canonicalMaterial(parsed) !== canonicalMaterial(value))
      throw new CommandResultValidationError(
        "Command result schema changed validated material",
      );
    return parsed;
  } catch (error) {
    if (error instanceof CommandResultValidationError) throw error;
    throw new CommandResultValidationError(
      "Command result failed runtime validation",
      { cause: error },
    );
  }
}

/** Repository verification output, checked before its command commits anything. */
export class LinkedRepositoryValidationError extends CommandResultValidationError {}

export function parseLinkedRepositoryResult(value: unknown) {
  try {
    return parseUnchanged(linkedRepositorySchema, value);
  } catch (error) {
    throw new LinkedRepositoryValidationError(
      "Repository verification failed runtime validation",
      { cause: error },
    );
  }
}

/** Validate an untrusted apply, receipt, or provider result without changing its shape. */
export function parseDomainCommandOutcome<K extends DomainCommandType>(
  type: K,
  value: unknown,
): Extract<DomainCommandOutcome, { type: K }>;
export function parseDomainCommandOutcome(
  type: DomainCommandType,
  value: unknown,
): DomainCommandOutcome {
  return parseCommandOutcome(type, value, false);
}

/** Validate a newly applied result with the current required result shape. */
export function parseFreshDomainCommandOutcome<K extends DomainCommandType>(
  type: K,
  value: unknown,
): Extract<DomainCommandOutcome, { type: K }>;
export function parseFreshDomainCommandOutcome(
  type: DomainCommandType,
  value: unknown,
): DomainCommandOutcome {
  return parseCommandOutcome(type, value, true);
}

function parseCommandOutcome(
  type: DomainCommandType,
  value: unknown,
  fresh: boolean,
): DomainCommandOutcome {
  switch (type) {
    case "delivery.configure":
      return {
        type,
        result: parseUnchanged(deliveryCommandResultSchema, value),
      };
    case "status-mapping.configure":
      return {
        type,
        result: parseUnchanged(statusMappingCommandResultSchema, value),
      };
    case "project.create":
    case "project.configure":
      return {
        type,
        result: parseUnchanged(
          fresh ? projectCommandResultSchema : legacyProjectCommandResultSchema,
          value,
        ),
      };
    case "project.delete":
      return {
        type,
        result: parseUnchanged(projectDeletionCommandResultSchema, value),
      };
    case "project.archive":
    case "project.reasoning.delete":
    case "project.restore":
      return {
        type,
        result: parseUnchanged(projectCommandResultSchema, value),
      };
    case "task.create":
    case "task.configure":
    case "task.snooze":
    case "task.priority.set":
    case "github.place":
    case "source.review":
    case "dependency.add":
    case "dependency.remove":
    case "imported-blockers.set":
      return { type, result: parseUnchanged(taskCommandResultSchema, value) };
    case "profile.create":
    case "profile.configure":
      return {
        type,
        result: parseUnchanged(
          fresh ? profileCommandResultSchema : legacyProfileCommandResultSchema,
          value,
        ),
      };
    case "permitted-agents.configure":
      return {
        type,
        result: parseUnchanged(permittedAgentsCommandResultSchema, value),
      };
    case "schedule.create":
    case "schedule.configure":
    case "schedule.delete":
      return {
        type,
        result: parseUnchanged(scheduleCommandResultSchema, value),
      };
    case "repositories.configure":
      return {
        type,
        result: parseUnchanged(
          repositoriesConfigurationCommandResultSchema,
          value,
        ),
      };
    case "github.configure":
      return {
        type,
        result: parseUnchanged<DomainCommandResultMap["github.configure"]>(
          fresh
            ? githubConfigurationCommandResultSchema
            : legacyGithubConfigurationCommandResultSchema,
          value,
        ),
      };
    case "jira.configure":
      return {
        type,
        result: parseUnchanged<DomainCommandResultMap["jira.configure"]>(
          fresh
            ? jiraConfigurationCommandResultSchema
            : legacyJiraConfigurationCommandResultSchema,
          value,
        ),
      };
    case "github.activate":
      return {
        type,
        result: parseUnchanged(
          fresh
            ? githubActivationCommandResultSchema
            : legacyGithubActivationCommandResultSchema,
          value,
        ),
      };
    case "assignment.create":
    case "assignment.apply":
      return {
        type,
        result: parseUnchanged(
          fresh
            ? assignmentCommandResultSchema
            : legacyAssignmentCommandResultSchema,
          value,
        ),
      };
    case "capacity.configure":
      return {
        type,
        result: parseUnchanged(
          fresh
            ? capacityCommandResultSchema
            : legacyCapacityCommandResultSchema,
          value,
        ),
      };
    case "discovery.configure":
    case "code-host-credential.configure":
    case "issue-tracker-credential.configure":
    case "claude-token.configure":
      return {
        type,
        result: parseUnchanged(credentialStatusCommandResultSchema, value),
      };
    case "getting-started.configure":
      return {
        type,
        result: parseUnchanged(gettingStartedCommandResultSchema, value),
      };
    case "runtime.configure":
      return {
        type,
        result: parseUnchanged(runtimeEnablementCommandResultSchema, value),
      };
    default: {
      const exhaustive: never = type;
      return exhaustive;
    }
  }
}
