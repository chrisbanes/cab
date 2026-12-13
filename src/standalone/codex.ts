import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import {
  boundedQuestionPayload,
  structuredAnswerDigest,
} from "../core/structured-questions.js";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { normalizePlan, type NormalizedPlan } from "./agent-plan.js";
import { resolveOnPath } from "./executable-path.js";
import {
  capTarget,
  changedPaths,
  mcpTarget,
  workspaceRoots,
} from "./tool-activity.js";
import {
  encodeNativeInputReply,
  nativeEndpointKey,
  parseNativeInputRequest,
  nativeInputRequestSchema,
  nativeInputEndpointIdentitySchema,
  nativeInputQualificationSchema,
  type NativeInputEndpointIdentity,
  type NativeInputReply,
  type NativeInputProtocolQualification,
  type RuntimeReplyIntent,
  type RuntimeUserInputOutcome,
  type RuntimeUserInputRequest,
} from "./native-input.js";
import { EventEmitter } from "node:events";
import { z } from "zod";
import { supportedRuntimeSettingsSchema } from "../core/execution-runtime.js";
import {
  codexAppsServer,
  toolSendsOrDeletes,
} from "../core/connector-tools.js";
import {
  type SandboxActionKind,
  type SandboxReviewIdentity,
  sandboxReviewRiskSchema,
  sandboxReviewStatusSchema,
} from "../core/sandbox-level.js";
import type { ExecutionHarness } from "./execution-harness.js";
import type {
  ExactExecutionIdentity,
  ExecutionInspection,
  RuntimeProcessIdentity,
} from "./recovery-types.js";
import { captureProcessIdentity } from "./termination.js";
import {
  McpGrantRefusedError,
  McpReviewOverriddenError,
  RuntimeRequestRejectedError,
} from "./pre-turn-failure.js";
import {
  ArchivedResumeRejectedError,
  archivedResumeRejectionSchema,
} from "./pre-turn-recovery.js";
import {
  PreviousHarnessHomeError,
  startedUnderPreviousHarnessHome,
  type RuntimeSafetyPort,
  type RuntimeTerminalEvidence,
  type RuntimeTerminalFailureEvidence,
  type RuntimeThreadQualification,
} from "./runtime-retention.js";

const rpc = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
});
const account = z.object({ account: z.object({ type: z.literal("chatgpt") }) });
const configuration = z.object({
  config: z
    .object({
      approval_policy: z.literal("never"),
      sandbox_mode: z.literal("workspace-write"),
    })
    .passthrough(),
});
// A plain object can't hold a `__proto__` key, so cab could neither scope nor check such a server
// or tool by name: a listing that offers one is refused.
const unscopableName = "__proto__";
const mcpServerPage = z.object({
  data: z.array(
    z.object({
      name: z.string().refine((name) => name !== unscopableName, {
        message: "An MCP server named __proto__ can't be scoped",
      }),
      pluginId: z.string().nullable(),
      tools: z
        .custom<Record<string, unknown>>(
          (tools) =>
            typeof tools === "object" &&
            tools !== null &&
            !Array.isArray(tools),
        )
        .refine((tools) => !Object.hasOwn(tools, unscopableName), {
          message: "An MCP tool named __proto__ can't be scoped",
        }),
    }),
  ),
  nextCursor: z.string().nullable(),
});
type McpServerInventory = z.infer<typeof mcpServerPage>["data"];

/** Servers a grant can never reach: a plugin's servers and Codex's apps server. */
const ungrantable = (server: McpServerInventory[number]) =>
  server.pluginId !== null || server.name === codexAppsServer;

/**
 * A granted server's tools as the App Server lists them (after the user's own tool lists), less
 * those that send or delete. The rule holds when the reviewer decides each call too: the live
 * probe did not show the reviewer refusing a steered call (#1876).
 */
const allowedTools = (server: McpServerInventory[number]) =>
  Object.keys(server.tools).filter((tool) => !toolSendsOrDeletes(tool));

/**
 * A granted server's approval mode when the reviewer decides each call: Codex asks for approval,
 * and the turn's `approvalsReviewer` sends the ask to auto-review.
 */
export const connectorReviewApprovalMode = "prompt";

/**
 * Thread config that leaves only the granted servers from the user's `mcp_servers`, each
 * limited to its listed tools that don't send or delete, with their calls approved. Overrides
 * merge into the user's configuration (arrays replace), so every other server is switched off
 * by name: a plugin's servers by disabling the plugin, and apps by their feature.
 */
export function mcpServerConfig(
  inventory: McpServerInventory,
  granted: readonly string[],
  review = false,
): Record<string, unknown> {
  const plugins: Record<string, unknown> = {};
  const servers: Record<string, unknown> = {};
  let apps = false;
  for (const server of inventory) {
    const tools = allowedTools(server);
    if (server.pluginId !== null) plugins[server.pluginId] = { enabled: false };
    else if (server.name === codexAppsServer) apps = true;
    else if (!granted.includes(server.name) || tools.length === 0)
      servers[server.name] = { enabled: false };
    // `enabled_tools` only narrows: a tool the listing didn't show stays off. Without review a
    // turn's approval policy never asks, so Codex refuses an MCP call that needs approval; the
    // grant is the approval. With review, each call goes to the turn's reviewer: each enabled
    // tool's own approval mode is set too, since a user's per-tool `approve` outranks the default.
    else
      servers[server.name] = {
        enabled_tools: tools,
        default_tools_approval_mode: review
          ? connectorReviewApprovalMode
          : "approve",
        ...(review
          ? {
              tools: Object.fromEntries(
                tools.map((tool) => [
                  tool,
                  { approval_mode: connectorReviewApprovalMode },
                ]),
              ),
            }
          : {}),
      };
  }
  return {
    ...(Object.keys(plugins).length > 0 ? { plugins } : {}),
    ...(Object.keys(servers).length > 0 ? { mcp_servers: servers } : {}),
    ...(apps ? { features: { apps: false } } : {}),
  };
}

/** `config/read` with `includeLayers`: each configuration layer's source and its own values. */
const configLayers = z.object({
  layers: z.array(
    z.object({ name: z.object({ type: z.string() }), config: z.unknown() }),
  ),
});
/** Layer sources Codex ranks below App Server thread config, itself a `sessionFlags` layer. */
const belowThreadConfig = new Set([
  "packagedDefaults",
  "mdm",
  "system",
  "enterpriseManaged",
  "user",
  "project",
  "sessionFlags",
]);
/** Codex's precedence for the layers it ranks above thread config: the higher one wins. */
const aboveThreadConfig: Record<string, number> = {
  legacyManagedConfigTomlFromFile: 40,
  legacyManagedConfigTomlFromMdm: 50,
};

type Table = Record<string, unknown>;
const isTable = (value: unknown): value is Table =>
  typeof value === "object" && value !== null && !Array.isArray(value);
/** A table's own key only, so a name such as `__proto__` is read like any other. */
const own = (table: Table, key: string): unknown =>
  Object.hasOwn(table, key) ? table[key] : undefined;

/**
 * Granted servers whose calls a layer that outranks thread config could let skip the reviewer:
 * the effective `default_tools_approval_mode` or a tool's `approval_mode` among those layers (a
 * legacy `managed_config.toml`, from its file or MDM) is anything but the reviewed mode. Where
 * two such layers set a key the higher one wins. A layer of a source cab doesn't know is ranked
 * above everything and never hides another's value; one cab can't read affects every server.
 */
export function managedApprovalOverrides(
  layers: z.infer<typeof configLayers>["layers"],
  servers: readonly string[],
): string[] {
  const above = layers
    .filter((layer) => !belowThreadConfig.has(layer.name.type))
    .map((layer) => ({
      rank: Object.hasOwn(aboveThreadConfig, layer.name.type)
        ? aboveThreadConfig[layer.name.type]
        : undefined,
      config: layer.config,
    }));
  // Each key's value from the highest known layer, and every unknown layer's value.
  type Setting = { rank: number | undefined; value: unknown };
  const deciding = (settings: Setting[]) => {
    let top: Setting | undefined;
    for (const setting of settings)
      if (
        setting.rank !== undefined &&
        (top === undefined || setting.rank > (top.rank ?? 0))
      )
        top = setting;
    return settings
      .filter((setting) => setting === top || setting.rank === undefined)
      .map((setting) => setting.value);
  };
  return servers.filter((name) => {
    const defaults: Setting[] = [];
    const tools = new Map<string, Setting[]>();
    for (const { rank, config } of above) {
      if (!isTable(config)) return true;
      const table = own(config, "mcp_servers");
      if (table === undefined) continue;
      if (!isTable(table)) return true;
      const server = own(table, name);
      if (server === undefined) continue;
      if (!isTable(server)) return true;
      const mode = own(server, "default_tools_approval_mode");
      if (mode !== undefined) defaults.push({ rank, value: mode });
      const toolTable = own(server, "tools");
      if (toolTable === undefined) continue;
      if (!isTable(toolTable)) return true;
      for (const [tool, settings] of Object.entries(toolTable)) {
        if (!isTable(settings)) return true;
        const toolMode = own(settings, "approval_mode");
        if (toolMode === undefined) continue;
        tools.set(tool, [
          ...(tools.get(tool) ?? []),
          { rank, value: toolMode },
        ]);
      }
    }
    return [defaults, ...tools.values()].some((values) =>
      deciding(values).some((mode) => mode !== connectorReviewApprovalMode),
    );
  });
}

/**
 * The thread's servers that offer a tool its agent isn't granted, by server name: an
 * ungrantable or ungranted server, or a granted one offering a tool outside what this start or
 * resume allowed from its listing (a tool that sends or deletes, or one the listing didn't show).
 */
export function ungrantedMcpServers(
  threadServers: McpServerInventory,
  inventory: McpServerInventory,
  granted: readonly string[],
): string[] {
  return threadServers
    .filter((server) => {
      const tools = Object.keys(server.tools);
      if (tools.length === 0) return false;
      if (ungrantable(server) || !granted.includes(server.name)) return true;
      const listed = inventory.find(
        (entry) => entry.name === server.name && !ungrantable(entry),
      );
      const allowed = listed ? allowedTools(listed) : [];
      return tools.some((tool) => !allowed.includes(tool));
    })
    .map((server) => server.name);
}

/**
 * The approval policy an escalate-approval turn sends (ADR-1034): only sandbox escalations reach
 * the client, and every other approval kind stays refused by policy.
 */
export const sandboxEscalationApprovalPolicy = {
  granular: {
    sandbox_approval: true,
    rules: false,
    mcp_elicitations: false,
    skill_approval: false,
    request_permissions: false,
  },
} as const;
/**
 * The approval policy of an escalate-auto-review turn whose agent has granted connector servers
 * (#1876): sandbox escalations and MCP tool-call approvals go to the reviewer; every other
 * approval kind stays refused by policy.
 */
export const connectorReviewApprovalPolicy = {
  granular: {
    sandbox_approval: true,
    rules: false,
    mcp_elicitations: true,
    skill_approval: false,
    request_permissions: false,
  },
} as const;
const thread = z.object({
  thread: z.object({ id: z.string() }),
  // A turn's approval policy persists on the thread like its sandbox, so a resume after an
  // escalate-approval turn may report that exact policy; nothing else is accepted.
  approvalPolicy: z.union([
    z.literal("never"),
    z.custom<typeof sandboxEscalationApprovalPolicy>((value) =>
      isDeepStrictEqual(value, sandboxEscalationApprovalPolicy),
    ),
    z.custom<typeof connectorReviewApprovalPolicy>((value) =>
      isDeepStrictEqual(value, connectorReviewApprovalPolicy),
    ),
  ]),
  // A turn's sandbox policy persists on the thread, so a resume reports the last turn's policy.
  sandbox: z.object({
    type: z.enum(["workspaceWrite", "dangerFullAccess", "readOnly"]),
  }),
});
const turn = z.object({ turn: z.object({ id: z.string() }) });
/** App Server `model/list`: the runtime's own catalogue of models and their reasoning efforts. */
const modelList = z.object({
  data: z.array(
    z.object({
      model: z.string(),
      isDefault: z.boolean(),
      supportedReasoningEfforts: z.array(
        z.object({ reasoningEffort: z.string() }),
      ),
    }),
  ),
  nextCursor: z.string().nullable().optional(),
});
const maxModelListPages = 8;
const archivedThreadPage = z.object({
  data: z.array(z.object({ id: z.string().min(1).max(512) })),
  nextCursor: z.string().min(1).nullable(),
});
/** A safety margin under V8's ~512 Mi-character string limit, which would throw inside a stream handler. */
export const maxAppServerLineBytes = 128 * 1024 * 1024;
const defaultSettingsRetryMs = 30_000;
const maxSettingsRetryMs = 10 * 60_000;
const qualifiedCodexVersion = "codex-cli 0.159.0";
/** Native input is qualified only for the pinned Codex CLI. */
export const codexNativeInputQualificationSchema =
  nativeInputQualificationSchema.extend({
    codexVersion: z.literal(qualifiedCodexVersion),
  });
const codexErrorInfoSchema = z.enum([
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
]);
/** The thread and turn a notification names, at the top level or as `turn.id`. */
const turnActivityId = z.string().min(1).max(512);
const turnActivitySchema = z.object({
  threadId: turnActivityId,
  // Each source is read on its own, so an odd shape in one never hides the other.
  turnId: turnActivityId.optional().catch(undefined),
  turn: z.object({ id: turnActivityId }).optional().catch(undefined),
});
const completedTurn = z.object({
  threadId: z.string().min(1),
  turn: z.object({
    id: z.string().min(1),
    status: z.string(),
    error: z
      .object({ codexErrorInfo: z.string().optional() })
      .nullable()
      .optional(),
  }),
});
const runtimeToolDefinitionSchema = z
  .object({
    type: z.literal("function"),
    name: z.string().min(1).max(128),
    description: z.string().min(1).max(1024),
    inputSchema: z.record(z.string(), z.unknown()),
  })
  .strict();
const runtimeToolCallSchema = z.object({
  threadId: z.string().min(1),
  turnId: z.string().min(1),
  callId: z.string().min(1),
  tool: z.string().min(1).max(128),
  arguments: z.record(z.string(), z.unknown()),
});
const runtimeToolResultSchema = z
  .object({ text: z.string().max(16000), success: z.boolean() })
  .strict();

export interface RuntimeToolDefinition {
  type: "function";
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

interface RuntimeThreadSettings {
  model: string;
  modelProvider: string;
  reasoningEffort: string | null;
  serviceTier: string | null;
}

interface RuntimeThreadSnapshot {
  scratchDirectory?: string;
  /**
   * Loaded with granted servers that ask the reviewer (`RuntimeTurnSettings.mcpReview`), or
   * `unknown` while a reload to change that is pending; absent, they approve calls.
   */
  mcpReview?: true | "unknown";
  tools?: readonly RuntimeToolDefinition[];
  settings?: RuntimeThreadSettings;
}

const maxSettledThreadSnapshots = 128;
const maxSettledThreadSnapshotBytes = 256 * 1024;

function threadSnapshotBytes(
  threadId: string,
  snapshot: RuntimeThreadSnapshot,
): number {
  return Buffer.byteLength(JSON.stringify([threadId, snapshot]) ?? "", "utf8");
}

/** One joint bounded cache for tool definitions and thread-start settings. */
class BoundedThreadSnapshotCache extends Map<string, RuntimeThreadSnapshot> {
  constructor(private readonly isPinned: (threadId: string) => boolean) {
    super();
  }

  override get(threadId: string): RuntimeThreadSnapshot | undefined {
    const snapshot = super.get(threadId);
    if (snapshot !== undefined) {
      super.delete(threadId);
      super.set(threadId, snapshot);
    }
    return snapshot;
  }

  override set(threadId: string, snapshot: RuntimeThreadSnapshot): this {
    super.delete(threadId);
    super.set(threadId, snapshot);
    this.trimSettledEntries();
    return this;
  }

  settledStats(): {
    count: number;
    utf8Bytes: number;
    pinnedCount: number;
    pinnedUtf8Bytes: number;
  } {
    let count = 0;
    let utf8Bytes = 0;
    let pinnedCount = 0;
    let pinnedUtf8Bytes = 0;
    for (const [threadId, snapshot] of this) {
      const bytes = threadSnapshotBytes(threadId, snapshot);
      if (this.isPinned(threadId)) {
        pinnedCount++;
        pinnedUtf8Bytes += bytes;
      } else {
        count++;
        utf8Bytes += bytes;
      }
    }
    return { count, utf8Bytes, pinnedCount, pinnedUtf8Bytes };
  }

