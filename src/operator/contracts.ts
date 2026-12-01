import {
  inboxLifecycleSchema,
  workspaceMaintenanceBlockerLimit,
  workspaceMaintenanceInboxId,
  workspaceMaintenanceReasons,
} from "../core/inbox-lifecycle.js";
import {
  sandboxLevelSchema,
  sandboxReviewRiskSchema,
} from "../core/sandbox-level.js";
import {
  sandboxEscalationOutcomes,
  sandboxOverruleOutcomes,
  sandboxReviewOutcomes,
} from "./sandbox-escalation-copy.js";
import {
  maxToolPathChars,
  maxToolPaths,
  maxToolTargetChars,
} from "./tool-limits.js";
import {
  projectLifecycleReadSchema,
  projectTombstoneSchema,
} from "./project-lifecycle-contracts.js";
import { z } from "zod";
import { agentAvatarSchema } from "../core/agent-avatar.js";
import { taskPrioritySchema } from "../core/task-priority.js";
import { scheduleTimingSchema } from "../core/schedules.js";
import {
  issueBodyLimit,
  issueCurrentBodyLimit,
  issueTitleLimit,
} from "../core/issue-text-limits.js";
import {
  commentReasonCodes,
  issueEditReasonCodes,
  publicationReasonCodes,
  publicationTargetReasonCodes,
} from "./github-reasons.js";
import { publicationStates } from "../core/task-publication-contracts.js";
import {
  taskCommentReceiptSchema,
  taskCommentUnavailableReasons,
} from "../core/task-comments.js";
import { waitCodes, waitSchema } from "./wait-reasons.js";
import { attentionCodes, attentionCodeSchema, inboxTabs } from "./attention.js";
import {
  discoveryCredentialReference,
  envCredentialReference,
  gitLabCredentialReference,
  glabReferenceMatchesHost,
  sourceCredentialReference,
} from "../core/credential-reference.js";
import {
  githubStatusMappingSchema,
  jiraStatusMappingSchema,
  statusMappingEvents,
  statusMappingSchema,
} from "../core/status-mapping-contracts.js";
import {
  gitLabHostSchema,
  gitLabProjectPathSchema,
  gitLabRepositoryId,
  repositoriesConfigurationCommandSchema,
  setupRepositoriesSchema,
} from "../core/repository-links.js";
import {
  closedIssuesSchema,
  githubConfigurationSchema,
  githubConfigurationCommandSchema,
  jiraConfigurationSchema,
  jiraInstanceSchema,
  readinessConditionSchema,
  readinessSchema,
  repositoryBaseModeSchema,
  setupRepositorySchema,
} from "../core/github-source-contracts.js";
import {
  reviewAnchorRecordBaseSchema,
  reviewAnchorSelectionSchema,
} from "../core/review-anchor-contracts.js";
import {
  workspaceComparisonAnchorBase,
  workspaceComparisonContentBase,
  workspaceComparisonEntryBase,
  workspaceComparisonHunkBase,
  workspaceComparisonSnapshotBase,
  workspaceTurnCaptureReasonSchema,
  workspaceTurnComparisonBase,
  workspaceTurnIdentityBase,
} from "../core/workspace-comparison-contracts.js";
import {
  questionAnswersSchema,
  questionFormSchema,
  questionPayloadLimit,
} from "../core/question-forms.js";
import {
  feedbackReferenceSchema,
  taskReviewReadSchema,
} from "../core/task-review-contracts.js";
import {
  boundTurnRecoveryBlockers,
  recoveryPaths,
  releaseBlockers,
  releaseBodySchema,
} from "../core/recovery-contracts.js";
import {
  executionHarnessSchema,
  executionIntentStateSchema,
  installedPluginRefSchema,
  profileRuntimeSchema,
  profileSkillsSchema,
  skillNameSchema,
  supportedRuntimeSettingsSchema,
} from "../core/execution-runtime.js";
export {
  executionHarnessLabels,
  type ExecutionHarness,
  type ProfileRuntime,
  type ProfileSkills,
  runtimeSummary,
  type SupportedRuntimeSettings,
  unsupportedRuntimeField,
} from "../core/execution-runtime.js";
export const uuid = z.string().uuid();
const revision = z.number().int().positive().safe();

/** Why a draft turn cannot start now; pause, Stop and capacity queue it instead. */
export const draftTurnReasonSchema = z.enum([
  "task-not-open",
  "task-ready",
  "lead-unconfigured",
  "lead-revoked",
  "lead-unavailable",
  "draft-turn-active",
]);
export type DraftTurnReason = z.infer<typeof draftTurnReasonSchema>;

/** Why Start again is not offered for a task; each names the recovery that applies instead. */
export const startAgainReasonSchema = z.enum([
  "nothing-refused",
  "task-not-open",
  "source-held",
  "assignment-held",
  "submission-interrupted",
  "execution-unresolved",
]);
export type StartAgainReason = z.infer<typeof startAgainReasonSchema>;

/** Why Reset task is not offered for a task. */
export const resetReasonSchema = z.enum([
  "task-not-open",
  "task-not-ready",
  "lead-unconfigured",
  "nothing-to-reset",
  "execution-unresolved",
  "task-held",
]);
export type ResetReason = z.infer<typeof resetReasonSchema>;
const time = z.number().int().nonnegative().safe();
const count = z.number().int().nonnegative().safe();
/** The most Unicode characters (code points, as zod counts them) any operator text field takes. */
export const textMaxLength = 16000;
const text = z.string().max(textMaxLength);
/** Whether `value` fits a text field, by the same check the service applies. */
export const fitsTextField = (value: string) => text.safeParse(value).success;
const safeText = text.nullable();
const reasoningSummarySchema = z
  .object({
    text: z
      .string()
      .min(1)
      .max(32_000)
      .refine(
        (text) =>
          Array.from(text).length <= 16_000 &&
          new TextEncoder().encode(text).length <= 64 * 1024,
      ),
    truncated: z.boolean(),
  })
  .strict();
const draftingStateSchema = z.enum([
  "queued",
  "running",
  "stopping",
  "proposed",
  "interrupted",
  "failed",
  "accepted",
  "discarded",
  "expired",
]);
const attentionCodesSchema = z
  .array(attentionCodeSchema)
  .max(attentionCodes.length);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };
const scalar = z.union([z.null(), z.boolean(), z.number().finite(), text]);
let boundedJson: z.ZodType<JsonValue> = scalar;
for (let depth = 0; depth < 12; depth++) {
  const child = boundedJson;
  boundedJson = z.union([
    scalar,
    z.array(child).max(256),
    z
      .record(z.string().max(512), child)
      .refine((value) => Object.keys(value).length <= 256),
  ]);
}
export const materialSchema = boundedJson.refine(
  (value) => new TextEncoder().encode(JSON.stringify(value)).length <= 8192,
);
export const sessionSchema = z
  .object({
    authenticated: z.boolean(),
    csrfToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  })
  .strict();
export const projectSummarySchema = z
  .object({
    id: uuid,
    name: safeText,
    version: revision,
    paused: z.boolean(),
    archived: z.boolean(),
    leadProfileId: uuid.nullable(),
    /** The built-in project: work created without a project belongs to it. */
    builtIn: z.boolean(),
  })
  .strict();
export const profileSummarySchema = z
  .object({
    id: uuid,
    name: safeText,
    summary: safeText,
    version: revision,
    revoked: z.boolean(),
    avatar: agentAvatarSchema.nullable(),
  })
  .strict();
/** The agent a task holds: its name and avatar. */
export const taskAgentSchema = z
  .object({
    profileId: uuid,
    name: safeText,
    avatar: agentAvatarSchema.nullable(),
  })
  .strict();
const envelope = <T extends z.ZodType>(schema: T) =>
  z.object({ data: schema, observedAt: time }).strict();
/** Every schedule, for `GET /api/operator/schedules`. */
export const schedulesReadSchema = envelope(
  z
    .object({
      schedules: z
        .array(
          z
            .object({
              id: uuid,
              projectId: uuid,
              version: revision,
              name: safeText,
              instructions: safeText,
              /** The agent each run is given; null runs with the project's default agent. */
              agent: taskAgentSchema.nullable(),
              timing: scheduleTimingSchema,
              paused: z.boolean(),
              /** The next due time; null while paused. */
              nextDueAt: time.nullable(),
              lastRun: z
                .object({ taskId: uuid, dueAt: time, late: z.boolean() })
                .strict()
                .nullable(),
            })
            .strict(),
        )
        .max(1000),
    })
    .strict(),
);
/** The schedule run that created a task: its due time and whether it started late. */
export const scheduledRunSchema = z
  .object({ scheduleId: uuid, dueAt: time, late: z.boolean() })
  .strict();
/** What a harness enforces and its disclosed limits; null until disclosable. */
export const policyDisclosureSchema = z
  .object({
    lines: z.array(z.string().max(300)).max(20),
    limits: z.array(z.string().max(300)).max(21),
  })
  .strict();
const harnessStatusBase = {
  harness: executionHarnessSchema,
  policy: policyDisclosureSchema.nullable(),
  /** Null until the runtime has read them; then the server validates against them. */
  settings: supportedRuntimeSettingsSchema.nullable(),
};
/** A closed set chosen by the service; runtime error text is never carried (it can hold secrets). */
export const runtimeRestartFailureSchema = z.enum([
  "exited",
  "start-failed",
  "start-timed-out",
  "spawn-failed",
]);
export type RuntimeRestartFailure = z.infer<typeof runtimeRestartFailureSchema>;
export const runtimeRestartAttemptSchema = z
  .object({
    attempt: z.number().int().min(1).max(3),
    at: time,
    outcome: z.enum(["started", "failed"]),
    failure: runtimeRestartFailureSchema.nullable(),
  })
  .strict();
export type RuntimeRestartAttempt = z.infer<typeof runtimeRestartAttemptSchema>;
/** In memory only. `attempt` of a pending retry is the next attempt number. */
export const runtimeRestartSchema = z.discriminatedUnion("state", [
  z
    .object({
      state: z.literal("pending"),
      attempt: z.number().int().min(1).max(3),
      nextAt: time,
      lastFailure: runtimeRestartFailureSchema,
      attempts: z.array(runtimeRestartAttemptSchema).max(3),
    })
    .strict(),
  z
    .object({
      state: z.literal("exhausted"),
      since: time,
      lastFailure: runtimeRestartFailureSchema,
      attempts: z.array(runtimeRestartAttemptSchema).max(3),
    })
    .strict(),
]);
export type RuntimeRestart = z.infer<typeof runtimeRestartSchema>;
/**
 * One per harness; `enabled` is the operator's persisted setting. `not-configured` (shown as
 * "Not enabled") is a disabled runtime, or an enabled one whose executable is not on the service
 * `PATH`; `unavailable` is an enabled runtime that failed to start or failed later.
 */
export const harnessStatusSchema = z.discriminatedUnion("state", [
  z
    .object({
      ...harnessStatusBase,
      enabled: z.boolean(),
      state: z.literal("available"),
    })
    .strict(),
  z
    .object({
      ...harnessStatusBase,
      enabled: z.boolean(),
      state: z.literal("not-configured"),
      reason: z.enum(["disabled", "executable-missing"]),
    })
    .strict(),
  z
    .object({
      ...harnessStatusBase,
      enabled: z.boolean(),
      state: z.literal("unavailable"),
      since: time,
      /** Absent while an attempt runs, or when nothing is scheduled. */
      restart: runtimeRestartSchema.optional(),
    })
    .strict(),
]);
export type HarnessStatus = z.infer<typeof harnessStatusSchema>;
/** Workspace profile rows also carry the current revision's execution runtime. */
const workspaceProfileSchema = profileSummarySchema
  .extend({ runtime: profileRuntimeSchema })
  .strict();
export const workspaceSchema = envelope(
  z
    .object({
      projects: z.array(projectSummarySchema),
      profiles: z.array(workspaceProfileSchema),
      runtime: z.discriminatedUnion("state", [
        z.object({ state: z.literal("available") }).strict(),
        z.object({ state: z.literal("unavailable"), since: time }).strict(),
      ]),
      harnesses: z.array(harnessStatusSchema),
      /** Installation facts for the getting-started checklist. */
      gettingStarted: z
        .object({ turnStarted: z.boolean(), dismissed: z.boolean() })
        .strict(),
    })
    .strict(),
);
const workspaceInspectionScopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("workspace") }).strict(),
  z
    .object({
      kind: z.literal("repository"),
      repositoryId: z.string().min(1).max(512),
    })
    .strict(),
]);
const workspaceInspectionPathSchema = z
  .array(
    z
      .string()
      .min(1)
      .max(255)
      .refine(
        (part) =>
          !/\p{Cc}/u.test(part) && !part.includes("/") && !part.includes("\\"),
      ),
  )
  .max(32)
  .refine((parts) => new TextEncoder().encode(parts.join("/")).length <= 2048);
const workspaceInspectionStateSchema = z.enum([
  "ready",
  "missing",
  "provisioning",
  "held",
  "archiving",
  "archived",
  "excluded",
  "ignored",
  "conflict",
  "unavailable",
]);
const workspaceInspectionEntrySchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("repository"),
      repositoryId: z.string().min(1).max(128),
      size: z.null(),
      modifiedAt: z.null(),
      ignored: z.literal(false),
    })
    .strict(),
  z
    .object({
      kind: z.enum(["file", "directory", "symlink", "other"]),
      name: z.string().min(1).max(255),
      size: z.number().int().nonnegative().safe().nullable(),
      modifiedAt: z.number().finite().nullable(),
      ignored: z.boolean().nullable(),
    })
    .strict(),
]);
export const workspaceDirectoryReadSchema = envelope(
  z
    .object({
      taskId: uuid,
      workspaceId: uuid.nullable(),
      scope: workspaceInspectionScopeSchema,
      path: workspaceInspectionPathSchema,
      state: workspaceInspectionStateSchema,
      entries: z.array(workspaceInspectionEntrySchema).max(256),
      truncated: z.boolean(),
      ignoreStatus: z.enum(["known", "not-applicable", "incomplete"]),
    })
    .strict(),
);
const workspacePreviewMetadataSchema = z
  .object({
    kind: z.enum(["file", "directory", "symlink", "other"]),
    size: z.number().int().nonnegative().safe().nullable(),
    modifiedAt: z.number().finite().nullable(),
    ignored: z.boolean().nullable(),
    reason: z
      .enum([
        "unsupported-format",
        "binary-content",
        "invalid-content",
        "too-large",
        "multiple-links",
        "image-dimensions-exceed-limit",
      ])
      .optional(),
  })
  .strict();
const workspacePreviewDataSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("text"),
      mime: z.string().min(1).max(128),
      text: z.string().max(1024 * 1024),
      sha256: hash,
      size: z
        .number()
        .int()
        .nonnegative()
        .max(1024 * 1024)
        .safe(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("base64"),
      mime: z.enum([
        "image/png",
        "image/jpeg",
        "image/gif",
        "image/webp",
        "application/pdf",
      ]),
      data: z.string().max(4 * Math.ceil((8 * 1024 * 1024) / 3)),
      sha256: hash,
      size: z
        .number()
        .int()
        .nonnegative()
        .max(8 * 1024 * 1024)
        .safe(),
      width: z.number().int().positive().safe().optional(),
      height: z.number().int().positive().safe().optional(),
      maxDisplayedPages: z.number().int().positive().max(10).safe().optional(),
      maxCanvasPixels: z
        .number()
        .int()
        .positive()
        .max(16_000_000)
        .safe()
        .optional(),
    })
    .strict()
    .superRefine((value, context) => {
      if (value.mime === "application/pdf") {
        if (value.maxDisplayedPages === undefined)
          context.addIssue({
            code: "custom",
            message: "PDF preview requires a displayed-page limit",
          });
        if (value.maxCanvasPixels === undefined)
          context.addIssue({
            code: "custom",
            message: "PDF preview requires a canvas-pixel limit",
          });
      } else if (
        value.maxDisplayedPages !== undefined ||
        value.maxCanvasPixels !== undefined
      ) {
        context.addIssue({
          code: "custom",
          message: "PDF limits are only valid for PDF previews",
        });
      }
    }),
]);
export const workspacePreviewReadSchema = envelope(
  z
    .object({
      taskId: uuid,
      workspaceId: uuid.nullable(),
      scope: workspaceInspectionScopeSchema,
      path: workspaceInspectionPathSchema,
      state: z.union([
        workspaceInspectionStateSchema,
        z.literal("metadata-only"),
      ]),
      metadata: workspacePreviewMetadataSchema.optional(),
      preview: workspacePreviewDataSchema.optional(),
    })
    .strict()
    .superRefine((value, context) => {
      if (value.state === "ready" && (!value.metadata || !value.preview))
        context.addIssue({
          code: "custom",
          message: "ready preview requires metadata and data",
        });
      if (value.state === "metadata-only" && !value.metadata?.reason)
        context.addIssue({
          code: "custom",
          message: "metadata-only preview requires a reason",
        });
      if (value.state !== "ready" && value.preview)
        context.addIssue({
          code: "custom",
          message: "unavailable preview cannot contain file data",
        });
    }),
);
// Reads stay open-ended on `reason`; the store records the closed gap-reason enum.
const retainedReviewAnchorRecordSchema = reviewAnchorRecordBaseSchema
  .extend({ reason: z.string().min(1).max(80).optional() })
  .strict();
export const retainedReviewAnchorReadSchema = envelope(
  z.discriminatedUnion("state", [
    z
      .object({
        taskId: uuid,
        anchorId: uuid,
        state: z.literal("available"),
        status: z.enum(["current", "outdated", "unknown"]),
        anchor: retainedReviewAnchorRecordSchema.extend({
          state: z.literal("available"),
        }),
        preview: workspacePreviewDataSchema,
      })
      .strict(),
    z
      .object({
        taskId: uuid,
        anchorId: uuid,
        state: z.literal("gap"),
        status: z.literal("unavailable"),
        anchor: retainedReviewAnchorRecordSchema.extend({
          state: z.literal("gap"),
        }),
      })
      .strict(),
    z
      .object({
        taskId: uuid,
        anchorId: uuid,
        state: z.literal("unavailable"),
        reason: z.enum(["excluded", "unavailable"]),
      })
      .strict(),
  ]),
);
// Each schema below extends its shared lenient base with this layer's stricter
// rules (UUIDs, bounds, non-negative times). An `.extend` does not reach into
// child schemas, so every tightened child is re-declared one level up.
const workspaceComparisonContentSchema = workspaceComparisonContentBase
  .extend({ modifiedAt: time.nullable().optional() })
  .strict();
const workspaceComparisonAnchorSchema = workspaceComparisonAnchorBase
  .extend({
    taskId: uuid,
    repositoryId: z.string().min(1).max(512).nullable(),
    path: z.string().min(1).max(2048),
    workId: z.string().min(1).max(512).optional(),
    resultId: z.string().min(1).max(512).optional(),
    threadId: z.string().min(1).max(512).optional(),
    turnId: z.string().min(1).max(512).optional(),
  })
  .strict()
  .refine((anchor) => anchor.endLine >= anchor.startLine);
const workspaceComparisonHunkSchema = workspaceComparisonHunkBase
  .extend({
    leftAnchor: workspaceComparisonAnchorSchema.optional(),
    rightAnchor: workspaceComparisonAnchorSchema.optional(),
  })
  .strict();
const workspaceComparisonEntrySchema = workspaceComparisonEntryBase
  .extend({
    path: z.string().min(1).max(2048),
    repositoryId: z.string().min(1).max(512).nullable().optional(),
    previousPath: z.string().min(1).max(2048).optional(),
    left: workspaceComparisonContentSchema.optional(),
    right: workspaceComparisonContentSchema.optional(),
    hunks: z.array(workspaceComparisonHunkSchema).max(2048),
  })
  .strict();
const workspaceComparisonEntriesSchema = z
  .array(workspaceComparisonEntrySchema)
  .max(256);
type WorkspaceComparisonAnchorContainer = {
  comparisonId: string;
  taskId: string;
  target: "branch" | "uncommitted" | "turn";
  repositoryId?: string | undefined;
  workId?: string | undefined;
  threadId?: string | undefined;
  turnId?: string | undefined;
  entries: z.infer<typeof workspaceComparisonEntriesSchema>;
};
function validateWorkspaceComparisonAnchors(
  comparison: WorkspaceComparisonAnchorContainer,
  context: z.RefinementCtx,
) {
  for (const [entryIndex, entry] of comparison.entries.entries()) {
    for (const [hunkIndex, hunk] of entry.hunks.entries()) {
      for (const [anchorSide, anchor] of [
        ["left", hunk.leftAnchor],
        ["right", hunk.rightAnchor],
      ] as const) {
        if (!anchor) continue;
        const content = entry[anchorSide];
        const expectedRepositoryId =
          comparison.repositoryId ?? entry.repositoryId ?? null;
        const expectedPath =
          anchorSide === "left"
            ? (entry.previousPath ?? entry.path)
            : entry.path;
        if (
          anchor.taskId !== comparison.taskId ||
          anchor.comparisonId !== comparison.comparisonId ||
          anchor.side !== anchorSide ||
          anchor.path !== expectedPath ||
          anchor.context !== comparison.target ||
          anchor.contentSha256 !== content?.sha256 ||
          content?.lineCount === null ||
          content?.lineCount === undefined ||
          anchor.endLine > content.lineCount ||
          anchor.repositoryId !== expectedRepositoryId ||
          (comparison.workId !== undefined &&
            (anchor.workId !== comparison.workId ||
              anchor.threadId !== comparison.threadId ||
              anchor.turnId !== comparison.turnId))
        )
          context.addIssue({
            code: "custom",
            path: ["entries", entryIndex, "hunks", hunkIndex],
            message: "comparison-anchor-context-mismatch",
          });
      }
    }
  }
}
const workspaceRepositoryComparisonSchema = workspaceComparisonSnapshotBase
  .extend({
    taskId: uuid,
    repositoryId: z.string().min(1).max(512),
    baseline: workspaceComparisonSnapshotBase.shape.baseline
      .unwrap()
      .extend({ branch: z.string().min(1).max(255).optional() })
      .strict()
      .optional(),
    baseBranch: z.string().min(1).max(255).optional(),
    availableBaseBranches: z.array(z.string().min(1).max(255)).max(4096),
    entries: workspaceComparisonEntriesSchema,
  })
  .strict()
  .superRefine(validateWorkspaceComparisonAnchors);