  trimSettledEntries(): void {
    while (true) {
      const stats = this.settledStats();
      if (
        stats.count <= maxSettledThreadSnapshots &&
        stats.utf8Bytes <= maxSettledThreadSnapshotBytes
      )
        return;
      let evicted = false;
      for (const threadId of this.keys()) {
        if (this.isPinned(threadId)) continue;
        super.delete(threadId);
        evicted = true;
        break;
      }
      if (!evicted) return;
    }
  }
}

export interface RuntimeToolCall {
  threadId: string;
  turnId: string;
  callId: string;
  tool: string;
  arguments: Record<string, unknown>;
}

export interface RuntimeToolResult {
  text: string;
  success: boolean;
}

/** A field over its cap is replaced whole, never cut. */
export type RuntimeOmittedField = { omitted: "size-limit"; bytes: number };

/** Metadata only: never message text, deltas or reasoning content. */
export type RuntimeDiagnosticEvent =
  | {
      kind: "item";
      phase: "started" | "completed";
      threadId: string;
      turnId: string;
      itemId: string;
      itemType: string;
      status?: string;
      /** Claude `toolCall` items only: the tool's fixed name, never its input. */
      tool?: string;
      /** Claude only: the call came from a subagent of the turn. */
      subagent?: { id: string; type?: string };
      /** Present only for `commandExecution` items. */
      command?: string | RuntimeOmittedField;
      cwd?: string;
      exitCode?: number | null;
      aggregatedOutput?: string | RuntimeOmittedField | null;
      /** File changes: workspace-relative paths, or "outside workspace"; never a diff. */
      paths?: string[];
      /** Set when paths were dropped for count or length. */
      pathsTruncated?: true;
      /** Allowlisted tools only: a relative path, pattern, query, `server/tool` or subagent type. */
      target?: string;
    }
  | { kind: "turn"; threadId: string; turnId: string; status: string };

export interface RuntimeObservedSettings {
  model: string;
  modelProvider: string;
  reasoningEffort: string | null;
  serviceTier: string | null;
}

export type RuntimeConversationEvent =
  | {
      threadId: string;
      turnId: string;
      itemId: string;
      kind: "reasoning-summary";
      text: string;
    }
  | {
      threadId: string;
      turnId: string;
      itemId: string;
      kind: "started";
    }
  | {
      threadId: string;
      turnId: string;
      itemId: string;
      kind: "delta";
      bytes: number;
    }
  | {
      threadId: string;
      turnId: string;
      itemId: string;
      kind: "completed";
      text: string;
    }
  | {
      threadId: string;
      turnId: string;
      itemId: string;
      kind: "omitted";
      reason:
        | "size-limit"
        | "item-limit"
        | "active-turn-limit"
        | "turn-ended"
        | "missing-text";
    }
  | {
      threadId: string;
      turnId: string;
      kind: "plan";
      plan: NormalizedPlan;
    };

type PendingConversationItem =
  | { kind: "capturing"; chunks: string[]; bytes: number; fragments: number }
  | { kind: "size-limit" };

interface PendingConversationTurn {
  items: Map<string, PendingConversationItem>;
  completedItems: Set<string>;
  totalItems: number;
  truncated: boolean;
}

const maxConversationItemBytes = 64 * 1024;
const maxPendingConversationItems = 64;
const maxConversationItemsPerTurn = 256;
const maxActiveConversationTurns = 16;
const maxConversationBufferBytes = 4 * 1024 * 1024;
const maxConversationFragmentsPerItem = 4096;
const maxConversationIdentityLength = 256;

const conversationIdentity = z
  .string()
  .min(1)
  .max(maxConversationIdentityLength);

const threadIdParamsSchema = z.object({ threadId: z.string() });
const nonEmptyThreadIdParamsSchema = z.object({ threadId: z.string().min(1) });
const threadTurnIdentitySchema = z.object({
  threadId: z.string().min(1),
  turnId: z.string().min(1),
});
/**
 * What cab reads from a command approval request; amendments are ignored. A request that also
 * asks for network access or extra permissions is another approval kind and is not taken.
 */
const commandApprovalSchema = z.object({
  threadId: z.string().min(1),
  turnId: z.string().min(1),
  itemId: z.string().min(1),
  command: z.string().min(1),
  cwd: z.string().min(1),
  reason: z.string().nullable().optional(),
  networkApprovalContext: z.null().optional(),
  additionalPermissions: z.null().optional(),
});
/** The completed command or MCP tool call item an escalation ran as; its output is never read. */
const escalatedItemSchema = z.object({
  threadId: z.string().min(1),
  turnId: z.string().min(1),
  item: z.object({
    id: z.string().min(1),
    type: z.enum(["commandExecution", "mcpToolCall"]),
    exitCode: z.number().int().nullable().optional().catch(null),
    durationMs: z
      .number()
      .int()
      .nonnegative()
      .nullable()
      .optional()
      .catch(null),
  }),
});
/**
 * An `item/autoApprovalReview/{started,completed}` notification. Codex marks the payload
 * unstable, so cab checks it at runtime and fails closed on any other shape.
 */
const reviewNotificationSchema = z.object({
  threadId: z.string().min(1),
  turnId: z.string().min(1),
  reviewId: z.string().min(1),
  targetItemId: z.string().min(1).nullable(),
  review: z.object({
    status: sandboxReviewStatusSchema,
    riskLevel: sandboxReviewRiskSchema.nullable().optional(),
    rationale: z.string().nullable().optional(),
  }),
  action: z.object({ type: z.string() }).passthrough(),
});
/** A reviewed connector call: the granted server and tool, recorded as `server/tool`. */
const reviewedMcpToolCallSchema = z.object({
  type: z.literal("mcpToolCall"),
  server: z.string().min(1),
  toolName: z.string().min(1),
});
/** A reviewed command with its working directory. */
const reviewedCommandSchema = z.object({
  type: z.literal("command"),
  command: z.string().min(1),
  // Overrule eligibility compares it with the task workspace, so only an absolute path is taken.
  cwd: z.string().min(1).refine(isAbsolute),
});
/**
 * `codex_protocol::protocol::GuardianAssessmentEvent`, mapped from a denial's completed
 * notification; the mapping the 2026-11-12 probe kept (docs/evidence/
 * 2026-11-12-auto-review-overrule-probe.md), not yet proven against a live denial.
 */
const guardianAssessmentEvent = (p: Record<string, unknown>) => {
  const review = (p.review ?? {}) as Record<string, unknown>;
  return {
    id: p.reviewId,
    target_item_id: p.targetItemId ?? null,
    turn_id: p.turnId,
    status: review.status,
    risk_level: review.riskLevel ?? null,
    user_authorization: review.userAuthorization ?? null,
    rationale: review.rationale ?? null,
    decision_source: p.decisionSource ?? null,
    action: p.action,
  };
};
const serverRequestResolvedSchema = z.object({
  threadId: z.string(),
  requestId: z.union([z.string(), z.number()]),
});
const nativeItemNotificationSchema = z.object({
  threadId: z.string(),
  turnId: z.string(),
  item: z.object({
    type: z.string(),
    delivery: z.unknown().optional(),
    questions: z.unknown().optional(),
    name: z.unknown().optional(),
  }),
});
const emptyResponseSchema = z.object({}).strict();
const turnCompletedSchema = z.object({
  threadId: z.string(),
  turn: z.object({ id: z.string(), status: z.string() }),
});
const threadSettingsSchema = z.object({
  model: z.string(),
  modelProvider: z.string(),
  reasoningEffort: z.string().nullable(),
  serviceTier: z.string().nullable(),
});
const diagnosticItemSchema = z.object({
  threadId: z.string().min(1),
  turnId: z.string().min(1),
  item: z.object({
    id: z.string().min(1),
    type: z.string().min(1).max(64),
    status: z.string().max(64).optional().catch(undefined),
    command: z.string().optional().catch(undefined),
    cwd: z.string().optional().catch(undefined),
    exitCode: z.number().nullable().optional().catch(undefined),
    aggregatedOutput: z.string().nullable().optional().catch(undefined),
    // Only what tool rows show: a changed file's path (never its diff), an MCP
    // call's server and tool (never its arguments), a web search's query.
    changes: z
      .array(z.object({ path: z.string() }))
      .optional()
      .catch(undefined),
    server: z.string().optional().catch(undefined),
    tool: z.string().optional().catch(undefined),
    query: z.string().optional().catch(undefined),
  }),
});
export const maxDiagnosticCommandBytes = 4 * 1024;
export const maxDiagnosticOutputBytes = 48 * 1024;
/** Replaces a string over its byte limit whole; shared by every harness. */
export function capDiagnosticField(
  value: string,
  limit: number,
): string | RuntimeOmittedField {
  const bytes = Buffer.byteLength(value, "utf8");
  return bytes > limit ? { omitted: "size-limit", bytes } : value;
}
const maxObservedThreads = 128;
const conversationItemStartedSchema = z.object({
  threadId: conversationIdentity,
  turnId: conversationIdentity,
  item: z.object({ id: conversationIdentity, type: z.string().max(64) }),
});
const conversationDeltaSchema = z.object({
  threadId: conversationIdentity,
  turnId: conversationIdentity,
  itemId: conversationIdentity,
  delta: z.string(),
});
/** `explanation` and any other field are dropped; only steps reach the plan record. */
const planUpdatedSchema = z.object({
  threadId: conversationIdentity,
  turnId: conversationIdentity,
  plan: z.array(
    z.object({
      step: z.string(),
      status: z.enum(["pending", "inProgress", "completed"]),
    }),
  ),
});
const conversationItemCompletedSchema = z.object({
  threadId: conversationIdentity,
  turnId: conversationIdentity,
  item: z.object({
    id: conversationIdentity,
    type: z.string().max(64),
    text: z.unknown().optional(),
  }),
});

export function parseRuntimeToolCall(
  input: unknown,
): RuntimeToolCall | undefined {
  const parsed = runtimeToolCallSchema.safeParse(input);
  return parsed.success ? parsed.data : undefined;
}

function registeredTools(input: readonly RuntimeToolDefinition[] = []) {
  const parsed = z.array(runtimeToolDefinitionSchema).parse(input);
  const names = new Set<string>();
  for (const tool of parsed) {
    if (names.has(tool.name))
      throw new Error(`Duplicate dynamic tool name: ${tool.name}`);
    names.add(tool.name);
  }
  return Object.freeze(
    parsed.map((tool) =>
      Object.freeze({
        ...tool,
        inputSchema: Object.freeze({ ...tool.inputSchema }),
      }),
    ),
  );
}

export interface FailureEvidence extends RuntimeTerminalFailureEvidence {
  threadId: string;
  turnId: string;
  status: "failed";
  retryAfterMs?: number;
}

const failureEvidenceSchema = z
  .object({
    threadId: z.string().min(1),
    turnId: z.string().min(1),
    status: z.literal("failed"),
    classification: z.enum(["transient", "permanent", "unknown"]),
    reasonCode: z.string().min(1).max(64),
    source: z.enum(["harness", "missing"]),
    harnessRetries: z.number().int().nonnegative().safe().nullable(),
    retryAfterMs: z
      .number()
      .int()
      .nonnegative()
      .safe()
      .max(86_400_000)
      .optional(),
  })
  .strict();

export function parseFailureEvidence(
  input: unknown,
): FailureEvidence | undefined {
  const parsed = failureEvidenceSchema.safeParse(input);
  if (!parsed.success) return undefined;
  const { retryAfterMs, ...evidence } = parsed.data;
  return retryAfterMs === undefined ? evidence : { ...evidence, retryAfterMs };
}

/** The failed-terminal evidence recorded by the safety port, or undefined when absent or conflicted. */
export function terminalFailureEvidence(
  safety: RuntimeSafetyPort,
  threadId: string,
  turnId: string,
  generation: string | undefined,
): FailureEvidence | undefined {
  if (!threadId || !turnId || !generation) return undefined;
  try {
    const evidence = safety.terminal(threadId, turnId, generation);
    if (
      evidence?.firstStatus !== "failed" ||
      evidence.conflicted ||
      !evidence.workId ||
      !evidence.failure
    )
      return undefined;
    return parseFailureEvidence({
      threadId,
      turnId,
      status: "failed",
      ...evidence.failure,
    });
  } catch {
    return undefined;
  }
}

function makeFailureClassification(
  rawCode: string | undefined,
): RuntimeTerminalFailureEvidence {
  const parsed =
    rawCode === undefined ? undefined : codexErrorInfoSchema.safeParse(rawCode);
  const code = parsed?.success ? parsed.data : undefined;
  const classification =
    code === "serverOverloaded" || code === "rateLimitExceeded"
      ? "transient"
      : code === "badRequest" || code === "unauthorized"
        ? "permanent"
        : "unknown";
  return {
    classification,
    reasonCode: code ?? "unknown",
    source: code ? "harness" : "missing",
    // App Server's terminal TurnError exposes no per-turn retry count. Null is
    // deliberately non-retryable under the shared cab/Codex budget.
    harnessRetries: null,
  };
}

export const executionPolicy = (
  workspace: string,
  networkAccess = false,
  gitWritableRoots: readonly string[] = [],
) => ({
  type: "workspaceWrite" as const,
  writableRoots: [workspace, ...gitWritableRoots],
  networkAccess,
  excludeSlashTmp: true,
  excludeTmpdirEnvVar: true,
});

/** Exact installed protocol denial for known approval requests; others error. */
export function deniedServerRequest(id: string | number, method: string) {
  if (
    method === "item/commandExecution/requestApproval" ||
    method === "item/fileChange/requestApproval"
  )
    return { id, result: { decision: "cancel" } };
  if (method === "applyPatchApproval" || method === "execCommandApproval")
    return { id, result: { decision: "abort" } };
  return {
    id,
    error: {
      code: -32601,
      message: "cab denies unexpected server request",
    },
  };
}

export interface UnexpectedRequest {
  nativeReplay?: {
    runtimeGeneration: string;
    requestId: string | number;
    itemId: string;
    paramsDigest: string;
    originalParamsDigest: string | null;
    endpointState: string | null;
    acceptedReplays: number;
    identical: boolean;
  };
  method: string;
  threadId?: string;
  turnId?: string;
}

/** Modern approval params carry server-owned thread/turn IDs; legacy params do not. */
export function unexpectedRequest(
  method: string,
  params: unknown,
): UnexpectedRequest {
  if (
    method === "item/commandExecution/requestApproval" ||
    method === "item/fileChange/requestApproval" ||
    method === "item/permissions/requestApproval"
  ) {
    const identity = threadTurnIdentitySchema.safeParse(params);
    if (identity.success) return { method, ...identity.data };
  }
  if (method === "item/tool/call") {
    const identity = threadTurnIdentitySchema.safeParse(params);
    if (identity.success) return { method, ...identity.data };
  }
  return { method };
}

/** Model settings of the bound profile revision, passed only when it sets a value. */
export interface RuntimeTurnSettings {
  /** The task workspace's scratch child; set for every task turn, never for drafting. */
  scratchDirectory?: string;
  model: string | null;
  reasoningEffort: string | null;
  /**
   * Codex only: the servers from the service user's Codex configuration the turn's agent is
   * granted, by name. A thread gets no other MCP server, plugin server or app; absent means none.
   */
  mcpServers?: readonly string[];
  /**
   * Codex only: the turn runs as an escalate-auto-review task turn, so the reviewer decides each
   * call to a granted server's tools. A thread loaded with the other value is reloaded.
   */
  mcpReview?: boolean;
  /** Historical callers may carry this field; native runtimes ignore it. */
  skills?: {
    plugins: Array<{ path: string; skills: readonly string[]; name?: string }>;
  };
}

/** Structural boundary only; provisioning owns physical directory identity checks. */
export function taskScratchEnvironment(
  workspace: string,
  scratchDirectory: string,
): { CAB_SCRATCH_DIR: string; TMPDIR: string } {
  if (
    !isAbsolute(workspace) ||
    workspace.includes("\0") ||
    resolve(workspace) !== workspace ||
    scratchDirectory !== join(workspace, "scratch")
  )
    throw new Error(
      "Scratch directory must be the exact task workspace scratch child",
    );
  return { CAB_SCRATCH_DIR: scratchDirectory, TMPDIR: scratchDirectory };
}

/**
 * The operator's command network setting captured when the turn was admitted (Codex
 * only), and `access: "read-only"` for a draft turn, which also forces network off.
 */
export interface RuntimeTurnPolicy {
  /** Internal admission snapshot; Codex ignores it and sends no reasoning override. */
  reasoningSummary?: boolean;
  networkAccess: boolean;
  access?: "read-only";
  /** A task turn's writable Git roots (`taskGitWritableRoots`); a read-only turn ignores them. */
  gitWritableRoots?: readonly string[];
  /**
   * Local listening captured at admission; recorded only on Claude task turns. Codex has no
   * loopback-only control, so `CodexRuntime` ignores it; a read-only turn ignores it too.
   */
  localListening?: boolean;
  /**
   * Skip the harness sandbox: set when the turn was admitted at the unsandboxed sandbox level,
   * which only a task turn can be. A draft turn never carries it. The runtime translates it per
   * harness.
   */
  skipSandbox?: boolean;
  /**
   * Set when a task turn was admitted at an escalate level: the turn keeps its sandbox and may
   * ask to run one command outside it, in either harness. Claude Code's PreToolUse hook holds the
   * call for the operator at `approval`, and passes it to Claude's classifier at `auto-review`
   * (ADR-1034).
   */
  sandboxEscalation?: "approval" | "auto-review";
  /**
   * The claude.ai connector tools the turn's agent may call (Claude only; Codex ignores it).
   * Absent means none.
   */
  connectorTools?: readonly string[];
}

/**
 * A reviewer decision on an escalate-auto-review turn (ADR-1034): a started or completed review
 * of a command, the completion of a reviewed command item, or the end of a denial's turn, after
 * which it can no longer be overruled.
 */
export type SandboxReviewEvent =
  | {
      kind: "review";
      identity: SandboxReviewIdentity;
      /** A connector call's subject is its tool's name; absent is a command. */
      actionKind?: SandboxActionKind;
      command: string;
      cwd: string;
      status: z.infer<typeof sandboxReviewStatusSchema>;
      riskLevel: z.infer<typeof sandboxReviewRiskSchema> | null;
      rationale: string | null;
      /** A denial whose turn still runs, so the operator may overrule it. */
      overrulable: boolean;
    }
  | {
      kind: "itemCompleted";
      target: Omit<SandboxReviewIdentity, "reviewId">;
      exitCode: number | null;
      durationMs: number | null;
    }
  | { kind: "overruleEnded"; identity: SandboxReviewIdentity; reason: string };

/**
 * A command an escalate-approval turn asked to run outside the sandbox (ADR-1034), then how it
 * ended: its command item completed, or the request went unanswered until its turn or runtime
 * generation ended.
 */
export type SandboxEscalationEvent =
  | {
      kind: "requested";
      identity: NativeInputEndpointIdentity;
      /** A connector call's subject is its tool's name; absent is a command. */
      actionKind?: SandboxActionKind;
      command: string;
      cwd: string;
      reason: string | null;
    }
  | {
      kind: "completed";
      identity: NativeInputEndpointIdentity;
      exitCode: number | null;
      durationMs: number | null;
    }
  | { kind: "ended"; identity: NativeInputEndpointIdentity; reason: string };

/** Per-turn read-only policy of a draft turn; proven on a workspace-write thread. */
export const readOnlyPolicy = () => ({
  type: "readOnly" as const,
  networkAccess: false,
});

/**
 * Thrown by `Runtime.start()` when the harness cannot run on this host because something it
 * runs is absent (Claude without `claude` on the `PATH`). The service treats that harness as
 * not enabled for this run, not as a failed runtime, and never falls back to another one.
 */
export class RuntimeNotEnabledError extends Error {}

export interface Runtime {
  /** Declared by real harness runtimes; test fakes omit it. */
  readonly harness?: ExecutionHarness;
  onUserInputRequest?(
    listener: (request: RuntimeUserInputRequest) => void,
  ): void;
  onUserInputOutcome?(
    listener: (outcome: RuntimeUserInputOutcome) => void,
  ): void;
  replyUserInput?(
    identity: NativeInputEndpointIdentity,
    reply: NativeInputReply,
    beforeWrite: () => RuntimeReplyIntent,
  ): Promise<void>;
  cancelUserInput?(identity: NativeInputEndpointIdentity, reason: string): void;
  currentUserInputGeneration?(): string | undefined;
  /** A `requested` listener returns true once it owns the request; otherwise it is denied. */
  onSandboxEscalation?(
    listener: (event: SandboxEscalationEvent) => boolean,
  ): void;
  /** Answers a held escalation once; false when it was not written. */
  replySandboxEscalation?(
    identity: NativeInputEndpointIdentity,
    decision: "accept" | "decline",
  ): Promise<boolean>;
  onSandboxReview?(listener: (event: SandboxReviewEvent) => void): void;
  /**
   * The recorded process of one running turn, for a runtime with a process per turn; native
   * callbacks bind against it instead of `processIdentity()`.
   */
  turnProcessIdentity?(
    threadId: string,
    turnId: string,
  ): RuntimeProcessIdentity | null;
  /**
   * Overrules a reviewer denial once, while its turn runs in this process; false when it was not
   * sent, was rejected, or its turn ended before the answer.
   */
  overruleSandboxDenial?(identity: SandboxReviewIdentity): Promise<boolean>;
  start(): Promise<void>;
  stop(): Promise<void>;
  startThread(
    workspace: string,
    tools?: readonly RuntimeToolDefinition[],
    settings?: RuntimeTurnSettings,
  ): Promise<string>;
  /** Idempotently archive or restore a stored thread. */
  setThreadArchived?(threadId: string, archived: boolean): Promise<void>;
  resumeThread(
    threadId: string,
    tools?: readonly RuntimeToolDefinition[],
    settings?: RuntimeTurnSettings,
    workspace?: string,
  ): Promise<void>;
  /**
   * Checked before admission. A reason keeps the work waiting: no writer,
   * capacity or uncertainty hold is taken because nothing has started.
   */
  preflightTurn?(input: {
    workspace: string;
    settings?: RuntimeTurnSettings;
    skipSandbox?: boolean;
    sandboxEscalation?: "approval" | "auto-review";
  }): Promise<string | undefined>;
  /** Called when a preflight reason may have cleared, so waiting work is retried. */
  onAdmissionChange?(listener: () => void): void;
  startTurn(
    threadId: string,
    workspace: string,
    prompt: string,
    settings?: RuntimeTurnSettings,
    policy?: RuntimeTurnPolicy,
  ): Promise<string>;
  interruptTurn(threadId: string, turnId: string): Promise<void>;
  waitForTurn(
    threadId: string,
    turnId: string,
  ): Promise<"completed" | "failed">;
  onUnexpectedRequest(listener: (request: UnexpectedRequest) => void): void;
  /** Called once when the runtime process is lost; the runtime does not restart itself. */
  onFailure?(listener: (error: Error) => void): void;
  onToolCall?(
    listener: (call: RuntimeToolCall) => Promise<RuntimeToolResult>,
  ): void;
  onTerminalAnomaly?(
    listener: (anomaly: {
      threadId?: string;
      turnId?: string;
      reason: string;
    }) => void,
  ): void;
  onConversationEvent?(
    listener: (event: RuntimeConversationEvent) => void,
  ): void;
  /** Best-effort tool and turn metadata; listener failures never affect the runtime. */
  onDiagnosticEvent?(listener: (event: RuntimeDiagnosticEvent) => void): void;
  /**
   * Every raw message the runtime receives for a turn, before any presentation filtering or
   * size limit (output and reasoning deltas included). Listener failures never affect it.
   */
  onTurnActivity?(
    listener: (activity: { threadId: string; turnId: string }) => void,
  ): void;
  /** Settings the runtime reported when it started the thread, if known. */
  observedSettings?(threadId: string): RuntimeObservedSettings | undefined;
  /**
   * Granted servers the thread's last start or resume left switched off because the listing
   * offered none of their tools (absent, switched off by the user or an administrator, or only
   * tools that send or delete); read once.
   */
  takeUnavailableMcpGrants?(threadId: string): string[] | undefined;
  processIdentity?():
    | RuntimeProcessIdentity
    | null
    | Promise<RuntimeProcessIdentity | null>;
  inspectExecution?(
    identity: ExactExecutionIdentity,
  ): Promise<ExecutionInspection>;
  failureEvidence?(
    threadId: string,
    turnId: string,
  ): FailureEvidence | undefined;
}

interface NativeEndpoint {
  call: RuntimeUserInputRequest;
  digest: string;
  state:
    | "pending"
    | "writing"
    | "sent-unconfirmed"
    | "confirmed"
    | "unavailable"
    | "uncertain";
  intent?: RuntimeReplyIntent;
  resolved: boolean;
  order: number;
  orderedReceipt?: RuntimeUserInputOutcome["orderedReceipt"];
  writeInFlight: boolean;
  outcomeRecorded: boolean;
  turnEnded: boolean;
}

/**
 * Delivers each newline-terminated line of `stream` as UTF-8, plus a final unterminated one at end.
 * A line over `maxAppServerLineBytes` is dropped and reported once through `onOverflow`; later
 * data is discarded.
 */
function splitLines(
  stream: NodeJS.ReadableStream,
  onLine: (line: string) => void,
  onOverflow: () => void,
): void {
  let pending: Buffer[] = [];
  let size = 0;
  let overflowed = false;
  const take = (piece: Buffer): boolean => {
    size += piece.length;
    if (size > maxAppServerLineBytes) {
      overflowed = true;
      pending = [];
      onOverflow();
      return false;
    }
    pending.push(piece);
    return true;
  };
  const emit = () => {
    const line = Buffer.concat(pending);
    pending = [];
    size = 0;
    const end = line.at(-1) === 0x0d ? line.length - 1 : line.length;
    onLine(line.toString("utf8", 0, end));
  };
  stream.on("data", (chunk: Buffer) => {
    let start = 0;
    while (!overflowed) {
      const newline = chunk.indexOf(0x0a, start);
      if (newline === -1) {
        take(chunk.subarray(start));
        return;
      }
      if (!take(chunk.subarray(start, newline))) return;
      emit();
      start = newline + 1;
    }
  });
  stream.on("end", () => {
    if (!overflowed && size > 0) emit();
  });
}

/** One private stdio App Server process. It never sends an approval grant. */
export class CodexRuntime implements Runtime {
  readonly harness = "codex" as const;
  private child: ChildProcessWithoutNullStreams | undefined;
  private nativeGeneration: string | undefined;
  private scopeQueue: Promise<void> = Promise.resolve();
  private nativeExecutable:
    | { codexVersion: string; executableHash: string }
    | undefined;
  private readonly nativeEndpoints = new Map<string, NativeEndpoint>();
  private readonly nativeEndpointsByTurn = new Map<string, Set<string>>();
  private readonly nativeEndpointsByRpcId = new Map<string, Set<string>>();
  private readonly threadSnapshots = new BoundedThreadSnapshotCache(
    (threadId) => this.isThreadSnapshotPinned(threadId),
  );
  private readonly nativeTurns = new Map<string, string>();
  private readonly invalidNativeTurns = new Set<string>();
  private readonly nativeReadbacks = new Map<
    string,
    {
      input: unknown;
      id: string | number;
      child: ChildProcessWithoutNullStreams;
      digest: string;
      requested: boolean;
      responded: boolean;
      replays: number;
      invalid: boolean;
    }
  >();
  private nativeRequest?: (request: RuntimeUserInputRequest) => void;
  private nativeOutcome?: (outcome: RuntimeUserInputOutcome) => void;
  private sandboxEscalation?: (event: SandboxEscalationEvent) => boolean;
  /** Threads whose current turn sent the escalation policy; null until `turn/start` answers. */
  private readonly escalationTurns = new Map<string, string | null>();
  /**
   * Escalation requests by endpoint, until Codex resolves them or their command item completes.
   * One that ended unanswered stays as a tombstone, so its late resolution is no anomaly; the
   * thread's next turn or a lost runtime clears it.
   */
  private readonly escalations = new Map<
    string,
    {
      identity: NativeInputEndpointIdentity;
      child: ChildProcessWithoutNullStreams;
      answered?: "accept" | "decline";
      ended?: true;
    }
  >();
  onSandboxEscalation(
    listener: (event: SandboxEscalationEvent) => boolean,
  ): void {
    this.sandboxEscalation = listener;
  }
  private sandboxReviewListener?: (event: SandboxReviewEvent) => void;
  /**
   * Threads whose current turn sent reviewer `auto_review`; the turn id is null until
   * `turn/start` answers, and `interrupted` once cab stopped it.
   */
  private readonly reviewTurns = new Map<
    string,
    { turnId: string | null; interrupted?: true }
  >();
  /** Each thread's last ended or replaced turn, whose late reviews and completion are ignored. */
  private readonly endedReviewTurns = new Map<string, string>();
  /** Reviews of current review turns by thread and review, until the turn ends. */
  private readonly reviews = new Map<
    string,
    {
      identity: SandboxReviewIdentity;
      child: ChildProcessWithoutNullStreams;
      /** A denial's completed notification, retained only to overrule it. */
      denial?: Record<string, unknown>;
      overruled?: true;
      ended?: true;
      itemCompleted?: true;
    }
  >();
  onSandboxReview(listener: (event: SandboxReviewEvent) => void): void {
    this.sandboxReviewListener = listener;
  }
  async overruleSandboxDenial(
    identity: SandboxReviewIdentity,
  ): Promise<boolean> {
    const entry = this.reviews.get(
      `${identity.threadId}\u0000${identity.reviewId}`,
    );
    const running = () => {
      const turn = this.reviewTurns.get(identity.threadId);
      return turn?.turnId === identity.turnId && !turn.interrupted;
    };
    if (
      !entry?.denial ||
      entry.overruled ||
      entry.ended ||
      entry.child !== this.child ||
      entry.identity.turnId !== identity.turnId ||
      !running()
    )
      return false;
    entry.overruled = true;
    // Read when the answer arrives, before any later line of the same read ends the turn: an
    // answer after the turn ended cannot show the overrule reached the running turn.
    let answeredWhileRunning = false;
    try {
      await this.request(
        "thread/approveGuardianDeniedAction",
        {
          threadId: identity.threadId,
          event: guardianAssessmentEvent(entry.denial),
        },
        () => {
          answeredWhileRunning = running();
        },
      );
    } catch {
      return false;
    }
    return answeredWhileRunning;
  }
  private emitReview(event: SandboxReviewEvent): void {
    try {
      this.sandboxReviewListener?.(event);
    } catch {
      // Evidence only; the listener records its own failures.
    }
  }
  /**
   * A review of a turn cab started with reviewer `auto_review`, of a command with a target item
   * or of a call to a granted connector tool; anything else is reported as unexpected, which
   * holds the work.
   */
  private receiveReview(
    child: ChildProcessWithoutNullStreams,
    method: string,
    params: unknown,
  ): void {
    if (!this.sandboxReviewListener) return;
    const named = threadTurnIdentitySchema.safeParse(params);
    // A review that arrives after its turn ended is evidence only: neither recorded nor held.
    if (
      named.success &&
      this.endedReviewTurns.get(named.data.threadId) === named.data.turnId
    )
      return;
    const reviewTurn = named.success
      ? this.reviewTurns.get(named.data.threadId)
      : undefined;
    const parsed = reviewNotificationSchema.safeParse(params);
    const command = parsed.success
      ? reviewedCommandSchema.safeParse(parsed.data.action)
      : undefined;
    const connector = parsed.success
      ? reviewedMcpToolCallSchema.safeParse(parsed.data.action)
      : undefined;
    // A connector call is recorded as `server/tool`, in the thread's workspace root.
    const action = command?.success
      ? { command: command.data.command, cwd: command.data.cwd }
      : connector?.success && named.success
        ? {
            command: mcpTarget(connector.data.server, connector.data.toolName),
            cwd: this.threadWorkspace.get(named.data.threadId)?.[0],
          }
        : undefined;
    // A connector review may name no item; its review id is then its target.
    const targetItemId = parsed.success
      ? (parsed.data.targetItemId ??
        (connector?.success ? parsed.data.reviewId : null))
      : null;
    if (
      !named.success ||
      reviewTurn === undefined ||
      (reviewTurn.turnId !== null && reviewTurn.turnId !== named.data.turnId) ||
      !parsed.success ||
      action?.command === undefined ||
      action.cwd === undefined ||
      targetItemId === null ||
      this.nativeGeneration === undefined
    ) {
      this.reportUnexpected(
        { method, ...(named.success ? named.data : {}) },
        child,
      );
      return;
    }
    const identity: SandboxReviewIdentity = {
      runtimeGeneration: this.nativeGeneration,
      threadId: parsed.data.threadId,
      turnId: parsed.data.turnId,
      reviewId: parsed.data.reviewId,
      targetItemId,
    };
    const key = `${identity.threadId}\u0000${identity.reviewId}`;
    const entry = this.reviews.get(key) ?? { identity, child };
    this.reviews.set(key, entry);
    const completed = method.endsWith("/completed");
    const denied = completed && parsed.data.review.status === "denied";
    if (denied && !entry.ended && !reviewTurn.interrupted)
      entry.denial = params as Record<string, unknown>;
    this.emitReview({
      kind: "review",
      identity,
      ...(connector?.success ? { actionKind: "connector" as const } : {}),
      command: action.command,
      cwd: action.cwd,
      // A started notification is in progress whatever status it carries.
      status: completed ? parsed.data.review.status : "inProgress",
      riskLevel: parsed.data.review.riskLevel ?? null,
      rationale: parsed.data.review.rationale ?? null,
      overrulable: entry.denial !== undefined && !entry.overruled,
    });
  }
  /** Reports a reviewed command item's completion once, never its output. */
  private completeReviewedItem(params: unknown): void {
    const completed = escalatedItemSchema.safeParse(params);
    if (!completed.success) return;
    const entry = [...this.reviews.values()].find(
      (e) =>
        !e.itemCompleted &&
        e.identity.threadId === completed.data.threadId &&
        e.identity.turnId === completed.data.turnId &&
        e.identity.targetItemId === completed.data.item.id,
    );
    if (!entry) return;
    for (const e of this.reviews.values())
      if (
        e.identity.threadId === entry.identity.threadId &&
        e.identity.targetItemId === entry.identity.targetItemId
      )
        e.itemCompleted = true;
    const { reviewId: _reviewId, ...target } = entry.identity;
    this.emitReview({
      kind: "itemCompleted",
      target,
      exitCode: completed.data.item.exitCode ?? null,
      durationMs: completed.data.item.durationMs ?? null,
    });
  }
  /**
   * Denials of matching reviews can no longer be overruled; each is reported once. `drop` also
   * forgets the reviews, once their turn is over.
   */
  private endReviews(
    reason: string,
    {
      threadId,
      turnId,
      drop,
    }: { threadId?: string; turnId?: string; drop: boolean },
  ): void {
    for (const [key, entry] of this.reviews) {
      if (
        (threadId !== undefined && entry.identity.threadId !== threadId) ||
        (turnId !== undefined && entry.identity.turnId !== turnId)
      )
        continue;
      if (entry.denial && !entry.ended && !entry.overruled)
        this.emitReview({
          kind: "overruleEnded",
          identity: entry.identity,
          reason,
        });
      entry.ended = true;
      if (drop) this.reviews.delete(key);
    }
  }
  async replySandboxEscalation(
    identity: NativeInputEndpointIdentity,
    decision: "accept" | "decline",
  ): Promise<boolean> {
    const entry = this.escalations.get(nativeEndpointKey(identity));
    if (!entry || entry.answered || entry.ended || entry.child !== this.child)
      return false;
    entry.answered = decision;
    try {
      await this.send(
        `${JSON.stringify({ id: identity.requestId, result: { decision } })}\n`,
      );
      return true;
    } catch {
      return false;
    }
  }
  private emitEscalation(event: SandboxEscalationEvent): boolean {
    try {
      return this.sandboxEscalation?.(event) === true;
    } catch {
      return false;
    }
  }
  /** Ends matching unanswered escalations once each; none can be answered after. */
  private endEscalations(
    reason: string,
    threadId?: string,
    turnId?: string,
  ): void {
    for (const entry of this.escalations.values()) {
      if (
        entry.answered ||
        entry.ended ||
        (threadId !== undefined && entry.identity.threadId !== threadId) ||
        (turnId !== undefined && entry.identity.turnId !== turnId)
      )
        continue;
      entry.ended = true;
      this.emitEscalation({ kind: "ended", identity: entry.identity, reason });
    }
  }
  /** Takes a command approval of an escalate-approval turn; false leaves it to the denial path. */
  private receiveSandboxEscalation(
    child: ChildProcessWithoutNullStreams,
    requestId: string | number,
    params: unknown,
  ): boolean {
    const request = commandApprovalSchema.safeParse(params);
    if (!request.success || !this.sandboxEscalation) return false;
    const turn = this.escalationTurns.get(request.data.threadId);
    if (turn === undefined || (turn !== null && turn !== request.data.turnId))
      return false;
    const identity = nativeInputEndpointIdentitySchema.safeParse({
      requestId,
      runtimeGeneration: this.nativeGeneration,
      threadId: request.data.threadId,
      turnId: request.data.turnId,
      itemId: request.data.itemId,
    });
    if (!identity.success) return false;
    const key = nativeEndpointKey(identity.data);
    // A retransmission of a held request stays owned and is never answered a second time.
    if (this.escalations.has(key)) return true;
    this.escalations.set(key, { identity: identity.data, child });
    if (
      this.emitEscalation({
        kind: "requested",
        identity: identity.data,
        command: request.data.command,
        cwd: request.data.cwd,
        reason: request.data.reason ?? null,
      })
    )
      return true;
    this.escalations.delete(key);
    return false;
  }
  /**
   * Codex's `serverRequest/resolved` for an escalation request. After cab's answer it confirms
   * the reply, and the entry waits for its command item; before an answer, Codex resolved the
   * request itself, so it ends and can no longer be answered. False when it names no escalation.
   */
  private resolveEscalation(
    threadId: string,
    requestId: string | number,
  ): boolean {
    for (const [key, entry] of this.escalations)
      if (
        entry.child === this.child &&
        entry.identity.threadId === threadId &&
        entry.identity.requestId === requestId
      ) {
        if (entry.answered) return true;
        this.escalations.delete(key);
        if (!entry.ended)
          this.emitEscalation({
            kind: "ended",
            identity: entry.identity,
            reason: "Resolved by the runtime before an answer",
          });
        return true;
      }
    return false;
  }
  /** Reports the completed command item of an escalation, never its output. */
  private completeEscalation(params: unknown): void {
    const completed = escalatedItemSchema.safeParse(params);
    if (!completed.success) return;
    for (const [key, entry] of this.escalations)
      if (
        entry.identity.threadId === completed.data.threadId &&
        entry.identity.turnId === completed.data.turnId &&
        entry.identity.itemId === completed.data.item.id
      ) {
        this.escalations.delete(key);
        if (entry.ended) continue;
        // Codex settled an unanswered request itself, so nobody can answer it any more.
        this.emitEscalation(
          entry.answered
            ? {
                kind: "completed",
                identity: entry.identity,
                exitCode: completed.data.item.exitCode ?? null,
                durationMs: completed.data.item.durationMs ?? null,
              }
            : {
                kind: "ended",
                identity: entry.identity,
                reason: "Item completed unanswered",
              },
        );
      }
  }
  onUserInputRequest(
    listener: (request: RuntimeUserInputRequest) => void,
  ): void {
    this.nativeRequest = listener;
  }
  onUserInputOutcome(
    listener: (outcome: RuntimeUserInputOutcome) => void,
  ): void {
    this.nativeOutcome = listener;
  }
  currentUserInputGeneration(): string | undefined {
    return this.failure ? undefined : this.nativeGeneration;
  }
  private emitNative(
    endpoint: NativeEndpoint,
    outcome: RuntimeUserInputOutcome["outcome"],
    reason: string,
  ): void {
    if (
      endpoint.state === "confirmed" ||
      endpoint.state === "uncertain" ||
      endpoint.state === "unavailable"
    )
      return;
    endpoint.state = outcome;
    endpoint.outcomeRecorded = false;
    try {
      if (this.nativeOutcome) {
        this.nativeOutcome({
          ...endpoint.call.identity,
          ...endpoint.intent,
          outcome,
          reason,
          ...(endpoint.orderedReceipt
            ? { orderedReceipt: { ...endpoint.orderedReceipt } }
            : {}),
        });
        endpoint.outcomeRecorded = true;
      }
      if (
        outcome !== "sent-unconfirmed" &&
        endpoint.outcomeRecorded &&
        !endpoint.writeInFlight &&
        (outcome !== "confirmed" || endpoint.turnEnded)
      )
        this.retireNativeEndpoint(endpoint.call.identity);
    } catch {
      endpoint.state = "uncertain";
      this.reportUnexpected({
        method: "native-outcome-could-not-be-recorded",
        threadId: endpoint.call.identity.threadId,
        turnId: endpoint.call.identity.turnId,
      });
    }
  }
  cancelUserInput(identity: NativeInputEndpointIdentity, reason: string): void {
    const endpoint = this.nativeEndpoints.get(nativeEndpointKey(identity));
    if (endpoint) {
      if (endpoint.state === "writing" && endpoint.resolved) return;
      const waiting = this.nativeReadbacks.get(identity.threadId);
      if (
        waiting &&
        waiting.child === this.child &&
        waiting.id === identity.requestId &&
        nativeInputRequestSchema.parse(waiting.input).turnId === identity.turnId
      )
        waiting.invalid = true;
      this.emitNative(
        endpoint,
        endpoint.intent ? "uncertain" : "unavailable",
        reason,
      );
    }
  }
  private cancelNativeTurn(
    threadId: string,
    turnId: string,
    reason: string,
  ): void {
    for (const endpoint of this.nativeEndpointsForTurn(threadId, turnId))
      this.cancelUserInput(endpoint.call.identity, reason);
  }