const workspaceTurnComparisonSchema = workspaceTurnComparisonBase
  .extend({
    taskId: uuid,
    workId: z.string().min(1).max(512),
    assignmentId: z.string().min(1).max(512),
    profileId: uuid,
    threadId: z.string().min(1).max(512).optional(),
    turnId: z.string().min(1).max(512).optional(),
    entries: workspaceComparisonEntriesSchema,
  })
  .strict()
  .superRefine(validateWorkspaceComparisonAnchors);
const workspaceComparisonSnapshotSchema = z.union([
  workspaceRepositoryComparisonSchema,
  workspaceTurnComparisonSchema,
]);
const workspaceTurnCaptureIdentitySchema = workspaceTurnIdentityBase
  .extend({
    taskId: uuid,
    workId: z.string().min(1).max(512),
    assignmentId: z.string().min(1).max(512),
    profileId: uuid,
  })
  .strict();
const workspacePendingTurnSchema = z
  .object({
    comparisonId: uuid,
    identity: workspaceTurnCaptureIdentitySchema,
    captureState: z.enum(["pending", "unsettled"]),
    outcome: z.enum(["running", "completed", "failed", "unknown"]),
    startedAt: time,
    observedAt: time,
    threadId: z.string().min(1).max(512).optional(),
    turnId: z.string().min(1).max(512).optional(),
    beforeState: z.enum(["available", "gap"]).optional(),
    beforeObservedAt: time.optional(),
    afterState: z.enum(["available", "gap"]).optional(),
    afterObservedAt: time.optional(),
    comparison: workspaceTurnComparisonSchema.optional(),
    reason: workspaceTurnCaptureReasonSchema.optional(),
  })
  .strict();
export const workspaceComparisonReadRequestSchema = z.union([
  z
    .object({
      target: z.enum(["branch", "uncommitted", "last-turn"]),
      comparisonId: uuid,
    })
    .strict(),
  z
    .object({
      target: z.literal("branch"),
      repositoryId: z.string().min(1).max(512),
      baseBranch: z.string().min(1).max(255).optional(),
      refresh: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      target: z.literal("uncommitted"),
      repositoryId: z.string().min(1).max(512),
      changeSet: z.enum(["all", "staged", "unstaged"]).optional(),
      refresh: z.boolean().optional(),
    })
    .strict(),
  z.object({ target: z.literal("last-turn") }).strict(),
]);
export const workspaceComparisonReadSchema = envelope(
  z.discriminatedUnion("state", [
    z
      .object({
        taskId: uuid,
        target: z.enum(["branch", "uncommitted", "last-turn"]),
        state: z.literal("available"),
        comparisonId: uuid,
        comparison: workspaceComparisonSnapshotSchema,
      })
      .strict(),
    z
      .object({
        taskId: uuid,
        target: z.enum(["branch", "uncommitted", "last-turn"]),
        state: z.literal("gap"),
        comparisonId: uuid.optional(),
        comparison: workspaceComparisonSnapshotSchema.optional(),
        reason: z.string().min(1).max(80).optional(),
        availableBaseBranches: z
          .array(z.string().min(1).max(255))
          .max(4096)
          .optional(),
      })
      .strict(),
    z
      .object({
        taskId: uuid,
        target: z.enum(["branch", "uncommitted", "last-turn"]),
        state: z.literal("unavailable"),
        comparisonId: uuid.optional(),
        comparison: workspaceComparisonSnapshotSchema.optional(),
        reason: z.string().min(1).max(80),
        availableBaseBranches: z
          .array(z.string().min(1).max(255))
          .max(4096)
          .optional(),
      })
      .strict(),
    z
      .object({
        taskId: uuid,
        target: z.literal("last-turn"),
        state: z.literal("unsettled"),
        pending: workspacePendingTurnSchema,
        latestFinished: workspaceTurnComparisonSchema.optional(),
      })
      .strict(),
  ]),
);
/** A task hold other than Stop on a closed task: cab lists it for retirement. */
export const leftoverHoldItemSchema = z
  .object({
    hold: z.enum(["writer", "ambiguity", "archival"]),
    reason: z.string().min(1).max(4096),
    /** An archival hold whose workspace has unresolved Git or removal effects. */
    workspaceEffects: z.boolean(),
  })
  .strict();
/** A done or cancelled task's leftover execution and holds, with the digest retire binds. */
export const leftoverExecutionDataSchema = z
  .object({
    taskId: z.string().uuid(),
    taskState: z.enum(["open", "done", "cancelled"]),
    items: z
      .array(
        z.discriminatedUnion("kind", [
          z
            .object({
              kind: z.literal("request"),
              workId: z.string().min(1).max(512),
              assignmentId: z.string().uuid(),
              profile: z.string().min(1).max(512),
              status: z.enum(["live", "unsettled"]),
              reason: z.string().min(1).max(4096),
            })
            .strict(),
          z
            .object({ kind: z.literal("hold") })
            .merge(leftoverHoldItemSchema)
            .strict(),
        ]),
      )
      .max(1000),
    digest: hash,
    /** Why retire would be refused now; absent when it can run. */
    refusal: z
      .enum(["task-not-closed", "live-turn", "nothing-to-retire"])
      .optional(),
  })
  .strict();
export type LeftoverExecution = z.infer<typeof leftoverExecutionDataSchema>;
export const leftoverExecutionSchema = envelope(leftoverExecutionDataSchema);
export const executionSchema = z
  .object({
    state: z.enum([
      "idle",
      "selected",
      "queued",
      "starting",
      "running",
      "waiting",
      "paused",
      "stopping",
      "uncertain",
      "not-started",
      "completed",
      "cancelled",
    ]),
    reasonCodes: z.array(
      z.enum([
        "refused-before-start",
        "project-paused",
        "task-held",
        "recovery-held",
        "admission-blocked",
        "runtime-unconfirmed",
        "turn-release-pending",
        "held-turn-released",
        "allowance-held",
        /** A done or cancelled task with leftovers not proved settled; nothing is live. */
        "execution-not-settled",
      ]),
    ),
    holds: z
      .object({
        stop: z.boolean(),
        writer: z.boolean(),
        capacity: z.boolean(),
        uncertainty: z.boolean(),
        task: z.boolean(),
      })
      .strict(),
  })
  .strict();
const taskState = z.enum(["open", "done", "cancelled"]);
const sourceIdentity = z
  .object({
    /** The issue tracker's instance: `github.com`, or a Jira site host. */
    provider: z.string().min(1).max(253),
    /** Absent for GitHub. */
    tracker: z.literal("jira").optional(),
    nodeId: z.string().min(1),
    repositoryId: z.string().min(1),
  })
  .strict();
const taskSummary = z
  .object({
    id: uuid,
    projectId: uuid,
    title: safeText,
    version: revision,
    state: taskState,
    ready: z.boolean(),
    execution: executionSchema,
    sourceIdentity: sourceIdentity.nullable(),
  })
  .strict();
export const projectSchema = envelope(
  z.discriminatedUnion("state", [
    z
      .object({
        state: z.literal("live"),
        project: projectSummarySchema,
        profiles: z.array(profileSummarySchema),
        tasks: z.array(taskSummary),
        lifecycle: projectLifecycleReadSchema,
      })
      .strict(),
    z
      .object({
        state: z.literal("deleted"),
        tombstone: projectTombstoneSchema,
      })
      .strict(),
  ]),
);
export const admissionSchema = taskSchemaAdmission();
function taskSchemaAdmission() {
  return z
    .object({
      eligible: z.boolean(),
      reasons: z.array(
        z.enum([
          "project-paused",
          "project-lead-unconfigured",
          "project-lead-revoked",
          "task-unready",
          "task-not-open",
          "local-dependency",
          "imported-blockers-unknown",
          "imported-blockers-blocked",
          "source-held",
          "admission-blocked",
        ]),
      ),
    })
    .strict();
}
// The server only builds https GitHub URLs; reject javascript: and data: links.
const sourceUrl = z.url().startsWith("https://");
/** A GitHub `owner/name`, or a Jira project key. */
const sourceRepositoryName = z
  .string()
  .regex(/^(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+|[A-Z][A-Z0-9_]{0,254})$/);
/** What only a Jira task reports: its issue key and its status in Jira. */
const jiraSourceDetail = {
  key: z.string().min(1).max(280).optional(),
  status: z
    .object({
      name: z.string().max(255),
      categoryKey: z.string().max(64),
    })
    .strict()
    .nullable()
    .optional(),
};
/**
 * Provider-closure provenance: closed on GitHub while held, completed by that closure, or
 * held because GitHub's closure could not be attributed to cab's own delivery.
 */
const sourceClosure = z.enum(["held", "completed", "unattributed"]).nullable();
/** What a closure-held task waits on before provider closure completes it; null otherwise. */
const sourceClosureWait = z
  .discriminatedUnion("kind", [
    z.object({ kind: z.literal("change-request"), number: revision }).strict(),
    z
      .object({
        kind: z.literal("delivery-action"),
        action: z.string().min(1).max(64),
      })
      .strict(),
  ])
  .nullable();
/**
 * The field and option names the last complete read of a Project listed; a read that has
 * not listed them, or no longer lists them, leaves only the node IDs. Never sent back.
 */
const fieldNameShape = {
  fieldName: text.optional(),
  optionName: text.optional(),
};
const [
  labelCondition,
  projectFieldCondition,
  statusCondition,
  selectCondition,
] = readinessConditionSchema.options;
const readinessConditionViewSchema = z.discriminatedUnion("kind", [
  labelCondition,
  // A condition names its options by node ID; the read lists the names it knows.
  projectFieldCondition.extend({
    fieldName: fieldNameShape.fieldName,
    optionNames: z.record(z.string().max(512), text).optional(),
  }),
  // Jira names come from the last complete read of the project's imported issues.
  statusCondition.extend({
    statusNames: z.record(z.string().max(512), text).optional(),
  }),
  selectCondition.extend({
    optionNames: z.record(z.string().max(512), text).optional(),
  }),
]);
/**
 * A project's readiness rule as a read may show it: `none` only for a stored null rule
 * (no filtering); `unavailable` when disclosure is withheld, so no condition text leaves.
 */
export const readinessRuleViewSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }).strict(),
  z.object({ kind: z.literal("unavailable") }).strict(),
  z
    .object({
      kind: z.literal("rule"),
      mode: readinessSchema.shape.mode,
      conditions: z.array(readinessConditionViewSchema).min(1).max(20),
    })
    .strict(),
]);
/** A viewed rule as a command value: without the view's `kind` key and names. */
export function readinessCommandValue(
  rule: z.output<typeof readinessRuleViewSchema>,
) {
  if (rule.kind !== "rule") return null;
  return {
    mode: rule.mode,
    conditions: rule.conditions.map((c) => {
      if (c.kind === "label") return c;
      if (c.kind === "status") {
        const { statusNames: _statuses, ...ids } = c;
        return ids;
      }
      if (c.kind === "select-field") {
        const { optionNames: _options, ...ids } = c;
        return ids;
      }
      const { fieldName: _field, optionNames: _options, ...ids } = c;
      return ids;
    }),
  };
}
/** Why an imported task is Draft under the rule; matching is never Ready or admissible. */
export const taskReadinessSchema = z
  .object({
    rule: readinessRuleViewSchema,
    outcome: z.enum(["matched", "unmet", "not-evaluated"]),
    unmet: z.array(readinessConditionViewSchema).max(20),
  })
  .strict();
const observationCount = z.number().int().nonnegative();
/** Per-selection counts from stored observations; never summed across selections. */
export const selectionCountsSchema = z
  .object({
    observed: observationCount,
    open: observationCount,
    closedSkipped: observationCount,
    matching: observationCount.nullable(),
    complete: z.boolean(),
  })
  .strict();
/**
 * A Project selection's single-select fields, named by its last complete read, with the open
 * items of the selection holding each option; `null` for any other selection kind.
 */
export const selectionProjectFieldsSchema = z
  .object({
    projectNodeId: text,
    fields: z
      .array(
        z
          .object({
            fieldNodeId: text,
            name: text,
            options: z
              .array(
                z
                  .object({
                    optionNodeId: text,
                    name: text,
                    open: observationCount,
                  })
                  .strict(),
              )
              .max(256),
          })
          .strict(),
      )
      .max(100),
  })
  .strict()
  .nullable();
export const taskSourceSummarySchema = z
  .object({
    identity: sourceIdentity,
    repositoryName: sourceRepositoryName.nullable(),
    number: revision.nullable(),
    url: sourceUrl.nullable(),
    ...jiraSourceDetail,
    state: z.enum(["open", "closed"]).nullable(),
    closure: sourceClosure,
    closureWait: sourceClosureWait,
    readiness: taskReadinessSchema,
    /** The open GitHub issues blocking it; the cab task and its disclosable title when imported into the same project. */
    openBlockers: z
      .array(
        z
          .object({
            label: safeText,
            task: z.object({ id: uuid, title: text }).strict().nullable(),
            url: sourceUrl.nullable(),
          })
          .strict(),
      )
      .max(100),
  })
  .strict()
  .nullable();
export const taskListSummarySchema = z
  .object({
    id: uuid,
    projectId: uuid,
    title: safeText,
    version: revision,
    state: taskState,
    ready: z.boolean(),
    project: projectSummarySchema,
    lead: taskAgentSchema.nullable(),
    execution: executionSchema,
    admission: admissionSchema,
    capacity: z
      .object({
        globalUsage: time,
        globalLimit: revision,
        projectUsage: time,
        projectLimit: revision.nullable(),
      })
      .strict(),
    source: taskSourceSummarySchema,
    attention: z
      .object({
        codes: attentionCodesSchema,
        count: time,
      })
      .strict(),
    /** The Inbox tab the task is listed under, by `inboxTab`. */
    inboxTab: z.enum(inboxTabs),
    priority: taskPrioritySchema,
    /** Who set the priority; null while it is the default. An agent can't change the operator's. */
    prioritySetBy: z.enum(["agent", "operator"]).nullable(),
    /** While snoozed, when the task returns to Needs you; null when not snoozed. */
    snoozedUntil: time.nullable(),
  })
  .strict();
export const taskListQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(100),
    cursor: uuid.optional(),
    projectId: uuid.optional(),
    state: taskState.optional(),
    /** Only tasks snoozed now. */
    snoozed: z.literal("true").optional(),
  })
  .strict();
export const taskListPageSchema = envelope(
  z
    .object({
      tasks: z.array(taskListSummarySchema).max(100),
      nextCursor: uuid.nullable(),
      catalogFingerprint: hash,
    })
    .strict(),
);
export const composerOptionsSchema = envelope(
  z
    .object({
      project: projectSummarySchema,
      lead: z.object({ profileId: uuid, name: safeText }).strict().nullable(),
      profiles: z.array(profileSummarySchema),
      dependencies: z
        .array(
          z
            .object({
              id: uuid,
              title: safeText,
              state: taskState,
              source: taskSourceSummarySchema,
              /** Whether it would hold a new dependent, by admission's rule. */
              blocking: z.boolean(),
            })
            .strict(),
        )
        .max(10000),
      capacity: z
        .object({
          globalUsage: time,
          globalLimit: revision,
          projectUsage: time,
          projectLimit: revision.nullable(),
        })
        .strict(),
      /** Project-level waits a new task would have; the composer adds selected dependencies. */
      waits: z.array(waitSchema).max(waitCodes.length),
      /** Runtime waits per permitted profile, used in place of the lead's when it is the explicit assignee. */
      assigneeWaits: z.record(uuid, z.array(waitSchema).max(3)),
    })
    .strict(),
);
export type TaskListPage = z.infer<typeof taskListPageSchema>;
export type TaskListSummary = z.infer<typeof taskListSummarySchema>;
export type ComposerOptions = z.infer<typeof composerOptionsSchema>;
/** The title and body of an imported issue, as `issue.edit` limits them. */
export const issueTextSchema = z
  .object({
    title: z.string().max(issueTitleLimit),
    body: z.string().max(issueBodyLimit),
  })
  .strict();
/** The issue text an edit replaces, which may be longer than a replacement can be. */
const currentIssueTextSchema = z
  .object({
    title: z.string().max(issueTitleLimit),
    body: z.string().max(issueCurrentBodyLimit),
  })
  .strict();
/** Operator feedback a lead may be shown for an instruction proposal; see SPEC "Drafting runs". */
export const operatorFeedbackKinds = [
  "message",
  "follow-up",
  "comment",
] as const;
export const instructionFeedbackLimits = {
  items: 20,
  characters: 64_000,
} as const;
export const instructionTargetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("project") }).strict(),
  z.object({ kind: z.literal("profile"), profileId: uuid }).strict(),
]);
const operatorFeedbackItemSchema = z
  .object({
    kind: z.enum(operatorFeedbackKinds),
    id: uuid,
    taskId: uuid,
    taskTitle: safeText,
    /** The agent or agents it was sent to, as they are named now. */
    recipientName: safeText,
    createdAt: time,
    /** Null when the text holds something the operator's reads withhold; it then cannot be used. */
    text: z.string().max(16000).nullable(),
    available: z.boolean(),
  })
  .strict();
export const operatorFeedbackPageSchema = envelope(
  z
    .object({
      items: z.array(operatorFeedbackItemSchema).max(50),
      nextCursor: z.string().max(128).nullable(),
    })
    .strict(),
);
export type OperatorFeedbackItem = z.infer<typeof operatorFeedbackItemSchema>;
const instructionProposalReadSchema = z
  .object({
    summary: z.string().max(512),
    instructions: text,
    rationale: z.string().max(4000),
    generalisation: z.string().max(4000),
    conflicts: z.string().max(4000),
    insufficientEvidence: z.boolean(),
    evidence: z
      .array(
        z
          .object({
            feedbackId: uuid,
            use: z.enum(["supports", "conflicts", "not-used"]),
            note: z.string().max(1000),
          })
          .strict(),
      )
      .max(instructionFeedbackLimits.items),
  })
  .strict();
export type InstructionProposalRead = z.infer<
  typeof instructionProposalReadSchema
>;
export const draftingRunReadSchema = envelope(
  z
    .object({
      runId: uuid,
      projectId: uuid,
      state: draftingStateSchema,
      reason: safeText,
      /**
       * A brief run proposes `proposal`; an issue run, `issueProposal`; an instruction run,
       * `instructionProposal`.
       */
      kind: z.enum(["brief", "issue", "instruction"]),
      proposal: z
        .object({ title: z.string().max(512), outcome: text })
        .strict()
        .nullable(),
      issueProposal: issueTextSchema.nullable(),
      instructionProposal: instructionProposalReadSchema.nullable(),
      /** An instruction run's target and its text when the run started; null when withheld. */
      instructionTarget: z
        .object({
          kind: z.enum(["project", "profile"]),
          profileId: uuid.nullable(),
          name: safeText,
          observedVersion: revision,
          observedInstructions: text.nullable(),
        })
        .strict()
        .nullable(),
      /** The feedback an instruction run was given, as recorded when it started. */
      feedback: z
        .array(operatorFeedbackItemSchema.omit({ available: true }))
        .max(instructionFeedbackLimits.items)
        .nullable(),
      /**
       * The target now. Accept is only offered while `unchanged`, sending configure with
       * `version` as its expected version.
       */
      targetCurrent: z
        .object({ version: revision, unchanged: z.boolean() })
        .strict()
        .nullable(),
      /** Who saving reaches: projects using an agent target, and open-task assignments bound to it. */
      impact: z
        .object({
          projects: z
            .array(
              z
                .object({
                  projectId: uuid,
                  name: safeText,
                  role: z.enum(["lead", "permitted"]),
                })
                .strict(),
            )
            .max(1000),
          openAssignments: z.number().int().nonnegative().safe(),
        })
        .strict()
        .nullable(),
      /** The lead the run captured when it started, not whoever leads the project now. */
      leadName: safeText,
      /** The run has a proposal that cannot be shown: it holds text the service withholds. */
      proposalWithheld: z.boolean(),
      createdAt: time,
      expiresAt: time.nullable(),
    })
    .strict(),
);
export type DraftingRunRead = z.infer<typeof draftingRunReadSchema>;
const generation = z
  .object({
    workId: z.string().min(1),
    assignmentVersion: revision,
    requestSequence: revision,
    instructionsRevision: revision,
    profileRevision: revision,
    harness: executionHarnessSchema.nullable(),
    /** Optional so older services still parse; null until the turn is admitted. */
    commandNetworkAccess: z.boolean().nullable().optional(),
    /** Optional so older services still parse; null until the turn is admitted, true only for a Claude task turn. */
    localListening: z.boolean().nullable().optional(),
    /** Optional so older services still parse; null until the turn is admitted. */
    sandbox: sandboxLevelSchema.nullable().optional(),
    /** The latest failed turn's bounded classification; null when none failed. */
    failure: z
      .object({
        classification: z.enum(["transient", "permanent", "unknown"]),
        reasonCode: z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/),
      })
      .strict()
      .nullable(),
  })
  .strict();
export const requestRefusalSchema = z
  .object({
    workId: z.string().min(1).max(512),
    reason: safeText,
    startAgain: z
      .object({
        available: z.boolean(),
        reason: startAgainReasonSchema.optional(),
      })
      .strict(),
  })
  .strict();
export type RequestRefusal = z.infer<typeof requestRefusalSchema>;
/**
 * A delegate withdrawal, kept as history: who ended it, when and why. `cab` withdrew the
 * delegates still open when delegation was removed.
 */
export const assignmentWithdrawalSchema = z
  .object({
    actor: z.enum(["operator", "lead", "cab"]),
    leadAssignmentId: uuid,
    priorState: z.enum(["pending", "running"]),
    reason: safeText,
    withdrawnAt: time,
  })
  .strict();
export const assignmentSchema = z
  .object({
    assignmentId: uuid,
    requestRefusal: requestRefusalSchema.nullable().optional(),
    readOnly: z.boolean().optional(),
    profileId: uuid,
    name: safeText,
    brief: safeText.optional(),
    requesterAssignmentId: uuid.nullable().optional(),
    resultDestination: safeText.optional(),
    resultRecipientAssignmentId: uuid.nullable().optional(),
    resultRecipientDisposition: safeText.optional(),
    waitReason: safeText.optional(),
    version: revision,
    state: z.enum([
      "pending",
      "running",
      "completed",
      "held",
      "cancelled",
      "withdrawn",
    ]),
    /** Absent from older services. */
    withdrawal: z
      .object({ record: assignmentWithdrawalSchema.nullable() })
      .strict()
      .optional(),
    profileRevision: revision,
    instructionsRevision: revision,
    currentProfileRevision: revision,
    currentInstructionsRevision: revision,
    /** False before the assignment's first turn starts, which takes the revisions current then; absent from older services. */
    started: z.boolean().optional(),
    /** The execution runtime of the captured profile revision. */
    runtime: profileRuntimeSchema,
    executionGeneration: generation.nullable(),
  })
  .strict();
const message = z
  .object({
    eventId: uuid,
    eventType: z.string(),
    recipientAssignmentId: uuid,
    deliveryState: z.enum([
      "pending",
      "queued",
      "delivered",
      "operator-reconciled",
    ]),
    createdAt: time,
    text: safeText.optional(),
    decision: z.enum(["approved", "denied"]).optional(),
    action: safeText.optional(),
    target: safeText.optional(),
    resultId: uuid.optional(),
    routingOperationId: uuid.optional(),
    routingReason: safeText.optional(),
    questionAnswers: questionAnswersSchema.optional(),
    interactionId: uuid.optional(),
    reference: feedbackReferenceSchema.optional(),
    requester: z.enum(["assignment", "operator"]).optional(),
    /** Set when this event is one recipient's delivery of a shared task comment. */
    sharedCommentId: uuid.optional(),
  })
  .strict();
const result = z
  .object({
    resultId: uuid,
    taskId: uuid,
    assignmentId: uuid,
    workId: z.string().min(1),
    workRevision: revision,
    assignmentVersion: revision,
    summary: safeText,
    recipientAssignmentId: uuid.nullable(),
    destinationDisposition: z.enum(["delivered", "unresolved"]),
    createdAt: time,
    // Empty when the result recorded no workspace state (older results, or a failed observation).
    workspace: z
      .array(
        z
          .object({
            repositoryId: z.string().min(1).max(512),
            headCommit: z.string().regex(/^[0-9a-f]{40}$/),
            branch: z.string().min(1).max(1024).nullable(),
            dirty: z.boolean(),
          })
          .strict(),
      )
      .max(20),
  })
  .strict();
const sandboxEscalationSchema = z
  .object({
    interactionId: uuid,
    command: safeText,
    /** The command, cwd or reason was cut to fit the approval limit. */
    truncated: z.boolean(),
    cwd: safeText,
    workspace: z
      .object({
        head: z
          .string()
          .regex(/^[0-9a-f]{40,64}$/)
          .nullable(),
        branch: safeText,
        dirty: z.boolean().nullable(),
      })
      .strict()
      .nullable(),
    decider: z.enum(["operator", "expiry", "obsolete"]).nullable(),
    decision: z.enum(["accept", "decline"]).nullable(),
    outcome: z.enum(sandboxEscalationOutcomes),
    exitCode: z.number().int().safe().nullable(),
    durationMs: time.nullable(),
    durationSource: z.enum(["runtime", "service"]).nullable(),
    requestedAt: time,
    decidedAt: time.nullable(),
    completedAt: time.nullable(),
  })
  .strict();
const sandboxReviewSchema = z
  .object({
    reviewId: text.min(1),
    command: safeText,
    /** The command, cwd or rationale was cut to its recorded limit. */
    truncated: z.boolean(),
    cwd: safeText,
    workspace: z
      .object({
        head: z
          .string()
          .regex(/^[0-9a-f]{40,64}$/)
          .nullable(),
        branch: safeText,
        dirty: z.boolean().nullable(),
      })
      .strict()
      .nullable(),
    decider: z.literal("reviewer"),
    decision: z.enum(["accept", "decline"]).nullable(),
    outcome: z.enum(sandboxReviewOutcomes),
    riskLevel: sandboxReviewRiskSchema.nullable(),
    rationale: safeText,
    /** The advisory overrule a denial offered; null when none was offered. */
    overrule: z
      .object({ interactionId: uuid, outcome: z.enum(sandboxOverruleOutcomes) })
      .strict()
      .nullable(),
    exitCode: z.number().int().safe().nullable(),
    durationMs: time.nullable(),
    durationSource: z.enum(["runtime", "service"]).nullable(),
    startedAt: time,
    reviewedAt: time.nullable(),
    completedAt: time.nullable(),
  })
  .strict();
export const interactionSchema = z
  .object({
    lifecycle: inboxLifecycleSchema.optional(),
    obsolescence: z.string().max(4096).nullable().optional(),
    interactionId: uuid,
    taskId: uuid,
    requestingAssignmentId: uuid,
    requestingWorkId: z.string().min(1),
    requestingWorkRevision: revision,
    requestingAssignmentVersion: revision,
    conversationRevision: revision,
    kind: z.enum(["question", "approval"]),
    status: z.enum([
      "open",
      "answered",
      "approved",
      "denied",
      "resolved",
      "superseded",
    ]),
    prompt: safeText,
    action: safeText,
    target: safeText,
    materialHash: hash.nullable(),
    material: materialSchema.nullable(),
    approvable: z.boolean(),
    /** For a recovery from an outside change: the code host's view of what the outside writer changed. */
    compareUrl: z.url().startsWith("https://").optional(),
    compareCodeHost: z.enum(["github", "gitlab"]).optional(),
    /** For a pull request, merge request, thread or branch action: the code host of its repository link; absent means GitHub. */
    codeHost: z.enum(["github", "gitlab"]).optional(),
    materialUnavailable: z.boolean(),
    response: safeText,
    revision,
    createdAt: time,
    updatedAt: time,
  })
  .strict()
  // The link and its code host come together, and a GitHub link stays on github.com.
  .refine(
    (i) =>
      (i.compareUrl === undefined) === (i.compareCodeHost === undefined) &&
      (i.compareCodeHost !== "github" ||
        i.compareUrl?.startsWith("https://github.com/")),
  );
const completion = z
  .object({
    requestId: uuid,
    taskId: uuid,
    leadAssignmentId: uuid,
    leadWorkId: z.string().min(1),
    leadWorkRevision: revision,
    taskVersion: revision,
    reviewedResultIds: z.array(uuid),
    status: z.enum(["pending", "rejected", "finalized"]),
    rejectionReasons: z.array(z.literal("completion-rejected")),
    blockingInteractionsBasis: z.enum(["recorded", "current"]).optional(),
    blockingInteractions: z
      .array(
        z
          .object({
            interactionId: uuid,
            kind: z.enum(["question", "approval"]),
            state: z.enum(["required", "dismissed", "resolved"]),
            destination: z.string().max(512),
            revision: revision.nullable(),
          })
          .strict(),
      )
      .optional(),
    revision,
    createdAt: time,
    finalizedAt: time.nullable(),
  })
  .strict();
/**
 * A lead's request that the operator review one exact result. Its bound result, with its work
 * revision and recorded workspace, is the task read's `results` entry of the same `resultId`.
 * Everything but the identity, status and response is reported by the lead.
 */
export const resultReviewSchema = z
  .object({
    lifecycle: inboxLifecycleSchema.optional(),
    reviewId: uuid,
    resultId: uuid,
    workId: z.string().min(1),
    workRevision: revision,
    requestingAssignmentId: uuid,
    decision: safeText,
    recommendation: safeText,
    /** Null when the lead recorded none, which is not the same as an empty list. */
    uncertainties: z.array(safeText).max(20).nullable(),
    status: z.enum([
      "pending",
      "responded",
      "superseded",
      "withdrawn",
      "closed",
    ]),
    revision,
    response: z
      .object({
        response: z.enum(["reviewed", "feedback"]),
        message: safeText,
        /** The feedback event delivered to the lead; null when nothing was sent. */
        eventId: uuid.nullable(),
        respondedAt: time,
      })
      .strict()
      .nullable(),
    supersededByResultId: uuid.nullable(),
    withdrawReason: safeText,
    createdAt: time,
    updatedAt: time,
  })
  .strict();
export const unresolvedResultSchema = z
  .object({
    resultId: uuid,
    taskId: uuid,
    assignmentId: uuid,
    revision,
    reasonCode: z.literal("unresolved-destination"),
    permittedRecipient: z
      .object({ assignmentId: uuid, name: safeText })
      .strict()
      .nullable(),
    availability: z.enum(["available", "recipient-unavailable"]),
  })
  .strict();
export const sourceHoldReasonSchema = z.enum([
  "closed",
  "withdrawn",
  "readiness-lost",
  "closure-read-unavailable",
  "closure-attribution-unproved",
]);
export type SourceHoldReason = z.infer<typeof sourceHoldReasonSchema>;

const source = z
  .object({
    identity: sourceIdentity,
    repositoryName: sourceRepositoryName.nullable(),
    number: revision.nullable(),
    url: sourceUrl.nullable(),
    ...jiraSourceDetail,
    title: safeText,
    body: safeText,
    state: z.enum(["open", "closed"]).nullable(),
    closure: sourceClosure,
    closureWait: sourceClosureWait,
    readiness: taskReadinessSchema,
    memberships: z.array(
      z
        .object({
          selectionId: z.string().max(512),
          projectFields: z.array(
            z
              .object({
                projectNodeId: z.string().max(512),
                fieldNodeId: z.string().max(512),
                optionNodeId: z.string().max(512),
                ...fieldNameShape,
              })
              .strict(),
          ),
          sync: z
            .object({
              lastAttemptAt: z.string().nullable(),
              lastSuccessfulAt: z.string().nullable(),
              complete: z.boolean().nullable(),
              reasonCode: z
                .enum(["partial-sync", "sync-unavailable"])
                .nullable(),
            })
            .strict(),
        })
        .strict(),
    ),
    nativeBlockers: z.array(
      z
        .object({
          nodeId: z.string().max(512),
          repositoryId: z.string().max(512),
          repositoryName: z.string().max(512),
          number: revision,
          state: z.enum(["open", "closed"]),
          /** The tracker's own name for the blocker, `owner/name#n` or `KEY-n`, and its link. */
          label: text,
          url: sourceUrl.nullable(),
        })
        .strict(),
    ),
    /** The latest operator decision on a source hold; history, not a gate. */
    review: z
      .object({
        decision: safeText,
        decidedAt: z.string(),
      })
      .strict()
      .nullable(),
    hold: z
      .object({
        active: z.boolean(),
        revision,
        reasonCode: z.literal("source-held"),
        /** Why it holds; null when it is inactive or the stored reason is outside this set. */
        reason: sourceHoldReasonSchema.nullable(),
      })
      .strict()
      .nullable(),
  })
  .strict()
  .nullable();
export const reviewReadSchema = envelope(taskReviewReadSchema);
const publicationStepStateSchema = z.enum([
  "prepared",
  "attempting",
  "uncertain",
  "confirmed-success",
  "confirmed-failure",
  "denied",
]);
const publicationProjectFieldsSchema = z.array(
  z
    .object({
      projectNodeId: text,
      fieldNodeId: text,
      optionNodeId: text,
      ...fieldNameShape,
    })
    .strict(),
);
/** Where a local task can be published, and why a target cannot take it. */
export const publicationPolicySchema = z
  .object({
    available: z.boolean(),
    reasonCode: z.enum(publicationReasonCodes).nullable(),
    reason: safeText,
    targets: z
      .array(
        z
          .object({
            id: text,
            repository: safeText,
            selectionKind: z.enum(["repository", "project", "search"]),
            enabled: z.boolean(),
            reasonCode: z.enum(publicationTargetReasonCodes).nullable(),
            reason: safeText,
            labels: z.array(safeText),
            projectFields: publicationProjectFieldsSchema,
            predictedSelected: z.boolean(),
            predictedReady: z.boolean(),
          })
          .strict(),
      )
      // Every unfiltered Project selection (30) crossed with every linked repository (20).
      .max(600),
    /** The task's newest publication, whatever its state. */
    latest: z
      .object({
        publicationId: uuid,
        state: z.enum(publicationStates),
        revision,
        materialHash: hash,
        repository: safeText,
        issueNumber: revision.nullable(),
        steps: z
          .array(
            z
              .object({
                operationId: uuid,
                kind: z.enum([
                  "issue.create",
                  "project.item.add",
                  "project.field",
                ]),
                state: publicationStepStateSchema,
                /** A failure GitHub allows retrying, with attempts left: the step waits for a retry. */
                retrying: z.boolean(),
                reason: safeText,
              })
              .strict(),
          )
          .max(24),
        createdAt: time,
      })
      .strict()
      .nullable(),
  })
  .strict();
const statusMappingAuthorityEntries = z
  .array(z.object({ id: text, name: text.nullable() }).strict())
  .max(4);
/** What the saved status mapping lets cab write; null is no mapping. Absent when the exclusions withhold it. */
export const statusMappingAuthoritySchema = z
  .union([
    z
      .object({
        tracker: z.literal("github"),
        selectionId: text,
        projectNodeId: text,
        statuses: statusMappingAuthorityEntries,
      })
      .strict(),
    z
      .object({
        tracker: z.literal("jira"),
        statuses: statusMappingAuthorityEntries,
      })
      .strict(),
  ])
  .nullable();
export const deliveryReadSchema = z
  .object({
    mode: z.enum(["reviewable-pr", "through-merge"]),
    policyVersion: revision,
    blockers: z.array(text).max(128),
    omittedBlockerCount: z.number().int().nonnegative(),
    omittedActionCount: z.number().int().nonnegative(),
    unregisteredPr: safeText.optional(),
    /** Absent from older servers, and when the exclusions withhold the mapping. */
    statusMappingAuthority: statusMappingAuthoritySchema.optional(),
    /** The task's assigned branches; a name the exclusions withhold reads as null. */
    branches: z
      .array(
        z
          .object({
            repositoryName: text,
            branch: safeText,
            lastPushedSha: text.nullable(),
            outsideHeadSha: text.nullable(),
          })
          .strict(),
      )
      .max(20)
      .default([]),
    /** The change requests the task's agent registered, in registration order; absent from older servers. */
    changeRequests: z
      .array(
        z
          .object({
            number: revision,
            repositoryName: text,
            codeHost: z.enum(["github", "gitlab"]).optional(),
            url: z.url().startsWith("https://").optional(),
            draft: z.boolean().optional(),
            headSha: text,
            state: z.enum(["OPEN", "CLOSED", "MERGED"]),
            /** Closed without a merge, or set aside when the item reopened: it no longer counts. */
            withdrawn: z.boolean(),
            observedAt: time,
            readError: safeText,
          })
          .strict(),
      )
      .max(64)
      .optional(),
    binding: z
      .object({
        revision,
        number: revision,
        repositoryName: text,
        /** The code host of the repository link; absent means GitHub, as on older servers. */
        codeHost: z.enum(["github", "gitlab"]).optional(),
        /** Built by the server for the PR's own repository only; the web renders no other link. */
        url: z.url().startsWith("https://").optional(),
        draft: z.boolean().optional(),
        headSha: text,
        state: z.enum(["OPEN", "CLOSED", "MERGED"]),
        /** Converted to a registered change request when agents began delivering themselves: a frozen record. */
        converted: z.boolean().optional(),
        /** The operator's handback settlement of a reviewable PR, and the head it covers; absent from older servers. */
        settlement: z
          .object({
            decision: z.enum(["accepted", "closed"]),
            headSha: text,
          })
          .strict()
          .nullable()
          .optional(),
        observedAt: time,
        readError: safeText,
        omittedCheckCount: z.number().int().nonnegative(),
        omittedFeedbackCount: z.number().int().nonnegative(),
        /** What holds a merge on the last read, as merge-gate codes; absent from older servers. */
        mergeBlockers: z.array(safeText).max(64).optional(),
        /** The base branch the PR targets on the last read; absent from older servers. */
        baseRef: safeText.optional(),
        checks: z
          .array(
            z
              .object({
                name: safeText,
                sha: text,
                status: z.enum(["success", "pending", "failure"]),
              })
              .strict(),
          )
          .max(128),
        feedback: z
          .array(
            z
              .object({
                nodeId: text,
                kind: text,
                author: safeText,
                body: safeText,
                commitSha: safeText,
                updatedAt: text,
                state: text,
              })
              .strict(),
          )
          .max(128),
      })
      .strict()
      // A GitHub link stays on github.com; a GitLab instance may be any https host.
      .refine(
        (b) =>
          b.codeHost === "gitlab" ||
          b.url === undefined ||
          b.url.startsWith("https://github.com/"),
      )
      .nullable(),
    actions: z
      .array(
        z
          .object({
            operationId: uuid,
            kind: text,
            /** Who submitted it; a status-mapping write is the service's, not an agent's or the operator's. */
            caller: z.enum(["agent", "operator", "service"]),
            /** The mapped event of a service write. */
            event: z.enum(statusMappingEvents).nullable(),
            state: text,
            reason: safeText,
            /** Each gate that held a refused completion action; absent from older servers and records. */
            refusalReasons: z.array(text).max(32).optional(),
            createdAt: time,
            updatedAt: time,
          })
          .strict(),
      )
      .max(128),
  })
  .strict();
export const searchQuerySchema = z
  .object({
    query: z.string().trim().min(1).max(256),
    projectId: uuid.optional(),
    type: z.enum(["task", "decision", "result"]).optional(),
    after: z.coerce.number().int().nonnegative().optional(),
    before: z.coerce.number().int().nonnegative().optional(),
    historical: z
      .enum(["true", "false"])
      .default("false")
      .transform((v) => v === "true"),
    cursor: z
      .string()
      .regex(/^[a-f0-9-]{36}(?::decision:[0-9]+)?$/)
      .optional(),
    limit: z.coerce.number().int().min(1).max(50).default(50),
  })
  .strict();
export const searchReadSchema = envelope(
  z
    .object({
      matches: z
        .array(
          z
            .object({
              recordId: text,
              type: z.enum(["task", "decision", "result"]),
              taskId: uuid,
              projectId: uuid,
              projectName: safeText,
              taskTitle: safeText,
              sourceId: uuid.nullable(),
              resultId: uuid.nullable(),
              excerpt: safeText,
              createdAt: time,
              historical: z.boolean(),
              href: text,
            })
            .strict(),
        )
        .max(50),
      nextCursor: text.nullable(),
      coverage: z.literal("retained-records-only"),
      omittedCount: time,
    })
    .strict(),
);
export const recoveryObservationSchema = z.enum([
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
]);
const recoveryHolds = z
  .object({
    stop: z.boolean(),
    writer: z.boolean(),
    capacity: z.boolean(),
    uncertainty: z.boolean(),
    task: z.boolean(),
  })
  .strict();
const assignmentRecoveryRecordSchema = z
  .object({
    workId: safeText,
    generation: z
      .object({
        workRevision: revision.nullable(),
        requestSequence: revision,
      })
      .strict(),
    binding: z
      .object({
        assignmentId: uuid,
        assignmentVersion: revision,
        instructionsRevision: revision,
        profileRevision: revision,
      })
      .strict()
      .nullable(),
    // "unknown" is operator-only: the API reports it for an unrecognised stored state.
    intentState: z.enum([...executionIntentStateSchema.options, "unknown"]),
    requestState: z
      .enum(["queued", "active", "completed", "held", "unknown"])
      .nullable(),
    holds: recoveryHolds,
    observations: z
      .array(recoveryObservationSchema)
      .max(recoveryObservationSchema.options.length),
    pendingEffectCount: time,
    noTurnSubmission: z
      .object({
        id: uuid,
        source: z.literal("operator-adopted"),
        idleThreadMayExist: z.literal(true),
      })
      .strict()
      .optional(),
    preTurnRejection: z
      .object({
        id: uuid,
        source: z.enum(["runtime", "operator-adopted"]),
        predecessorThreadId: safeText,
      })
      .strict()
      .optional(),
    receiptRecorded: z.boolean(),
    workspace: z.enum(["preserved", "reconciled", "unknown"]),
  })
  .strict();
const workspaceRecordTime = z.number().int().nonnegative().safe();
/**
 * The task's current workspace generation and its latest maintenance records, kept across
 * re-provisioning. Paths, sizes and file lists are never part of it.
 */
export const taskWorkspaceRecordsSchema = z
  .object({
    /** The current workspace's generation, which `task.workspace.remove` must name; null without one. */
    workspaceId: uuid.nullable(),
    state: z
      .enum(["provisioning", "ready", "held", "removing", "removed"])
      .nullable(),
    trim: z
      .object({
        workspaceId: uuid,
        at: workspaceRecordTime,
        trigger: z.enum(["manual", "idle", "disk"]),
      })
      .strict()
      .nullable(),
    removal: z
      .object({
        workspaceId: uuid,
        at: workspaceRecordTime,
        trigger: z.enum(["manual", "delivered", "merged", "disk"]),
        repositories: z.array(
          z
            .object({
              repositoryId: z.string().min(1).max(512),
              kind: z.enum(["pushed", "base"]),
              /** Null when the privacy exclusions withhold the branch name. */
              branch: z.string().min(1).max(1024).nullable(),
              commit: z.string().regex(/^[0-9a-f]{40}$/),
            })
            .strict(),
        ),
      })
      .strict()
      .nullable(),
  })
  .strict();