  private retireNativeTurn(
    threadId: string,
    turnId: string,
    reason: string,
  ): void {
    const activeTurn = this.nativeTurns.get(threadId);
    const waiting = this.nativeReadbacks.get(threadId);
    const waitingRequest = waiting
      ? nativeInputRequestSchema.safeParse(waiting.input)
      : undefined;
    const waitingTurn = waitingRequest?.success
      ? waitingRequest.data.turnId
      : undefined;
    const turnStartPending = [...this.pending.values()].some((pending) => {
      if (pending.method !== "turn/start") return false;
      const params = threadIdParamsSchema.safeParse(pending.params);
      return params.success && params.data.threadId === threadId;
    });
    const ownsThreadState =
      activeTurn === turnId ||
      (activeTurn === undefined &&
        !turnStartPending &&
        (waiting === undefined || waitingTurn === turnId));
    this.cancelNativeTurn(threadId, turnId, reason);
    for (const endpoint of this.nativeEndpointsForTurn(threadId, turnId)) {
      endpoint.turnEnded = true;
      if (endpoint.outcomeRecorded && !endpoint.writeInFlight)
        this.retireNativeEndpoint(endpoint.call.identity);
    }
    if (waiting) {
      const request = nativeInputRequestSchema.safeParse(waiting.input);
      if (request.success && request.data.turnId === turnId) {
        waiting.invalid = true;
        this.nativeReadbacks.delete(threadId);
      }
    }
    const turnKey = `${threadId}:${turnId}`;
    this.invalidNativeTurns.delete(turnKey);
    if (this.nativeTurns.get(threadId) === turnId)
      this.nativeTurns.delete(threadId);
    if (ownsThreadState) {
      this.threadSnapshots.delete(threadId);
    }
    this.threadSnapshots.trimSettledEntries();
  }
  async replyUserInput(
    identity: NativeInputEndpointIdentity,
    reply: NativeInputReply,
    beforeWrite: () => RuntimeReplyIntent,
  ): Promise<void> {
    const endpoint = this.nativeEndpoints.get(nativeEndpointKey(identity));
    const child = this.child;
    if (
      !endpoint ||
      !child ||
      identity.runtimeGeneration !== this.currentUserInputGeneration() ||
      endpoint.state !== "pending"
    )
      throw new Error("Native endpoint unavailable");
    const encoded = encodeNativeInputReply(
      endpoint.call.request,
      reply.answers,
    );
    const line = `${JSON.stringify({ id: identity.requestId, result: encoded })}\n`;
    return await new Promise<void>((resolve, reject) => {
      try {
        const intent = beforeWrite();
        if (
          !intent.replyIntentId ||
          intent.answerDigest !== structuredAnswerDigest(encoded.answers)
        )
          throw new Error("Invalid native reply intent");
        if (
          endpoint.state !== "pending" ||
          this.child !== child ||
          identity.runtimeGeneration !== this.currentUserInputGeneration()
        )
          throw new Error("Native endpoint changed before write");
        endpoint.intent = { ...intent };
        endpoint.state = "writing";
        endpoint.writeInFlight = true;
        const orderedReceipt = {
          writeInitiated: ++endpoint.order,
        } as NonNullable<RuntimeUserInputOutcome["orderedReceipt"]>;
        endpoint.orderedReceipt = orderedReceipt;
        child.stdin.write(line, (error) => {
          endpoint.writeInFlight = false;
          if (
            error ||
            this.child !== child ||
            endpoint.state === "uncertain" ||
            endpoint.state === "unavailable"
          ) {
            if (
              (endpoint.state === "uncertain" ||
                endpoint.state === "unavailable") &&
              endpoint.outcomeRecorded
            )
              this.retireNativeEndpoint(endpoint.call.identity);
            else
              this.emitNative(
                endpoint,
                "uncertain",
                "Native write failed or endpoint lost",
              );
            reject(error ?? new Error("Native endpoint unavailable"));
            return;
          }
          orderedReceipt.stdinSucceeded = ++endpoint.order;
          this.emitNative(
            endpoint,
            endpoint.resolved ? "confirmed" : "sent-unconfirmed",
            endpoint.resolved
              ? "Matching resolution after successful stdin write"
              : "Successful stdin write; resolution pending",
          );
          resolve();
        });
      } catch (error) {
        endpoint.writeInFlight = false;
        if (endpoint.intent)
          this.emitNative(endpoint, "uncertain", "Native write failed");
        reject(error);
      }
    });
  }
  private async qualifyExecutable(
    environment: NodeJS.ProcessEnv,
    executable: string,
  ): Promise<void> {
    this.nativeExecutable = undefined;
    try {
      const stdout = await new Promise<string>((resolve, reject) => {
        const probe = spawn(executable, ["--version"], {
          env: environment,
          detached: true,
          stdio: "pipe",
        });
        let output = "";
        let bytes = 0;
        let failed = false;
        const terminate = () => {
          failed = true;
          // Like execFile's timeout, close readers even if a descendant inherited them.
          probe.stdout.destroy();
          probe.stderr.destroy();
          probe.kill("SIGKILL");
        };
        const timer = setTimeout(terminate, 1000);
        probe.on("error", (error) => {
          clearTimeout(timer);
          reject(error);
        });
        probe.on("close", (code) => {
          clearTimeout(timer);
          if (failed || code !== 0)
            reject(new Error("Codex version probe failed"));
          else resolve(output);
        });
        probe.stdin.end();
        for (const stream of [probe.stdout, probe.stderr])
          stream.on("data", (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes > 4096) terminate();
            else if (stream === probe.stdout) output += chunk.toString("utf8");
          });
      });
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(executable))
        hash.update(chunk);
      const executableHash = hash.digest("hex");
      if (
        stdout.trim() === qualifiedCodexVersion &&
        executableHash ===
          (this.options.qualifiedExecutableHash ??
            "e89718aa1969bfc4a471277bdc4679a3a3529293de0a309909822dfd67ddb77a")
      )
        this.nativeExecutable = { codexVersion: stdout.trim(), executableHash };
    } catch {
      /* General runtime remains usable without native qualification. */
    }
  }
  private captureNativeQualification(
    threadId: string,
    input: unknown,
  ): NativeInputProtocolQualification | undefined {
    const parsed = z
      .object({
        thread: z.object({ id: z.literal(threadId) }),
        model: z.string().min(1),
        modelProvider: z.string().min(1),
        reasoningEffort: z.string().nullable(),
        serviceTier: z.string().nullable(),
        collaborationMode: z.object({
          mode: z.literal("default"),
          settings: z.object({
            model: z.string(),
            reasoning_effort: z.string().nullable(),
            developer_instructions: z.string().nullable(),
          }),
        }),
      })
      .safeParse(input);
    const snapshot = this.threadSnapshots.get(threadId);
    const startedSettings = snapshot?.settings;
    if (!parsed.success || !this.nativeExecutable || !this.nativeGeneration)
      return undefined;
    const data = parsed.data;
    if (
      data.collaborationMode.settings.model !== data.model ||
      data.collaborationMode.settings.reasoning_effort !== data.reasoningEffort
    )
      return undefined;
    if (
      startedSettings &&
      ["model", "modelProvider", "reasoningEffort", "serviceTier"].some(
        (key) =>
          startedSettings[key as keyof typeof startedSettings] !==
          data[key as keyof typeof data],
      )
    )
      return undefined;
    const definitions = snapshot?.tools;
    if (!definitions) return undefined;
    const toolDigest = createHash("sha256")
      .update(JSON.stringify(definitions))
      .digest("hex");
    let prior: RuntimeThreadQualification | null;
    try {
      prior = this.options.safety.threadQualification(threadId);
    } catch {
      return undefined;
    }
    if (!prior || prior.toolDigest !== toolDigest) return undefined;
    const qualification = codexNativeInputQualificationSchema.safeParse({
      ...this.nativeExecutable,
      threadId,
      runtimeGeneration: this.nativeGeneration,
      mode: "default",
      model: data.model,
      modelProvider: data.modelProvider,
      reasoningEffort: data.reasoningEffort,
      serviceTier: data.serviceTier,
      developerInstructionsDigest: createHash("sha256")
        .update(
          JSON.stringify(
            data.collaborationMode.settings.developer_instructions,
          ),
        )
        .digest("hex"),
      continuation: "synchronous",
    });
    if (!qualification.success) return undefined;
    const observed = {
      threadId,
      toolDigest,
      codexVersion: this.nativeExecutable.codexVersion,
      executableHash: this.nativeExecutable.executableHash,
      model: data.model,
      modelProvider: data.modelProvider,
      reasoningEffort: data.reasoningEffort,
      serviceTier: data.serviceTier,
      developerInstructionsDigest:
        qualification.data.developerInstructionsDigest,
    };
    const priorFacts = [
      prior.codexVersion,
      prior.executableHash,
      prior.model,
      prior.modelProvider,
      prior.reasoningEffort,
      prior.serviceTier,
      prior.developerInstructionsDigest,
    ];
    try {
      if (priorFacts.every((value) => value === null)) {
        if (!startedSettings) return undefined;
        this.options.safety.recordThreadQualification(observed);
      } else if (
        JSON.stringify(priorFacts) !==
        JSON.stringify([
          observed.codexVersion,
          observed.executableHash,
          observed.model,
          observed.modelProvider,
          observed.reasoningEffort,
          observed.serviceTier,
          observed.developerInstructionsDigest,
        ])
      ) {
        return undefined;
      }
    } catch {
      return undefined;
    }
    return qualification.data;
  }
  private receiveNativeRequest(
    child: ChildProcessWithoutNullStreams,
    id: string | number,
    input: unknown,
  ): boolean {
    try {
      boundedQuestionPayload(input);
      const request = nativeInputRequestSchema.parse(input);
      nativeInputEndpointIdentitySchema.shape.requestId.parse(id);
      const threadId = request.threadId;
      if (
        !this.nativeExecutable ||
        !this.nativeRequest ||
        !this.nativeGeneration
      )
        return false;
      const digest = createHash("sha256")
        .update(JSON.stringify(input))
        .digest("hex");
      const identity = {
        requestId: id,
        runtimeGeneration: this.nativeGeneration,
        threadId,
        turnId: request.turnId,
        itemId: request.itemId,
      };
      const knownRequest = this.nativeEndpointByRpcId(identity);
      const terminal = this.persistedTerminal(threadId, request.turnId);
      const history = this.options.safety.nativeEndpointHistory(identity);
      const prior = this.nativeReadbacks.get(threadId);
      // Resume retransmission can arrive after the operator has already answered.
      // It is the same request, never permission to expose or reply a second time.
      if (
        prior &&
        !prior.invalid &&
        prior.child === child &&
        child === this.child &&
        prior.id === id &&
        isDeepStrictEqual(prior.input, input) &&
        prior.requested &&
        prior.responded &&
        prior.replays === 0 &&
        knownRequest !== undefined &&
        nativeEndpointKey(knownRequest.call.identity) ===
          nativeEndpointKey(identity) &&
        history === "exact-identity-seen" &&
        this.nativeTurns.get(threadId) === request.turnId &&
        !this.invalidNativeTurns.has(`${threadId}:${request.turnId}`) &&
        terminal === null &&
        ["pending", "writing", "sent-unconfirmed", "confirmed"].includes(
          knownRequest.state,
        )
      ) {
        prior.replays++;
        return true;
      }
      const nativeReplay = {
        runtimeGeneration: this.nativeGeneration,
        requestId: id,
        itemId: request.itemId,
        paramsDigest: digest,
        originalParamsDigest: prior?.digest ?? knownRequest?.digest ?? null,
        endpointState: knownRequest?.state ?? null,
        acceptedReplays: prior?.replays ?? 0,
        identical: Boolean(
          prior && prior.id === id && isDeepStrictEqual(prior.input, input),
        ),
      };
      if (
        terminal !== null ||
        (history !== "new" && history !== "exact-identity-seen") ||
        (history === "exact-identity-seen" && !knownRequest) ||
        (knownRequest &&
          (knownRequest.state !== "pending" ||
            knownRequest.call.identity.turnId !== request.turnId ||
            knownRequest.call.identity.itemId !== request.itemId))
      ) {
        if (
          knownRequest &&
          ["pending", "writing", "sent-unconfirmed"].includes(
            knownRequest.state,
          )
        ) {
          this.cancelUserInput(
            knownRequest.call.identity,
            "Conflicting or late native replay",
          );
          const waiting = this.nativeReadbacks.get(threadId);
          if (
            waiting &&
            nativeInputRequestSchema.parse(waiting.input).turnId ===
              knownRequest.call.identity.turnId
          )
            waiting.invalid = true;
        }
        this.reportUnexpected(
          {
            method: "stale-native-input",
            nativeReplay,
            threadId,
            turnId: request.turnId,
          },
          child,
        );
        return true;
      }
      if (prior) {
        const endpoint = this.nativeEndpointsForTurn(
          threadId,
          request.turnId,
        )[0];
        prior.invalid = true;
        if (endpoint)
          this.cancelUserInput(
            endpoint.call.identity,
            "Conflicting or repeated native request",
          );
        this.reportUnexpected(
          {
            method: "conflicting-native-input",
            nativeReplay,
            threadId,
            turnId: request.turnId,
          },
          child,
        );
        return true;
      }
      this.nativeReadbacks.set(threadId, {
        input,
        id,
        child,
        digest,
        requested: false,
        responded: false,
        replays: 0,
        invalid: false,
      });
      void this.qualifyNativeRequest(threadId);
      return true;
    } catch {
      return false;
    }
  }
  private async qualifyNativeRequest(threadId: string): Promise<void> {
    const pending = this.nativeReadbacks.get(threadId);
    if (!pending || pending.requested || !this.nativeTurns.has(threadId))
      return;
    pending.requested = true;
    try {
      const rawResponse = await this.request(
        "thread/resume",
        { threadId },
        () => {
          pending.responded = true;
        },
      );
      if (this.nativeReadbacks.get(threadId) !== pending)
        throw new Error("Native readback replaced");
      const resumed = thread.parse(rawResponse);
      if (resumed.thread.id !== threadId)
        throw new Error("Native resume identity mismatch");
      const qualification = this.captureNativeQualification(
        threadId,
        rawResponse,
      );
      if (!qualification || pending.invalid || this.child !== pending.child)
        throw new Error("Native request unqualified");
      const request = parseNativeInputRequest(pending.input, qualification);
      if (
        this.nativeTurns.get(threadId) !== request.turnId ||
        this.persistedTerminal(threadId, request.turnId) !== null ||
        this.invalidNativeTurns.has(`${threadId}:${request.turnId}`)
      )
        throw new Error("Native turn unavailable");
      const identity = {
        requestId: pending.id,
        runtimeGeneration: qualification.runtimeGeneration,
        threadId,
        turnId: request.turnId,
        itemId: request.itemId,
      };
      if (this.options.safety.nativeEndpointHistory(identity) !== "new")
        throw new Error("Native endpoint history is not fresh");
      const call = { identity, request, qualification };
      this.addNativeEndpoint({
        call,
        digest: pending.digest,
        state: "pending",
        resolved: false,
        order: 0,
        writeInFlight: false,
        outcomeRecorded: false,
        turnEnded: false,
      });
      this.nativeRequest?.(call);
    } catch {
      const turnId = nativeInputRequestSchema.parse(pending.input).turnId;
      this.reportUnexpected(
        {
          method: "unqualified-native-input",
          threadId,
          ...(turnId ? { turnId } : {}),
        },
        pending.child,
      );
    }
  }
  private receiveNativeNotification(method: string, params: unknown): void {
    if (method === "serverRequest/resolved") {
      const parsed = serverRequestResolvedSchema.safeParse(params);
      if (!parsed.success) return;
      if (this.resolveEscalation(parsed.data.threadId, parsed.data.requestId))
        return;
      const waiting = this.nativeReadbacks.get(parsed.data.threadId);
      const endpoint = this.nativeGeneration
        ? this.nativeEndpointByRpcId({
            requestId: parsed.data.requestId,
            runtimeGeneration: this.nativeGeneration,
            threadId: parsed.data.threadId,
            turnId: "",
            itemId: "",
          })
        : undefined;
      if (
        waiting &&
        waiting.child === this.child &&
        waiting.id === parsed.data.requestId &&
        !endpoint
      ) {
        waiting.invalid = true;
        this.reportUnexpected({
          method: "native-resolution-before-qualification",
          threadId: parsed.data.threadId,
        });
        return;
      }
      if (endpoint) {
        if (endpoint.state === "pending")
          this.emitNative(
            endpoint,
            "unavailable",
            "Resolution before native write",
          );
        else if (endpoint.state === "writing") {
          if (!endpoint.resolved && endpoint.orderedReceipt)
            endpoint.orderedReceipt.matchingResolution = ++endpoint.order;
          endpoint.resolved = true;
        } else if (endpoint.state === "sent-unconfirmed") {
          if (endpoint.orderedReceipt)
            endpoint.orderedReceipt.matchingResolution = ++endpoint.order;
          this.emitNative(
            endpoint,
            "confirmed",
            "Matching resolution after successful stdin write",
          );
        }
        return;
      }
      this.reportUnexpected({
        method: "unmatched-native-resolution",
        threadId: parsed.data.threadId,
      });
    }
    if (method === "item/started" || method === "item/completed") {
      const parsed = nativeItemNotificationSchema.safeParse(params);
      if (parsed.success) {
        const { item, threadId, turnId } = parsed.data;
        if (
          item.delivery === "async" ||
          item.questions != null ||
          item.name === "request_user_input_async"
        ) {
          this.invalidNativeTurns.add(`${threadId}:${turnId}`);
          const waiting = this.nativeReadbacks.get(threadId);
          if (waiting) waiting.invalid = true;
          this.cancelNativeTurn(
            threadId,
            turnId,
            "Unqualified asynchronous input origin",
          );
          this.reportUnexpected({
            method: "unqualified-async-input",
            threadId,
            turnId,
          });
        }
      }
    }
  }
  private processIdentityValue: RuntimeProcessIdentity | null = null;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    {
      resolve(value: unknown): void;
      reject(error: Error): void;
      beforeResolve?(value: unknown): void;
      timer: NodeJS.Timeout | undefined;
      method: string;
      params: unknown;
      processIdentity: RuntimeProcessIdentity | null;
    }
  >();
  /** Each thread's workspace roots, so file paths can be made relative; masked when unknown. */
  private readonly threadWorkspace = new Map<string, readonly string[]>();
  private readonly unavailableMcpGrants = new Map<string, string[]>();
  private readonly events = new EventEmitter();
  private unexpected?: (request: UnexpectedRequest) => void;
  private toolCall?: (call: RuntimeToolCall) => Promise<RuntimeToolResult>;
  private terminalAnomaly?: (anomaly: {
    threadId?: string;
    turnId?: string;
    reason: string;
  }) => void;
  private conversationEvent?: (event: RuntimeConversationEvent) => void;
  private diagnosticEvent?: (event: RuntimeDiagnosticEvent) => void;
  private turnActivity?: (activity: {
    threadId: string;
    turnId: string;
  }) => void;
  private readonly observedThreadSettings = new Map<
    string,
    RuntimeObservedSettings
  >();
  private readonly conversationTurns = new Map<
    string,
    PendingConversationTurn
  >();
  private conversationBufferBytes = 0;
  private conversationCaptureSaturated = false;
  private readonly overflowedConversationTurns = new Set<string>();
  private conversationOverflowIdentityCapExceeded = false;
  private failure: Error | undefined;

  private isThreadSnapshotPinned(threadId: string): boolean {
    if (this.nativeTurns.has(threadId) || this.nativeReadbacks.has(threadId))
      return true;
    for (const pending of this.pending.values()) {
      if (pending.method !== "thread/resume" && pending.method !== "turn/start")
        continue;
      const params = nonEmptyThreadIdParamsSchema.safeParse(pending.params);
      if (params.success && params.data.threadId === threadId) return true;
    }
    return [...this.nativeEndpoints.values()].some(
      (endpoint) =>
        endpoint.call.identity.threadId === threadId && !endpoint.turnEnded,
    );
  }

  private nativeTurnKey(threadId: string, turnId: string): string {
    return JSON.stringify([threadId, turnId]);
  }

  private nativeRpcKey(identity: NativeInputEndpointIdentity): string {
    return JSON.stringify([
      identity.runtimeGeneration,
      identity.threadId,
      typeof identity.requestId,
      String(identity.requestId),
    ]);
  }

  private addNativeEndpoint(endpoint: NativeEndpoint): void {
    const key = nativeEndpointKey(endpoint.call.identity);
    this.nativeEndpoints.set(key, endpoint);
    const turnKey = this.nativeTurnKey(
      endpoint.call.identity.threadId,
      endpoint.call.identity.turnId,
    );
    const turnKeys =
      this.nativeEndpointsByTurn.get(turnKey) ?? new Set<string>();
    turnKeys.add(key);
    this.nativeEndpointsByTurn.set(turnKey, turnKeys);
    const rpcKey = this.nativeRpcKey(endpoint.call.identity);
    const rpcKeys =
      this.nativeEndpointsByRpcId.get(rpcKey) ?? new Set<string>();
    rpcKeys.add(key);
    this.nativeEndpointsByRpcId.set(rpcKey, rpcKeys);
  }

  private nativeEndpointByRpcId(
    identity: NativeInputEndpointIdentity,
  ): NativeEndpoint | undefined {
    const keys = this.nativeEndpointsByRpcId.get(this.nativeRpcKey(identity));
    if (!keys || keys.size === 0) return undefined;
    if (keys.size !== 1)
      throw new Error("Active native RPC identity is ambiguous");
    const key = keys.values().next().value as string | undefined;
    return key ? this.nativeEndpoints.get(key) : undefined;
  }

  private nativeEndpointsForTurn(
    threadId: string,
    turnId: string,
  ): NativeEndpoint[] {
    const keys = this.nativeEndpointsByTurn.get(
      this.nativeTurnKey(threadId, turnId),
    );
    if (!keys) return [];
    return [...keys]
      .map((key) => this.nativeEndpoints.get(key))
      .filter((endpoint): endpoint is NativeEndpoint => endpoint !== undefined);
  }

  private retireNativeEndpoint(identity: NativeInputEndpointIdentity): void {
    const key = nativeEndpointKey(identity);
    const endpoint = this.nativeEndpoints.get(key);
    if (!endpoint) return;
    this.nativeEndpoints.delete(key);
    const turnKey = this.nativeTurnKey(identity.threadId, identity.turnId);
    const turnKeys = this.nativeEndpointsByTurn.get(turnKey);
    turnKeys?.delete(key);
    if (turnKeys?.size === 0) this.nativeEndpointsByTurn.delete(turnKey);
    const rpcKey = this.nativeRpcKey(identity);
    const rpcKeys = this.nativeEndpointsByRpcId.get(rpcKey);
    rpcKeys?.delete(key);
    if (rpcKeys?.size === 0) this.nativeEndpointsByRpcId.delete(rpcKey);
    this.threadSnapshots.trimSettledEntries();
  }

  private persistedTerminal(
    threadId: string,
    turnId: string,
  ): RuntimeTerminalEvidence | null {
    const generation = this.nativeGeneration;
    if (!generation) throw new Error("Runtime stopped");
    try {
      return this.options.safety.terminal(threadId, turnId, generation);
    } catch {
      this.terminalAnomaly?.({
        threadId,
        turnId,
        reason: "Terminal evidence could not be read",
      });
      throw new Error("Runtime terminal evidence unavailable");
    }
  }

  private terminalOutcome(
    threadId: string,
    turnId: string,
  ): "completed" | "failed" | null {
    const generation = this.nativeGeneration;
    if (!generation) throw new Error("Runtime stopped");
    let evidence: RuntimeTerminalEvidence | null;
    try {
      evidence = this.options.safety.terminalForWait(
        threadId,
        turnId,
        generation,
      );
    } catch {
      this.terminalAnomaly?.({
        threadId,
        turnId,
        reason: "Terminal evidence could not be verified for the bound turn",
      });
      throw new Error("Runtime terminal evidence unavailable");
    }
    if (!evidence) return null;
    if (
      evidence.workId === null ||
      evidence.conflicted ||
      evidence.firstStatus === null
    ) {
      this.terminalAnomaly?.({
        threadId,
        turnId,
        reason: "Terminal evidence is incomplete or conflicting",
      });
      throw new Error("Runtime terminal evidence is uncertain");
    }
    return evidence.firstStatus;
  }

  constructor(
    private readonly executable = "codex",
    private readonly options: {
      safety: RuntimeSafetyPort;
      spawnEnvironment?: () => NodeJS.ProcessEnv;
      /** Test-only executable identity for deterministic stdio fixtures. */
      qualifiedExecutableHash?: string;
      /** Test-only bound on one MCP server listing page; defaults to five minutes. */
      mcpListingTimeoutMs?: number;
      /** Test-only OS boundary for deterministic attached child identity. */
      captureProcessIdentity?: (
        pid: number | undefined,
      ) => Promise<RuntimeProcessIdentity | null>;
      /** First delay before a failed `model/list` read is retried (it doubles, to 10 min); default 30s. */
      settingsRetryMs?: number;
    },
  ) {}

  private supported: Map<string, readonly string[]> | undefined;
  private settingsRead: Promise<void> | undefined;
  private settingsRetry: NodeJS.Timeout | undefined;
  private settingsFailures = 0;
  private admissionChanged?: () => void;

  /** Undefined until `model/list` has been read; `default` is the default model's entry. */
  supportedSettings(): Record<string, readonly string[]> | undefined {
    return this.supported && Object.fromEntries(this.supported);
  }

  onAdmissionChange(listener: () => void): void {
    this.admissionChanged = listener;
  }

  /** Refuses configured values the runtime's own catalogue lacks; no settings is never a wait. */
  async preflightTurn(input: {
    workspace: string;
    settings?: RuntimeTurnSettings;
  }): Promise<string | undefined> {
    const { settings } = input;
    if (
      !settings ||
      (settings.model === null && settings.reasoningEffort === null)
    )
      return undefined;
    const unavailable = (reason: string) =>
      `Codex runtime unavailable: ${reason}`;
    const supported = this.supported;
    if (!supported) {
      this.readSupportedSettings();
      return unavailable("supported models are unknown");
    }
    const model = settings.model ?? "default";
    // `default` names the catalogue's default entry, never a model to send.
    const efforts =
      settings.model === "default" ? undefined : supported.get(model);
    if (!efforts) return unavailable(`model ${model} is not supported`);
    if (
      settings.reasoningEffort !== null &&
      !efforts.includes(settings.reasoningEffort)
    )
      return unavailable(
        `effort ${settings.reasoningEffort} is not supported for ${model}`,
      );
    return undefined;
  }

  /**
   * Single-flight and never awaited by a caller. A failed read schedules one retry with
   * doubling backoff, so an idle installation still learns the catalogue; the next preflight
   * of work with settings also reads it again. Success wakes admission for waiting work.
   */
  private readSupportedSettings(): void {
    const child = this.child;
    if (!child || this.supported || this.settingsRead) return;
    this.settingsRead = this.listSupportedSettings().then(
      (supported) => {
        if (this.child !== child) return;
        this.supported = supported;
        this.settingsRead = undefined;
        this.settingsFailures = 0;
        setTimeout(() => {
          if (this.child === child) this.admissionChanged?.();
        }, 0).unref();
      },
      () => {
        if (this.child !== child) return;
        this.settingsRead = undefined;
        if (this.settingsRetry) return;
        const base = this.options.settingsRetryMs ?? defaultSettingsRetryMs;
        const delay = Math.min(
          base * 2 ** this.settingsFailures++,
          maxSettingsRetryMs,
        );
        this.settingsRetry = setTimeout(() => {
          this.settingsRetry = undefined;
          if (this.child === child) this.readSupportedSettings();
        }, delay);
        this.settingsRetry.unref();
      },
    );
  }

  private resetSupportedSettings(): void {
    this.supported = undefined;
    this.settingsRead = undefined;
    this.settingsFailures = 0;
    clearTimeout(this.settingsRetry);
    this.settingsRetry = undefined;
  }

  private async listSupportedSettings(): Promise<
    Map<string, readonly string[]>
  > {
    const entries: { model: string; efforts: string[] }[] = [];
    let defaultEfforts: string[] | undefined;
    let cursor: string | null = null;
    for (let page = 0; page < maxModelListPages; page += 1) {
      const listed: z.infer<typeof modelList> = modelList.parse(
        await this.request("model/list", cursor ? { cursor } : {}),
      );
      for (const entry of listed.data) {
        const efforts = entry.supportedReasoningEfforts.map(
          (effort) => effort.reasoningEffort,
        );
        entries.push({ model: entry.model, efforts });
        if (entry.isDefault) defaultEfforts = efforts;
      }
      cursor = listed.nextCursor ?? null;
      if (!cursor) break;
    }
    // An unfinished listing or one without a default marker cannot vouch for `default`.
    if (cursor || !defaultEfforts) throw new Error("model/list is incomplete");
    const models = [{ model: "default", efforts: defaultEfforts }, ...entries];
    supportedRuntimeSettingsSchema.parse({ models });
    return new Map(models.map((entry) => [entry.model, entry.efforts]));
  }

  onUnexpectedRequest(listener: (request: UnexpectedRequest) => void): void {
    this.unexpected = listener;
  }

  onFailure(listener: (error: Error) => void): void {
    this.events.on("failure", listener);
  }

  onToolCall(
    listener: (call: RuntimeToolCall) => Promise<RuntimeToolResult>,
  ): void {
    this.toolCall = listener;
  }

  onTerminalAnomaly(
    listener: (anomaly: {
      threadId?: string;
      turnId?: string;
      reason: string;
    }) => void,
  ): void {
    this.terminalAnomaly = listener;
  }

  onConversationEvent(
    listener: (event: RuntimeConversationEvent) => void,
  ): void {
    this.conversationEvent = listener;
  }

  onTurnActivity(
    listener: (activity: { threadId: string; turnId: string }) => void,
  ): void {
    this.turnActivity = listener;
  }

  onDiagnosticEvent(listener: (event: RuntimeDiagnosticEvent) => void): void {
    this.diagnosticEvent = listener;
  }

  observedSettings(threadId: string): RuntimeObservedSettings | undefined {
    return this.observedThreadSettings.get(threadId);
  }

  async start(): Promise<void> {
    const environment = this.options.spawnEnvironment?.() ?? process.env;
    // One resolution feeds both qualification and spawn, so the hashed file is the one run.
    const executable = isAbsolute(this.executable)
      ? this.executable
      : ((await resolveOnPath(this.executable, environment)) ??
        this.executable);
    if (this.child) throw new Error("Runtime already started");
    this.failure = undefined;
    this.clearConversationCaptures();
    this.nativeGeneration = randomUUID();
    this.resetSupportedSettings();
    this.nativeEndpoints.clear();
    this.nativeEndpointsByTurn.clear();
    this.nativeEndpointsByRpcId.clear();
    this.threadSnapshots.clear();
    this.nativeTurns.clear();
    this.invalidNativeTurns.clear();
    this.nativeReadbacks.clear();
    const child = spawn(
      executable,
      [
        "app-server",
        "-c",
        "approval_policy=never",
        "-c",
        "sandbox_mode=workspace-write",
        // codex-cli 0.166.0 offers `update_plan`, the plan source, only behind this gate.
        "-c",
        "tools.update_plan.enabled=true",
        "-c",
        "features.multi_agent=false",
      ],
      {
        // Terminal signals must reach cab first; pipes and the child handle retain ownership.
        detached: true,
        stdio: "pipe",
        env: environment,
      },
    );
    this.child = child;
    this.processIdentityValue = null;
    child.on("error", (error) => this.failChild(child, error));
    child.on("exit", () =>
      this.failChild(child, new Error("Codex App Server exited")),
    );
    child.stdin.on("error", (error) => this.failChild(child, error));
    child.stdin.on("close", () =>
      this.failChild(child, new Error("Codex App Server stdin closed")),
    );
    // Diagnostics may contain sensitive data. Drain without retaining or logging
    // them so a full stderr pipe cannot stall JSON-RPC on stdout.
    child.stderr.resume();
    splitLines(
      child.stdout,
      (line) => this.receive(child, line),
      () =>
        this.failChild(
          child,
          new Error(
            `Codex App Server stdout line exceeds ${maxAppServerLineBytes} bytes`,
          ),
        ),
    );
    // Without stdout no terminal can arrive, so pending turn waits would never settle.
    child.stdout.on("close", () =>
      this.failChild(child, new Error("Codex App Server stdout closed")),
    );
    try {
      await this.qualifyExecutable(environment, executable);
      if (this.child !== child) throw new Error("Runtime stopped");
      this.processIdentityValue = await (
        this.options.captureProcessIdentity ?? captureProcessIdentity
      )(child.pid);
      if (this.child !== child) throw new Error("Runtime stopped");
      await this.request("initialize", {
        clientInfo: { name: "cab", version: "0.1.0" },
        capabilities: { experimentalApi: true },
      });
      if (this.child !== child) throw new Error("Runtime stopped");
      await this.send(`${JSON.stringify({ method: "initialized" })}\n`);
      if (this.child !== child) throw new Error("Runtime stopped");
      await this.verifyLoginAndPolicy(child);
    } catch (error) {
      if (this.child === child) await this.stop();
      throw error;
    }
    // Not awaited: a slow or failed catalogue read must not delay or fail start.
    this.readSupportedSettings();
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child) return;
    for (const endpoint of [...this.nativeEndpoints.values()])
      this.cancelUserInput(endpoint.call.identity, "Runtime stopped");
    this.nativeGeneration = undefined;
    this.child = undefined;
    this.processIdentityValue = null;
    this.resetSupportedSettings();
    this.fail(new Error("Runtime stopped"));
    this.nativeEndpoints.clear();
    this.nativeEndpointsByTurn.clear();
    this.nativeEndpointsByRpcId.clear();
    this.threadSnapshots.clear();
    this.nativeTurns.clear();
    this.invalidNativeTurns.clear();
    this.nativeReadbacks.clear();
    this.clearConversationCaptures();
    if (
      child.pid !== undefined &&
      child.exitCode === null &&
      child.signalCode === null
    ) {
      const exited = new Promise<void>((resolve) =>
        child.once("exit", () => resolve()),
      );
      child.kill("SIGTERM");
      let timeout: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          exited,
          new Promise<void>((resolve) => {
            timeout = setTimeout(resolve, 3000);
          }),
        ]);
      } finally {
        if (timeout) clearTimeout(timeout);
      }
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL");
      await exited;
    }
  }

  async verifyLoginAndPolicy(expectedChild = this.child): Promise<void> {
    if (!expectedChild || this.child !== expectedChild)
      throw new Error("Runtime stopped");
    account.parse(await this.request("account/read", { refreshToken: false }));
    if (this.child !== expectedChild) throw new Error("Runtime stopped");
    configuration.parse(await this.request("config/read", {}));
    if (this.child !== expectedChild) throw new Error("Runtime stopped");
  }

  async setThreadArchived(threadId: string, archived: boolean): Promise<void> {
    if ((await this.threadArchived(threadId)) === archived) return;
    // A timeout cannot prove a metadata mutation stopped; keep resumes behind its acknowledgement.
    z.object({}).parse(
      await this.request(
        archived ? "thread/archive" : "thread/unarchive",
        { threadId },
        undefined,
        { timeout: false },
      ),
    );
  }

  private async threadArchived(threadId: string): Promise<boolean> {
    const seen = new Set<string>();
    let cursor: string | null = null;
    do {
      const page = archivedThreadPage.parse(
        await this.request("thread/list", {
          archived: true,
          sourceKinds: ["cli", "vscode", "appServer", "exec", "unknown"],
          limit: 100,
          cursor,
        }),
      );
      if (page.data.some((thread) => thread.id === threadId)) return true;
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor))
        throw new Error("Archived thread pagination did not advance");
      if (cursor) seen.add(cursor);
    } while (cursor);
    return false;
  }

  /** Runs thread start/resume one at a time, so a scope is computed and applied against one root set. */
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.scopeQueue.then(work, work);
    this.scopeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  startThread(
    workspace: string,
    tools: readonly RuntimeToolDefinition[] = [],
    settings?: RuntimeTurnSettings,
  ): Promise<string> {
    return this.exclusive(() =>
      this.startThreadScoped(workspace, tools, settings),
    );
  }

  private async startThreadScoped(
    workspace: string,
    tools: readonly RuntimeToolDefinition[],
    settings: RuntimeTurnSettings | undefined,
  ): Promise<string> {
    const definitions = registeredTools(tools);
    const granted = settings?.mcpServers ?? [];
    const review = settings?.mcpReview === true;
    const inventory = await this.mcpServers();
    const config = {
      ...mcpServerConfig(inventory, granted, review),
      ...(settings?.scratchDirectory !== undefined
        ? {
            "shell_environment_policy.set": taskScratchEnvironment(
              workspace,
              settings.scratchDirectory,
            ),
          }
        : {}),
      ...(settings?.reasoningEffort
        ? { model_reasoning_effort: settings.reasoningEffort }
        : {}),
    };
    await this.requireReviewedMcpServers(inventory, granted, review);
    const response = thread.parse(
      await this.request(
        "thread/start",
        {
          cwd: workspace,
          approvalPolicy: "never",
          sandbox: "workspace-write",
          ephemeral: false,
          // The thread-start snapshot then reports the configured values, as later resumes do.
          ...(settings?.model ? { model: settings.model } : {}),
          ...(Object.keys(config).length > 0 ? { config } : {}),
          ...(definitions.length > 0 ? { dynamicTools: definitions } : {}),
        },
        (raw) => {
          const started = thread.parse(raw);
          const toolDigest = createHash("sha256")
            .update(JSON.stringify(definitions))
            .digest("hex");
          try {
            this.options.safety.registerThreadTools(
              started.thread.id,
              toolDigest,
            );
          } catch {
            throw new Error("Runtime thread safety baseline unavailable");
          }
          const nativeSettings = threadSettingsSchema.safeParse(raw);
          if (nativeSettings.success) {
            this.observedThreadSettings.delete(started.thread.id);
            this.observedThreadSettings.set(
              started.thread.id,
              nativeSettings.data,
            );
            if (this.observedThreadSettings.size > maxObservedThreads) {
              const oldest = this.observedThreadSettings.keys().next();
              if (!oldest.done)
                this.observedThreadSettings.delete(oldest.value);
            }
          }
          this.threadSnapshots.set(started.thread.id, {
            ...(settings?.scratchDirectory !== undefined
              ? { scratchDirectory: settings.scratchDirectory }
              : {}),
            ...(review ? { mcpReview: true as const } : {}),
            tools: definitions,
            ...(nativeSettings.success && this.nativeExecutable
              ? { settings: nativeSettings.data }
              : {}),
          });
          if (!this.threadSnapshots.has(started.thread.id))
            throw new Error(
              "Runtime thread snapshot could not be retained safely",
            );
        },
      ),
    );
    try {
      await this.requireGrantedMcpServers(
        response.thread.id,
        inventory,
        granted,
      );
    } catch (error) {
      // A refusal already unloaded it; a failed listing leaves it holding its MCP connections.
      if (!(error instanceof McpGrantRefusedError))
        await this.request("thread/unsubscribe", {
          threadId: response.thread.id,
        }).catch(() => {});
      throw error;
    }
    this.noteUnavailableMcpGrants(response.thread.id, inventory, granted);
    return response.thread.id;
  }

  /** Every MCP server the App Server would give a thread now, plugin servers and apps included. */
  private async mcpServers(threadId?: string): Promise<McpServerInventory> {
    const servers: McpServerInventory = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    do {
      const page = mcpServerPage.parse(
        // Codex bounds each server's startup with its own configured timeout and reports a
        // failed server in the list, so this bound is generous; it holds the start/resume queue.
        await this.request(
          "mcpServerStatus/list",
          {
            detail: "toolsAndAuthOnly",
            ...(threadId === undefined ? {} : { threadId }),
            cursor,
          },
          undefined,
          { timeout: this.options.mcpListingTimeoutMs ?? 300_000 },
        ),
      );
      servers.push(...page.data);
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor))
        throw new Error("MCP server pagination did not advance");
      if (cursor) seen.add(cursor);
    } while (cursor);
    return servers;
  }

  /** Fails closed: a thread offering a server its agent isn't granted runs no turn. */
  private async requireGrantedMcpServers(
    threadId: string,
    inventory: McpServerInventory,
    granted: readonly string[],
  ): Promise<void> {
    const ungranted = ungrantedMcpServers(
      await this.mcpServers(threadId),
      inventory,
      granted,
    );
    if (ungranted.length === 0) return;
    // Nothing will run on it; unload it so it holds no MCP connections.
    await this.request("thread/unsubscribe", { threadId }).catch(() => {});
    throw new McpGrantRefusedError(ungranted);
  }

  /**
   * Fails closed just before a thread request: with reviewed connector calls, configuration that
   * outranks the thread's own may not set the approval mode of a granted server this thread
   * enables. A server the listing shows without tools (switched off, for example by a
   * requirements allowlist) gets none and can't bypass review.
   */
  private async requireReviewedMcpServers(
    inventory: McpServerInventory,
    granted: readonly string[],
    review: boolean,
  ): Promise<void> {
    if (!review) return;
    const enabled = inventory
      .filter(
        (server) =>
          !ungrantable(server) &&
          granted.includes(server.name) &&
          allowedTools(server).length > 0,
      )
      .map((server) => server.name);
    if (enabled.length === 0) return;
    const { layers } = configLayers.parse(
      await this.request("config/read", { includeLayers: true }),
    );
    const overridden = managedApprovalOverrides(layers, enabled);
    if (overridden.length > 0) throw new McpReviewOverriddenError(overridden);
  }

  /** A missing or unreadable native-origin marker refuses resume. */
  startedUnderPreviousHome(threadId: string): boolean {
    return startedUnderPreviousHarnessHome(this.options.safety, threadId);
  }

  resumeThread(
    threadId: string,
    tools?: readonly RuntimeToolDefinition[],
    settings?: RuntimeTurnSettings,
    workspace?: string,
  ): Promise<void> {
    return this.exclusive(() =>
      this.resumeThreadScoped(threadId, tools, settings, workspace),
    );
  }

  private async resumeThreadScoped(
    threadId: string,
    tools: readonly RuntimeToolDefinition[] | undefined,
    settings: RuntimeTurnSettings | undefined,
    workspace: string | undefined,
  ): Promise<void> {
    const environment =
      settings?.scratchDirectory !== undefined
        ? taskScratchEnvironment(workspace ?? "", settings.scratchDirectory)
        : undefined;
    if (
      workspace !== undefined &&
      (!isAbsolute(workspace) || resolve(workspace) !== workspace)
    )
      throw new Error("Invalid resume workspace");
    if (this.startedUnderPreviousHome(threadId))
      throw new PreviousHarnessHomeError();
    let snapshot = this.threadSnapshots.get(threadId);
    let restoredEmptyTools = false;
    if (!snapshot && tools === undefined) {
      const emptyToolDigest = createHash("sha256").update("[]").digest("hex");
      try {
        restoredEmptyTools =
          this.options.safety.threadQualification(threadId)?.toolDigest ===
          emptyToolDigest;
      } catch {
        // A missing or malformed durable baseline cannot establish tools.
      }
      if (restoredEmptyTools) snapshot = { tools: [] };
    }
    if (
      snapshot?.scratchDirectory &&
      workspace !== undefined &&
      join(workspace, "scratch") !== snapshot.scratchDirectory &&
      !environment
    )
      throw new Error("Moved workspace requires a new task scratch binding");
    const definitions = registeredTools(tools ?? snapshot?.tools ?? []);
    const granted = settings?.mcpServers ?? [];
    const review = settings?.mcpReview === true;
    // A loaded thread keeps its servers' approval mode, so one loaded for the other level reloads.
    // Without a snapshot (never seen, or evicted) or with a reload left unfinished, the mode it
    // loaded with is unknown: a granted thread reloads rather than run a reviewed turn on
    // approved servers.
    const reviewChanged =
      snapshot === undefined || snapshot.mcpReview === "unknown"
        ? granted.length > 0
        : (snapshot.mcpReview === true) !== review;
    const inventory = await this.mcpServers();
    const config = {
      ...mcpServerConfig(inventory, granted, review),
      ...(environment ? { "shell_environment_policy.set": environment } : {}),
    };
    // From before the first resume of a changed setting (which may load an unloaded thread) until
    // the resume after the unload records the new one, the snapshot says unknown, so a retry
    // after any failed resume, listing or unload still reloads.
    // An unknown setting stays unknown until a reload records one, even with no grant to reload.
    let applied = !reviewChanged && snapshot?.mcpReview !== "unknown";
    const recordedReview = (): { mcpReview?: true | "unknown" } =>
      !applied ? { mcpReview: "unknown" } : review ? { mcpReview: true } : {};
    // Checked just before each resume, the reload's included.
    const resume = async () => {
      await this.requireReviewedMcpServers(inventory, granted, review);
      return this.request(
        "thread/resume",
        {
          threadId,
          ...(workspace === undefined ? {} : { cwd: workspace }),
          ...(Object.keys(config).length > 0 ? { config } : {}),
          approvalPolicy: "never",
          sandbox: "workspace-write",
          ...(definitions.length > 0 ? { dynamicTools: definitions } : {}),
        },
        (raw) => {
          const resumed = thread.parse(raw);
          if (resumed.thread.id !== threadId)
            throw new Error("Resumed thread identity mismatch");
          if (tools !== undefined || restoredEmptyTools || environment) {
            const nextSnapshot: RuntimeThreadSnapshot = {
              ...(environment
                ? { scratchDirectory: environment.CAB_SCRATCH_DIR }
                : snapshot?.scratchDirectory
                  ? { scratchDirectory: snapshot.scratchDirectory }
                  : {}),
              ...(snapshot?.settings ? { settings: snapshot.settings } : {}),
              ...recordedReview(),
              tools: definitions,
            };
            this.threadSnapshots.set(threadId, nextSnapshot);
            if (!this.threadSnapshots.has(threadId))
              throw new Error(
                "Runtime thread snapshot could not be retained safely",
              );
          } else {
            const kept = this.threadSnapshots.get(threadId);
            if (kept) {
              const { mcpReview: _previous, ...rest } = kept;
              this.threadSnapshots.set(threadId, {
                ...rest,
                ...recordedReview(),
              });
            }
          }
          this.captureNativeQualification(threadId, raw);
        },
      );
    };
    const known = this.threadSnapshots.get(threadId);
    if (!applied && known)
      this.threadSnapshots.set(threadId, { ...known, mcpReview: "unknown" });
    await resume();
    // A thread still loaded keeps the servers it was loaded with; unloading it applies this grant.
    const loaded = await this.mcpServers(threadId);
    const offered = (name: string) =>
      loaded.some(
        (server) =>
          server.name === name && Object.keys(server.tools).length > 0,
      );
    const missing = inventory.some(
      (server) =>
        !ungrantable(server) &&
        granted.includes(server.name) &&
        allowedTools(server).length > 0 &&
        !offered(server.name),
    );
    if (
      reviewChanged ||
      missing ||
      ungrantedMcpServers(loaded, inventory, granted).length > 0
    ) {
      z.object({})
        .passthrough()
        .parse(await this.request("thread/unsubscribe", { threadId }));
      applied = true;
      await resume();
    }
    await this.requireGrantedMcpServers(threadId, inventory, granted);
    this.noteUnavailableMcpGrants(threadId, inventory, granted);
  }

  takeUnavailableMcpGrants(threadId: string): string[] | undefined {
    const servers = this.unavailableMcpGrants.get(threadId);
    this.unavailableMcpGrants.delete(threadId);
    return servers;
  }

  private noteUnavailableMcpGrants(
    threadId: string,
    inventory: McpServerInventory,
    granted: readonly string[],
  ): void {
    const unavailable = granted.filter(
      (name) =>
        !inventory.some(
          (server) =>
            server.name === name &&
            !ungrantable(server) &&
            allowedTools(server).length > 0,
        ),
    );
    this.unavailableMcpGrants.delete(threadId);
    if (unavailable.length === 0) return;
    this.unavailableMcpGrants.set(threadId, unavailable);
    if (this.unavailableMcpGrants.size > maxObservedThreads) {
      const oldest = this.unavailableMcpGrants.keys().next();
      if (!oldest.done) this.unavailableMcpGrants.delete(oldest.value);
    }
  }

  async startTurn(
    threadId: string,
    workspace: string,
    prompt: string,
    settings?: RuntimeTurnSettings,
    policy?: RuntimeTurnPolicy,
  ): Promise<string> {
    this.threadWorkspace.delete(threadId);
    const boundScratch = this.threadSnapshots.get(threadId)?.scratchDirectory;
    if (
      boundScratch !== undefined &&
      boundScratch !== join(workspace, "scratch")
    )
      throw new Error("Turn workspace differs from its task scratch binding");
    if (settings?.scratchDirectory !== undefined) {
      taskScratchEnvironment(workspace, settings.scratchDirectory);
      if (
        this.threadSnapshots.get(threadId)?.scratchDirectory !==
        settings.scratchDirectory
      )
        throw new Error(
          "Task scratch binding was not configured on this thread",
        );
    }
    this.threadWorkspace.set(threadId, workspaceRoots(workspace));
    if (this.threadWorkspace.size > maxObservedThreads) {
      const oldest = this.threadWorkspace.keys().next();
      if (!oldest.done) this.threadWorkspace.delete(oldest.value);
    }
    // Retire only the ephemeral readback before a new turn can emit callbacks.
    // Saved endpoints/receipts and disqualified turn identities remain historical.
    const previousTurn = this.nativeTurns.get(threadId);
    if (previousTurn)
      this.retireNativeTurn(threadId, previousTurn, "New turn requested");
    else {
      this.nativeReadbacks.delete(threadId);
    }
    const escalate =
      policy?.sandboxEscalation !== undefined &&
      policy.access !== "read-only" &&
      policy.skipSandbox !== true;
    const reviewer =
      policy?.sandboxEscalation === "auto-review" ? "auto_review" : "user";
    // Escalations of the thread's earlier turns, tombstones included, are over.
    for (const [key, entry] of this.escalations)
      if (entry.identity.threadId === threadId) this.escalations.delete(key);
    this.endReviews("New turn requested", { threadId, drop: true });
    // The thread's earlier turn, review turn or not, is over: its late reviews are dropped, and its
    // late completion never ends this turn's pending start.
    const priorTurn = this.reviewTurns.get(threadId)?.turnId ?? previousTurn;
    if (priorTurn) this.endedReviewTurns.set(threadId, priorTurn);
    if (escalate) this.escalationTurns.set(threadId, null);
    else this.escalationTurns.delete(threadId);
    // An escalation the reviewer does not decide still reaches cab, as at escalate-approval.
    if (escalate && reviewer === "auto_review")
      this.reviewTurns.set(threadId, { turnId: null });
    else this.reviewTurns.delete(threadId);
    const started = this.request("turn/start", {
      threadId,
      cwd: workspace,
      input: [{ type: "text", text: prompt }],
      approvalPolicy: !escalate
        ? "never"
        : reviewer === "auto_review" && settings?.mcpReview === true
          ? connectorReviewApprovalPolicy
          : sandboxEscalationApprovalPolicy,
      ...(escalate ? { approvalsReviewer: reviewer } : {}),
      sandboxPolicy:
        policy?.access === "read-only"
          ? readOnlyPolicy()
          : policy?.skipSandbox
            ? { type: "dangerFullAccess" as const }
            : executionPolicy(
                workspace,
                policy?.networkAccess === true,
                policy?.gitWritableRoots,
              ),
      // Re-asserted every turn so follow-up and resumed turns keep the captured revision.
      ...(settings?.model ? { model: settings.model } : {}),
      ...(settings?.reasoningEffort
        ? { effort: settings.reasoningEffort }
        : {}),
    });
    const response = turn.parse(
      await started.catch((error: unknown) => {
        // A turn that never started cannot escalate.
        if (this.escalationTurns.get(threadId) === null)
          this.escalationTurns.delete(threadId);
        if (this.reviewTurns.get(threadId)?.turnId === null)
          this.reviewTurns.delete(threadId);
        throw error;
      }),
    );
    this.nativeTurns.set(threadId, response.turn.id);
    if (escalate && this.escalationTurns.get(threadId) === null)
      this.escalationTurns.set(threadId, response.turn.id);
    if (this.reviewTurns.get(threadId)?.turnId === null)
      this.reviewTurns.set(threadId, { turnId: response.turn.id });
    if (this.persistedTerminal(threadId, response.turn.id) !== null)
      this.retireNativeTurn(
        threadId,
        response.turn.id,
        "Turn ended before native request qualification",
      );
    else void this.qualifyNativeRequest(threadId);
    return response.turn.id;
  }

  async interruptTurn(threadId: string, turnId: string): Promise<void> {
    this.cancelNativeTurn(threadId, turnId, "Turn interrupted");
    this.endEscalations("Turn interrupted", threadId, turnId);
    const reviewTurn = this.reviewTurns.get(threadId);
    if (reviewTurn?.turnId === turnId) reviewTurn.interrupted = true;
    this.endReviews("Turn interrupted", { threadId, turnId, drop: false });
    emptyResponseSchema.parse(
      await this.request("turn/interrupt", { threadId, turnId }),
    );
  }

  processIdentity(): RuntimeProcessIdentity | null {
    return this.processIdentityValue;
  }

  async inspectExecution(
    _identity: ExactExecutionIdentity,
  ): Promise<ExecutionInspection> {
    // thread/read and thread/resume expose history, not proof of this exact
    // process's current execution state. Do not turn either into a recovery fact.
    return {
      kind: "unknown",
      reason: "Codex App Server cannot prove exact historical execution state",
    };
  }

  failureEvidence(
    threadId: string,
    turnId: string,
  ): FailureEvidence | undefined {
    return terminalFailureEvidence(
      this.options.safety,
      threadId,
      turnId,
      this.nativeGeneration,
    );
  }

  async waitForTurn(
    threadId: string,
    turnId: string,
  ): Promise<"completed" | "failed"> {
    if (this.failure) throw this.failure;
    const observed = this.terminalOutcome(threadId, turnId);
    if (observed) return observed;
    return await new Promise((resolve, reject) => {
      const onTerminal = (data: unknown) => {
        const parsed = turnCompletedSchema.safeParse(data);
        if (
          !parsed.success ||
          parsed.data.threadId !== threadId ||
          parsed.data.turn.id !== turnId
        )
          return;
        cleanup();
        try {
          const persisted = this.terminalOutcome(threadId, turnId);
          if (!persisted)
            throw new Error("Runtime terminal evidence is missing");
          resolve(persisted);
        } catch (error) {
          reject(
            error instanceof Error
              ? error
              : new Error("Runtime terminal evidence unavailable"),
          );
        }
      };
      const onFailure = (error: Error) => {
        cleanup();
        reject(error);
      };
      const cleanup = () => {
        this.events.off("turn/completed", onTerminal);
        this.events.off("failure", onFailure);
      };
      this.events.on("turn/completed", onTerminal);
      this.events.on("failure", onFailure);
    });
  }

  private request(
    method: string,
    params: unknown,
    beforeResolve?: (value: unknown) => void,
    { timeout = true }: { timeout?: boolean | number } = {},
  ): Promise<unknown> {
    const child = this.child;
    if (!child) return Promise.reject(new Error("Runtime unavailable"));
    if (this.failure) return Promise.reject(this.failure);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = timeout
        ? setTimeout(
            () => {
              this.pending.delete(id);
              this.threadSnapshots.trimSettledEntries();
              reject(new Error(`${method} timed out`));
            },
            timeout === true ? 15000 : timeout,
          )
        : undefined;
      this.pending.set(id, {
        resolve,
        reject,
        timer,
        method,
        params,
        processIdentity: this.processIdentityValue,
        ...(beforeResolve ? { beforeResolve } : {}),
      });
      void this.send(`${JSON.stringify({ id, method, params })}\n`).catch(
        (error: Error) => this.failChild(child, error),
      );
    });
  }

  private send(line: string): Promise<void> {
    const child = this.child;
    if (!child || this.failure)
      return Promise.reject(this.failure ?? new Error("Runtime unavailable"));
    return new Promise((resolve, reject) => {
      try {
        child.stdin.write(line, (error) => {
          if (this.child !== child) {
            reject(new Error("Runtime stopped"));
            return;
          }
          if (error) {
            this.failChild(child, error);
            reject(error);
          } else resolve();
        });
      } catch (error) {
        const failure =
          error instanceof Error ? error : new Error(String(error));
        this.failChild(child, failure);
        reject(failure);
      }
    });
  }

  private receive(child: ChildProcessWithoutNullStreams, line: string): void {
    if (this.child !== child) return;
    let message: z.infer<typeof rpc>;
    try {
      message = rpc.parse(JSON.parse(line));
    } catch {
      this.failChild(child, new Error("Malformed App Server message"));
      return;
    }
    // Requests and notifications alike, before any handling: activity of the turn they name.
    if (message.method) this.noteTurnActivity(message.params);
    if (message.method && message.id !== undefined) {
      const method = message.method;
      if (
        method === "item/tool/requestUserInput" &&
        this.receiveNativeRequest(child, message.id, message.params)
      )
        return;
      if (method === "item/tool/call") {
        this.receiveToolCall(child, message.id, message.params);
        return;
      }
      if (
        method === "item/commandExecution/requestApproval" &&
        this.receiveSandboxEscalation(child, message.id, message.params)
      )
        return;
      this.denyUnexpected(
        child,
        unexpectedRequest(method, message.params),
        deniedServerRequest(message.id, method),
      );
      return;
    }
    if (message.id !== undefined) {
      const pending = this.pending.get(Number(message.id));
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(Number(message.id));
      try {
        if (message.error !== undefined) {
          const params = threadIdParamsSchema.safeParse(pending.params);
          const rejection = archivedResumeRejectionSchema.safeParse({
            method: pending.method,
            requestId: message.id,
            threadId: params.success ? params.data.threadId : undefined,
            processIdentity: pending.processIdentity,
            error: message.error,
          });
          pending.reject(
            rejection.success &&
              message.method === undefined &&
              message.params === undefined &&
              message.result === undefined
              ? new ArchivedResumeRejectedError(rejection.data)
              : new RuntimeRequestRejectedError(JSON.stringify(message.error)),
          );
        } else {
          try {
            pending.beforeResolve?.(message.result);
            pending.resolve(message.result);
          } catch (error) {
            pending.reject(
              error instanceof Error ? error : new Error(String(error)),
            );
          }
        }
      } finally {
        this.threadSnapshots.trimSettledEntries();
      }
      return;
    }
    if (message.method)
      this.receiveNativeNotification(message.method, message.params);
    if (message.method === "item/completed" && this.escalations.size > 0)
      this.completeEscalation(message.params);
    if (message.method === "item/completed" && this.reviews.size > 0)
      this.completeReviewedItem(message.params);
    if (
      message.method === "item/autoApprovalReview/started" ||
      message.method === "item/autoApprovalReview/completed"
    )
      this.receiveReview(child, message.method, message.params);
    if (message.method === "turn/completed") {
      const terminal = completedTurn.safeParse(message.params);
      if (!terminal.success) {
        this.terminalAnomaly?.({
          reason: "Missing terminal identity or status",
        });
        // An unattributable terminal could belong to any waiting turn.
        this.failChild(
          child,
          new Error("Runtime terminal evidence unavailable"),
        );
        return;
      } else {
        const runtimeGeneration = this.nativeGeneration;
        if (!runtimeGeneration) {
          this.terminalAnomaly?.({
            threadId: terminal.data.threadId,
            turnId: terminal.data.turn.id,
            reason: "Terminal event has no current runtime generation",
          });
          this.failChild(
            child,
            new Error("Runtime terminal evidence unavailable"),
          );
          return;
        }
        const status =
          terminal.data.turn.status === "completed" ? "completed" : "failed";
        let evidence: RuntimeTerminalEvidence;
        try {
          evidence = this.options.safety.recordTerminal({
            threadId: terminal.data.threadId,
            turnId: terminal.data.turn.id,
            status,
            runtimeGeneration,
            ...(terminal.data.turn.status === "failed"
              ? {
                  failure: makeFailureClassification(
                    terminal.data.turn.error?.codexErrorInfo,
                  ),
                }
              : {}),
          });
        } catch {
          this.terminalAnomaly?.({
            threadId: terminal.data.threadId,
            turnId: terminal.data.turn.id,
            reason: "Terminal status could not be durably recorded",
          });
          this.failChild(
            child,
            new Error("Runtime terminal evidence unavailable"),
          );
          return;
        }
        if (evidence.conflicted || evidence.firstStatus === null)
          this.terminalAnomaly?.({
            threadId: terminal.data.threadId,
            turnId: terminal.data.turn.id,
            reason: evidence.conflicted
              ? "Conflicting terminal status"
              : "Terminal status is unknown",
          });
        this.retireNativeTurn(
          terminal.data.threadId,
          terminal.data.turn.id,
          "Turn ended before native receipt",
        );
        this.endEscalations(
          "Turn ended",
          terminal.data.threadId,
          terminal.data.turn.id,
        );
        if (
          this.escalationTurns.get(terminal.data.threadId) ===
          terminal.data.turn.id
        )
          this.escalationTurns.delete(terminal.data.threadId);
        this.endReviews("Turn ended", {
          threadId: terminal.data.threadId,
          turnId: terminal.data.turn.id,
          drop: true,
        });
        const reviewTurn = this.reviewTurns.get(terminal.data.threadId);
        // A pending start (null) is this turn, since completion can arrive before the turn/start
        // answer, unless it names the earlier turn that start replaced and saw no end of.
        if (
          reviewTurn &&
          (reviewTurn.turnId === terminal.data.turn.id ||
            (reviewTurn.turnId === null &&
              this.endedReviewTurns.get(terminal.data.threadId) !==
                terminal.data.turn.id))
        ) {
          this.reviewTurns.delete(terminal.data.threadId);
          this.endedReviewTurns.set(
            terminal.data.threadId,
            terminal.data.turn.id,
          );
        }
        this.finishConversationTurn(
          terminal.data.threadId,
          terminal.data.turn.id,
        );
      }
    }
    if (message.method)
      this.projectConversationEvent(message.method, message.params);
    if (message.method) {
      try {
        this.projectDiagnosticEvent(message.method, message.params);
      } catch {
        // Diagnostics are best-effort and never alter runtime control.
      }
    }
    // EventEmitter throws when an unhandled `error` event is emitted. Codex
    // uses this notification for progress such as reconnect retries; turn
    // completion remains the only terminal signal.
    if (message.method && message.method !== "error")
      this.events.emit(message.method, message.params);
  }

  /** Any notification naming a thread and turn, raw and unfiltered, is activity of that turn. */
  private noteTurnActivity(params: unknown): void {
    const listener = this.turnActivity;
    if (!listener) return;
    const activity = turnActivitySchema.safeParse(params);
    if (!activity.success) return;
    const turnId = activity.data.turnId ?? activity.data.turn?.id;
    if (!turnId) return;
    try {
      listener({ threadId: activity.data.threadId, turnId });
    } catch {
      // Activity is observational; it never alters runtime control.
    }
  }

  private projectDiagnosticEvent(method: string, params: unknown): void {
    const listener = this.diagnosticEvent;
    if (!listener) return;
    if (method === "turn/completed") {
      const parsed = turnCompletedSchema.safeParse(params);
      if (!parsed.success) return;
      listener({
        kind: "turn",
        threadId: parsed.data.threadId,
        turnId: parsed.data.turn.id,
        status: parsed.data.turn.status,
      });
      return;
    }
    if (method !== "item/started" && method !== "item/completed") return;
    const parsed = diagnosticItemSchema.safeParse(params);
    if (!parsed.success) return;
    const { threadId, turnId, item } = parsed.data;
    if (item.type === "agentMessage" || item.type === "userMessage") return;
    const command = item.type === "commandExecution";
    const changed =
      item.type === "fileChange" && item.changes !== undefined
        ? changedPaths(
            this.threadWorkspace.get(threadId) ?? [],
            item.changes.map((change) => change.path),
          )
        : undefined;
    const target =
      item.type === "mcpToolCall" &&
      item.server !== undefined &&
      item.tool !== undefined
        ? mcpTarget(item.server, item.tool)
        : item.type === "webSearch" && item.query !== undefined
          ? capTarget(item.query)
          : undefined;
    listener({
      kind: "item",
      phase: method === "item/started" ? "started" : "completed",
      threadId,
      turnId,
      itemId: item.id,
      itemType: item.type,
      ...(item.status !== undefined ? { status: item.status } : {}),
      ...(command && item.command !== undefined
        ? {
            command: capDiagnosticField(
              item.command,
              maxDiagnosticCommandBytes,
            ),
          }
        : {}),
      ...(changed
        ? {
            paths: changed.paths,
            ...(changed.truncated ? { pathsTruncated: true as const } : {}),
          }
        : {}),
      ...(target !== undefined ? { target } : {}),
      ...(command && item.cwd !== undefined ? { cwd: item.cwd } : {}),
      ...(command && item.exitCode !== undefined
        ? { exitCode: item.exitCode }
        : {}),
      ...(command && item.aggregatedOutput !== undefined
        ? {
            aggregatedOutput:
              item.aggregatedOutput === null
                ? null
                : capDiagnosticField(
                    item.aggregatedOutput,
                    maxDiagnosticOutputBytes,
                  ),
          }
        : {}),
    });
  }

  private projectConversationEvent(method: string, params: unknown): void {
    if (method === "turn/plan/updated") {
      const parsed = planUpdatedSchema.safeParse(params);
      if (!parsed.success) return;
      const { threadId, turnId } = parsed.data;
      try {
        if (this.persistedTerminal(threadId, turnId)) return;
      } catch {
        return;
      }
      const plan = normalizePlan(
        parsed.data.plan.map(({ step, status }) => ({ text: step, status })),
      );
      if (plan)
        this.emitConversationEvent({ threadId, turnId, kind: "plan", plan });
      return;
    }

    if (method === "item/started") {
      const parsed = conversationItemStartedSchema.safeParse(params);
      if (!parsed.success || parsed.data.item.type !== "agentMessage") return;
      const { threadId, turnId, item } = parsed.data;
      const turn = this.conversationTurn(threadId, turnId, item.id);
      if (!turn || turn.truncated) return;
      if (turn.completedItems.has(item.id) || turn.items.has(item.id)) return;
      if (
        turn.totalItems >= maxConversationItemsPerTurn ||
        turn.items.size >= maxPendingConversationItems
      ) {
        this.truncateConversationTurn(threadId, turnId, turn, item.id);
        return;
      }
      turn.totalItems += 1;
      turn.items.set(item.id, {
        kind: "capturing",
        chunks: [],
        bytes: 0,
        fragments: 0,
      });
      this.emitConversationEvent({
        threadId,
        turnId,
        itemId: item.id,
        kind: "started",
      });
      return;
    }

    if (method === "item/agentMessage/delta") {
      const parsed = conversationDeltaSchema.safeParse(params);
      if (!parsed.success) return;
      const { threadId, turnId, itemId, delta } = parsed.data;
      const turn = this.conversationTurns.get(
        this.conversationTurnKey(threadId, turnId),
      );
      const item = turn?.items.get(itemId);
      if (!turn || turn.truncated || !item || item.kind !== "capturing") return;
      const bytes = Buffer.byteLength(delta, "utf8");
      if (bytes === 0) return;
      if (
        item.bytes + bytes > maxConversationItemBytes ||
        this.conversationBufferBytes + bytes > maxConversationBufferBytes ||
        item.fragments >= maxConversationFragmentsPerItem
      ) {
        this.conversationBufferBytes -= item.bytes;
        turn.items.set(itemId, { kind: "size-limit" });
        return;
      }
      item.chunks.push(delta);
      item.bytes += bytes;
      item.fragments += 1;
      this.conversationBufferBytes += bytes;
      this.emitConversationEvent({
        threadId,
        turnId,
        itemId,
        kind: "delta",
        bytes,
      });
      return;
    }

    if (method === "item/completed") {
      const parsed = conversationItemCompletedSchema.safeParse(params);
      if (!parsed.success || parsed.data.item.type !== "agentMessage") return;
      const { threadId, turnId, item } = parsed.data;
      const turn = this.conversationTurn(threadId, turnId, item.id);
      if (!turn || turn.truncated) return;
      if (turn.completedItems.has(item.id)) return;
      const pending = turn.items.get(item.id);
      if (!pending && turn.totalItems >= maxConversationItemsPerTurn) {
        this.truncateConversationTurn(threadId, turnId, turn, item.id);
        return;
      }
      if (!pending) turn.totalItems += 1;
      turn.items.delete(item.id);
      turn.completedItems.add(item.id);
      this.releaseConversationItem(pending);
      if (typeof item.text === "string") {
        this.emitConversationText(threadId, turnId, item.id, item.text);
      } else if (pending?.kind === "size-limit") {
        this.emitConversationOmission(threadId, turnId, item.id, "size-limit");
      } else if (pending?.kind === "capturing") {
        if (pending.bytes > 0) {
          this.emitConversationText(
            threadId,
            turnId,
            item.id,
            pending.chunks.join(""),
          );
        } else {
          this.emitConversationOmission(
            threadId,
            turnId,
            item.id,
            "missing-text",
          );
        }
      } else {
        this.emitConversationOmission(
          threadId,
          turnId,
          item.id,
          "missing-text",
        );
      }
    }
  }

  private conversationTurn(
    threadId: string,
    turnId: string,
    itemId: string,
  ): PendingConversationTurn | undefined {
    const key = this.conversationTurnKey(threadId, turnId);
    try {
      if (this.persistedTerminal(threadId, turnId)) return undefined;
    } catch {
      return undefined;
    }
    const existing = this.conversationTurns.get(key);
    if (existing) return existing;
    if (this.conversationCaptureSaturated) {
      this.trackOverflowedConversationTurn(key);
      return undefined;
    }
    if (this.conversationTurns.size >= maxActiveConversationTurns) {
      this.conversationCaptureSaturated = true;
      this.trackOverflowedConversationTurn(key);
      this.emitConversationOmission(
        threadId,
        turnId,
        itemId,
        "active-turn-limit",
      );
      return undefined;
    }
    const turn: PendingConversationTurn = {
      items: new Map(),
      completedItems: new Set(),
      totalItems: 0,
      truncated: false,
    };
    this.conversationTurns.set(key, turn);
    return turn;
  }

  private conversationTurnKey(threadId: string, turnId: string): string {
    return JSON.stringify([threadId, turnId]);
  }

  private finishConversationTurn(threadId: string, turnId: string): void {
    const key = this.conversationTurnKey(threadId, turnId);
    const turn = this.conversationTurns.get(key);
    const overflowed = this.overflowedConversationTurns.delete(key);
    if (!turn) {
      if (overflowed) this.maybeResumeConversationCapture();
      return;
    }
    for (const [itemId, item] of turn.items) {
      this.emitConversationOmission(
        threadId,
        turnId,
        itemId,
        item.kind === "size-limit" ? "size-limit" : "turn-ended",
      );
      this.releaseConversationItem(item);
    }
    this.conversationTurns.delete(key);
    this.maybeResumeConversationCapture();
  }

  private trackOverflowedConversationTurn(key: string): void {
    if (
      this.overflowedConversationTurns.has(key) ||
      this.conversationOverflowIdentityCapExceeded
    )
      return;
    if (this.overflowedConversationTurns.size >= maxActiveConversationTurns) {
      this.conversationOverflowIdentityCapExceeded = true;
      return;
    }
    this.overflowedConversationTurns.add(key);
  }

  private maybeResumeConversationCapture(): void {
    if (
      this.conversationTurns.size === 0 &&
      this.overflowedConversationTurns.size === 0 &&
      !this.conversationOverflowIdentityCapExceeded
    )
      this.conversationCaptureSaturated = false;
  }

  private truncateConversationTurn(
    threadId: string,
    turnId: string,
    turn: PendingConversationTurn,
    itemId: string,
  ): void {
    turn.truncated = true;
    for (const [pendingId, pending] of turn.items) {
      this.emitConversationOmission(threadId, turnId, pendingId, "item-limit");
      this.releaseConversationItem(pending);
    }
    turn.items.clear();
    turn.completedItems.clear();
    this.emitConversationOmission(threadId, turnId, itemId, "item-limit");
  }

  private releaseConversationItem(
    item: PendingConversationItem | undefined,
  ): void {
    if (item?.kind !== "capturing") return;
    this.conversationBufferBytes -= item.bytes;
  }

  private clearConversationCaptures(): void {
    this.conversationTurns.clear();
    this.conversationBufferBytes = 0;
    this.conversationCaptureSaturated = false;
    this.overflowedConversationTurns.clear();
    this.conversationOverflowIdentityCapExceeded = false;
  }

  private emitConversationText(
    threadId: string,
    turnId: string,
    itemId: string,
    text: string,
  ): void {
    if (Buffer.byteLength(text, "utf8") > maxConversationItemBytes) {
      this.emitConversationOmission(threadId, turnId, itemId, "size-limit");
      return;
    }
    this.emitConversationEvent({
      threadId,
      turnId,
      itemId,
      kind: "completed",
      text,
    });
  }

  private emitConversationOmission(
    threadId: string,
    turnId: string,
    itemId: string,
    reason: Extract<RuntimeConversationEvent, { kind: "omitted" }>["reason"],
  ): void {
    this.emitConversationEvent({
      threadId,
      turnId,
      itemId,
      kind: "omitted",
      reason,
    });
  }

  private emitConversationEvent(event: RuntimeConversationEvent): void {
    try {
      this.conversationEvent?.(event);
    } catch {
      // History is diagnostic: a consumer failure must not alter runtime control.
    }
  }

  private receiveToolCall(
    child: ChildProcessWithoutNullStreams,
    id: string | number,
    params: unknown,
  ): void {
    const call = parseRuntimeToolCall(params);
    const definitions = call
      ? this.threadSnapshots.get(call.threadId)?.tools
      : undefined;
    const registered = definitions?.some((tool) => tool.name === call?.tool);
    if (!call || !registered || !this.toolCall) {
      this.denyUnexpected(child, unexpectedRequest("item/tool/call", params), {
        id,
        result: {
          contentItems: [{ type: "inputText", text: "not authorized" }],
          success: false,
        },
      });
      return;
    }
    void this.dispatchToolCall(child, id, call);
  }

  private async dispatchToolCall(
    child: ChildProcessWithoutNullStreams,
    id: string | number,
    call: RuntimeToolCall,
  ): Promise<void> {
    let response: RuntimeToolResult;
    try {
      const rawResult = await this.toolCall?.(call);
      const parsed = runtimeToolResultSchema.safeParse(rawResult);
      response = parsed.success
        ? parsed.data
        : { text: "request failed", success: false };
    } catch {
      response = { text: "request failed", success: false };
    }
    if (this.child !== child) return;
    try {
      await this.send(
        `${JSON.stringify({
          id,
          result: {
            contentItems: [{ type: "inputText", text: response.text }],
            success: response.success,
          },
        })}\n`,
      );
    } catch (error) {
      this.failChild(
        child,
        error instanceof Error ? error : new Error(String(error)),
      );
    }
  }

  private fail(error: Error): void {
    if (this.failure) return;
    for (const endpoint of [...this.nativeEndpoints.values()])
      this.cancelUserInput(endpoint.call.identity, "Runtime lost");
    this.endEscalations("Runtime lost");
    this.escalations.clear();
    this.escalationTurns.clear();
    this.endReviews("Runtime lost", { drop: true });
    this.reviewTurns.clear();
    this.endedReviewTurns.clear();
    this.nativeGeneration = undefined;
    this.threadSnapshots.clear();
    this.nativeTurns.clear();
    this.invalidNativeTurns.clear();
    this.nativeReadbacks.clear();
    this.nativeEndpoints.clear();
    this.nativeEndpointsByTurn.clear();
    this.nativeEndpointsByRpcId.clear();
    this.failure = error;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    this.clearConversationCaptures();
    this.events.emit("failure", error);
    if (this.child?.exitCode === null && this.child.signalCode === null)
      this.child.kill("SIGTERM");
  }

  private failChild(child: ChildProcessWithoutNullStreams, error: Error): void {
    if (this.child === child) this.fail(error);
  }

  /** A listener that cannot persist its hold fails the runtime instead of escaping the native path. */
  private reportUnexpected(
    request: UnexpectedRequest,
    child = this.child,
  ): boolean {
    try {
      this.unexpected?.(request);
      return false;
    } catch (error) {
      if (child)
        this.failChild(
          child,
          new Error(
            `Could not persist unexpected request hold: ${String(error)}`,
          ),
        );
      return true;
    }
  }

  /** Records the hold, then denies the request; a failed hold ends the child once the denial is written. */
  private denyUnexpected(
    child: ChildProcessWithoutNullStreams,
    request: UnexpectedRequest,
    denial: unknown,
  ): void {
    const holdFailed = this.reportUnexpected(request, child);
    if (this.child === child)
      void this.send(`${JSON.stringify(denial)}\n`).then(
        () => {
          if (holdFailed) child.kill("SIGTERM");
        },
        (error: Error) => this.failChild(child, error),
      );
  }
}