export type TaskWorkspaceRecords = z.infer<typeof taskWorkspaceRecordsSchema>;
export const taskSchema = envelope(
  z
    .object({
      project: projectSummarySchema.optional(),
      task: z
        .object({
          id: uuid,
          projectId: uuid,
          title: safeText,
          outcome: safeText,
          /**
           * Whether `title` and `outcome` are the stored text, not a redacted or withheld projection;
           * only then may a client send them back.
           */
          textExact: z.boolean(),
          /** The issue's brief comment and later trusted notes; null without one or when withheld. */
          issueBrief: z.string().max(32768).nullable(),
          /** Notes or brief text were cut to fit the 32 KB cap. */
          issueBriefTruncated: z.boolean(),
          version: revision,
          state: taskState,
          ready: z.boolean(),
          /**
           * The imported issue's text changed after the last handback or Done transition.
           * Informational: it gates and reopens nothing.
           */
          issueChangedSinceHandback: z.boolean(),
          priority: taskPrioritySchema,
          /** Who set the priority; null while it is the default. */
          prioritySetBy: z.enum(["agent", "operator"]).nullable(),
          /** While snoozed, when the task returns to Needs you. */
          snoozedUntil: time.nullable(),
        })
        .strict(),
      lead: taskAgentSchema.nullable(),
      leadAssignmentId: uuid.nullable().optional(),
      /** Set when a schedule created the task. */
      scheduledRun: scheduledRunSchema.nullable().optional(),
      leadFeedback: z
        .object({
          mode: z.enum(["receives", "resumes", "unavailable"]),
          awaitingRecoveryMessage: z.boolean(),
        })
        .strict()
        .optional(),
      /**
       * What a shared comment would do for each of the task's assignments now. Absent means the
       * service has no shared comments, so a client must not fall back to a single-recipient send.
       */
      commentRecipients: z
        .array(
          z
            .object({
              assignmentId: uuid,
              version: revision,
              name: safeText,
              role: z.enum(["lead", "delegate"]),
              mode: z.enum(["input", "resume", "unavailable"]),
              reason: z.enum(taskCommentUnavailableReasons).nullable(),
            })
            .strict(),
        )
        .optional(),
      /** Whether the operator can start a draft turn now, and why not. */
      draftTurn: z
        .object({
          available: z.boolean(),
          reason: draftTurnReasonSchema.optional(),
        })
        .strict()
        .optional(),
      /** Whether Start again is offered for a request refused before it ran, and why not. */
      startAgain: z
        .object({
          available: z.boolean(),
          reason: startAgainReasonSchema.optional(),
          assignmentId: uuid.optional(),
          workId: z.string().min(1).max(512).optional(),
        })
        .strict()
        .optional(),
      /** Whether Reset task is offered, and why not. */
      reset: z
        .object({
          available: z.boolean(),
          reason: resetReasonSchema.optional(),
        })
        .strict()
        .optional(),
      /**
       * The optional execution allowance (ADR-1037) on net charged admitted generations;
       * optional so older services still parse. `version` fences `task.allowance.set`.
       */
      executionAllowance: z
        .object({
          state: z.enum(["off", "on", "history-unavailable", "inconsistent"]),
          total: count.nullable(),
          version: count,
          charged: count,
          corrected: count,
          remaining: count.nullable(),
          provisional: count,
          heldWorkIds: z.array(z.string().min(1).max(512)),
          overBy: count.nullable(),
        })
        .strict()
        .optional(),
      assignments: z.array(assignmentSchema),
      admission: z
        .object({
          eligible: z.boolean(),
          reasons: z.array(
            z.enum([
              "project-paused",
              "project-lead-unconfigured",
              "project-lead-revoked",
              "task-unready",
              "task-not-open",
              "local-dependency",
              "imported-blockers-unknown",
              "imported-blockers-blocked",
              "source-held",
              "admission-blocked",
            ]),
          ),
        })
        .strict(),
      waits: z.array(waitSchema).max(waitCodes.length),
      execution: executionSchema,
      // The recorded reason of a task hold other than Stop; null when there is none.
      taskHold: z.object({ reason: safeText }).strict().nullable(),
      /** Absent from older services: unknown, never "no workspace". */
      workspace: taskWorkspaceRecordsSchema.optional(),
      localDependencies: z.array(
        z.object({ id: uuid, title: safeText, state: taskState }).strict(),
      ),
      /**
       * Recovery evidence across all of the task's assignments: the newest 20 verified records,
       * newest last, and the holds any of its records keep (an omitted one included), as the
       * task-wide assignment recovery read reports them. Absent from older services: unavailable,
       * never empty.
       */
      executionRecovery: z
        .object({
          holds: recoveryHolds,
          evidenceAvailable: z.boolean(),
          omittedCount: time,
          records: z.array(assignmentRecoveryRecordSchema).max(20),
        })
        .strict()
        .optional(),
      /** The project's tasks that could become a local blocker (not this task or a current one); empty for an imported task. */
      dependencyCandidates: z
        .array(
          z.object({ id: uuid, title: safeText, state: taskState }).strict(),
        )
        .optional(),
      source,
      messages: z.array(message),
      results: z.array(result),
      unresolvedResults: z.array(unresolvedResultSchema),
      questions: z.array(interactionSchema),
      approvals: z.array(interactionSchema),
      /**
       * Each sandbox escalation of the task, oldest first, with how it ended. Command, cwd and
       * workspace are null when the privacy exclusions withhold the approval's material. No
       * output is ever recorded. Absent from older services: unavailable, never empty.
       */
      sandboxEscalations: z.array(sandboxEscalationSchema).optional(),
      /**
       * Each reviewer decision of the task, oldest first. Command, cwd, workspace branch and
       * rationale are null when the privacy exclusions would change them. No output is ever
       * recorded. Absent from older services: unavailable, never empty.
       */
      sandboxReviews: z.array(sandboxReviewSchema).optional(),
      /** Result review requests, oldest first. Absent from older services: unavailable, never empty. */
      resultReviews: z.array(resultReviewSchema).optional(),
      completionRequests: z.array(completion),
      attention: z
        .object({
          interactions: z.array(
            z
              .object({
                attentionId: uuid,
                interactionId: uuid,
                status: z.enum(["open", "resolved"]),
                revision,
                createdAt: time,
                resolvedAt: time.nullable(),
              })
              .strict(),
          ),
          completions: z.array(
            z
              .object({
                requestId: uuid,
                status: z.enum(["pending", "rejected", "finalized"]),
                revision,
              })
              .strict(),
          ),
          codes: attentionCodesSchema,
          count: time,
        })
        .strict(),
      review: taskReviewReadSchema.optional(),
      delivery: deliveryReadSchema.optional(),
      commentPolicy: z
        .object({
          available: z.boolean(),
          mode: z.enum(["allow", "approval"]).nullable(),
          reason: safeText,
          /** Why a comment cannot be posted; absent from older servers. `available` and `reason` are unchanged. */
          reasonCode: z.enum(commentReasonCodes).nullable().optional(),
        })
        .strict()
        .optional(),
      /** Whether the operator can improve and edit the source issue, and the newest such edit. */
      issueEdit: z
        .object({
          available: z.boolean(),
          reasonCode: z.enum(issueEditReasonCodes).nullable(),
          reason: safeText,
          latest: z
            .object({
              operationId: uuid,
              state: z.enum([
                "prepared",
                "attempting",
                "uncertain",
                "confirmed-success",
                "confirmed-failure",
                "denied",
              ]),
              reason: safeText,
            })
            .strict()
            .nullable(),
        })
        .strict()
        .optional(),
      /** Whether the operator can publish this local task as a GitHub issue, to where, and its newest publication. */
      publication: publicationPolicySchema.optional(),
      /** True when the task's project links at least one GitHub repository; no names or paths. */
      repositoryLinked: z.boolean().optional(),
      /** `owner/name` of the project's linked GitHub repositories whose ID and name are disclosable; display only. */
      repositoryNames: z
        .array(z.object({ repositoryId: text, name: text }).strict())
        .max(20)
        .optional(),
      contentUnavailable: z.boolean(),
    })
    .strict(),
);
/** Paged results or messages of one task, projected exactly as in `taskSchema`. */
export const taskRecordQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(200).default(50),
    cursor: uuid.optional(),
    resultId: uuid.optional(),
  })
  .strict()
  .refine((q) => !(q.cursor && q.resultId));
export const taskResultPageSchema = envelope(
  z
    .object({
      results: z.array(result).max(200),
      total: time,
      nextCursor: uuid.nullable(),
    })
    .strict(),
);
export const taskMessagePageSchema = envelope(
  z
    .object({
      messages: z.array(message).max(200),
      total: time,
      nextCursor: uuid.nullable(),
    })
    .strict(),
);
const binding = {
  workId: z.string().min(1),
  taskId: uuid,
  assignmentId: uuid,
  assignmentVersion: revision,
  instructionsRevision: revision,
  profileRevision: revision,
  conversationRevision: revision,
  workRevision: revision,
  threadId: z.string().min(1),
  turnId: z.string().min(1),
};
export const assignmentHistorySchema = envelope(
  z
    .object({
      visibilityRevision: hash.optional(),
      items: z.array(
        z
          .object({
            ...binding,
            sequence: revision,
            itemId: z.string().min(1),
            lifecycle: z.enum(["started", "streaming", "completed", "omitted"]),
            text: z.string().nullable(),
            omissionReason: z
              .enum([
                "size-limit",
                "item-limit",
                "active-turn-limit",
                "turn-ended",
                "missing-text",
                "redaction-unavailable",
              ])
              .nullable(),
            deltaBytes: time,
            createdAt: time,
            updatedAt: time,
          })
          .strict(),
      ),
      turnOmissions: z.array(
        z
          .object({
            ...binding,
            sequence: revision,
            reason: z.literal("early-buffer-limit"),
            createdAt: time,
          })
          .strict(),
      ),
      omittedItemCount: time,
      omittedTurnCount: z.number().int().nonnegative(),
      /** Set once the assignment was withdrawn; absent from older services. */
      withdrawal: assignmentWithdrawalSchema.optional(),
    })
    .strict(),
);
const timelineKey = z
  .string()
  .regex(/^[0-9]{1,16}\.[0-9]{1,2}\.[0-9]{1,16}\.[\w-]{1,96}$/);
export const timelineGapReasons = [
  "size-limit",
  "item-limit",
  "active-turn-limit",
  "turn-ended",
  "missing-text",
  "redaction-unavailable",
  "early-buffer-limit",
  "tool-activity-expired",
  "tool-activity-not-captured",
  "tool-activity-incomplete",
] as const;
const timelineEntryBase = {
  entryId: z.string().regex(/^[\w-]{1,96}$/),
  key: timelineKey,
  assignmentId: uuid,
  /** Milliseconds; `precision: "s"` means the record only has whole-second time. */
  at: time,
  precision: z.enum(["ms", "s"]),
};
/** One page of a task's conversation, oldest first; `olderCursor` is the next `before`. */
export const taskTimelineSchema = envelope(
  z
    .object({
      visibilityRevision: hash,
      reasoningSummaryRevision: hash,
      reasoningSummaryAnchors: z
        .array(
          z
            .object({
              entryId: timelineEntryBase.entryId,
              turnKey: hash,
              reasoningSummary: reasoningSummarySchema,
            })
            .strict(),
        )
        .max(128)
        .refine(
          (anchors) =>
            new Set(anchors.map((anchor) => anchor.entryId)).size ===
              anchors.length &&
            new Set(anchors.map((anchor) => anchor.turnKey)).size ===
              anchors.length,
        )
        .optional(),
      olderCursor: timelineKey.nullable(),
      entries: z
        .array(
          z.discriminatedUnion("kind", [
            z
              .object({
                ...timelineEntryBase,
                kind: z.literal("assistant"),
                workId: z.string().min(1),
                lifecycle: z.enum(["started", "streaming", "completed"]),
                // Captured text is bounded at 64 KiB, as in the assignment history.
                text: z.string().nullable(),
                turnKey: hash.optional(),
                reasoningSummary: reasoningSummarySchema.optional(),
              })
              .strict(),
            z
              .object({
                ...timelineEntryBase,
                kind: z.literal("request"),
                requestKind: z.enum(["question", "approval"]),
                interactionId: uuid,
                status: z.enum([
                  "open",
                  "answered",
                  "approved",
                  "denied",
                  "resolved",
                  "superseded",
                ]),
                prompt: safeText,
                action: safeText,
                target: safeText,
              })
              .strict(),
            z
              .object({
                ...timelineEntryBase,
                kind: z.literal("result"),
                resultId: uuid,
                summary: safeText,
                recipientAssignmentId: uuid.nullable(),
                destinationDisposition: z.enum(["delivered", "unresolved"]),
              })
              .strict(),
            z
              .object({
                ...timelineEntryBase,
                kind: z.literal("message"),
                messageKind: z.enum([
                  "operator-message",
                  "follow-up",
                  "answer",
                  "decision",
                ]),
                requester: z.enum(["assignment", "operator"]).nullable(),
                interactionId: uuid.nullable(),
                decision: z.enum(["approved", "denied"]).nullable(),
                text: safeText,
                questionAnswers: questionAnswersSchema.nullable(),
              })
              .strict(),
            // A comment belongs to the task, not to one assignment's stream.
            z
              .object({
                ...timelineEntryBase,
                assignmentId: z.null(),
                kind: z.literal("task-comment"),
                commentId: uuid,
                author: z.literal("operator"),
                text: safeText,
                deliveries: z
                  .array(
                    z
                      .object({
                        assignmentId: uuid,
                        effect: z.enum(["input", "resume"]),
                      })
                      .strict(),
                  )
                  .max(64),
              })
              .strict(),
            z
              .object({
                ...timelineEntryBase,
                kind: z.literal("delegation"),
                requesterAssignmentId: uuid.nullable(),
                profileId: uuid,
                name: safeText,
                runtime: profileRuntimeSchema,
                state: z.enum([
                  "pending",
                  "running",
                  "completed",
                  "held",
                  "cancelled",
                  "withdrawn",
                ]),
              })
              .strict(),
            z
              .object({
                ...timelineEntryBase,
                kind: z.literal("tool"),
                tool: z.enum(["command", "file-change", "other"]),
                label: z.string().max(128).nullable(),
                status: z.string().max(64).nullable(),
                command: z.string().max(512).nullable(),
                truncated: z.boolean(),
                exitCode: z.number().int().nullable(),
                /** Pass to the output read; null when no output is retained. */
                outputSequence: revision.nullable(),
                /** When the tool finished; null while it runs or when not captured. */
                endedAt: time.nullable().optional(),
                /** Changed files, repository-relative or "outside workspace". */
                paths: z
                  .array(z.string().max(maxToolPathChars))
                  .max(maxToolPaths)
                  .optional(),
                pathsTruncated: z.boolean().optional(),
                target: z
                  .string()
                  .max(maxToolTargetChars)
                  .nullable()
                  .optional(),
              })
              .strict(),
            z
              .object({
                ...timelineEntryBase,
                kind: z.literal("gap"),
                reason: z.enum(timelineGapReasons),
                detail: z
                  .object({
                    workId: safeText,
                    turnId: safeText,
                    itemId: safeText,
                  })
                  .strict(),
              })
              .strict(),
            z
              .object({
                ...timelineEntryBase,
                kind: z.literal("plan"),
                done: count,
                total: count,
              })
              .strict(),
          ]),
        )
        .max(100),
      /** Each assignment's latest plan: the agent's working plan, not a requirement. */
      plans: z
        .array(
          z
            .object({
              assignmentId: uuid,
              updatedAt: time,
              done: count,
              total: count,
              omittedStepCount: count,
              steps: z
                .array(
                  z
                    .object({
                      // Redaction markers can lengthen a 1,024-byte step.
                      text: z.string().max(textMaxLength).nullable(),
                      status: z.enum(["pending", "in-progress", "done"]),
                    })
                    .strict(),
                )
                .max(50)
                .nullable(),
              omissionReason: z.literal("redaction-unavailable").nullable(),
            })
            .strict(),
        )
        .max(200),
    })
    .strict()
    .refine(
      (page) =>
        !page.reasoningSummaryAnchors?.some((anchor) =>
          page.entries.some(
            (entry) =>
              entry.entryId === anchor.entryId ||
              (entry.kind === "assistant" &&
                entry.reasoningSummary !== undefined &&
                entry.turnKey === anchor.turnKey),
          ),
        ),
    ),
);
/** The bounded, redacted output of one completed command in a task's timeline. */
export const taskToolOutputSchema = envelope(
  z
    .object({
      sequence: revision,
      state: z.enum(["available", "omitted"]),
      reason: z
        .enum(["size-limit", "redaction-unavailable", "not-captured"])
        .nullable(),
      // Bounded by the 48 KiB capture limit rather than the 16,000-character field limit.
      text: z.string().nullable(),
    })
    .strict(),
);
const base = { key: uuid };
const domainBase = { ...base, projectId: uuid };
const deliveryIdentity = z.string().trim().min(1).max(512);
const deliveryGrantSchema = z
  .object({
    action: z.enum([
      "issue.comment",
      "issue.labels",
      "issue.edit",
      "issue.create",
      "project.item.add",
      "project.field",
      "pr.create",
      "pr.edit",
      "pr.ready",
      "pr.merge",
      "pr.update-branch",
      "issue.close",
      "pr.thread.reply",
      "pr.thread.resolve",
      "branch.push",
      "branch.force-push",
      "branch.adopt",
    ]),
    repositoryId: deliveryIdentity,
    mode: z.enum(["allow", "approval"]),
    projectNodeId: deliveryIdentity.optional(),
    fieldNodeId: deliveryIdentity.optional(),
    optionNodeIds: z.array(deliveryIdentity).optional(),
  })
  .strict()
  .refine(
    (grant) => grant.action !== "branch.adopt" || grant.mode === "approval",
    { path: ["mode"], message: "Branch adoption requires approval." },
  );
const deliveryCheckSchema = z
  .object({
    name: deliveryIdentity,
    appId: z.number().int().positive().optional(),
  })
  .strict();
const savedRowSchema = z
  .object({
    projectId: uuid,
    section: z.enum(["delivery-grants", "delivery-checks"]),
    version: revision,
    index: z.number().int().nonnegative().safe(),
  })
  .strict();
const deliverySavedRowSchema = savedRowSchema
  .extend({
    /** A repository's additional check: `index` is into that repository's effective cab checks. */
    repositoryId: deliveryIdentity.optional(),
    format: z.literal("post-status-strip-v1").optional(),
  })
  .strict()
  .refine(
    (row) => row.section === "delivery-grants" || row.format === undefined,
    {
      path: ["format"],
      message: "Only grant references have a format marker.",
    },
  );
export const savedConfigurationRowSchema = savedRowSchema
  .extend({
    section: z.enum(["source", "repositories"]),
  })
  .strict();
const keptConfigurationRowSchema = z
  .object({ savedRow: savedConfigurationRowSchema, keep: z.literal(true) })
  .strict();
const keptDeliveryRowSchema = z
  .object({ savedRow: deliverySavedRowSchema, keep: z.literal(true) })
  .strict();
/** A link's saved base mode and fetch policy; absent from older services. */
const linkBaseReadback = {
  baseMode: repositoryBaseModeSchema.optional(),
  fetchBeforeProvisioning: z.boolean().optional(),
};
const repositoryConfigurationRowSchema = z
  .unknown()
  .transform((input, context) => {
    const parsed = repositoriesConfigurationCommandSchema.safeParse({
      repositories: [input],
    });
    if (parsed.success) return parsed.data.repositories[0]!;
    for (const issue of parsed.error.issues)
      context.addIssue({
        code: "custom",
        path: issue.path.slice(2),
        message: issue.message,
      });
    return z.NEVER;
  });
const unavailableDeliveryRowSchema = z
  .object({
    kind: z.literal("unavailable"),
    label: z.literal("Unavailable saved row"),
    savedRow: deliverySavedRowSchema,
  })
  .strict();
/** The GitHub CLI login for github.com, detected on every status read. Never the token. */
export const ghLoginStateSchema = z.discriminatedUnion("state", [
  z
    .object({
      state: z.literal("signed-in"),
      login: z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/),
    })
    .strict(),
  z
    .object({
      state: z.enum(["not-installed", "not-signed-in", "unreadable"]),
    })
    .strict(),
]);
export const sourceCredentialReasonSchema = z.enum([
  "missing-credential",
  "invalid-credential-reference",
  "gh-not-installed",
  "gh-not-signed-in",
  "gh-unreadable",
]);
export const sourceCredentialStatusSchema = z
  .object({
    configured: z.boolean(),
    source: z.enum(["env", "gh"]).nullable(),
    usable: z.boolean(),
    reason: sourceCredentialReasonSchema.nullable(),
    gh: ghLoginStateSchema,
  })
  .strict();

/** Exact visible policy rows or opaque references to rows withheld by the exclusion boundary. */
export const deliveryConfigurationSchema = z
  .object({
    version: revision,
    mode: z.enum(["reviewable-pr", "through-merge"]),
    credentialConfigured: z.boolean(),
    /** How the delivery credential resolves now; never the token. Absent from older servers. */
    credential: sourceCredentialStatusSchema.optional(),
    branchPrefix: z.string().max(64).nullable().optional(),
    branchPrefixUnavailable: z.literal(true).optional(),
    /** Absent from older servers, and when the exclusions withhold the mapping. */
    statusMappingAuthority: statusMappingAuthoritySchema.optional(),
    grants: z
      .array(z.union([deliveryGrantSchema, unavailableDeliveryRowSchema]))
      .max(256),
    /** The legacy project-wide list; it applies to every repository until the next save. */
    requiredChecks: z
      .array(z.union([deliveryCheckSchema, unavailableDeliveryRowSchema]))
      .max(100),
    /** One entry per visible linked repository; absent from older servers. */
    repositories: z
      .array(
        z
          .object({
            repositoryId: deliveryIdentity,
            mergeMethod: z.enum(["merge", "squash", "rebase"]).nullable(),
            /** cab's checks for this repository, including the legacy project-wide list. */
            additionalChecks: z
              .array(
                z.union([deliveryCheckSchema, unavailableDeliveryRowSchema]),
              )
              .max(200),
            codeHost: z.discriminatedUnion("status", [
              z
                .object({
                  status: z.literal("live"),
                  checks: z
                    .array(
                      z.union([
                        deliveryCheckSchema,
                        z.object({ kind: z.literal("unavailable") }).strict(),
                      ]),
                    )
                    .max(200),
                  allowedMethods: z
                    .array(z.enum(["merge", "squash", "rebase"]))
                    .max(3),
                })
                .strict(),
              z
                .object({
                  status: z.literal("unavailable"),
                  reason: z.enum([
                    "credential-missing",
                    "provider-error",
                    "timeout",
                    "unsupported",
                  ]),
                })
                .strict(),
            ]),
            /** Check names seen on this repository's PRs and not yet required. */
            suggestions: z.array(deliveryIdentity).max(50),
            /** Whether neither the code host nor cab requires a check; null when the code host is unavailable. */
            noRequiredChecks: z.boolean().nullable(),
          })
          .strict(),
      )
      .max(256)
      .optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      (value.branchPrefix === null) !==
      (value.branchPrefixUnavailable === true)
    )
      context.addIssue({
        code: "custom",
        path: ["branchPrefix"],
        message: "An unavailable prefix must be withheld.",
      });
  });
const localReviewCommentSchema = z
  .object({
    commentId: uuid,
    body: z.string().trim().min(1).max(4000),
    // Reads accept stored drafts from before the anchor rule.
    anchorGroupIds: z.array(uuid).max(32),
  })
  .strict();
const localReviewDraftContentSchema = z
  .object({
    summary: z.string().trim().max(4000),
    comments: z.array(localReviewCommentSchema).max(32),
  })
  .strict()
  .superRefine((draft, ctx) => {
    const ids = draft.comments.flatMap((comment) => comment.anchorGroupIds);
    if (
      new Set(draft.comments.map((comment) => comment.commentId)).size !==
        draft.comments.length ||
      new Set(ids).size !== ids.length
    ) {
      ctx.addIssue({
        code: "custom",
        message: "duplicate-local-review-reference",
      });
    }
    const bytes = new TextEncoder().encode(JSON.stringify(draft)).byteLength;
    if (bytes > 16000)
      ctx.addIssue({ code: "custom", message: "local-review-batch-too-large" });
  });
/** Saved drafts bind every comment to exact anchor context. */
const localReviewDraftWriteSchema = localReviewDraftContentSchema.refine(
  (draft) =>
    draft.comments.every((comment) => comment.anchorGroupIds.length > 0),
  { message: "local-review-comment-anchor-required" },
);
export const localReviewDraftReadSchema = envelope(
  z
    .object({
      taskId: uuid,
      version: z.number().int().nonnegative().safe(),
      state: z.enum(["editable", "sending", "sent"]),
      draft: localReviewDraftContentSchema,
      accessFingerprint: z.string().max(128).nullable(),
      updatedAt: time.nullable(),
      pendingOperation: z
        .object({
          key: uuid,
          recipientAssignmentId: uuid,
          expectedAssignmentVersion: revision,
        })
        .strict()
        .nullable(),
      groups: z
        .array(
          z
            .object({
              groupId: uuid,
              anchorIds: z.array(uuid).max(32),
              state: z.enum(["open", "sealed", "discarded"]),
              submittedContextId: uuid.nullable(),
              createdAt: time,
            })
            .strict(),
        )
        .max(1024),
      unsentDraftLost: z.boolean(),
    })
    .strict(),
);
const localReviewOperationAnchorSchema = z.union([
  z
    .object({
      anchorId: uuid,
      state: z.literal("unavailable"),
      reason: z.enum(["excluded", "unavailable"]),
    })
    .strict(),
  z
    .object({
      anchorId: uuid,
      state: z.enum(["available", "gap"]),
      status: z.enum(["current", "outdated", "unknown"]).optional(),
      path: z.string().min(1).max(2048),
      context: z.enum(["workspace", "branch", "uncommitted", "turn", "result"]),
      startLine: revision,
      endLine: revision,
    })
    .strict(),
]);
/** Recorded reviews for a task, newest first; unsent operations are never listed. */
export const localReviewListReadSchema = envelope(
  z
    .object({
      taskId: uuid,
      reviews: z
        .array(
          z
            .object({
              operationId: uuid,
              reviewId: uuid,
              recipientAssignmentId: uuid,
              eventId: uuid,
              recordedAt: time,
            })
            .strict(),
        )
        .max(50),
    })
    .strict(),
);
export const localReviewOperationReadSchema = envelope(
  z
    .object({
      operationId: uuid,
      taskId: uuid,
      reviewId: uuid,
      state: z.enum(["prepared", "recorded", "rejected", "not-recorded"]),
      eventId: uuid.optional(),
      recipientAssignmentId: uuid.optional(),
      reason: z.string().max(128).optional(),
      recordedAt: time.optional(),
      resumedLead: z.literal(true).optional(),
      summary: z.string().max(16000).nullable().optional(),
      comments: z
        .array(
          z
            .object({
              commentId: uuid,
              body: z.string().max(4000).nullable(),
              anchorGroupIds: z.array(uuid).max(32),
            })
            .strict(),
        )
        .max(32)
        .optional(),
      groups: z
        .array(
          z
            .object({
              groupId: uuid,
              anchors: z.array(localReviewOperationAnchorSchema).max(32),
            })
            .strict(),
        )
        .max(32)
        .optional(),
    })
    .strict(),
);
/** A drafted task brief: the same limits as `task.create` title and outcome. */
export const draftProposalSchema = z
  .object({
    title: z.string().trim().min(1).max(512),
    // As the composer requires of a typed outcome; a pattern, so it reaches the tool's JSON schema.
    outcome: text.regex(/\S/, "Enter a desired outcome"),
  })
  .strict();
export type DraftProposal = z.infer<typeof draftProposalSchema>;

export const operatorCommandSchema = z.discriminatedUnion("type", [
  z
    .object({
      ...domainBase,
      type: z.literal("task.create"),
      taskId: uuid,
      title: z.string().trim().min(1).max(512),
      outcome: text,
      ready: z.boolean(),
      blockerTaskIds: z
        .array(uuid)
        .max(128)
        .refine((ids) => new Set(ids).size === ids.length)
        .optional(),
      initialAssignment: z
        .object({ assignmentId: uuid, profileId: uuid })
        .strict()
        .optional(),
    })
    .strict(),
  z
    .object({
      ...domainBase,
      type: z.literal("task.configure"),
      taskId: uuid,
      expectedVersion: revision,
      title: z.string().trim().min(1).max(512).optional(),
      outcome: text.optional(),
      ready: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      ...domainBase,
      type: z.literal("source.review"),
      taskId: uuid,
      expectedVersion: revision,
      expectedHoldRevision: revision.optional(),
      decision: z.literal("resume-source-hold"),
    })
    .strict(),
  // Hides the task from Needs you until `until` (epoch ms); null ends the snooze.
  z
    .object({
      ...domainBase,
      type: z.literal("task.snooze"),
      taskId: uuid,
      until: time.nullable(),
    })
    .strict(),
  // The operator's priority, which no agent can change back; null hands it back to the agent.
  z
    .object({
      ...domainBase,
      type: z.literal("task.priority.set"),
      taskId: uuid,
      priority: taskPrioritySchema.nullable(),
    })
    .strict(),
  z
    .object({
      ...domainBase,
      type: z.literal("dependency.add"),
      taskId: uuid,
      blockerTaskId: uuid,
      expectedVersion: revision,
    })
    .strict(),
  z
    .object({
      ...domainBase,
      type: z.literal("dependency.remove"),
      taskId: uuid,
      blockerTaskId: uuid,
      expectedVersion: revision,
    })
    .strict(),
  z
    .object({
      ...domainBase,
      type: z.literal("assignment.apply"),
      assignmentId: uuid,
      expectedVersion: revision,
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("message"),
      taskId: uuid,
      recipientAssignmentId: uuid,
      expectedAssignmentVersion: revision,
      message: z.string().trim().min(1).max(16000),
      reference: feedbackReferenceSchema.optional(),
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("task.comment.send"),
      taskId: uuid,
      body: z.string().trim().min(1).max(16000),
      recipients: z
        .array(
          z
            .object({ assignmentId: uuid, expectedAssignmentVersion: revision })
            .strict(),
        )
        .max(64)
        .refine(
          (list) =>
            new Set(list.map((r) => r.assignmentId)).size === list.length,
          "Duplicate comment recipient",
        ),
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("review.anchor.stage"),
      taskId: uuid,
      expectedDraftVersion: z.number().int().nonnegative().safe(),
      anchors: z.array(reviewAnchorSelectionSchema).min(1).max(32),
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("review.draft.save"),
      taskId: uuid,
      expectedDraftVersion: z.number().int().nonnegative().safe(),
      draft: localReviewDraftWriteSchema,
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("review.draft.discard"),
      taskId: uuid,
      expectedDraftVersion: z.number().int().nonnegative().safe(),
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("review.send"),
      taskId: uuid,
      expectedDraftVersion: z.number().int().nonnegative().safe(),
      recipientAssignmentId: uuid,
      expectedAssignmentVersion: revision,
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("review.send.reconcile"),
      taskId: uuid,
      expectedDraftVersion: z.number().int().nonnegative().safe(),
      recipientAssignmentId: uuid,
      expectedAssignmentVersion: revision,
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("result-review.respond"),
      taskId: uuid,
      reviewId: uuid,
      expectedRevision: revision,
      response: z.enum(["reviewed", "feedback"]),
      message: z.string().trim().min(1).max(16000).optional(),
    })
    .strict()
    .refine((v) => v.response !== "feedback" || v.message !== undefined, {
      message: "Feedback needs a message",
      path: ["message"],
    }),
  z
    .object({
      ...base,
      type: z.literal("question.answer"),
      taskId: uuid,
      interactionId: uuid,
      expectedRevision: revision,
      answer: z.string().min(1).max(16000),
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("question.form.answer"),
      taskId: uuid,
      interactionId: uuid,
      expectedRevision: revision,
      answers: questionAnswersSchema,
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("question.native.answer"),
      taskId: uuid,
      interactionId: uuid,
      expectedRevision: revision,
      answers: z
        .record(
          z.string().min(1).max(512),
          z
            .object({
              answers: z.array(z.string().min(1).max(16000)).length(1),
            })
            .strict(),
        )
        .superRefine((value, ctx) => {
          if (
            new TextEncoder().encode(JSON.stringify(value)).byteLength >
            questionPayloadLimit
          )
            ctx.addIssue({
              code: "custom",
              message: "Answer payload exceeds limit",
            });
        }),
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("approval.decide"),
      taskId: uuid,
      interactionId: uuid,
      expectedRevision: revision,
      decision: z.enum(["approved", "denied"]),
      action: text,
      target: text.optional(),
      material: materialSchema.optional(),
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("result.recipient"),
      taskId: uuid,
      resultId: uuid,
      expectedRevision: revision,
      recipientAssignmentId: uuid,
    })
    .strict(),
  z
    .object({
      ...domainBase,
      type: z.literal("project.create"),
      name: z.string().trim().min(1).max(512),
      leadProfileId: uuid.nullable(),
      candidateProfileIds: z
        .array(uuid)
        .max(128)
        .refine(
          (ids) => new Set(ids).size === ids.length,
          "Duplicate candidate",
        )
        .optional(),
      instructions: text.optional(),
      repositories: setupRepositoriesSchema.optional(),
      tracker: z.enum(["github", "jira"]).optional(),
      githubProject: z
        .object({ projectNodeId: z.string().trim().min(1).max(512) })
        .strict()
        .optional(),
      sourceCredentialRef: z.literal("gh:github.com").optional(),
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
  z
    .object({
      ...domainBase,
      type: z.literal("project.configure"),
      expectedVersion: revision,
      name: z.string().trim().min(1).max(512).optional(),
      paused: z.boolean().optional(),
      leadProfileId: uuid.nullable().optional(),
      instructions: text.optional(),
      diagnosticCapture: z.enum(["enhanced", "baseline"]).optional(),
      reasoningSummaries: z.boolean().optional(),
      commandNetworkAccess: z.boolean().optional(),
      localListening: z.boolean().optional(),
      sandbox: sandboxLevelSchema.optional(),
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("profile.create"),
      profileId: uuid,
      name: z.string().trim().min(1).max(512),
      summary: z.string().trim().max(120).optional(),
      instructions: text,
      capabilities: text,
      runtime: profileRuntimeSchema.optional(),
      skills: profileSkillsSchema.optional(),
      starter: z
        .object({
          implementerId: uuid,
          reviewerId: uuid,
          reviewerHarness: z.enum(["codex", "claude"]),
        })
        .strict()
        .optional(),
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("profile.configure"),
      profileId: uuid,
      expectedVersion: revision,
      name: z.string().trim().min(1).max(512).optional(),
      summary: z.string().trim().max(120).optional(),
      instructions: text.optional(),
      capabilities: text.optional(),
      revoked: z.boolean().optional(),
      runtime: profileRuntimeSchema.optional(),
      skills: profileSkillsSchema.optional(),
      avatar: agentAvatarSchema.nullable().optional(),
    })
    .strict(),
  z
    .object({
      ...domainBase,
      type: z.literal("schedule.create"),
      scheduleId: uuid,
      name: z.string().trim().min(1).max(512),
      instructions: z.string().min(1).max(16000),
      agentProfileId: uuid.nullable(),
      timing: scheduleTimingSchema,
    })
    .strict(),
  z
    .object({
      ...domainBase,
      type: z.literal("schedule.configure"),
      scheduleId: uuid,
      expectedVersion: revision,
      name: z.string().trim().min(1).max(512).optional(),
      instructions: z.string().min(1).max(16000).optional(),
      agentProfileId: uuid.nullable().optional(),
      timing: scheduleTimingSchema.optional(),
      paused: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      ...domainBase,
      type: z.literal("schedule.delete"),
      scheduleId: uuid,
      expectedVersion: revision,
    })
    .strict(),
  z
    .object({
      ...domainBase,
      type: z.literal("permitted-agents.configure"),
      expectedVersion: revision,
      candidateProfileIds: z
        .array(uuid)
        .refine((ids) => new Set(ids).size === ids.length),
    })
    .strict(),
  z
    .object({
      ...domainBase,
      type: z.literal("delivery.configure"),
      expectedVersion: revision,
      mode: z.enum(["reviewable-pr", "through-merge"]),
      credentialRef: sourceCredentialReference.nullable().optional(),
      branchPrefix: z.string().max(64).optional(),
      preserveBranchPrefix: z.literal(true).optional(),
      grants: z
        .array(z.union([deliveryGrantSchema, keptDeliveryRowSchema]))
        .max(256),
      requiredChecks: z
        .array(z.union([deliveryCheckSchema, keptDeliveryRowSchema]))
        .max(100),
      /** Per-repository settings; when present they replace the project-wide check list. */
      repositories: z
        .array(
          z
            .object({
              repositoryId: deliveryIdentity,
              mergeMethod: z.enum(["merge", "squash", "rebase"]).optional(),
              requiredChecks: z
                .array(z.union([deliveryCheckSchema, keptDeliveryRowSchema]))
                .max(100),
            })
            .strict(),
        )
        .max(256)
        .optional(),
    })
    .strict()
    .superRefine((value, context) => {
      if (value.repositories) {
        const ids = value.repositories.map((r) => r.repositoryId);
        if (new Set(ids).size !== ids.length)
          context.addIssue({
            code: "custom",
            path: ["repositories"],
            message: "Each repository appears once.",
          });
        if (value.requiredChecks.length)
          context.addIssue({
            code: "custom",
            path: ["requiredChecks"],
            message: "Per-repository settings replace the project-wide checks.",
          });
      }
      if (value.preserveBranchPrefix && value.branchPrefix !== undefined)
        context.addIssue({
          code: "custom",
          path: ["branchPrefix"],
          message: "Choose an explicit prefix or preserve the saved prefix.",
        });
    }),
  z
    .object({
      ...domainBase,
      type: z.literal("status-mapping.configure"),
      expectedVersion: revision,
      mapping: statusMappingSchema.nullable(),
    })
    .strict(),
  z
    .object({
      ...domainBase,
      type: z.literal("repositories.configure"),
      expectedVersion: revision,
      repositories: z
        .array(
          z.union([
            repositoryConfigurationRowSchema,
            keptConfigurationRowSchema,
          ]),
        )
        .max(20),
    })
    .strict(),
  z
    .object({
      ...domainBase,
      type: z.literal("jira.configure"),
      expectedVersion: revision,
      ...jiraConfigurationSchema.shape,
      instance: jiraConfigurationSchema.shape.instance.optional(),
      selections: z
        .array(
          z.union([
            jiraConfigurationSchema.shape.selections.element,
            keptConfigurationRowSchema,
          ]),
        )
        .max(30)
        .refine((rows) => {
          const ids = rows.flatMap((row) =>
            "savedRow" in row ? [] : [row.id],
          );
          return new Set(ids).size === ids.length;
        }, "Selection IDs must be unique"),
      closedIssues: closedIssuesSchema.optional(),
      /** Omitted keeps the saved rule; `null` removes it. */
      readiness: jiraConfigurationSchema.shape.readiness.optional(),
    })
    .strict(),
  z
    .object({
      ...domainBase,
      type: z.literal("github.configure"),
      expectedVersion: revision,
      ...githubConfigurationCommandSchema.shape,
      selections: z
        .array(
          z.union([
            githubConfigurationCommandSchema.shape.selections.element,
            keptConfigurationRowSchema,
          ]),
        )
        .max(30)
        .refine((rows) => {
          const ids = rows.flatMap((row) =>
            "savedRow" in row ? [] : [row.id],
          );
          return new Set(ids).size === ids.length;
        }, "Selection IDs must be unique"),
      readiness: githubConfigurationCommandSchema.shape.readiness.optional(),
      credentialRef: githubConfigurationSchema.shape.credentialRef.optional(),
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("capacity.configure"),
      globalLimit: revision,
      /** Global slots held for lead turns; below the global cap. */
      minimumLeadSlots: time,
      projectOverrides: z.record(uuid, revision.nullable()),
      agentOverrides: z.record(uuid, revision.nullable()).default({}),
      /** Optional compare-and-swap: the limits this change was prepared against. */
      expectedCurrent: z
        .object({
          globalLimit: revision,
          minimumLeadSlots: time,
          projectOverrides: z.record(uuid, revision.nullable()).default({}),
          agentOverrides: z.record(uuid, revision.nullable()).default({}),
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
      ...base,
      type: z.literal("discovery.configure"),
      credentialRef: discoveryCredentialReference.nullable(),
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("code-host-credential.configure"),
      codeHost: z.literal("gitlab"),
      host: gitLabHostSchema,
      /** `env:NAME`, or `glab:` and the same host; null removes the host's credential. */
      credentialRef: gitLabCredentialReference.nullable(),
    })
    .strict()
    .refine(glabReferenceMatchesHost, { path: ["credentialRef"] }),
  z
    .object({
      ...base,
      type: z.literal("issue-tracker-credential.configure"),
      issueTracker: z.literal("jira"),
      /** Only to remove a site's credential; saving derives the site from `siteRef`. */
      instance: jiraInstanceSchema.optional(),
      siteRef: envCredentialReference.optional(),
      emailRef: envCredentialReference.optional(),
      tokenRef: envCredentialReference.optional(),
      clear: z.literal(true).optional(),
    })
    .strict()
    .refine((c) =>
      c.clear
        ? c.instance !== undefined && !c.siteRef && !c.emailRef && !c.tokenRef
        : c.instance === undefined &&
          Boolean(c.siteRef && c.emailRef && c.tokenRef) &&
          new Set([c.siteRef, c.emailRef, c.tokenRef]).size === 3,
    ),
  z
    .object({
      ...base,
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
      ...base,
      type: z.literal("getting-started.configure"),
      dismissed: z.boolean(),
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("runtime.configure"),
      harness: executionHarnessSchema,
      enabled: z.boolean(),
      /**
       * The bound-task count the operator confirmed. Disabling a runtime that bound tasks
       * use is refused without it, or when the service now counts more.
       */
      confirmedBoundTasks: z.number().int().nonnegative().safe().optional(),
    })
    .strict(),
  z
    .object({
      ...domainBase,
      type: z.literal("github.preview"),
      selectionId: z.string().trim().min(1).max(512),
      expectedVersion: revision,
    })
    .strict(),
  z
    .object({
      ...domainBase,
      type: z.literal("github.place"),
      taskId: uuid,
      chosenProjectId: uuid,
      expectedVersion: revision,
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("review.view"),
      taskId: uuid,
      sourceId: uuid.nullable(),
      resultIds: z.array(uuid).max(128),
    })
    .strict(),
  z
    .object({ ...base, type: z.literal("delivery.refresh"), taskId: uuid })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("comment.review"),
      taskId: uuid,
      operationId: uuid,
      expectedTaskVersion: revision,
      body: z.string().trim().min(1).max(16000),
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("comment.confirm"),
      taskId: uuid,
      reviewId: uuid,
      expectedRevision: revision,
      materialHash: hash,
      decision: z.enum(["approved", "denied"]),
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("comment.send"),
      taskId: uuid,
      expectedTaskVersion: revision,
      body: z.string().trim().min(1).max(16000),
      reviewId: uuid.optional(),
    })
    .strict(),
  // An instruction proposal: a drafting run that proposes one target's instructions from selected feedback.
  z
    .object({
      ...base,
      type: z.literal("instruction.draft.start"),
      runId: uuid,
      projectId: uuid,
      expectedProjectVersion: revision,
      target: instructionTargetSchema,
      feedback: z
        .array(
          z.object({ kind: z.enum(operatorFeedbackKinds), id: uuid }).strict(),
        )
        .min(1)
        .max(instructionFeedbackLimits.items),
      note: z.string().max(16000),
    })
    .strict(),
  // Improve with lead: a drafting run that proposes a better title and body for the task's issue.
  z
    .object({
      ...base,
      type: z.literal("issue.draft.start"),
      runId: uuid,
      taskId: uuid,
      expectedTaskVersion: revision,
      note: z.string().max(16000),
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("issue.edit.review"),
      taskId: uuid,
      /** The drafting run whose recorded text the edit replaces. */
      runId: uuid,
      operationId: uuid,
      expectedTaskVersion: revision,
      title: z.string().trim().min(1).max(issueTitleLimit),
      body: z.string().max(issueBodyLimit).regex(/\S/),
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("issue.edit.confirm"),
      taskId: uuid,
      reviewId: uuid,
      expectedRevision: revision,
      materialHash: hash,
      decision: z.enum(["approved", "denied"]),
    })
    .strict(),
  // The key is the review's operation id: a send is one operation.
  z
    .object({
      ...base,
      type: z.literal("issue.edit.send"),
      taskId: uuid,
      reviewId: uuid,
      expectedTaskVersion: revision,
    })
    .strict(),
  // Publish a local task as a GitHub issue. The key of a review is the publication's id and its
  // `issue.create` operation id; confirm is the approval and send is one publication.
  z
    .object({
      ...base,
      type: z.literal("task.publish.review"),
      taskId: uuid,
      targetId: z.string().min(1).max(1100),
      expectedTaskVersion: revision,
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("task.publish.confirm"),
      taskId: uuid,
      reviewId: uuid,
      expectedRevision: revision,
      materialHash: hash,
      decision: z.enum(["approved", "denied"]),
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("task.publish.send"),
      taskId: uuid,
      reviewId: uuid,
      expectedTaskVersion: revision,
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("task.publish.link"),
      taskId: uuid,
      reviewId: uuid,
      issueNumber: revision,
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("task.publish.abandon"),
      taskId: uuid,
      reviewId: uuid,
    })
    .strict(),
  // Queues one read-only turn of the project lead on an open task that is not Ready.
  z
    .object({
      ...base,
      type: z.literal("task.draft-turn"),
      taskId: uuid,
      expectedVersion: revision,
      message: z.string().trim().min(1).max(16000),
    })
    .strict(),
  // Queues a refused-before-start request again at the current revisions.
  z
    .object({
      ...base,
      type: z.literal("task.start-again"),
      taskId: uuid,
      expectedVersion: revision,
      workId: z.string().min(1).max(512),
    })
    .strict(),
  // Replaces every assignment's conversation and queues a fresh first turn for the lead.
  z
    .object({
      ...base,
      type: z.literal("task.reset"),
      taskId: uuid,
      expectedVersion: revision,
    })
    .strict(),
  // Sets the task's absolute execution allowance; null removes it. Fenced on the
  // allowance version, which 'task get' reads, not the task version.
  z
    .object({
      ...base,
      type: z.literal("task.allowance.set"),
      taskId: uuid,
      expectedAllowanceVersion: z.number().int().nonnegative().safe(),
      total: z.number().int().nonnegative().safe().nullable(),
    })
    .strict(),
  // Optional fence: Stop and Resume act on a hold, so an unrelated edit must not block them.
  z
    .object({
      ...base,
      type: z.literal("task.stop"),
      taskId: uuid,
      expectedVersion: revision.optional(),
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("task.resume"),
      taskId: uuid,
      expectedVersion: revision.optional(),
    })
    .strict(),
  // No fence or evidence: cab re-establishes the Git identity itself (ADR-1032).
  z
    .object({
      ...base,
      type: z.literal("task.workspace.recheck"),
      taskId: uuid,
    })
    .strict(),
  // A generation fence, not safety evidence: cab derives every removal check itself.
  z
    .object({
      ...base,
      type: z.literal("task.workspace.remove"),
      taskId: uuid,
      /** The workspace the operator confirmed; a later one is never removed by this command. */
      workspaceId: uuid,
    })
    .strict(),
  // Recovery: the inner service command plus its assignment scope.
  z
    .object({
      ...base,
      type: z.literal("recovery.release"),
      ...releaseBodySchema.shape,
    })
    .strict(),
  // Bound to the leftover listing the operator read: a changed listing is refused.
  z
    .object({
      ...base,
      type: z.literal("recovery.retire"),
      taskId: uuid,
      digest: hash,
      reason: z.string().trim().min(1).max(2000),
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("drafting.start"),
      runId: uuid,
      projectId: uuid,
      /** The composer's brief limit. */
      idea: z.string().min(1).max(16000),
    })
    .strict(),
  z.object({ ...base, type: z.literal("drafting.stop"), runId: uuid }).strict(),
  z
    .object({
      ...base,
      type: z.literal("drafting.settle"),
      runId: uuid,
      disposition: z.enum(["accept", "discard"]),
    })
    .strict(),
  z
    .object({
      ...domainBase,
      type: z.literal("project.archive"),
      expectedVersion: revision,
    })
    .strict(),
  z
    .object({
      ...domainBase,
      type: z.literal("project.restore"),
      expectedVersion: revision,
    })
    .strict(),
  z
    .object({
      ...domainBase,
      type: z.literal("project.reasoning.delete"),
      expectedVersion: revision,
      confirmed: z.literal(true),
    })
    .strict(),
  z
    .object({
      ...domainBase,
      type: z.literal("project.delete"),
      expectedVersion: revision,
      confirmationName: z.string().min(1).max(512),
      previewDigest: hash,
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("inbox.dismiss"),
      itemId: z.string().min(1).max(128),
      expectedRevision: revision,
      note: z.string().max(4096).optional(),
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("inbox.restore"),
      itemId: z.string().min(1).max(128),
      expectedRevision: revision,
    })
    .strict(),
]);
export const configurationReceiptSchema = z
  .object({
    kind: z.literal("configuration"),
    key: uuid,
    recorded: z.literal(true),
    result: z.discriminatedUnion("commandType", [
      z
        .object({
          commandType: z.enum(["project.archive", "project.restore"]),
          resourceId: uuid,
          version: revision,
          archived: z.boolean(),
          paused: z.literal(true),
        })
        .strict(),
      z
        .object({
          commandType: z.literal("project.delete"),
          resourceId: uuid,
          deletedAt: z.string().datetime(),
        })
        .strict(),
      z
        .object({
          commandType: z.enum([
            "project.create",
            "project.configure",
            "project.reasoning.delete",
          ]),
          resourceId: uuid,
          version: revision,
          paused: z.boolean(),
          leadProfileId: uuid.nullable(),
          instructionsRevision: revision,
        })
        .strict(),
      z
        .object({
          commandType: z.enum(["profile.create", "profile.configure"]),
          resourceId: uuid,
          version: revision,
          revoked: z.boolean(),
        })
        .strict(),
      z
        .object({
          commandType: z.literal("permitted-agents.configure"),
          resourceId: uuid,
          version: revision,
        })
        .strict(),
      z
        .object({
          commandType: z.literal("delivery.configure"),
          resourceId: uuid,
          version: revision,
          credentialConfigured: z.boolean(),
        })
        .strict(),
      z
        .object({
          commandType: z.literal("status-mapping.configure"),
          resourceId: uuid,
          version: revision,
          mappedEventCount: z.number().int().min(0).max(4),
        })
        .strict(),
      z
        .object({
          commandType: z.literal("jira.configure"),
          resourceId: uuid,
          version: revision,
          selectionCount: time,
        })
        .strict(),
      z
        .object({
          commandType: z.literal("github.configure"),
          resourceId: uuid,
          version: revision,
          credentialConfigured: z.boolean(),
          selectionCount: time,
          /** Only receipts recorded before repository links moved to the project report it. */
          repositoryCount: time.optional(),
        })
        .strict(),
      z
        .object({
          commandType: z.literal("repositories.configure"),
          resourceId: uuid,
          version: revision,
          repositoryCount: time,
        })
        .strict(),
      z
        .object({
          commandType: z.literal("capacity.configure"),
          resourceId: z.literal("system:capacity"),
          globalLimit: revision,
          /** Absent on receipts recorded before lead slots and agent caps. */
          minimumLeadSlots: time.optional(),
          projectOverrides: z.record(uuid, revision),
          agentOverrides: z.record(uuid, revision).optional(),
        })
        .strict(),
      z
        .object({
          commandType: z.literal("discovery.configure"),
          resourceId: z.literal("system:discovery"),
          configured: z.boolean(),
        })
        .strict(),
      z
        .object({
          commandType: z.literal("code-host-credential.configure"),
          resourceId: z
            .string()
            .regex(/^system:code-host-credential:gitlab:[a-z0-9.-]{1,253}$/),
          configured: z.boolean(),
        })
        .strict(),
      z
        .object({
          commandType: z.literal("issue-tracker-credential.configure"),
          resourceId: z
            .string()
            .regex(/^system:issue-tracker-credential:jira:[a-z0-9.-]{1,253}$/),
          configured: z.boolean(),
        })
        .strict(),
      z
        .object({
          commandType: z.literal("claude-token.configure"),
          resourceId: z.literal("system:claude-token"),
          configured: z.boolean(),
        })
        .strict(),
      z
        .object({
          commandType: z.literal("getting-started.configure"),
          resourceId: z.literal("system:getting-started"),
          dismissed: z.boolean(),
        })
        .strict(),
      z
        .object({
          commandType: z.literal("runtime.configure"),
          resourceId: z.enum(["system:runtime:codex", "system:runtime:claude"]),
          harness: executionHarnessSchema,
          enabled: z.boolean(),
        })
        .strict(),
      z
        .object({
          commandType: z.literal("github.preview"),
          resourceId: uuid,
          selectionId: z.string().min(1).max(512),
          configVersion: revision,
          active: z.literal(true),
          alreadyActive: z.boolean().optional(),
        })
        .strict(),
      z
        .object({
          commandType: z.literal("github.place"),
          resourceId: uuid,
          projectId: uuid,
          version: revision,
        })
        .strict(),
    ]),
  })
  .strict();
export const runtimeSettingsSchema = envelope(
  z
    .object({
      /** Each execution runtime's setting and the tasks a disable would make wait. */
      runtimes: z.array(
        z
          .object({
            harness: executionHarnessSchema,
            enabled: z.boolean(),
            boundTasks: time,
          })
          .strict(),
      ),
      globalLimit: revision,
      globalUsage: time,
      /** Global slots held for lead turns, and lead turns now running. */
      minimumLeadSlots: time,
      leadUsage: time,
      /** Every unrevoked agent and any agent with a cap; usage counts all its turns. */
      agents: z.array(
        z
          .object({
            agent: z.object({ id: uuid, name: safeText }).strict(),
            limit: revision.nullable(),
            usage: time,
          })
          .strict(),
      ),
      projects: z.array(
        z
          .object({
            project: projectSummarySchema,
            /** Null when the project has no limit; usage counts non-lead turns only. */
            limit: revision.nullable(),
            usage: time,
            override: revision.nullable(),
            tasks: z.array(
              z
                .object({
                  taskId: uuid,
                  title: safeText,
                  paused: z.boolean(),
                  held: z.boolean(),
                  assignments: z.array(
                    z.object({ assignmentId: uuid, name: safeText }).strict(),
                  ),
                })
                .strict(),
            ),
          })
          .strict(),
      ),
    })
    .strict(),
);
export const assignmentRecoverySchema = envelope(
  z
    .object({
      assignment: assignmentSchema,
      taskId: uuid,
      project: projectSummarySchema,
      execution: taskSchema.shape.data.shape.execution,
      lead: taskSchema.shape.data.shape.lead,
      taskHold: taskSchema.shape.data.shape.taskHold,
      held: z.boolean(),
      holds: recoveryHolds,
      evidenceAvailable: z.boolean(),
      omittedCount: time,
      records: z.array(assignmentRecoveryRecordSchema).max(20),
    })
    .strict(),
);
/** Closed reasons a recovery path is not currently eligible; advisory, the service decides. */
export const recoveryBlockerSchema = z.enum([
  ...boundTurnRecoveryBlockers,
  "not-held",
  "ownership-released",
  "context-unavailable",
  "witness-missing",
  "other-witness",
  "already-reconciled",
  "identity-withheld",
  "thread-bound",
  "turn-bound",
  "independent-hold",
  "project-archived",
  "task-held",
  "unresolved-execution",
]);
// Every release blocker is a reportable recovery blocker.
releaseBlockers satisfies readonly z.infer<typeof recoveryBlockerSchema>[];
export const recoveryPathSchema = z.enum(recoveryPaths);
const boundedText = z.string().max(4000);
/** Exact recovery identity of one assignment's generations, with advisory eligibility. */
export const recoveryOptionsSchema = envelope(
  z
    .object({
      assignmentId: uuid,
      requestRefusal: requestRefusalSchema.nullable().optional(),
      taskId: uuid,
      projectId: uuid,
      assignmentVersion: revision,
      conversationRevision: revision,
      held: z.boolean(),
      holds: recoveryHolds,
      evidenceAvailable: z.boolean(),
      omittedCount: time,
      /** Exact strings withheld because redaction changed them or was unavailable. */
      gaps: z.array(z.enum(["content-redacted", "redaction-unavailable"])),
      /** Start again for this assignment: a released held turn or a request refused before it ran. */
      restart: z
        .object({
          eligible: z.boolean(),
          blockedBy: z.array(
            z.union([startAgainReasonSchema, z.literal("other-assignment")]),
          ),
          /** A held turn cab interrupted; `releasesBy` is when its quiet period ends unless activity continues. */
          releasePending: z
            .object({
              workId: z.string().max(512),
              interruptState: z.enum([
                "pending",
                "acknowledged",
                "failed",
                "unbound",
              ]),
              releasesBy: time,
            })
            .strict()
            .nullable(),
        })
        .strict(),
      records: z
        .array(
          z
            .object({
              workId: z.string().max(512).nullable(),
              generation: z
                .object({
                  workRevision: revision.nullable(),
                  requestSequence: revision,
                })
                .strict(),
              intentState: assignmentRecoveryRecordSchema.shape.intentState,
              requestState: assignmentRecoveryRecordSchema.shape.requestState,
              holds: recoveryHolds,
              observations: z
                .array(recoveryObservationSchema)
                .max(recoveryObservationSchema.options.length),
              process: z
                .object({
                  processId: boundedText,
                  processStartedAt: boundedText,
                  bootId: boundedText,
                })
                .strict()
                .nullable(),
              threadId: boundedText.nullable(),
              turnId: boundedText.nullable(),
              retainedReason: boundedText.nullable(),
              writerSequence: revision.nullable(),
              conversationRevision: revision.nullable(),
              predecessor: z
                .object({ workId: boundedText, threadId: boundedText })
                .strict()
                .nullable(),
              witnesses: z
                .object({
                  preTurn: z
                    .object({
                      id: uuid,
                      source: z.enum(["runtime", "operator-adopted"]),
                    })
                    .strict()
                    .nullable(),
                  noTurn: z.object({ id: uuid }).strict().nullable(),
                })
                .strict(),
              receiptRecorded: z.boolean(),
              workspace: z.enum(["preserved", "reconciled", "unknown"]),
              paths: z
                .array(
                  z
                    .object({
                      path: recoveryPathSchema,
                      eligible: z.boolean(),
                      blockedBy: z.array(recoveryBlockerSchema),
                    })
                    .strict(),
                )
                .max(5),
            })
            .strict(),
        )
        .max(20),
    })
    .strict(),
);
export const sourceObservationSchema = envelope(
  z
    .object({
      projects: z.array(
        z
          .object({
            projectId: uuid,
            /** Absent for GitHub. A Jira project reports no GitHub credential. */
            tracker: z.literal("jira").optional(),
            credential: sourceCredentialStatusSchema.optional(),
            readiness: readinessRuleViewSchema,
            selections: z.array(
              z
                .object({
                  selectionId: safeText,
                  state: z.enum([
                    "complete",
                    "partial",
                    "never",
                    "unavailable",
                  ]),
                  credentialReason: sourceCredentialReasonSchema
                    .nullable()
                    .optional(),
                  lastAttemptAt: z.string().nullable(),
                  lastSuccessfulAt: z.string().nullable(),
                  counts: selectionCountsSchema.nullable(),
                  /** Optional so older services still parse; absent means not reported. */
                  projectFields: selectionProjectFieldsSchema.optional(),
                })
                .strict(),
            ),
          })
          .strict(),
      ),
    })
    .strict(),
);
/**
 * Plugins installed and enabled in Claude Code or Codex on the service host, as the profile
 * editor offers them: no path. `status` says whether each tool's records were read.
 */
const installedToolStatusSchema = z.enum(["available", "none", "unreadable"]);
export const installedPluginsSchema = envelope(
  z
    .object({
      plugins: z
        .array(
          z
            .object({
              plugin: installedPluginRefSchema,
              tool: z.enum(["claude", "codex"]),
              name: z.string().min(1).max(128),
              /** Whether it has a Claude manifest, so a Claude profile can enable it. */
              claude: z.boolean(),
              /** `claude` when the Claude CLI loads that skill too. */
              skills: z
                .array(
                  z
                    .object({ name: skillNameSchema, claude: z.boolean() })
                    .strict(),
                )
                .min(1)
                .max(256),
            })
            .strict(),
        )
        .max(256),
      global: z
        .object({
          status: z.enum(["available", "missing", "unreadable"]),
          skills: z
            .array(
              z
                .object({ name: skillNameSchema, available: z.boolean() })
                .strict(),
            )
            .max(2000),
        })
        .strict(),
      status: z
        .object({
          claude: installedToolStatusSchema,
          codex: installedToolStatusSchema,
        })
        .strict(),
    })
    .strict(),
);
export type InstalledPlugins = z.infer<typeof installedPluginsSchema>["data"];
export const profileConfigurationSchema = envelope(
  z
    .object({
      profile: profileSummarySchema,
      instructionPresent: z.boolean(),
      instructionRevision: revision,
      capabilities: safeText,
      runtime: profileRuntimeSchema,
      /** Historical selections, retained for compatibility; native configuration controls execution. */
      skills: profileSkillsSchema,
    })
    .strict(),
);
/** The GitHub status mapping with what its editor needs: the Project selections. */
const githubStatusMappingViewSchema = z
  .object({
    version: revision,
    availability: z.enum(["available", "unavailable"]),
    mapping: githubStatusMappingSchema.nullable(),
    selections: z
      .array(
        z
          .object({ id: text, projectNodeId: text, active: z.boolean() })
          .strict(),
      )
      .max(30),
  })
  .strict();
/** The Jira status mapping: bound to the Jira source, with the names last observed for its statuses. */
const jiraStatusMappingViewSchema = z
  .object({
    tracker: z.literal("jira"),
    version: revision,
    availability: z.enum(["available", "unavailable"]),
    mapping: jiraStatusMappingSchema.nullable(),
    statusNames: z.record(text, text),
  })
  .strict();
export const statusMappingViewSchema = z.union([
  jiraStatusMappingViewSchema,
  githubStatusMappingViewSchema,
]);
export const projectConfigurationSchema = envelope(
  z
    .object({
      project: projectSummarySchema,
      profiles: z.array(profileSummarySchema),
      instructionsRevision: revision,
      instructionPresent: z.boolean(),
      /** Optional so older services still parse; absent means not reported. */
      diagnosticCapture: z.enum(["enhanced", "baseline"]).optional(),
      reasoningSummaries: z.boolean().optional(),
      commandNetworkAccess: z.boolean().optional(),
      localListening: z.boolean().optional(),
      sandbox: sandboxLevelSchema.optional(),
      /** The agents a task in the project may be given, besides its default agent. */
      permittedAgents: z
        .object({
          version: revision,
          candidateProfileIds: z.array(uuid),
        })
        .strict(),
      delivery: deliveryConfigurationSchema.optional(),
      placements: z.array(
        z
          .object({
            taskId: uuid,
            projectId: uuid,
            version: revision,
            title: safeText,
            choices: z.array(projectSummarySchema),
          })
          .strict(),
      ),
      /** Optional so older services still parse; absent means not reported. */
      statusMapping: statusMappingViewSchema.optional(),
      repositories: z
        .object({
          version: revision,
          links: z.array(
            z.discriminatedUnion("codeHost", [
              z
                .object({
                  repositoryId: safeText,
                  codeHost: z.literal("github"),
                  host: z.literal("github.com").nullable(),
                  ref: safeText,
                  ...linkBaseReadback,
                  /** The verified `owner/name`, display only; absent from older services, null when none is verified or disclosable. */
                  name: safeText.optional(),
                  savedRow: savedConfigurationRowSchema.optional(),
                })
                .strict(),
              z
                .object({
                  repositoryId: safeText,
                  codeHost: z.literal("gitlab"),
                  host: z.string().min(1).max(253).nullable(),
                  ref: safeText,
                  ...linkBaseReadback,
                  savedRow: savedConfigurationRowSchema.optional(),
                })
                .strict(),
            ]),
          ),
        })
        .strict(),
      source: z
        .object({
          version: revision,
          /** Absent for GitHub; Jira's instance is empty before setup, null when withheld, otherwise its site. */
          tracker: z.literal("jira").optional(),
          instance: safeText.optional(),
          credentialConfigured: z.boolean(),
          credential: sourceCredentialStatusSchema.optional(),
          selections: z.array(
            z
              .object({
                id: safeText,
                kind: z.enum(["repository", "search", "project", "jql"]),
                descriptor: safeText,
                active: z.boolean(),
                savedRow: savedConfigurationRowSchema.optional(),
              })
              .strict(),
          ),
          readiness: readinessRuleViewSchema,
          closedIssues: closedIssuesSchema,
        })
        .strict(),
    })
    .strict(),
);
/**
 * Exact private text for one project, readable only by a signed-in web session.
 * Never reuse these schemas in a configuration read, list or CLI output.
 */
export const projectPrivateValuesSchema = envelope(
  z
    .object({
      project: z
        .object({
          version: revision,
          instructionsRevision: revision,
          instructions: text,
        })
        .strict(),
      source: z
        .object({
          version: revision,
          searches: z.array(z.object({ id: text, query: text }).strict()),
          /** A Jira project's selections; empty for GitHub. */
          jql: z.array(z.object({ id: text, jql: text }).strict()).optional(),
        })
        .strict(),
      repositories: z
        .object({
          version: revision,
          links: z.array(z.object({ repositoryId: text, path: text }).strict()),
        })
        .strict(),
    })
    .strict(),
);
/** Exact private instructions of one profile, readable only by a signed-in web session. */
export const profilePrivateValuesSchema = envelope(
  z
    .object({
      profile: z.object({ version: revision, instructions: text }).strict(),
    })
    .strict(),
);
export const questionReadSchema = z
  .object({
    data: z
      .object({
        taskId: uuid,
        interactionId: uuid,
        requestingAssignmentId: uuid,
        conversationRevision: revision,
        revision,
        source: z.enum(["plain", "cab", "native"]),
        status: z.enum([
          "pending",
          "recorded",
          "stale",
          "cancelled",
          "offline",
          "unsupported",
          "unavailable",
        ]),
        form: questionFormSchema.nullable(),
        answers: questionAnswersSchema.nullable(),
        reason: safeText,
        deliveryState: safeText,
      })
      .strict(),
    observedAt: time,
  })
  .strict();
export type QuestionRead = z.infer<typeof questionReadSchema>;
export const taskInboxItemSchema = z
  .object({
    lifecycle: inboxLifecycleSchema.optional(),
    dismissible: z.boolean().optional(),
    id: z.string().min(1).max(128),
    kind: z.enum(["question", "approval", "intervention", "result-review"]),
    urgency: z.number().int().min(0).max(1),
    createdAt: time.nullable(),
    taskId: uuid,
    projectId: uuid,
    projectName: safeText,
    taskTitle: safeText,
    /** The agent the task holds. */
    agent: taskAgentSchema.nullable(),
    /** The task's priority, which orders Needs you, and who set it. */
    priority: taskPrioritySchema,
    prioritySetBy: z.enum(["agent", "operator"]).nullable(),
    requestingAssignmentId: uuid.nullable(),
    requesterName: safeText,
    interactionId: uuid.nullable(),
    revision: revision.nullable(),
    // The first question's label, cab's wording for a known delivery action kind or the
    // approval's exact action; null when withheld.
    headline: safeText,
    reason: safeText,
    attentionCode: attentionCodeSchema.nullable(),
    destination: z.string().max(512),
    evidence: z.string().max(512),
    conversation: z.string().max(512).nullable(),
  })
  .strict();
/**
 * A runtime whose automatic restarts are exhausted. Derived on every read from in-memory
 * restart state, never stored, and carries no task or project field.
 */
export const runtimeInboxItemSchema = z
  .object({
    lifecycle: inboxLifecycleSchema.optional(),
    dismissible: z.boolean().optional(),
    id: z.string().min(1).max(128),
    kind: z.literal("runtime"),
    urgency: z.literal(0),
    /** The wall time of exhaustion, equal to `since`. */
    createdAt: time,
    harness: executionHarnessSchema,
    since: time,
    headline: z.string().max(200),
    reason: z.string().max(200),
    lastFailure: runtimeRestartFailureSchema,
    attempts: z.array(runtimeRestartAttemptSchema).max(3),
    destination: z.string().max(512),
  })
  .strict();
/**
 * The installation's one workspace maintenance item: usage still over the disk cap after a pass,
 * or a workspace past its retention that cab refused to remove. It belongs to no project and is
 * not dismissible; it resolves once both conditions clear. Task names are resolved on each read.
 */
export const workspaceMaintenanceInboxItemSchema = z
  .object({
    lifecycle: inboxLifecycleSchema.optional(),
    dismissible: z.literal(false),
    id: z.literal(workspaceMaintenanceInboxId),
    kind: z.literal("workspace-maintenance"),
    urgency: z.literal(0),
    /** When this active episode began; a refresh keeps it. */
    createdAt: time,
    headline: z.string().max(200),
    reason: z.string().max(400),
    usage: z
      .object({ measuredBytes: count, capBytes: count })
      .strict()
      .nullable(),
    blockers: z
      .array(
        z
          .object({
            taskId: uuid,
            taskTitle: safeText,
            projectName: safeText,
            workspaceId: uuid,
            condition: z.enum(["disk-cap", "retention"]),
            reason: z.enum(workspaceMaintenanceReasons),
            reasonText: z.string().max(200),
            /** The task page; it never opens the removal confirmation. */
            destination: z.string().max(512),
          })
          .strict(),
      )
      .max(workspaceMaintenanceBlockerLimit),
    /** Blockers the pass found beyond those listed. */
    moreBlockers: count,
    destination: z.string().max(512),
  })
  .strict();
export const inboxItemSchema = z.union([
  taskInboxItemSchema,
  runtimeInboxItemSchema,
  workspaceMaintenanceInboxItemSchema,
]);
export const inboxReadSchema = z
  .object({
    data: z
      .object({
        items: z.array(inboxItemSchema).max(100),
        nextCursor: z.string().max(256).nullable(),
        complete: z.boolean(),
        unavailable: z.boolean(),
      })
      .strict(),
    observedAt: time,
  })
  .strict();
export type TaskInboxItem = z.infer<typeof taskInboxItemSchema>;
export type RuntimeInboxItem = z.infer<typeof runtimeInboxItemSchema>;
export type WorkspaceMaintenanceInboxItem = z.infer<
  typeof workspaceMaintenanceInboxItemSchema
>;
export type InboxItem = z.infer<typeof inboxItemSchema>;
// Fixed strict command envelope maxima; question JSON independently remains <=256 KiB.
export const questionCommandRawLimit =
  questionPayloadLimit +
  new TextEncoder().encode(
    JSON.stringify({
      type: "question.native.answer",
      key: "f".repeat(36),
      taskId: "f".repeat(36),
      interactionId: "f".repeat(36),
      expectedRevision: Number.MAX_SAFE_INTEGER,
      answers: {},
    }),
  ).byteLength -
  2;

export const commandReceiptSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("inbox"),
      key: uuid,
      recorded: z.literal(true),
      itemId: z.string(),
      revision,
      status: z.enum(["actionable", "dismissed"]),
    })
    .strict(),
  z
    .object({
      kind: z.literal("drafting"),
      key: uuid,
      recorded: z.literal(true),
      operation: z.enum(["start", "stop", "accept", "discard"]),
      runId: uuid,
      state: draftingStateSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("local-review-draft"),
      key: uuid,
      taskId: uuid,
      version: revision,
      state: z.enum(["editable", "discarded"]),
    })
    .strict(),
  z
    .object({
      kind: z.literal("local-review-anchor"),
      key: uuid,
      taskId: uuid,
      groupId: uuid,
      anchorIds: z.array(uuid).max(32),
      draftVersion: revision,
      state: z.literal("staged"),
    })
    .strict(),
  z
    .object({
      kind: z.literal("local-review-operation"),
      key: uuid,
      taskId: uuid,
      reviewId: uuid,
      state: z.enum(["prepared", "recorded", "rejected", "not-recorded"]),
      eventId: uuid.optional(),
      recipientAssignmentId: uuid.optional(),
      resumedLead: z.literal(true).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("native-question"),
      key: uuid,
      taskId: uuid,
      interactionId: uuid,
      revision,
      recorded: z.literal(true),
      deliveryState: z.literal("recorded"),
    })
    .strict(),
  z
    .object({
      kind: z.literal("review"),
      key: uuid,
      recorded: z.literal(true),
      taskId: uuid,
      operation: z.enum(["review.view", "delivery.refresh"]),
    })
    .strict(),
  configurationReceiptSchema,
  z
    .object({
      kind: z.literal("schedule"),
      key: uuid,
      recorded: z.literal(true),
      scheduleId: uuid,
      projectId: uuid,
      version: revision,
      state: z.enum(["active", "paused", "deleted"]),
    })
    .strict(),
  z
    .object({
      kind: z.literal("domain"),
      key: uuid,
      recorded: z.literal(true),
      result: z.union([
        z
          .object({
            id: uuid,
            projectId: uuid,
            version: revision,
            state: taskState,
            ready: z.boolean(),
          })
          .strict(),
        z
          .object({
            id: uuid,
            taskId: uuid,
            projectId: uuid,
            version: revision,
            profileRevision: revision,
            instructionsRevision: revision,
          })
          .strict(),
      ]),
    })
    .strict(),
  taskCommentReceiptSchema.extend({ recorded: z.literal(true) }).strict(),
  z
    .object({
      kind: z.literal("result-review"),
      key: uuid,
      recorded: z.literal(true),
      taskId: uuid,
      reviewId: uuid,
      revision,
      status: z.literal("responded"),
      response: z.enum(["reviewed", "feedback"]),
      /** The feedback delivered to the lead; null for a review marked without a note. */
      eventId: uuid.nullable(),
      recipientAssignmentId: uuid.nullable(),
      resumedLead: z.literal(true).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("coordination"),
      key: uuid,
      recorded: z.literal(true),
      eventId: uuid,
      taskId: uuid,
      recipientAssignmentId: uuid,
      eventType: z.string(),
      createdAt: time,
      resumedLead: z.literal(true).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("edit-review"),
      key: uuid,
      recorded: z.literal(true),
      taskId: uuid,
      reviewId: uuid,
      operationId: uuid,
      revision,
      materialHash: hash,
      decision: z.enum(["pending", "approved", "denied"]),
      /** What GitHub showed when the draft started, and what the edit would replace it with. */
      current: currentIssueTextSchema,
      proposed: issueTextSchema,
      target: z
        .object({ repositoryId: text, nodeId: text, number: revision })
        .strict(),
      taskVersion: revision,
      sourceId: uuid,
      sourceRevision: revision,
      sourceDigest: hash,
      policyVersion: revision,
    })
    .strict(),
  z
    .object({
      kind: z.literal("publication-review"),
      key: uuid,
      recorded: z.literal(true),
      taskId: uuid,
      reviewId: uuid,
      revision,
      materialHash: hash,
      decision: z.enum(["pending", "approved", "denied"]),
      /** The destination, named so the operator confirms where the issue is created. */
      repository: safeText,
      selectionKind: z.enum(["repository", "project", "search"]),
      /** The task text that becomes the issue, exactly as it will be sent. */
      title: z.string().max(issueTitleLimit),
      body: z.string().max(issueBodyLimit),
      labels: z.array(safeText),
      projectFields: publicationProjectFieldsSchema,
      /** Whether the new issue is added to a GitHub Project. */
      addsToProject: z.boolean(),
      predictedSelected: z.boolean(),
      predictedReady: z.boolean(),
      taskVersion: revision,
      policyVersion: revision,
    })
    .strict(),
  z
    .object({
      kind: z.literal("publication"),
      key: uuid,
      recorded: z.literal(true),
      taskId: uuid,
      publicationId: uuid,
      state: z.enum(publicationStates),
      issueNumber: revision.nullable(),
      steps: z
        .array(
          z
            .object({
              operationId: uuid,
              kind: z.enum([
                "issue.create",
                "project.item.add",
                "project.field",
              ]),
              state: publicationStepStateSchema,
              /** A failure GitHub allows retrying, with attempts left: the step waits for a retry. */
              retrying: z.boolean(),
              reason: safeText,
            })
            .strict(),
        )
        .max(24),
    })
    .strict(),
  z
    .object({
      kind: z.literal("comment-review"),
      key: uuid,
      recorded: z.literal(true),
      taskId: uuid,
      reviewId: uuid,
      operationId: uuid,
      revision,
      materialHash: hash,
      decision: z.enum(["pending", "approved", "denied"]),
      body: safeText,
      target: z
        .object({ repositoryId: text, nodeId: text, number: revision })
        .strict(),
      taskVersion: revision,
      sourceId: uuid,
      sourceRevision: revision,
      sourceDigest: hash,
      policyVersion: revision,
    })
    .strict(),
  z
    .object({
      kind: z.literal("delivery-settlement"),
      key: uuid,
      recorded: z.literal(true),
      taskId: uuid,
      decision: z.enum(["accepted", "closed"]),
      revision,
    })
    .strict(),
  z
    .object({
      kind: z.literal("delivery"),
      key: uuid,
      recorded: z.literal(true),
      taskId: uuid,
      operationId: uuid,
      state: z.enum([
        "prepared",
        "attempting",
        "uncertain",
        "confirmed-success",
        "confirmed-failure",
        "denied",
      ]),
      reason: safeText,
    })
    .strict(),
  z
    .object({
      kind: z.literal("draft-turn"),
      key: uuid,
      recorded: z.literal(true),
      taskId: uuid,
      leadAssignmentId: uuid,
      workId: z.string().min(1).max(512),
    })
    .strict(),
  z
    .object({
      kind: z.literal("start-again"),
      key: uuid,
      recorded: z.literal(true),
      taskId: uuid,
      assignmentId: uuid,
      refusedWorkId: z.string().min(1).max(512),
      workId: z.string().min(1).max(512),
    })
    .strict(),
  z
    .object({
      kind: z.literal("task-allowance"),
      key: uuid,
      recorded: z.literal(true),
      taskId: uuid,
      previousTotal: z.number().int().nonnegative().safe().nullable(),
      total: z.number().int().nonnegative().safe().nullable(),
      version: revision,
      charged: z.number().int().nonnegative().safe(),
      remaining: z.number().int().nonnegative().safe().nullable(),
      overBy: z.number().int().nonnegative().safe().nullable(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("task-reset"),
      key: uuid,
      recorded: z.literal(true),
      taskId: uuid,
      leadAssignmentId: uuid,
      workId: z.string().min(1).max(512),
      conversations: z.array(
        z.object({ assignmentId: uuid, revision }).strict(),
      ),
    })
    .strict(),
  z
    .object({
      kind: z.literal("task-cancel"),
      key: uuid,
      recorded: z.literal(true),
      taskId: uuid,
      cancellationRequested: z.number().int().nonnegative().safe(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("task-stop"),
      key: uuid,
      recorded: z.literal(true),
      taskId: uuid,
      /** Active executions asked to stop; cancellation itself is best-effort. */
      cancellationRequested: z.number().int().nonnegative().safe(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("task-resume"),
      key: uuid,
      recorded: z.literal(true),
      taskId: uuid,
      /** False when no operator Stop was in effect (a recorded no-op). */
      stopCleared: z.boolean(),
      requeued: z.number().int().nonnegative().safe(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("workspace-recheck"),
      key: uuid,
      recorded: z.literal(true),
      taskId: uuid,
      /** False when the workspace was already ready (a recorded no-op). */
      released: z.boolean(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("workspace-remove"),
      key: uuid,
      recorded: z.literal(true),
      taskId: uuid,
      workspaceId: uuid,
      /** The maintenance operation that removed it, for reconciliation. */
      operationId: uuid,
      removedAt: time,
      /** What made each repository safe to remove: its pushed task branch or its untouched base. */
      repositories: z.array(
        z
          .object({
            repositoryId: z.string().min(1).max(512),
            kind: z.enum(["pushed", "base"]),
            commit: z.string().regex(/^[0-9a-f]{40}$/),
          })
          .strict(),
      ),
    })
    .strict(),
  z
    .object({
      kind: z.literal("recovery-adoption"),
      key: uuid,
      recorded: z.literal(true),
      path: z.enum(["pre-turn-adopt", "no-turn-adopt"]),
      assignmentId: uuid,
      workId: z.string().min(1).max(512),
      witnessId: uuid,
    })
    .strict(),
  z
    .object({
      kind: z.literal("recovery-retire"),
      key: uuid,
      recorded: z.literal(true),
      taskId: uuid,
      digest: hash,
      requests: z
        .array(
          z
            .object({
              workId: z.string().min(1).max(512),
              assignmentId: uuid,
              reason: z.string().min(1).max(4096),
            })
            .strict(),
        )
        .max(1000),
      holds: z.array(leftoverHoldItemSchema).max(1000),
    })
    .strict(),
  z
    .object({
      kind: z.literal("recovery-release"),
      key: uuid,
      recorded: z.literal(true),
      path: z.literal("release"),
      assignmentId: uuid,
      workId: z.string().min(1).max(512),
      refusalId: uuid,
    })
    .strict(),
  z
    .object({
      kind: z.literal("recovery-resolution"),
      key: uuid,
      recorded: z.literal(true),
      path: z.enum([
        "pre-turn-recover",
        "no-turn-recover",
        "bound-turn-recover",
      ]),
      assignmentId: uuid,
      workId: z.string().min(1).max(512),
      receiptId: uuid,
      state: z.literal("reconciled"),
    })
    .strict(),
  z
    .object({
      kind: z.literal("conversation-replacement"),
      key: uuid,
      recorded: z.literal(true),
      assignmentId: uuid,
      revision,
    })
    .strict(),
]);
export const apiErrorSchema = z
  .object({
    error: z
      .object({
        code: z.enum([
          "unauthenticated",
          "forbidden",
          "not-found",
          "method-not-allowed",
          "invalid-input",
          "unsupported-media",
          "body-too-large",
          "conflict",
          "unavailable",
          "redaction-limit",
          "command-outcome-unknown",
          "local-review-batch-too-large",
          "local-review-recipient-unavailable",
          "local-review-comment-anchor-required",
          "credential-invalid",
          "insufficient-scope",
          "runtime-executable-missing",
          "runtime-confirmation-required",
        ]),
        message: z.string().max(256),
        fieldPaths: z.array(z.string().max(128)).optional(),
        credentialReason: sourceCredentialReasonSchema.optional(),
      })
      .strict(),
  })
  .strict();
export type OperatorCommand = z.infer<typeof operatorCommandSchema>;
/** Exact source passed to `review.anchor.stage`; never a specimen or a later match. */
export type ReviewAnchorCandidate = z.infer<typeof reviewAnchorSelectionSchema>;
export type CommandReceipt = z.infer<typeof commandReceiptSchema>;
export type Workspace = z.infer<typeof workspaceSchema>;
export type WorkspaceComparisonRead = z.infer<
  typeof workspaceComparisonReadSchema
>;
export type TaskRead = z.infer<typeof taskSchema>;
export type Execution = z.infer<typeof executionSchema>;
export type Session = z.infer<typeof sessionSchema>;

const githubSegment = z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/);
/**
 * The Claude subscription token reference: booleans and a closed state only, never the
 * reference name or value. `restart-required`: configured after the service started.
 */
export const claudeTokenStatusSchema = envelope(
  z
    .object({
      configured: z.boolean(),
      available: z.boolean(),
      state: z.enum([
        "not-configured",
        "missing-value",
        "restart-required",
        "available",
      ]),
    })
    .strict(),
);
/**
 * Installation discovery credential: whether a reference is set, its kind and whether it
 * resolves, plus the detected GitHub CLI logins. Never the variable name or a token.
 */
export const discoveryStatusSchema = envelope(
  z
    .object({
      configured: z.boolean(),
      available: z.boolean(),
      source: z.enum(["env", "gh"]).nullable(),
      gh: ghLoginStateSchema,
      /** The login a new project's `gh:github.com` source would use; status only. */
      sourceGh: ghLoginStateSchema,
    })
    .strict(),
);
export type DiscoveryStatus = z.infer<typeof discoveryStatusSchema>;
export const discoveryUnavailableReasons = [
  "unconfigured",
  "missing-credential",
  "unauthorized",
  "forbidden",
  "rate-limited",
  "unreadable",
  "gh-not-installed",
  "gh-not-signed-in",
  "gh-unreadable",
] as const;
const discoveryUnavailable = z
  .object({
    state: z.literal("unavailable"),
    reason: z.enum(discoveryUnavailableReasons),
  })
  .strict();
const discoveryRead = <T extends z.ZodRawShape>(shape: T) =>
  envelope(
    z.discriminatedUnion("state", [
      z
        .object({ state: z.literal("ready"), truncated: z.boolean(), ...shape })
        .strict(),
      discoveryUnavailable,
    ]),
  );
/** Why a GitLab credential or discovery read is unavailable; never a message or token. */
export const gitLabCredentialReasons = [
  "missing-credential",
  "glab-not-installed",
  "glab-not-signed-in",
  "glab-unreachable",
  "glab-unreadable",
  "unauthorized",
  "forbidden",
  "rate-limited",
  "unreachable",
  "unreadable",
] as const;
const gitLabCredentialBase = {
  codeHost: z.literal("gitlab"),
  host: gitLabHostSchema,
  /** The kind only: an `env:` reference's variable name is never disclosed. */
  kind: z.enum(["glab", "env"]),
  /** A `GITLAB_TOKEN`, `GITLAB_ACCESS_TOKEN` or `OAUTH_TOKEN` shadows a `glab` login. */
  glabOverridden: z.boolean(),
};
/** Installation GitLab credentials: kind, usability and the account, never a name or token. */
export const codeHostCredentialsSchema = envelope(
  z
    .object({
      /** A running runtime inherited a GitLab credential; a service restart drops it. */
      restartRequired: z.boolean(),
      credentials: z
        .array(
          z.discriminatedUnion("state", [
            z
              .object({
                ...gitLabCredentialBase,
                state: z.literal("usable"),
                account: z.string().min(1).max(255),
              })
              .strict(),
            z
              .object({
                ...gitLabCredentialBase,
                state: z.literal("unavailable"),
                reason: z.enum(gitLabCredentialReasons),
              })
              .strict(),
          ]),
        )
        .max(1000),
    })
    .strict(),
);
/** Why a Jira site's credential is unusable; never a message or secret. */
export const jiraCredentialReasons = [
  "missing-credential",
  "site-invalid",
  "site-mismatch",
  "site-unreachable",
  "not-jira",
  "unauthorized",
] as const;
/** Installation Jira credentials: usability and the account, never a variable name or secret. */
export const issueTrackerCredentialsSchema = envelope(
  z
    .object({
      credentials: z
        .array(
          z
            .object({
              issueTracker: z.literal("jira"),
              instance: jiraInstanceSchema,
              usable: z.boolean(),
              account: z
                .object({
                  accountId: z.string().min(1).max(128),
                  displayName: safeText,
                })
                .strict()
                .nullable(),
              reason: z.enum(jiraCredentialReasons).nullable(),
            })
            .strict(),
        )
        .max(100),
    })
    .strict(),
);
/** Up to 20 issues a JQL query matches, read without saving anything. */
export const jiraPreviewSchema = envelope(
  z
    .object({
      matches: z
        .array(
          z
            .object({
              key: z.string().min(1).max(280),
              title: safeText,
              status: safeText,
            })
            .strict(),
        )
        .max(20),
      more: z.boolean(),
    })
    .strict(),
);
export const gitLabProjectsSchema = envelope(
  z.discriminatedUnion("state", [
    z
      .object({
        state: z.literal("ready"),
        truncated: z.boolean(),
        projects: z
          .array(
            z
              .object({
                repositoryId: gitLabRepositoryId,
                projectPath: gitLabProjectPathSchema,
                defaultBranch: z.string().min(1).max(255),
              })
              .strict(),
          )
          .max(1000),
      })
      .strict(),
    z
      .object({
        state: z.literal("unavailable"),
        reason: z.enum(["unconfigured", ...gitLabCredentialReasons]),
      })
      .strict(),
  ]),
);
export const discoveredRepositorySchema = z
  .object({
    repositoryId: z.string().min(1).max(512),
    owner: githubSegment,
    name: githubSegment,
    defaultBranch: z.string().min(1).max(255),
  })
  .strict();
export const discoveryRepositoriesSchema = discoveryRead({
  repositories: z.array(discoveredRepositorySchema).max(1000),
});
export const discoveryBranchesSchema = discoveryRead({
  branches: z.array(z.string().min(1).max(255)).max(500),
});
export const discoveryLabelsSchema = discoveryRead({
  labels: z.array(z.string().min(1).max(255)).max(500),
});
const discoveredProjectSchema = z
  .object({
    projectNodeId: z.string().min(1).max(512),
    title: z.string().max(512),
    number: revision,
  })
  .strict();
export const discoveryProjectsSchema = discoveryRead({
  ownerLogin: githubSegment,
  linked: z.array(discoveredProjectSchema).max(100),
  owned: z.array(discoveredProjectSchema).max(100),
});
export const discoveryProjectFieldsSchema = discoveryRead({
  fields: z
    .array(
      z
        .object({
          fieldNodeId: z.string().min(1).max(512),
          name: z.string().max(512),
          options: z
            .array(
              z
                .object({
                  optionNodeId: z.string().min(1).max(512),
                  name: z.string().max(512),
                })
                .strict(),
            )
            .max(500),
        })
        .strict(),
    )
    .max(100),
});
export const folderListRequestSchema = z
  .object({ path: z.string().min(1).max(4096) })
  .strict();
/**
 * The service's home folder for Add Claude's suggested token path, or null when it is
 * unusable. Session-only: local-path data that no bearer credential may read.
 */
export const setupHomeSchema = envelope(
  z.object({ home: z.string().min(1).max(4096).nullable() }).strict(),
);
export const folderListingSchema = envelope(
  z
    .object({
      /** Home-relative (`~` or `~/…`); never an absolute path. */
      path: z.string().min(1).max(4096),
      parent: z.string().min(1).max(4096).nullable(),
      entries: z
        .array(
          z
            .object({
              name: z.string().min(1).max(255),
              kind: z.enum(["folder", "git"]),
              /** `owner/name` of a `github.com` origin, else null. */
              origin: z.string().max(201).nullable(),
              branch: z.string().max(255).nullable(),
            })
            .strict(),
        )
        .max(200),
      truncated: z.boolean(),
    })
    .strict(),
);
export const repositoryVerificationReasons = [
  "path-invalid",
  "not-checkout",
  "origin-missing",
  "origin-provider",
  "origin-mismatch",
  "ref-unavailable",
  "unreadable",
] as const;
export const checkoutVerifyRequestSchema = z
  .object({
    path: z.string().trim().min(1).max(4096),
    repository: z.discriminatedUnion("codeHost", [
      z
        .object({
          codeHost: z.undefined().optional(),
          owner: githubSegment,
          name: githubSegment,
        })
        .strict(),
      z
        .object({
          codeHost: z.literal("gitlab"),
          host: gitLabHostSchema,
          projectPath: gitLabProjectPathSchema,
        })
        .strict(),
    ]),
    ref: setupRepositorySchema.shape.ref,
  })
  .strict();
export const checkoutVerificationSchema = envelope(
  z.discriminatedUnion("state", [
    z
      .object({
        state: z.literal("verified"),
        origin: z.string().max(201),
        branch: z.string().max(255).nullable(),
      })
      .strict(),
    z
      .object({
        state: z.literal("rejected"),
        reason: z.enum(repositoryVerificationReasons),
        origin: z.string().max(201).nullable(),
      })
      .strict(),
  ]),
);
export type DiscoveryUnavailableReason =
  (typeof discoveryUnavailableReasons)[number];
export type RepositoryVerificationReason =
  (typeof repositoryVerificationReasons)[number];
export type FolderListing = z.infer<typeof folderListingSchema>;
export type CheckoutVerification = z.infer<typeof checkoutVerificationSchema>;

export const operatorCredentialScopeSchema = z.enum(["read", "read-write"]);
export const operatorCredentialNameSchema = z
  .string()
  .min(1)
  .max(64)
  .refine(
    (value) =>
      ![...value].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127),
  );
export const operatorCredentialSchema = z
  .object({
    id: uuid,
    name: operatorCredentialNameSchema,
    scope: operatorCredentialScopeSchema,
    createdAt: time,
    expiresAt: time,
    lastUsedAt: time.nullable(),
    revokedAt: time.nullable(),
    replacesId: uuid.nullable(),
    state: z.enum(["active", "expired", "revoked"]),
  })
  .strict();
export type OperatorCredential = z.infer<typeof operatorCredentialSchema>;
export const operatorCredentialListSchema = envelope(
  z
    .object({ credentials: z.array(operatorCredentialSchema).max(1000) })
    .strict(),
);
export const operatorCredentialIssueRequestSchema = z
  .object({
    name: operatorCredentialNameSchema,
    scope: operatorCredentialScopeSchema,
    expiresInDays: z.number().int().min(1).max(90).optional(),
  })
  .strict();
/** Capture groups: credential id, secret. */
export const OPERATOR_CREDENTIAL_TOKEN_PATTERN =
  /^ens_([0-9a-f-]{36})_([A-Za-z0-9_-]{43})$/;
export const operatorCredentialTokenSchema = z
  .string()
  .regex(OPERATOR_CREDENTIAL_TOKEN_PATTERN);
export const operatorCredentialIssuedSchema = z
  .object({
    credential: operatorCredentialSchema,
    token: operatorCredentialTokenSchema,
  })
  .strict();
/** Push subscription label: 1 to 64 characters, no control characters. */
export const pushSubscriptionLabelSchema = z
  .string()
  .min(1)
  .max(64)
  .refine((value) => !/[\p{Cc}\u2028\u2029]/u.test(value));
/** The browser's PushSubscription JSON. Hosts, key lengths and curve points are checked server-side. */
export const pushSubscribeRequestSchema = z
  .object({
    endpoint: z.string().min(1).max(2048),
    keys: z
      .object({
        p256dh: z.string().min(1).max(128),
        auth: z.string().min(1).max(64),
      })
      .strict(),
    label: pushSubscriptionLabelSchema,
  })
  .strict();
export const pushRevokedReasonSchema = z.enum([
  "operator",
  "gone",
  "key-changed",
]);
export const pushFailureSchema = z.enum(["rejected", "unavailable", "timeout"]);
/** Metadata only: never the endpoint, p256dh or auth. */
export const pushSubscriptionSchema = z
  .object({
    id: uuid,
    label: pushSubscriptionLabelSchema,
    serviceHost: z.string().min(1).max(253),
    endpointDigest: z.string().regex(/^[a-f0-9]{64}$/),
    createdAt: time,
    lastSuccessAt: time.nullable(),
    lastFailure: pushFailureSchema.nullable(),
    state: z.enum(["active", "revoked"]),
    revokedAt: time.nullable(),
    revokedReason: pushRevokedReasonSchema.nullable(),
  })
  .strict();
export type PushSubscriptionRecord = z.infer<typeof pushSubscriptionSchema>;
export const pushNotificationsReadSchema = envelope(
  z
    .object({
      available: z.boolean(),
      publicKey: z
        .string()
        .regex(/^[A-Za-z0-9_-]{87}$/)
        .nullable(),
      subscriptions: z.array(pushSubscriptionSchema).max(100),
    })
    .strict(),
);
export const pushSubscriptionResultSchema = z
  .object({ subscription: pushSubscriptionSchema })
  .strict();
export const pushTestOutcomeSchema = z.enum([
  "sent",
  "gone",
  "rejected",
  "unavailable",
  "timeout",
]);
export const pushTestResultSchema = z
  .object({ outcome: pushTestOutcomeSchema })
  .strict();
export const cliIdentitySchema = z
  .object({
    accessMode: z.enum(["token", "local"]).optional(),
    apiVersion: z.number().int().positive().safe(),
    capabilities: z.array(z.string().max(64)).max(64),
    service: z
      .object({ installationId: uuid, origin: z.string().max(2048) })
      .strict(),
    credential: z
      .object({
        id: uuid,
        name: operatorCredentialNameSchema,
        scope: operatorCredentialScopeSchema,
        createdAt: time,
        expiresAt: time.nullable(),
      })
      .strict(),
  })
  .strict();
export type CliIdentity = z.infer<typeof cliIdentitySchema>;
/** Capability families the CLI bearer API serves, in negotiation order. */
export const cliCapabilities = [
  "cli.identity",
  "task.read",
  "workspace.read",
  "task.list",
  "task.search",
  "task.records",
  "assignment.read",
  "instructions.read",
  "result.read",
  "artifact.read",
  "configuration.write",
  "operation.read",
  "capacity.read",
  "configuration.impact",
  "execution.read",
  "diagnostics.read",
  "task.write",
  "attention.read",
  "attention.write",
  "source.write",
  "delivery.write",
  "recovery.read",
  "recovery.write",
  "project.lifecycle",
] as const;
/** Assignments a profile or project change would affect, observed at read time. */
export const configurationImpactSchema = envelope(
  z
    .object({
      target: z
        .object({ kind: z.enum(["project", "profile"]), id: uuid })
        .strict(),
      assignments: z
        .array(
          z
            .object({
              assignmentId: uuid,
              taskId: uuid,
              projectId: uuid,
              profileId: uuid,
              state: z.enum([
                "pending",
                "running",
                "completed",
                "held",
                "withdrawn",
              ]),
              lead: z.boolean(),
              bound: z
                .object({
                  profileRevision: revision,
                  instructionsRevision: revision,
                })
                .strict(),
              current: z
                .object({
                  profileRevision: revision,
                  instructionsRevision: revision,
                })
                .strict(),
              stale: z
                .object({ profile: z.boolean(), instructions: z.boolean() })
                .strict(),
            })
            .strict(),
        )
        .max(200),
      total: z.number().int().nonnegative().safe(),
      truncated: z.boolean(),
      limit: z.number().int().min(1).max(200),
    })
    .strict(),
);
/** Commands whose receipts `GET /api/operator/operations` reads back. */
export const operationTypeSchema = z.enum([
  "inbox.dismiss",
  "inbox.restore",
  "profile.create",
  "profile.configure",
  "project.create",
  "project.configure",
  "project.reasoning.delete",
  "project.archive",
  "project.restore",
  "project.delete",
  "permitted-agents.configure",
  "delivery.configure",
  "capacity.configure",
  "runtime.configure",
  "assignment.apply",
  "github.configure",
  "jira.configure",
  "repositories.configure",
  "status-mapping.configure",
  "github.preview",
  "recovery.release",
  "recovery.retire",
  "recovery.pre-turn.adopt",
  "recovery.pre-turn.recover",
  "recovery.no-turn.adopt",
  "recovery.no-turn.recover",
  "recovery.bound-turn.recover",
  "recovery.conversation.replace",
  "task.comment.send",
  "task.workspace.remove",
]);
/** `project:<id>`, `profile:<id>`, `assignment:<id>`, `task:<id>`, `system:capacity` or `system:runtime:<harness>`; nothing else is a readable scope. */
export const operationScopeSchema = z
  .string()
  .regex(
    /^(?:(?:project|profile|assignment|task):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|system:capacity|system:runtime:(?:codex|claude))$/i,
  );
export const operationReadSchema = envelope(
  z.discriminatedUnion("state", [
    z
      .object({ state: z.literal("recorded"), receipt: commandReceiptSchema })
      .strict(),
    z.object({ state: z.literal("not-recorded") }).strict(),
  ]),
);
/** Instruction views are reconstructed from retained revisions, never a captured prompt. */
const instructionProvenanceSchema = z
  .object({
    source: z.literal("retained-revision-records"),
    reconstructed: z.literal(true),
    submittedPrompt: z.literal("not-captured"),
  })
  .strict();
export const instructionProvenance = {
  source: "retained-revision-records",
  reconstructed: true,
  submittedPrompt: "not-captured",
} as const;
export const instructionBodySchema = z
  .object({
    revision,
    state: z.enum(["available", "omitted"]),
    reason: z.literal("redaction-unavailable").nullable(),
    text: text.nullable(),
    redacted: z.boolean(),
  })
  .strict();
const profileInstructionBodySchema = instructionBodySchema
  .extend({
    name: safeText,
    capabilities: safeText,
    revoked: z.boolean(),
    runtime: profileRuntimeSchema,
  })
  .strict();
const instructionRevisionListSchema = z
  .array(
    z
      .object({ revision, current: z.boolean(), instructionChars: time })
      .strict(),
  )
  .max(128);
export const profileInstructionsSchema = envelope(
  z
    .object({
      summary: profileSummarySchema,
      currentRevision: revision,
      revisions: instructionRevisionListSchema,
      selected: profileInstructionBodySchema,
      provenance: instructionProvenanceSchema,
    })
    .strict(),
);
export const projectInstructionsSchema = envelope(
  z
    .object({
      summary: projectSummarySchema,
      currentRevision: revision,
      revisions: instructionRevisionListSchema,
      selected: instructionBodySchema,
      provenance: instructionProvenanceSchema,
    })
    .strict(),
);
const instructionPairSchema = z
  .object({
    profile: profileInstructionBodySchema,
    project: instructionBodySchema,
  })
  .strict();
const instructionComparisonSchema = z
  .object({ sameRevision: z.boolean(), sameContent: z.boolean().nullable() })
  .strict();
export const assignmentInstructionsSchema = envelope(
  z
    .object({
      assignmentId: uuid,
      taskId: uuid,
      projectId: uuid,
      profileId: uuid,
      bound: instructionPairSchema,
      current: instructionPairSchema,
      comparison: z
        .object({
          profile: instructionComparisonSchema,
          project: instructionComparisonSchema,
          boundIsCurrent: z.boolean(),
        })
        .strict(),
      execution: z
        .object({
          workId: z.string().min(1),
          requestSequence: revision,
          profileRevision: revision,
          instructionsRevision: revision,
          matchesBound: z.boolean(),
        })
        .strict()
        .nullable(),
      provenance: instructionProvenanceSchema,
    })
    .strict(),
);
export const assignmentDetailSchema = envelope(
  assignmentSchema
    .extend({
      taskId: uuid,
      projectId: uuid,
      taskVersion: revision,
      lead: z.boolean(),
      execution: executionSchema,
    })
    .strict(),
);
/** Work ids are opaque service identifiers, never paths. */
export const workIdSchema = z.string().regex(/^[A-Za-z0-9._:-]{1,256}$/);
const diagnosticGapCodeSchema = z.enum([
  "capture-baseline",
  "capture-failed",
  "capture-interrupted",
  "input-failed",
  "size-limit",
  "redaction-unavailable",
  "execution-limit",
  "item-limit",
  "expired",
  "evicted",
  "late-event",
  "early-buffer-limit",
  "unsupported-event",
]);
const diagnosticGapSchema = z
  .object({
    code: diagnosticGapCodeSchema,
    count: z.number().int().nonnegative().safe(),
    bytes: z.number().int().nonnegative().safe(),
    firstAt: time,
    lastAt: time,
  })
  .strict();
/** `captured` (enhanced), `baseline`, or `not-captured` (no capture row). */
const captureStateSchema = z.enum(["captured", "baseline", "not-captured"]);
const executionSummarySchema = z
  .object({
    workId: workIdSchema,
    requestSequence: z.number().int().positive().safe(),
    taskId: uuid,
    projectId: uuid,
    assignmentId: uuid,
    state: z.enum(["queued", "active", "completed", "held"]),
    reason: safeText,
    capture: captureStateSchema,
    threadId: safeText,
    turnId: safeText,
    startedAt: time.nullable(),
    finishedAt: time.nullable(),
  })
  .strict();
export const executionListSchema = envelope(
  z
    .object({
      executions: z.array(executionSummarySchema).max(200),
      /** Pass as `before` for the next older page; null on the last page. */
      nextBefore: z.number().int().positive().safe().nullable(),
    })
    .strict(),
);
const skillPluginRecordSchema = z
  .object({
    name: z.string().max(128),
    skills: z.array(z.string().max(64)).max(32),
    digest: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
const settingEntrySchema = z
  .object({
    name: z.string().max(64),
    value: z.union([z.string().max(1024), z.null()]),
    source: z.enum(["service-admitted", "runtime-reported", "unknown"]),
  })
  .strict();
/** Capture coverage facts; observation is never claimed complete. */
const captureHealthSchema = z
  .object({
    mode: z.enum(["enhanced", "baseline"]).nullable(),
    eventSource: z.enum(["supported", "unsupported"]).nullable(),
    toolObservation: z.literal("incomplete"),
    reasoning: z.enum(["not-requested", "collected", "unavailable"]),
    gaps: z.array(diagnosticGapSchema),
    unrecorded: z.number().int().nonnegative().safe(),
  })
  .strict();
export const executionDetailSchema = envelope(
  z
    .object({
      execution: executionSummarySchema,
      identity: z
        .object({
          assignmentVersion: revision,
          instructionsRevision: revision,
          profileRevision: revision,
          conversationRevision: z.number().int().nonnegative().safe(),
          harness: executionHarnessSchema,
        })
        .strict()
        .nullable(),
      settings: z.array(settingEntrySchema).nullable(),
      /** The skill plugins the turn ran with, by digest; empty when it ran with none. */
      skillPlugins: z.array(skillPluginRecordSchema).max(17),
      counts: z
        .object({
          items: z.number().int().nonnegative().safe(),
          payloadBytes: z.number().int().nonnegative().safe(),
        })
        .strict(),
      health: captureHealthSchema,
    })
    .strict(),
);
const inputSegmentSchema = z
  .object({
    name: z.enum([
      "request",
      "role",
      "review-references",
      "project-instructions",
      "profile-instructions",
    ]),
    revision: revision.nullable(),
    /** False: the thread already held this revision, so the turn did not carry it. */
    sent: z.boolean(),
    state: z.enum(["available", "omitted"]),
    reason: diagnosticGapCodeSchema.nullable(),
    /** Up to 64 KiB captured; redaction markers can lengthen it. */
    text: z.string().max(140000).nullable(),
    redacted: z.boolean(),
  })
  .strict();
export const executionInputsSchema = envelope(
  z
    .object({
      workId: workIdSchema,
      capture: captureStateSchema,
      /** cab-supplied inputs as submitted; never the runtime's effective prompt. */
      provenance: z
        .object({
          source: z.enum(["captured-submission", "not-captured"]),
          effectivePrompt: z.literal("not-captured"),
        })
        .strict(),
      segments: z.array(inputSegmentSchema).max(8),
      submitted: z
        .object({ bytes: z.number().int().nonnegative().safe(), sha256: hash })
        .strict()
        .nullable(),
      /** Only when no instruction segment was captured: retained revisions instead. */
      reconstructed: z
        .object({
          provenance: instructionProvenanceSchema,
          profile: instructionBodySchema,
          project: instructionBodySchema,
        })
        .strict()
        .nullable(),
      comparison: z
        .object({
          instructions: z.array(
            z
              .object({
                name: z.enum(["project-instructions", "profile-instructions"]),
                boundRevision: revision,
                currentRevision: revision,
                sameRevision: z.boolean(),
                sameContent: z.boolean().nullable(),
              })
              .strict(),
          ),
          settings: z.array(
            z
              .object({
                name: z.string().max(64),
                captured: z.union([z.string().max(1024), z.null()]),
                current: z.union([z.string().max(1024), z.null()]),
                same: z.boolean().nullable(),
              })
              .strict(),
          ),
        })
        .strict()
        .nullable(),
    })
    .strict(),
);
const diagnosticItemSchema = z
  .object({
    reasoningSummary: reasoningSummarySchema.optional(),
    sequence: z.number().int().positive().safe(),
    kind: z.enum(["input", "setting", "runtime", "tool", "service"]),
    name: z.string().max(256),
    severity: z.enum(["info", "warn", "error"]),
    itemId: z.string().max(256).nullable(),
    state: z.enum(["available", "omitted"]),
    reason: diagnosticGapCodeSchema.nullable(),
    payload: z.unknown(),
    redacted: z.boolean(),
    createdAt: time,
  })
  .strict();
export const executionEventsSchema = envelope(
  z
    .object({
      workId: workIdSchema,
      capture: captureStateSchema,
      items: z.array(diagnosticItemSchema).max(200),
      /** Expired or evicted ranges after the cursor, plus other capture gaps. */
      gaps: z.array(
        diagnosticGapSchema.extend({
          maxPrunedSequence: z.number().int().nonnegative().safe(),
        }),
      ),
      /** The last returned sequence, or the request cursor when nothing was returned. */
      resumeAfter: z.number().int().nonnegative().safe(),
      more: z.boolean(),
      finished: z.boolean(),
      health: captureHealthSchema,
    })
    .strict(),
);

/** What the HTTP layer says of any `invalid-input` refusal that gave no sentence of its own. */
export const genericInvalidInputMessage = "Review the request fields.";
