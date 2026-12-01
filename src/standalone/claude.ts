import { taskScratchEnvironment } from "./codex.js";
import {
  capturedFilesystemState,
  observeFilesystem,
  type CleanupOutcome,
  type FilesystemIdentity,
} from "./project-cleanup-identities.js";
import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readdir, realpath, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type {
  CanUseTool,
  HookCallback,
  Options,
  SDKUserMessage,
  SpawnOptions,
  createSdkMcpServer,
  tool,
} from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import {
  capDiagnosticField,
  type FailureEvidence,
  maxDiagnosticCommandBytes,
  maxDiagnosticOutputBytes,
  terminalFailureEvidence,
  type Runtime,
  type RuntimeConversationEvent,
  type RuntimeDiagnosticEvent,
  RuntimeNotEnabledError,
  type RuntimeToolCall,
  type RuntimeToolDefinition,
  type RuntimeToolResult,
  type RuntimeTurnPolicy,
  type RuntimeTurnSettings,
  type SandboxEscalationEvent,
  type SandboxReviewEvent,
  type UnexpectedRequest,
} from "./codex.js";
import {
  type NativeInputEndpointIdentity,
  nativeEndpointKey,
  nativeInputEndpointIdentitySchema,
} from "../core/structured-questions.js";
import type {
  ExactExecutionIdentity,
  ExecutionInspection,
  RuntimeProcessIdentity,
  TerminationVerifier,
} from "./recovery-types.js";
import type {
  RuntimeSafetyPort,
  RuntimeTerminalFailureEvidence,
  RuntimeTerminalStatus,
} from "./runtime-retention.js";
import type { ClaudeTurnEnvironment } from "./service.js";
import {
  captureProcessIdentity,
  MacProcessTerminationVerifier,
} from "./termination.js";
import { normalizePlan } from "./agent-plan.js";
import { resolveOnPath } from "./executable-path.js";
import { isWithin } from "./workspace-inspection.js";
import { maxToolPathChars } from "../operator/tool-limits.js";
import {
  PreviousHarnessHomeError,
  startedUnderPreviousHarnessHome,
} from "./runtime-retention.js";
import { claudeToolTarget, workspaceRoots } from "./tool-activity.js";

/** The SDK surface the runtime uses; tests inject a fake. */
const nativeSubscriptionSchema = z.object({
  apiProvider: z.literal("firstParty"),
  subscriptionType: z.string().min(1),
  apiKeySource: z.enum(["none", "oauth"]).optional(),
});

export interface ClaudeSdk {
  query(params: {
    prompt: AsyncIterable<SDKUserMessage>;
    options: Options;
  }): AsyncIterable<unknown> & {
    supportedModels(): Promise<unknown>;
    mcpServerStatus(): Promise<unknown>;
    accountInfo(): Promise<unknown>;
  };
  createSdkMcpServer: typeof createSdkMcpServer;
  tool: typeof tool;
}

export interface ClaudeRuntimeOptions {
  safety: RuntimeSafetyPort;
  claude: {
    turnEnvironment: () => ClaudeTurnEnvironment;
  };
  sdk?: ClaudeSdk;
  /** Finds the `claude` to run; defaults to the service's own `PATH`. */
  resolveExecutable?: () => Promise<string | null>;
  captureProcessIdentity?: (
    pid: number | undefined,
  ) => Promise<RuntimeProcessIdentity | null>;
  terminationVerifier?: TerminationVerifier;
  /** How long a settled query's CLI may take to exit before SIGTERM. */
  exitTimeoutMs?: number;
  /** How soon a failed self-test or settings read is retried; defaults to 30 s. */
  probeRetryMs?: number;
  /** Bounds a turn's admission checks; defaults to the 30 s settings-read bound. */
  admissionTimeoutMs?: number;
  /**
   * The claude.ai connector tools a turn may call, by full tool name. When set, cab's
   * PreToolUse hook refuses, before it runs, every other non-cab MCP tool and any listed name
   * a server other than claude.ai provides; unset, native MCP tools stay trusted. The
   * per-agent list is not built yet (ADR-1039).
   */
  connectorTools?: readonly string[];
  /** Model-free check that Seatbelt can start in the turn's spawn context. */
  sandboxSelfTest?: (input: {
    workspace: string;
    env: Record<string, string>;
  }) => Promise<boolean>;
}

/** SDK version qualified by the runtime tests and bounded upgrade probes. */
export const claudeSdkVersion = "0.3.319";
const effortSchema = z.enum(["low", "medium", "high", "xhigh", "max"]);
const supportedModelsSchema = z
  .array(
    z.object({
      value: z.string().min(1).max(128),
      supportsEffort: z.boolean().optional(),
      supportedEffortLevels: z.array(effortSchema).optional(),
      supportsAutoMode: z.boolean().optional(),
    }),
  )
  .max(64);
/**
 * An escalate-approval turn's PreToolUse hold, in seconds: the service's 15-minute expiry plus
 * margin, so the service always answers first. With `onFailure: "block"` a hook timeout or throw
 * refuses the call instead of handing it to the classifier.
 */
const escalationHookTimeoutSeconds = 960;
/** The Bash timeout request ceiling for unsandboxed and escalate-level task turns (#1678). */
const longBashTimeoutMs = "3600000";
const settingsReadTimeoutMs = 30_000;
/** A passed self-test admits a turn only this soon after it ran. */
const probeFreshMs = 30_000;
/** A failed probe or settings read is retried no sooner than this by default. */
const defaultProbeRetryMs = 30_000;
const admissionPollMs = 100;
const mcpServerStatusSchema = z.array(
  z.object({
    name: z.string(),
    status: z.string(),
    source: z.string().optional(),
  }),
);
/** The CLI falls back to the shared `/tmp/claude-<uid>` above this (AF_UNIX, #825 T1). */
const maxSandboxTemporaryBytes = 44;

const mcpServerName = "cab";
const mcpToolPrefix = `mcp__${mcpServerName}__`;
const builtInTools = ["Read", "Glob", "Grep", "Write", "Edit", "Bash"];
/** Subagents keep the turn's built-in execution controls. */
const agentTool = "Agent";
const skillTool = "Skill";
/** The agent's own in-turn task list; it feeds only the plan record (ADR-1025). */
const todoTool = "TodoWrite";
const todoInputSchema = z.object({
  todos: z.array(
    z.object({
      content: z.string(),
      status: z.enum(["pending", "in_progress", "completed"]),
    }),
  ),
});
const disallowedTools = [
  "AskUserQuestion",
  "WebFetch",
  "WebSearch",
  "EnterPlanMode",
  "ExitPlanMode",
];
const maxPendingToolUses = 256;
const maxRetainedSettledTurns = 64;
const instructionFiles = ["AGENTS.md", "CLAUDE.md"];
const maxInstructionFileBytes = 32 * 1024;
const maxInstructionBytes = 128 * 1024;

const initSchema = z.object({
  type: z.literal("system"),
  subtype: z.literal("init"),
  session_id: z.string().min(1),
  claude_code_version: z.string().optional(),
  permissionMode: z.string().optional(),
});
const assistantSchema = z.object({
  type: z.literal("assistant"),
  uuid: z.string().min(1).max(128),
  /** Set on a subagent's frames; its prose is not the lead's conversation. */
  parent_tool_use_id: z.string().nullish(),
  message: z.object({
    content: z.array(z.unknown()),
  }),
});
const assistantBlockSchema = z.union([
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("thinking"), thinking: z.string().min(1) }),
  z.object({ type: z.string() }),
]);
const resultSchema = z.object({
  type: z.literal("result"),
  subtype: z.string().min(1),
  is_error: z.boolean(),
  session_id: z.string().min(1),
  terminal_reason: z.string().optional(),
  result: z.string().optional(),
  errors: z.array(z.string()).optional(),
});
type ClaudeResult = z.infer<typeof resultSchema>;
/** Present only when the hook fires from within a subagent. */
const subagentFields = {
  agent_id: z.string().min(1).max(256).optional(),
  agent_type: z.string().min(1).max(128).optional(),
};
const hookInputSchema = z.object({
  hook_event_name: z.literal("PreToolUse"),
  tool_name: z.string().min(1),
  tool_input: z.unknown(),
  tool_use_id: z.string().min(1),
  cwd: z.string().min(1).optional(),
  mcp_server: z.object({ name: z.string(), source: z.string() }).optional(),
  ...subagentFields,
});
const postToolUseSchema = z.discriminatedUnion("hook_event_name", [
  z.object({
    hook_event_name: z.literal("PostToolUse"),
    tool_name: z.string().min(1),
    tool_input: z.unknown(),
    tool_response: z.unknown(),
    tool_use_id: z.string().min(1),
    ...subagentFields,
  }),
  z.object({
    hook_event_name: z.literal("PostToolUseFailure"),
    tool_name: z.string().min(1),
    tool_input: z.unknown(),
    error: z.string(),
    is_interrupt: z.boolean().optional(),
    tool_use_id: z.string().min(1),
    ...subagentFields,
  }),
]);
/** SDK 0.3.319 `SDKPermissionDeniedMessage`: an auto-denied call, e.g. by the classifier. */
const permissionDeniedSchema = z.object({
  type: z.literal("system"),
  subtype: z.literal("permission_denied"),
  tool_use_id: z.string().min(1),
  decision_reason_type: z.string().optional(),
  decision_reason: z.string().optional(),
});
const bashResponseSchema = z.object({
  stdout: z.string(),
  stderr: z.string(),
  interrupted: z.boolean(),
  returnCodeInterpretation: z.string().optional(),
  // A backgrounded or auto-backgrounded command has not exited yet.
  backgroundTaskId: z.string().optional(),
  timedOutAfterMs: z.number().optional(),
});

/** Maps a validated result to failure evidence; null means a completed turn. */
export function claudeResultFailure(
  result: ClaudeResult,
): RuntimeTerminalFailureEvidence | null {
  const evidence = (
    classification: RuntimeTerminalFailureEvidence["classification"],
    reasonCode: string,
  ): RuntimeTerminalFailureEvidence => ({
    classification,
    reasonCode,
    source: "harness",
    harnessRetries: null,
  });
  if (result.subtype === "success") {
    if (!result.is_error) return null;
    if (result.terminal_reason !== "api_error")
      return evidence("unknown", "unknown");
    const text = [result.result ?? "", ...(result.errors ?? [])].join("\n");
    return /not logged in|\b401\b|invalid.{0,20}(token|api key)|authentication/i.test(
      text,
    )
      ? evidence("permanent", "unauthorized")
      : evidence("unknown", "api_error");
  }
  if (result.subtype === "error_during_execution")
    return evidence("unknown", "error_during_execution");
  if (
    result.subtype === "error_max_turns" ||
    result.subtype === "error_max_budget_usd" ||
    result.subtype === "error_max_structured_output_retries"
  )
    return evidence("permanent", result.subtype);
  return evidence("unknown", "unknown");
}

/** Native homes and login; cab credentials and API billing inputs remain excluded. */
export function claudeTurnEnvironment(
  base: NodeJS.ProcessEnv,
  temporaryBase: string,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base))
    if (value !== undefined) env[key] = value;
  // Only native subscription authentication is authorised.
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  delete env.CLAUDE_CODE_OAUTH_TOKEN;
  env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB = "1";
  // Claude Code 2.1.318 offers TodoWrite, the plan source, only with the task tools off.
  env.CLAUDE_CODE_ENABLE_TASKS = "0";
  env.CLAUDE_CODE_ENABLE_TODO_TOOLS = "1";
  // Moves the sandbox $TMPDIR to <base>/claude-<uid> (#825 T1 F9.1).
  env.CLAUDE_CODE_TMPDIR = temporaryBase;
  return env;
}

/** A short per-task base, so `<base>/claude-<uid>` fits an AF_UNIX socket path. */
export function claudeTemporaryBase(workspace: string): string {
  return `/tmp/ens-${createHash("sha256").update(workspace).digest("hex").slice(0, 16)}`;
}

/** Creates or accepts only a private directory owned by this user; otherwise a reason. */
async function ensureTemporaryBase(base: string): Promise<string | undefined> {
  const uid = process.getuid?.();
  if (uid === undefined)
    return "per-task sandbox temporary directory is unsupported on this host";
  if (Buffer.byteLength(`${base}/claude-${uid}`) > maxSandboxTemporaryBytes)
    return "per-task sandbox temporary directory path is too long";
  try {
    await mkdir(base, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST")
      return "per-task sandbox temporary directory could not be created";
  }
  try {
    const stat = await lstat(base);
    if (
      !stat.isDirectory() ||
      stat.uid !== uid ||
      (stat.mode & 0o777) !== 0o700
    )
      return "per-task sandbox temporary directory is not private";
  } catch {
    return "per-task sandbox temporary directory could not be read";
  }
  // The sandboxed agent can write here; a planted symlink must not redirect the next turn.
  for (const name of [`claude-${uid}`, "cc-socks"]) {
    const path = join(base, name);
    const safe = async () => {
      try {
        const stat = await lstat(path);
        return (stat.isDirectory() || stat.isSocket()) && stat.uid === uid;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ENOENT";
      }
    };
    if (await safe()) continue;
    await rm(path, { recursive: true, force: true }).catch(() => {});
    if (!(await safe()))
      return "per-task sandbox temporary directory holds an unsafe entry";
  }
  return undefined;
}

const pendingTemporaryRelease = new Map<string, Promise<CleanupOutcome>>();
function withTemporaryRelease(
  base: string,
  run: () => Promise<CleanupOutcome>,
): Promise<CleanupOutcome> {
  const previous = pendingTemporaryRelease.get(base) ?? Promise.resolve();
  const operation = previous.catch(() => {}).then(run);
  pendingTemporaryRelease.set(base, operation);
  return operation.finally(() => {
    if (pendingTemporaryRelease.get(base) === operation)
      pendingTemporaryRelease.delete(base);
  });
}

/** A resolved helper is not proof by itself: report absence or verified removal explicitly. */
export function releaseClaudeTemporaryBase(
  workspace: string,
): Promise<CleanupOutcome> {
  const path = claudeTemporaryBase(workspace);
  return withTemporaryRelease(path, () =>
    removePrivateTemporaryBase(path, () => true),
  );
}
export function releaseCapturedClaudeTemporaryBase(
  captured: {
    path: string;
    workspacePath?: string | undefined;
    canonicalPath?: string | undefined;
    filesystem: FilesystemIdentity | { unavailable: true };
  },
  allowed: () => boolean,
): Promise<CleanupOutcome> {
  return withTemporaryRelease(captured.path, () =>
    removePrivateTemporaryBase(captured.path, allowed, captured),
  );
}
async function removePrivateTemporaryBase(
  path: string,
  allowed: () => boolean,
  captured?: {
    workspacePath?: string | undefined;
    canonicalPath?: string | undefined;
    filesystem: FilesystemIdentity | { unavailable: true };
  },
): Promise<CleanupOutcome> {
  const pending = (
    reason: "unsafe" | "unavailable" | "failed" | "unknown",
  ): CleanupOutcome => ({ outcome: "pending", reason });
  try {
    if (!/^ens-[0-9a-f]{16}$/.test(basename(path)) || dirname(path) !== "/tmp")
      return pending("unsafe");
    // /tmp is a system alias on macOS. Resolve its parent once and operate on that canonical path.
    const canonical = join(await realpath("/tmp"), basename(path));
    const current = await observeFilesystem(canonical);
    if (current.state === "absent") return { outcome: "complete" };
    if (current.state !== "observed") return pending("unavailable");
    if (
      captured &&
      (!captured.workspacePath ||
        !captured.canonicalPath ||
        "unavailable" in captured.filesystem)
    )
      return pending("unavailable");
    if (
      captured &&
      (claudeTemporaryBase(captured.workspacePath!) !== path ||
        captured.canonicalPath !== canonical)
    )
      return pending("unsafe");
    if (
      !current.stat.isDirectory() ||
      current.stat.isSymbolicLink() ||
      current.stat.uid !== process.getuid?.() ||
      (current.stat.mode & 0o777) !== 0o700
    )
      return pending("unsafe");
    if (
      captured &&
      !("unavailable" in captured.filesystem) &&
      (await capturedFilesystemState(canonical, captured.filesystem)) !== "same"
    )
      return pending("unsafe");
    const final = await observeFilesystem(canonical);
    if (
      final.state !== "observed" ||
      final.stat.isSymbolicLink() ||
      !final.stat.isDirectory() ||
      final.stat.dev !== current.stat.dev ||
      final.stat.ino !== current.stat.ino ||
      final.stat.uid !== process.getuid?.() ||
      (final.stat.mode & 0o777) !== 0o700 ||
      !allowed()
    )
      return pending("unsafe");
    await rm(canonical, { recursive: true, force: true });
    return (await observeFilesystem(canonical)).state === "absent"
      ? { outcome: "complete" }
      : pending("unknown");
  } catch {
    return pending("failed");
  }
}

function defaultSandboxSelfTest(input: {
  workspace: string;
  env: Record<string, string>;
}): Promise<boolean> {
  if (process.platform !== "darwin") return Promise.resolve(false);
  return new Promise((done) => {
    const probe = spawn(
      "/usr/bin/sandbox-exec",
      ["-p", "(version 1)(allow default)", "/usr/bin/true"],
      {
        cwd: input.workspace,
        env: input.env,
        detached: true,
        stdio: "pipe",
      },
    );
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      probe.kill("SIGTERM");
    }, 5000);
    probe.stdin.end();
    probe.stdout.resume();
    probe.stderr.resume();
    probe.once("error", () => {
      clearTimeout(timer);
      done(false);
    });
    probe.once("close", (code) => {
      clearTimeout(timer);
      done(!timedOut && code === 0);
    });
  });
}

/** Resolves through the nearest existing ancestor, so symlinked parents are followed. */
async function resolvedPath(path: string): Promise<string> {
  let existing = path;
  const rest: string[] = [];
  for (;;)
    try {
      return join(await realpath(existing), ...rest.reverse());
    } catch {
      const parent = dirname(existing);
      if (parent === existing) return path;
      rest.push(basename(existing));
      existing = parent;
    }
}

async function withinRoots(
  path: string,
  roots: readonly string[],
): Promise<boolean> {
  const candidate = await resolvedPath(path);
  for (const root of roots)
    if (isWithin(await resolvedPath(root), candidate)) return true;
  return false;
}

/** Disclosed with the effective policy; see ADR-1008 and the C0/T1 evidence. */
export const claudePolicyLimits: readonly string[] = [
  "File-editing tools are confined by cab's PreToolUse hook, not by the OS sandbox.",
  "A sandbox that stops working mid-turn shows only as failed commands (exit 126), not a failed turn.",
  "The sandbox self-test proves Seatbelt can start, not the exact profile Claude Code applies.",
  "Untested: inertness of model-written Claude configuration (C0 F5.5), a missing sandbox-exec binary (F6.4), and whether Claude's auto-mode classifier also decides a call the operator approved; it can still refuse one, which then records no exit code.",
  "The subprocess environment scrub, off at the escalate levels, is qualified for sandboxed Bash only (#827): Bash saw neither the token variable nor its value, nor its parent's environment through ps. Other ways to read it, and what Claude Code adds to an unscrubbed environment, are untested.",
  "After a service crash, a running Claude CLI process can outlive the service (#827); verify it has exited before recovering the turn.",
  "Only the Claude Code version the pinned SDK declares was qualified. The installed claude is not version-checked, and another version may enforce the sandbox, tool and permission controls differently.",
  "Native instructions, skills, plugins, MCP servers and hooks are trusted. They can act outside cab tools; shell restrictions do not confine their effects.",
  "Subagents share the turn's tool policy and sandbox and the same recovery boundary.",
  "cab refuses isolation, model, effort and mode overrides in a subagent call; a named agent definition's own settings, including a plugin's agent definitions, are untested.",
  "The service user's HOME and CLAUDE_CONFIG_DIR are preserved. Configuration refresh follows Claude Code's native per-query lifecycle.",
  "Background subagents are untested against Stop and resume; a turn resumed after a crash during a subagent did not complete in two attempts (undiagnosed).",
  "Whether processes started by sandboxed Bash keep the per-task temporary directory is untested.",
  "The sandboxed agent can write the per-task temporary directory; cab checks only its top-level entries before each turn.",
  "The per-task temporary directory has a predictable name under /tmp; another local user who creates it first makes Claude work wait, but never shares it.",
  "If the sandboxed agent changes the per-task temporary directory's permissions, the task's Claude work waits as not private until the operator repairs or removes it.",
  "Plan capture relies on the undocumented CLAUDE_CODE_ENABLE_TASKS and CLAUDE_CODE_ENABLE_TODO_TOOLS gates, as qualified on Claude Code 2.1.318; another version may not offer TodoWrite, and then no Claude plan appears.",
];

async function readBounded(path: string, limit: number): Promise<string> {
  const file = await open(path, "r");
  try {
    const buffer = Buffer.alloc(limit + 1);
    const { bytesRead } = await file.read(buffer, 0, limit + 1, 0);
    const text = buffer.subarray(0, Math.min(bytesRead, limit)).toString();
    return bytesRead > limit ? `${text}\n[truncated]` : text;
  } finally {
    await file.close();
  }
}

/** Repository instructions as text, never through Claude setting sources. */
export async function claudeRepositoryInstructions(
  workspace: string,
): Promise<string> {
  const directories = [""];
  try {
    for (const entry of (await readdir(workspace, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && entry.name.startsWith("repo-"))
      .map((entry) => entry.name)
      .sort())
      directories.push(entry);
  } catch {
    return "";
  }
  const sections: string[] = [];
  let remaining = maxInstructionBytes;
  for (const directory of directories)
    for (const name of instructionFiles) {
      if (remaining <= 0) break;
      const relative = directory ? `${directory}/${name}` : name;
      const path = join(workspace, relative);
      try {
        if (!(await lstat(path)).isFile()) continue;
        const text = await readBounded(
          path,
          Math.min(maxInstructionFileBytes, remaining),
        );
        remaining -= Buffer.byteLength(text);
        sections.push(`## Repository instructions: ${relative}\n\n${text}`);
      } catch {
        // Absent or unreadable files add no instructions.
      }
    }
  return sections.join("\n\n");
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

const inputDigest = (name: string, input: unknown) =>
  createHash("sha256")
    .update(canonical([name, input]))
    .digest("hex");

/** Removes JSON Schema defaults so handler arguments equal the model's input. */
function withoutDefaults(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutDefaults);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "default")
      .map(([key, entry]) => [key, withoutDefaults(entry)]),
  );
}

/** The SDK takes an object shape; a union is advertised as optional fields. */
export function claudeToolShape(
  inputSchema: Record<string, unknown>,
): z.ZodRawShape {
  const schema = withoutDefaults(inputSchema) as Record<string, unknown>;
  const parsed = z.fromJSONSchema(schema as never);
  if (parsed instanceof z.ZodObject) return parsed.shape;
  // ponytail: union fields are all optional here; dispatch validates the exact branch.
  const shape: Record<string, z.ZodType> = {};
  for (const branch of z
    .array(z.record(z.string(), z.unknown()))
    .parse(schema.anyOf ?? []))
    for (const [key, field] of Object.entries(
      (z.fromJSONSchema(branch as never) as z.ZodObject).shape,
    ))
      shape[key] = (field as z.ZodType).optional();
  return shape;
}

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  promise.catch(() => {});
  return { promise, resolve, reject };
};

interface TurnOutcome {
  status: RuntimeTerminalStatus;
  failure?: RuntimeTerminalFailureEvidence;
}

/** One flagged Bash call held for the operator, keyed by its tool_use_id. */
interface ClaudeEscalation {
  identity: NativeInputEndpointIdentity;
  /** Answers the held hook; cleared once it has been answered or ended. */
  settle: ((decision: "accept" | "decline" | "ended") => void) | undefined;
  /** Accepted by the operator; `canUseTool` may allow this one call once. */
  accepted: boolean;
  permitted: boolean;
}

interface ClaudeTurn {
  reasoningSummary: boolean;
  threadId: string;
  turnId: string;
  abort: AbortController;
  /** Set on a task turn admitted at an escalate level. */
  escalation?: "approval" | "auto-review";
  /** Claude Code's init reported `auto`; until then flagged Bash is refused. */
  autoConfirmed: boolean;
  escalations: Map<string, ClaudeEscalation>;
  /**
   * Flagged Bash calls an escalate-auto-review hook passed to the classifier, by tool_use_id.
   * `routed` once the classifier left the call to `canUseTool`, so the operator decides it.
   */
  reviewed: Map<
    string,
    {
      fields: Record<string, unknown>;
      cwd: string | undefined;
      routed: boolean;
      /** When the hook passed it on; an approval's duration starts here. */
      passedAt: number;
    }
  >;
  /** Why the turn's stream was rejected, when a named reason applies. */
  malformedReason?: string;
  child?: ChildProcess;
  exited?: Promise<void>;
  identity?: RuntimeProcessIdentity;
  released: boolean;
  interrupted: boolean;
  malformed: boolean;
  result?: ClaudeResult;
  pendingToolUses: Map<string, string[]>;
  pendingCount: number;
  roots: readonly string[];
  /** The workspace (lexical and real path), for relative tool paths; `roots[0]` is not it on a read-only turn. */
  workspace: readonly string[];
  mcpVerified?: boolean;
  release: (released: boolean) => void;
  started: ReturnType<typeof deferred<void>>;
  settled: ReturnType<typeof deferred<TurnOutcome>>;
  done: boolean;
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms).unref());

/** One `query()` and `claude` subprocess per cab turn; the session ID is the thread ID. */
export class ClaudeRuntime implements Runtime {
  readonly harness = "claude" as const;
  private generation: string | undefined;
  private sdk: ClaudeSdk | undefined;
  /** The service-PATH `claude`, resolved once per start; the SDK never falls back to its bundled one. */
  private executable: string | undefined;
  private readonly freshThreads = new Set<string>();
  private readonly threadTools = new Map<
    string,
    readonly RuntimeToolDefinition[]
  >();
  private readonly turns = new Map<string, ClaudeTurn>();
  /** Model to supported efforts, read model-free from the installed CLI. */
  private supported: Map<string, readonly string[]> | undefined;
  /** Models whose `supportsAutoMode` the same read reported true. */
  private autoModels = new Set<string>();
  private settingsReading = false;
  private settingsRun: Promise<void> | undefined;
  private settingsAbort: AbortController | undefined;
  private settingsFailedAt: number | undefined;
  private readonly sandboxProbes = new Map<
    string,
    { pending: boolean; passed?: boolean; at: number }
  >();
  private admissionChanged?: () => void;
  private get retryMs(): number {
    return this.options.probeRetryMs ?? defaultProbeRetryMs;
  }
  private unexpected?: (request: UnexpectedRequest) => void;
  private toolCall?: (call: RuntimeToolCall) => Promise<RuntimeToolResult>;
  private anomaly?: (anomaly: {
    threadId?: string;
    turnId?: string;
    reason: string;
  }) => void;
  private conversation?: (event: RuntimeConversationEvent) => void;
  private diagnostic?: (event: RuntimeDiagnosticEvent) => void;
  private turnActivity?: (activity: {
    threadId: string;
    turnId: string;
  }) => void;
  private sandboxEscalation?: (event: SandboxEscalationEvent) => boolean;
  private sandboxReview?: (event: SandboxReviewEvent) => void;

  constructor(private readonly options: ClaudeRuntimeOptions) {}

  onUnexpectedRequest(listener: (request: UnexpectedRequest) => void): void {
    this.unexpected = listener;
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
    this.anomaly = listener;
  }
  onConversationEvent(
    listener: (event: RuntimeConversationEvent) => void,
  ): void {
    this.conversation = listener;
  }
  onDiagnosticEvent(listener: (event: RuntimeDiagnosticEvent) => void): void {
    this.diagnostic = listener;
  }
  onTurnActivity(
    listener: (activity: { threadId: string; turnId: string }) => void,
  ): void {
    this.turnActivity = listener;
  }
  onSandboxEscalation(
    listener: (event: SandboxEscalationEvent) => boolean,
  ): void {
    this.sandboxEscalation = listener;
  }
  /** Classifier decisions of escalate-auto-review turns, as far as Claude Code shows them. */
  onSandboxReview(listener: (event: SandboxReviewEvent) => void): void {
    this.sandboxReview = listener;
  }

  /** Answers a held escalation once; false when it is not held by this generation. */
  async replySandboxEscalation(
    identity: NativeInputEndpointIdentity,
    decision: "accept" | "decline",
  ): Promise<boolean> {
    const turn = this.turns.get(identity.turnId);
    const entry =
      turn?.threadId === identity.threadId
        ? turn.escalations.get(identity.itemId)
        : undefined;
    if (
      !entry?.settle ||
      identity.runtimeGeneration !== this.generation ||
      nativeEndpointKey(entry.identity) !== nativeEndpointKey(identity)
    )
      return false;
    const settle = entry.settle;
    entry.settle = undefined;
    settle(decision);
    return true;
  }

  /** The recorded CLI process of a running turn; each turn has its own. */
  turnProcessIdentity(
    threadId: string,
    turnId: string,
  ): RuntimeProcessIdentity | null {
    const turn = this.turns.get(turnId);
    return turn?.threadId === threadId && !turn.done
      ? (turn.identity ?? null)
      : null;
  }

  /** Terminal evidence is bound to this per-start generation. */
  currentUserInputGeneration(): string | undefined {
    return this.generation;
  }

  /** Undefined until a preflight has read them from the installed CLI. */
  supportedSettings(): Record<string, readonly string[]> | undefined {
    return this.supported && Object.fromEntries(this.supported);
  }

  effectivePolicy(workspace: string) {
    return {
      writableRoots: [workspace, claudeTemporaryBase(workspace)],
      sharedWriteRoots: [] as string[],
      network: "denied" as const,
      fileToolConfinement: "hook" as const,
      limits: [...claudePolicyLimits],
    };
  }

  /** Removes a released task's sandbox temporary base. */
  onAdmissionChange(listener: () => void): void {
    this.admissionChanged = listener;
  }

  /** Native subscription metadata only; no model prompt or inherited extensions. */
  async verifyNativeLogin(): Promise<boolean> {
    if (!this.generation || !this.sdk) return false;
    const environment = this.options.claude.turnEnvironment();
    if ("unavailable" in environment) return false;
    this.settingsStatus(
      process.cwd(),
      claudeTurnEnvironment(
        environment.env,
        claudeTemporaryBase(process.cwd()),
      ),
      true,
    );
    await this.settingsRun;
    return this.supported !== undefined && this.settingsFailedAt === undefined;
  }

  async preflightTurn(input: {
    workspace: string;
    settings?: RuntimeTurnSettings;
    skipSandbox?: boolean;
    sandboxEscalation?: "approval" | "auto-review";
  }): Promise<string | undefined> {
    const unavailable = (reason: string) =>
      `Claude runtime unavailable: ${reason}`;
    if (!this.generation || !this.sdk) return unavailable("runtime stopped");
    const environment = this.options.claude.turnEnvironment();
    if ("unavailable" in environment) return environment.unavailable;
    const base = claudeTemporaryBase(input.workspace);
    const temporary = await ensureTemporaryBase(base);
    if (temporary) return unavailable(temporary);
    const env = claudeTurnEnvironment(environment.env, base);
    // Probes run in the background so the serial scheduler never awaits them.
    const sandbox = input.skipSandbox
      ? undefined
      : this.sandboxStatus(input.workspace, env);
    if (sandbox) return unavailable(sandbox);
    const settings = this.settingsStatus(input.workspace, env);
    if (settings) return unavailable(settings);
    const problem =
      this.settingsProblem(input.settings) ??
      this.autoModeProblem(input.settings, input.sandboxEscalation);
    if (problem) return unavailable(problem);
    // A passed self-test admits exactly one turn; an unsandboxed turn leaves it for the next.
    if (!input.skipSandbox) this.sandboxProbes.delete(input.workspace);
    return undefined;
  }

  /** Undefined once a fresh self-test for this workspace has passed. */
  private sandboxStatus(
    workspace: string,
    env: Record<string, string>,
  ): string | undefined {
    const now = Date.now();
    const probe = this.sandboxProbes.get(workspace);
    if (probe?.passed === true && now - probe.at <= probeFreshMs)
      return undefined;
    if (probe?.pending) return "checking the sandbox";
    if (probe?.passed === false && now - probe.at < this.retryMs)
      return "sandbox self-test failed";
    const generation = this.generation;
    const { CLAUDE_CODE_OAUTH_TOKEN: _token, ...withoutToken } = env;
    this.sandboxProbes.set(workspace, { pending: true, at: now });
    void (this.options.sandboxSelfTest ?? defaultSandboxSelfTest)({
      workspace,
      env: withoutToken,
    })
      .catch(() => false)
      .then((passed) => {
        if (this.generation !== generation) return;
        this.sandboxProbes.set(workspace, {
          pending: false,
          passed,
          at: Date.now(),
        });
        this.notifyAdmission(0);
        if (!passed) this.notifyAdmission(this.retryMs);
      });
    return "checking the sandbox";
  }

  /** Undefined once supported settings are known; reads them model-free once. */
  private settingsStatus(
    workspace: string,
    env: Record<string, string>,
    fresh = false,
  ): string | undefined {
    if (this.supported && !fresh) return undefined;
    if (this.settingsReading) return "reading supported models";
    if (
      !fresh &&
      this.settingsFailedAt !== undefined &&
      Date.now() - this.settingsFailedAt < this.retryMs
    )
      return "supported models could not be read";
    const generation = this.generation;
    this.settingsReading = true;
    this.settingsFailedAt = undefined;
    this.settingsRun = this.readSettings(env, workspace).then(
      (models) => {
        this.settingsReading = false;
        if (this.generation !== generation) return;
        this.supported = new Map(
          models.map((model) => [
            model.value,
            model.supportsEffort ? (model.supportedEffortLevels ?? []) : [],
          ]),
        );
        this.autoModels = new Set(
          models.filter((m) => m.supportsAutoMode).map((m) => m.value),
        );
        this.notifyAdmission(0);
      },
      () => {
        this.settingsReading = false;
        if (this.generation !== generation) return;
        this.settingsFailedAt = Date.now();
        this.notifyAdmission(0);
        this.notifyAdmission(this.retryMs);
      },
    );
    return "reading supported models";
  }

  private notifyAdmission(afterMs: number): void {
    const generation = this.generation;
    setTimeout(() => {
      if (this.generation === generation) this.admissionChanged?.();
    }, afterMs).unref();
  }

  private settingsProblem(
    settings: RuntimeTurnSettings | undefined,
  ): string | undefined {
    if (!this.supported) return "supported models are unknown";
    const model = settings?.model ?? "default";
    const efforts = this.supported.get(model);
    if (!efforts) return `model ${model} is not supported`;
    const effort = settings?.reasoningEffort;
    if (effort != null && !efforts.includes(effort))
      return `effort ${effort} is not supported for ${model}`;
    return undefined;
  }

  /**
   * An escalate turn needs auto mode, looked up by the model's `value` as the settings read lists
   * it; it is never downgraded to another mode.
   */
  private autoModeProblem(
    settings: RuntimeTurnSettings | undefined,
    escalation: "approval" | "auto-review" | undefined,
  ): string | undefined {
    if (escalation === undefined) return undefined;
    const model = settings?.model ?? "default";
    return this.autoModels.has(model)
      ? undefined
      : `auto mode is not available for model ${model}`;
  }

  /** A model-free query whose prompt never releases (#825 T1 F9.0). */
  private async readSettings(
    env: Record<string, string>,
    workspace: string,
  ): Promise<z.infer<typeof supportedModelsSchema>> {
    const { sdk, executable } = this;
    if (!sdk || !executable) throw new Error("Runtime stopped");
    const abort = new AbortController();
    this.settingsAbort = abort;
    let child: ChildProcess | undefined;
    let exited: Promise<void> | undefined;
    async function* never(): AsyncGenerator<SDKUserMessage> {
      await new Promise((done) =>
        abort.signal.addEventListener("abort", done, { once: true }),
      );
    }
    const query = sdk.query({
      prompt: never(),
      options: {
        cwd: workspace,
        env,
        pathToClaudeCodeExecutable: executable,
        settingSources: [],
        strictMcpConfig: true,
        managedSettings: { disableAllHooks: true },
        persistSession: false,
        permissionMode: "dontAsk",
        tools: [],
        abortController: abort,
        stderr: () => {},
        spawnClaudeCodeProcess: (options) => {
          const spawned = this.spawnChild(options);
          child = spawned.child;
          exited = spawned.exited;
          return spawned.child as never;
        },
      },
    });
    const drained = (async () => {
      try {
        for await (const _ of query);
      } catch {
        // Abort ends the model-free query.
      }
    })();
    try {
      let timer: NodeJS.Timeout | undefined;
      const models = await Promise.race([
        (async () => {
          nativeSubscriptionSchema.parse(await query.accountInfo());
          return query.supportedModels();
        })(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("timed out")),
            settingsReadTimeoutMs,
          ).unref();
          // stop() ends a read that is still waiting.
          abort.signal.addEventListener(
            "abort",
            () => reject(new Error("stopped")),
            { once: true },
          );
        }),
      ]).finally(() => clearTimeout(timer));
      return supportedModelsSchema.parse(models);
    } finally {
      abort.abort();
      await drained;
      if (child && !(await this.awaitExit(child, exited))) {
        child.kill("SIGKILL");
        await exited;
      }
    }
  }

  async start(): Promise<void> {
    if (this.generation) throw new Error("Runtime already started");
    const executable = await (
      this.options.resolveExecutable ??
      (() => resolveOnPath("claude", process.env))
    )();
    if (executable === null)
      throw new RuntimeNotEnabledError(
        "Claude executable is not on the service PATH",
      );
    this.sdk =
      this.options.sdk ??
      ((await import("@anthropic-ai/claude-agent-sdk")) as ClaudeSdk);
    this.executable = executable;
    this.generation = randomUUID();
  }

  async stop(): Promise<void> {
    if (!this.generation) return;
    this.generation = undefined;
    this.executable = undefined;
    const pending = [...this.turns.values()].filter((turn) => !turn.done);
    for (const turn of pending) turn.abort.abort();
    this.settingsAbort?.abort();
    await Promise.allSettled([
      ...pending.map((turn) => turn.settled.promise),
      this.settingsRun,
    ]);
    this.settingsReading = false;
    this.settingsRun = undefined;
    this.settingsAbort = undefined;
    this.turns.clear();
    this.sandboxProbes.clear();
    this.supported = undefined;
    this.autoModels = new Set();
    this.settingsFailedAt = undefined;
    this.freshThreads.clear();
    this.threadTools.clear();
  }

  async startThread(
    _workspace: string,
    tools: readonly RuntimeToolDefinition[] = [],
  ): Promise<string> {
    if (!this.generation) throw new Error("Runtime stopped");
    const threadId = randomUUID();
    try {
      this.options.safety.registerThreadTools(
        threadId,
        createHash("sha256").update(JSON.stringify(tools)).digest("hex"),
      );
    } catch {
      throw new Error("Runtime thread safety baseline unavailable");
    }
    this.freshThreads.add(threadId);
    this.threadTools.set(threadId, tools);
    return threadId;
  }

  startedUnderPreviousHome(threadId: string): boolean {
    return startedUnderPreviousHarnessHome(this.options.safety, threadId);
  }

  async resumeThread(
    threadId: string,
    tools: readonly RuntimeToolDefinition[] = [],
  ): Promise<void> {
    if (!this.generation) throw new Error("Runtime stopped");
    if (this.startedUnderPreviousHome(threadId))
      throw new PreviousHarnessHomeError();
    this.threadTools.set(threadId, tools);
  }

  async startTurn(
    threadId: string,
    workspace: string,
    prompt: string,
    settings?: RuntimeTurnSettings,
    policy?: RuntimeTurnPolicy,
  ): Promise<string> {
    const { sdk, executable } = this;
    const generation = this.generation;
    if (!sdk || !executable || !generation) throw new Error("Runtime stopped");
    const scratch =
      settings?.scratchDirectory === undefined
        ? undefined
        : taskScratchEnvironment(workspace, settings.scratchDirectory)
            .CAB_SCRATCH_DIR;
    const environment = this.options.claude.turnEnvironment();
    if ("unavailable" in environment) throw new Error(environment.unavailable);
    const sandboxed = policy?.access === "read-only" || !policy?.skipSandbox;
    // Only a writable task turn escalates; draft and read-only turns stay strict.
    const escalation =
      policy?.access === "read-only" ? undefined : policy?.sandboxEscalation;
    const escalate = escalation !== undefined;
    const problem =
      this.settingsProblem(settings) ??
      this.autoModeProblem(settings, escalation);
    if (problem) throw new Error(`Claude runtime unavailable: ${problem}`);
    const model = settings?.model ?? undefined;
    const effort =
      settings?.reasoningEffort == null
        ? undefined
        : effortSchema.parse(settings.reasoningEffort);
    const base = claudeTemporaryBase(workspace);
    // A read-only turn writes only the per-task temporary base, in the sandbox and the hook.
    const writable =
      policy?.access === "read-only" ? [base] : [workspace, base];
    // Git metadata roots are for sandboxed Git only; file-editing tools keep `writable`.
    const sandboxWritable =
      policy?.access === "read-only"
        ? writable
        : [...writable, ...(policy?.gitWritableRoots ?? [])];
    const temporary = await ensureTemporaryBase(base);
    if (temporary) throw new Error(`Claude runtime unavailable: ${temporary}`);
    const turnTools = [...builtInTools, agentTool, todoTool, skillTool];
    const fresh = this.freshThreads.delete(threadId);
    const tools = this.threadTools.get(threadId) ?? [];
    this.threadTools.delete(threadId);
    const instructions = await claudeRepositoryInstructions(workspace);
    if (this.generation !== generation) throw new Error("Runtime stopped");
    const turnEnvironment = claudeTurnEnvironment(environment.env, base);
    if (scratch !== undefined) turnEnvironment.CAB_SCRATCH_DIR = scratch;
    // Claude Code 2.1.322 starts out of auto mode with the subprocess scrub set (#1682 T4), so
    // escalate turns run without it; every other turn keeps it.
    if (escalate) delete turnEnvironment.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB;

    let release!: (released: boolean) => void;
    const gate = new Promise<boolean>((resolve) => {
      release = resolve;
    });
    const turn: ClaudeTurn = {
      reasoningSummary:
        policy?.reasoningSummary === true && policy.access !== "read-only",
      threadId,
      turnId: randomUUID(),
      abort: new AbortController(),
      ...(escalation ? { escalation } : {}),
      autoConfirmed: false,
      escalations: new Map(),
      reviewed: new Map(),
      released: false,
      interrupted: false,
      malformed: false,
      pendingToolUses: new Map(),
      pendingCount: 0,
      roots: writable,
      workspace: workspaceRoots(workspace),
      release: (released) => {
        turn.released = released;
        release(released);
      },
      started: deferred<void>(),
      settled: deferred<TurnOutcome>(),
      done: false,
    };
    // The CLI receives no prompt until its process identity is durably recorded.
    async function* gatedPrompt(): AsyncGenerator<SDKUserMessage> {
      if (!(await gate)) return;
      yield {
        type: "user",
        message: { role: "user", content: prompt },
        parent_tool_use_id: null,
      };
    }
    // Fail closed: a throwing hook must not leave the call to settings allow rules.
    const hook: HookCallback = async (input, _toolUseId, { signal }) =>
      this.preToolUse(turn, input, signal).catch(() => ({
        hookSpecificOutput: {
          hookEventName: "PreToolUse" as const,
          permissionDecision: "deny" as const,
          permissionDecisionReason: "cab could not check this tool call",
        },
      }));
    const postHook: HookCallback = async (input) =>
      this.postToolUse(turn, input);
    const canUseTool: CanUseTool = async (
      toolName,
      toolInput,
      { toolUseID, signal },
    ) => {
      // Auto mode's classifier may still ask about a call the operator accepted (#1682 T1,
      // branch B); that one call is allowed once, so it opens no second Inbox item.
      const accepted = turn.escalations.get(toolUseID);
      if (toolName === "Bash" && accepted?.accepted && !accepted.permitted) {
        accepted.permitted = true;
        return { behavior: "allow", updatedInput: toolInput };
      }
      // A flagged call the classifier left undecided goes to the operator, as at escalate-approval.
      const reviewed = turn.reviewed.get(toolUseID);
      if (toolName === "Bash" && reviewed && !reviewed.routed) {
        reviewed.routed = true;
        const refusal = await this.holdEscalation(
          turn,
          toolUseID,
          reviewed.cwd,
          reviewed.fields,
          signal,
        );
        return refusal === undefined
          ? { behavior: "allow", updatedInput: toolInput }
          : { behavior: "deny", message: refusal };
      }
      this.unexpected?.({
        method: `claude/canUseTool:${toolName}`,
        threadId,
        turnId: turn.turnId,
      });
      return { behavior: "deny", message: "cab grants no permissions" };
    };
    const options: Options = {
      ...(turn.reasoningSummary
        ? { thinking: { type: "adaptive", display: "summarized" } as const }
        : {}),
      cwd: workspace,
      pathToClaudeCodeExecutable: executable,
      env: {
        ...turnEnvironment,
        // A request ceiling only: a timed-out command keeps running in the background (#1678).
        ...(escalate || !sandboxed
          ? { BASH_MAX_TIMEOUT_MS: longBashTimeoutMs }
          : {}),
      },
      ...(fresh ? { sessionId: threadId } : { resume: threadId }),
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { effort } : {}),
      // An allow rule would decide escalated Bash before the hook and classifier, so Bash
      // leaves allowedTools; sandboxed Bash still runs through autoAllowBashIfSandboxed.
      permissionMode: escalate ? "auto" : "dontAsk",
      tools: [...turnTools],
      allowedTools: [
        ...turnTools.filter((name) => !escalate || name !== "Bash"),
        "mcp__cab__*",
      ],
      disallowedTools: [...disallowedTools],
      sandbox: !sandboxed
        ? { enabled: false }
        : {
            enabled: true,
            failIfUnavailable: true,
            allowUnsandboxedCommands: escalate,
            autoAllowBashIfSandboxed: true,
            network: {
              allowedDomains: [],
              // macOS only: lets sandboxed commands bind local ports; outbound stays denied.
              ...(policy?.localListening && policy.access !== "read-only"
                ? { allowLocalBinding: true }
                : {}),
            },
            filesystem: { allowWrite: sandboxWritable },
          },
      mcpServers: {
        [mcpServerName]: sdk.createSdkMcpServer({
          name: mcpServerName,
          tools: tools.map((definition) =>
            sdk.tool(
              definition.name,
              definition.description,
              claudeToolShape(definition.inputSchema),
              async (args) => this.handleTool(turn, definition.name, args),
            ),
          ),
        }),
      },
      hooks: {
        PreToolUse: [
          escalate
            ? {
                hooks: [hook],
                timeout: escalationHookTimeoutSeconds,
                onFailure: "block",
              }
            : { hooks: [hook], onFailure: "block" },
        ],
        PostToolUse: [{ hooks: [postHook] }],
        PostToolUseFailure: [{ hooks: [postHook] }],
      },
      canUseTool,
      systemPrompt: {
        type: "preset",
        preset: "claude_code",
        append: instructions,
      },
      abortController: turn.abort,
      spawnClaudeCodeProcess: (spawnOptions) =>
        this.spawnTurnProcess(turn, spawnOptions),
      // Diagnostics may contain sensitive data; drain without retaining them.
      stderr: () => {},
    };
    let stream: ReturnType<ClaudeSdk["query"]>;
    try {
      stream = sdk.query({ prompt: gatedPrompt(), options });
    } catch {
      turn.release(false);
      throw new Error("Claude turn could not start");
    }
    this.retain(turn);
    // Claude Code may report the cab SDK MCP row shortly after spawn; poll until the bound.
    type AdmissionCheck = "subscription" | "mcp";
    let stage: AdmissionCheck = "subscription";
    let refusal: AdmissionCheck | undefined;
    const refuseAdmission = () => {
      // An abort (stop, query failure, an earlier refusal) keeps its own reason.
      if (!turn.abort.signal.aborted) refusal ??= stage;
      turn.release(false);
      turn.started.reject(
        new Error(
          "Native Claude authentication or cab coordination is unavailable",
        ),
      );
      turn.abort.abort();
    };
    const admissionTimer = setTimeout(
      refuseAdmission,
      this.options.admissionTimeoutMs ?? settingsReadTimeoutMs,
    ).unref();
    void (async () => {
      try {
        nativeSubscriptionSchema.parse(await stream.accountInfo());
        stage = "mcp";
        for (;;) {
          if (turn.abort.signal.aborted) return;
          const cabServers = mcpServerStatusSchema
            .parse(await stream.mcpServerStatus())
            .filter((server) => server.name === mcpServerName);
          if (turn.abort.signal.aborted) return;
          const [cab] = cabServers;
          if (
            cabServers.length === 1 &&
            cab?.source === "sdk" &&
            cab.status === "connected"
          )
            break;
          // Only an absent row or one pending SDK row may still become connected.
          if (
            cab &&
            (cabServers.length > 1 ||
              cab.source !== "sdk" ||
              cab.status !== "pending")
          ) {
            refuseAdmission();
            return;
          }
          await delay(admissionPollMs, undefined, {
            signal: turn.abort.signal,
          });
        }
        turn.mcpVerified = true;
        if (turn.identity) this.releaseRecordedProcess(turn);
      } catch {
        refuseAdmission();
      } finally {
        clearTimeout(admissionTimer);
      }
    })();
    void this.consume(turn, stream, generation);
    try {
      await turn.started.promise;
    } catch {
      clearTimeout(admissionTimer);
      turn.abort.abort();
      await turn.settled.promise.catch(() => {});
      throw new Error(
        refusal === "subscription"
          ? "Claude turn could not start: native subscription login is unavailable"
          : refusal === "mcp"
            ? "Claude turn could not start: the reserved cab MCP endpoint is not connected"
            : "Claude turn could not start",
      );
    }
    return turn.turnId;
  }

  async interruptTurn(threadId: string, turnId: string): Promise<void> {
    const turn = this.turns.get(turnId);
    if (!turn || turn.threadId !== threadId || turn.done) return;
    turn.interrupted = true;
    turn.abort.abort();
  }

  async waitForTurn(
    threadId: string,
    turnId: string,
  ): Promise<"completed" | "failed"> {
    const generation = this.generation;
    if (!generation) throw new Error("Runtime stopped");
    const turn = this.turns.get(turnId);
    if (!turn || turn.threadId !== threadId)
      throw new Error("Runtime terminal evidence unavailable");
    // Settled turns stay readable until retain() evicts them.
    const outcome = await turn.settled.promise;
    try {
      // Binds evidence recorded before the service bound this turn.
      this.options.safety.recordTerminal({
        threadId,
        turnId,
        status: outcome.status,
        runtimeGeneration: generation,
        ...(outcome.failure ? { failure: outcome.failure } : {}),
      });
      const evidence = this.options.safety.terminalForWait(
        threadId,
        turnId,
        generation,
      );
      if (
        !evidence ||
        evidence.workId === null ||
        evidence.conflicted ||
        evidence.firstStatus === null
      )
        throw new Error("Runtime terminal evidence is uncertain");
      return evidence.firstStatus;
    } catch {
      this.anomaly?.({
        threadId,
        turnId,
        reason: "Terminal evidence could not be verified for the bound turn",
      });
      throw new Error("Runtime terminal evidence unavailable");
    }
  }

  processIdentity(): null {
    // Each turn has its own CLI; recordTurnProcess binds it before the prompt.
    return null;
  }

  async inspectExecution(
    _identity: ExactExecutionIdentity,
  ): Promise<ExecutionInspection> {
    return {
      kind: "unknown",
      reason: "Claude Code cannot prove exact historical execution state",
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
      this.generation,
    );
  }

  /** Keeps unwaited settled turns bounded; unsettled turns are never evicted. */
  private retain(turn: ClaudeTurn): void {
    this.turns.set(turn.turnId, turn);
    const settled = [...this.turns.values()].filter((item) => item.done);
    for (const oldest of settled.slice(0, -maxRetainedSettledTurns))
      this.turns.delete(oldest.turnId);
  }

  private spawnChild(options: SpawnOptions) {
    const child = spawn(options.command, options.args, {
      ...(options.cwd ? { cwd: options.cwd } : {}),
      env: options.env,
      // Applies to settings probes and turns; cab still owns and awaits each child.
      detached: true,
      // The SDK's forwarded signal terminates the CLI on abort (C0 F2).
      signal: options.signal,
      stdio: ["pipe", "pipe", "ignore"],
    });
    const exited = new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
      child.once("error", () => {
        if (child.pid === undefined) resolve();
      });
    });
    return { child, exited };
  }

  /** True once the child has exited, after waiting and then SIGTERM. */
  private async awaitExit(
    child: ChildProcess,
    exitedEvent: Promise<void> | undefined,
  ): Promise<boolean> {
    const exited = () => child.exitCode !== null || child.signalCode !== null;
    const wait = (ms: number) =>
      Promise.race([exitedEvent ?? Promise.resolve(), sleep(ms)]);
    if (!exited()) await wait(this.options.exitTimeoutMs ?? 10_000);
    if (!exited()) {
      child.kill("SIGTERM");
      await wait(3000);
    }
    return exited() || child.pid === undefined;
  }

  private spawnTurnProcess(turn: ClaudeTurn, options: SpawnOptions) {
    const { child, exited } = this.spawnChild(options);
    turn.child = child;
    turn.exited = exited;
    const capture =
      this.options.captureProcessIdentity ?? captureProcessIdentity;
    void capture(child.pid)
      .catch(() => null)
      .then((identity) => this.admitProcess(turn, identity));
    return child as ChildProcess & {
      stdin: NonNullable<ChildProcess["stdin"]>;
      stdout: NonNullable<ChildProcess["stdout"]>;
    };
  }

  private admitProcess(
    turn: ClaudeTurn,
    identity: RuntimeProcessIdentity | null,
  ): void {
    if (turn.released || turn.done) return;
    let recorded = false;
    if (identity && !turn.abort.signal.aborted)
      try {
        recorded =
          this.options.safety.recordTurnProcess?.({
            threadId: turn.threadId,
            processIdentity: identity,
          }) ?? false;
      } catch {
        recorded = false;
      }
    if (!recorded || !identity) {
      turn.release(false);
      turn.started.reject(new Error("Claude turn process was not recorded"));
      return;
    }
    turn.identity = identity;
    if (turn.mcpVerified) this.releaseRecordedProcess(turn);
  }

  private releaseRecordedProcess(turn: ClaudeTurn): void {
    if (turn.released || turn.done || turn.abort.signal.aborted) return;
    turn.release(true);
    turn.started.resolve();
  }

  private async consume(
    turn: ClaudeTurn,
    stream: AsyncIterable<unknown>,
    generation: string,
  ): Promise<void> {
    try {
      for await (const message of stream) {
        // Every SDK message of the turn, before any projection, is activity of that turn.
        try {
          this.turnActivity?.({ threadId: turn.threadId, turnId: turn.turnId });
        } catch {
          // Activity is observational; it never alters the turn.
        }
        if (!this.accept(turn, message)) {
          turn.malformed = true;
          turn.abort.abort();
          break;
        }
      }
    } catch {
      // An error result throws after it is yielded; outcome is decided below.
    }
    this.endEscalations(turn, "Turn ended");
    turn.reviewed.clear();
    const exitVerified = await this.verifyExit(turn);
    turn.done = true;
    if (!turn.released) {
      turn.release(false);
      turn.started.reject(new Error("Claude turn ended before its prompt"));
      turn.settled.reject(new Error("Claude turn did not start"));
      this.turns.delete(turn.turnId);
      return;
    }
    const fail = (reason: string) => {
      this.anomaly?.({ threadId: turn.threadId, turnId: turn.turnId, reason });
      turn.settled.reject(new Error("Runtime terminal evidence unavailable"));
    };
    if (turn.malformed)
      return fail(
        turn.malformedReason ?? "Claude SDK message failed validation",
      );
    if (!exitVerified) return fail("Claude process exit was not verified");
    let outcome: TurnOutcome;
    if (turn.result) {
      const failure = claudeResultFailure(turn.result);
      outcome = failure
        ? { status: "failed", failure }
        : { status: "completed" };
    } else if (turn.interrupted)
      outcome = {
        status: "failed",
        failure: {
          classification: "permanent",
          reasonCode: "interrupted",
          source: "harness",
          harnessRetries: null,
        },
      };
    else return fail("Claude process ended without a result");
    if (this.generation === generation)
      try {
        this.options.safety.recordTerminal({
          threadId: turn.threadId,
          turnId: turn.turnId,
          status: outcome.status,
          runtimeGeneration: generation,
          ...(outcome.failure ? { failure: outcome.failure } : {}),
        });
      } catch {
        // waitForTurn records again once the service has bound the turn.
      }
    turn.settled.resolve(outcome);
  }

  /** False for a malformed known message; other message types are ignored. */
  private accept(turn: ClaudeTurn, message: unknown): boolean {
    const head = z
      .object({ type: z.string(), subtype: z.unknown().optional() })
      .safeParse(message);
    if (!head.success) return false;
    if (head.data.type === "system" && head.data.subtype === "init") {
      const init = initSchema.safeParse(message);
      if (!init.success || init.data.session_id !== turn.threadId) return false;
      if (turn.escalation) {
        // Never downgraded: an escalate turn that is not in auto mode fails.
        if (init.data.permissionMode !== "auto") {
          turn.malformedReason = `Claude Code reported permission mode ${init.data.permissionMode ?? "none"}, not auto`;
          return false;
        }
        turn.autoConfirmed = true;
      }
      return true;
    }
    if (head.data.type === "assistant") {
      const assistant = assistantSchema.safeParse(message);
      if (!assistant.success) return false;
      if (assistant.data.parent_tool_use_id) return true;
      assistant.data.message.content.forEach((input, index) => {
        const parsed = assistantBlockSchema.safeParse(input);
        if (!parsed.success) return;
        const block = parsed.data;
        if ("thinking" in block) {
          if (
            turn.reasoningSummary &&
            assistant.data.parent_tool_use_id === null &&
            block.thinking.trim()
          )
            this.conversation?.({
              threadId: turn.threadId,
              turnId: turn.turnId,
              itemId: `${assistant.data.uuid}:${index}`,
              kind: "reasoning-summary",
              text: block.thinking,
            });
          return;
        }
        if (!("text" in block) || typeof block.text !== "string") return;
        const item = {
          threadId: turn.threadId,
          turnId: turn.turnId,
          itemId: `${assistant.data.uuid}:${index}`,
        };
        this.conversation?.({ ...item, kind: "started" });
        this.conversation?.({ ...item, kind: "completed", text: block.text });
      });
      return true;
    }
    if (
      head.data.type === "system" &&
      head.data.subtype === "permission_denied"
    ) {
      const denied = permissionDeniedSchema.safeParse(message);
      if (denied.success && denied.data.decision_reason_type === "classifier")
        this.recordClassifierDecision(turn, denied.data.tool_use_id, {
          status: "denied",
          rationale: denied.data.decision_reason ?? null,
        });
      return true;
    }
    if (head.data.type === "result") {
      const result = resultSchema.safeParse(message);
      if (
        !result.success ||
        turn.result ||
        result.data.session_id !== turn.threadId
      )
        return false;
      turn.result = result.data;
    }
    return true;
  }

  /** Exit is verified by the recorded identity, never assumed from stream end. */
  private async verifyExit(turn: ClaudeTurn): Promise<boolean> {
    const child = turn.child;
    if (!child) return true;
    if (!(await this.awaitExit(child, turn.exited))) return false;
    if (!turn.identity) return true;
    try {
      const verification = await (
        this.options.terminationVerifier ?? new MacProcessTerminationVerifier()
      ).verify(turn.identity);
      return verification.kind === "verified";
    } catch {
      return false;
    }
  }

  /** Denies calls outside cab's policy; holds an escalate-approval turn's flagged Bash. */
  private async preToolUse(
    turn: ClaudeTurn,
    raw: unknown,
    signal?: AbortSignal,
  ) {
    const input = hookInputSchema.safeParse(raw);
    const deny = (reason: string) => ({
      hookSpecificOutput: {
        hookEventName: "PreToolUse" as const,
        permissionDecision: "deny" as const,
        permissionDecisionReason: reason,
      },
    });
    if (!input.success) return deny("cab could not read this tool call");
    const { tool_name: name, tool_input: toolInput } = input.data;
    const fields = z.record(z.string(), z.unknown()).safeParse(toolInput);
    this.emitTool(turn, "started", input.data);
    const refuse = (reason: string) => {
      this.emitTool(turn, "completed", input.data, { status: "declined" });
      return deny(reason);
    };
    if (
      !builtInTools.includes(name) &&
      name !== agentTool &&
      name !== todoTool &&
      name !== skillTool &&
      !name.startsWith("mcp__")
    )
      return refuse(`${name} is outside cab's tool policy`);
    // A subagent runs in the turn's workspace, model and sandbox: no worktree or remote
    // isolation, model, effort or permission-mode override.
    if (
      name === agentTool &&
      (!fields.success ||
        ["isolation", "model", "effort", "mode"].some(
          (key) => fields.data[key] !== undefined,
        ))
    )
      return refuse(
        "A subagent runs in the task's workspace with the turn's settings",
      );
    if (name === "Write" || name === "Edit") {
      const path = fields.success ? fields.data.file_path : undefined;
      if (
        typeof path !== "string" ||
        path.split(/[\\/]/).includes("..") ||
        !(await withinRoots(resolve(turn.roots[0] ?? "/", path), turn.roots))
      )
        return refuse("File edits are confined to the task's writable roots");
    }
    if (
      name === "Bash" &&
      // Anything but absent or false is a request to leave the sandbox (the CLI also reads "true").
      (!fields.success ||
        (fields.data.dangerouslyDisableSandbox !== undefined &&
          fields.data.dangerouslyDisableSandbox !== false))
    ) {
      if (!fields.success || !turn.escalation)
        return refuse("Commands never run outside the sandbox");
      if (turn.escalation === "auto-review") {
        // The allowlist above has run; the classifier decides only this flagged Bash call.
        if (!turn.autoConfirmed)
          return refuse("Claude Code has not confirmed auto permission mode");
        // One decision per call: a repeated id could otherwise be both an escalation and a review.
        if (
          typeof fields.data.command !== "string" ||
          turn.reviewed.has(input.data.tool_use_id) ||
          turn.escalations.has(input.data.tool_use_id)
        )
          return refuse("Commands never run outside the sandbox");
        turn.reviewed.set(input.data.tool_use_id, {
          fields: fields.data,
          cwd: input.data.cwd,
          routed: false,
          passedAt: Date.now(),
        });
        return {};
      }
      const refusal = await this.holdEscalation(
        turn,
        input.data.tool_use_id,
        input.data.cwd,
        fields.data,
        signal,
      );
      return refusal === undefined
        ? {
            hookSpecificOutput: {
              hookEventName: "PreToolUse" as const,
              permissionDecision: "allow" as const,
            },
          }
        : refuse(refusal);
    }
    if (name.startsWith(mcpToolPrefix)) {
      if (
        input.data.mcp_server?.source !== "sdk" ||
        input.data.mcp_server.name !== mcpServerName
      )
        return refuse("cab coordination endpoint provenance is unavailable");
      if (turn.pendingCount >= maxPendingToolUses)
        return deny("Too many pending cab tool calls");
      const key = inputDigest(name.slice(mcpToolPrefix.length), toolInput);
      const queue = turn.pendingToolUses.get(key) ?? [];
      queue.push(input.data.tool_use_id);
      turn.pendingToolUses.set(key, queue);
      turn.pendingCount++;
    } else if (name.startsWith("mcp__")) {
      const listed = this.options.connectorTools;
      if (listed && !listed.includes(name))
        return refuse(`${name} is not in this agent's connector tool list`);
      // A project or user server can take a listed connector's name; only claude.ai's counts.
      if (listed && input.data.mcp_server?.source !== "claudeai")
        return refuse(`${name} is not from a claude.ai connector`);
      // Native deny/ask rules still apply after this hook's approval.
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse" as const,
          permissionDecision: "allow" as const,
        },
      };
    }
    return {};
  }

  /**
   * Sends a flagged Bash call to the operator and waits for the answer, the turn's end or the
   * caller's own abort. Undefined allows the call; otherwise the refusal reason.
   */
  private async holdEscalation(
    turn: ClaudeTurn,
    toolUseId: string,
    cwd: string | undefined,
    fields: Record<string, unknown>,
    signal: AbortSignal | undefined,
  ): Promise<string | undefined> {
    const refused = "Commands never run outside the sandbox";
    if (!turn.autoConfirmed)
      return "Claude Code has not confirmed auto permission mode";
    const identity = nativeInputEndpointIdentitySchema.safeParse({
      requestId: toolUseId,
      runtimeGeneration: this.generation,
      threadId: turn.threadId,
      turnId: turn.turnId,
      itemId: toolUseId,
    });
    if (
      typeof fields.command !== "string" ||
      !identity.success ||
      turn.escalations.has(toolUseId) ||
      turn.abort.signal.aborted ||
      signal?.aborted
    )
      return refused;
    let settle!: (decision: "accept" | "decline" | "ended") => void;
    const decided = new Promise<"accept" | "decline" | "ended">((done) => {
      settle = done;
    });
    const entry: ClaudeEscalation = {
      identity: identity.data,
      settle,
      accepted: false,
      permitted: false,
    };
    turn.escalations.set(toolUseId, entry);
    if (
      !this.emitEscalation({
        kind: "requested",
        identity: identity.data,
        command: fields.command,
        cwd: cwd ?? turn.workspace[0] ?? "",
        reason:
          typeof fields.description === "string" ? fields.description : null,
      })
    ) {
      turn.escalations.delete(toolUseId);
      return refused;
    }
    // The caller's abort is the hook's timeout or the CLI cancelling the hook or permission ask.
    const hookEnded = () =>
      this.endEscalation(entry, "Claude Code cancelled the held call");
    const turnEnded = () => this.endEscalation(entry, "Turn stopped");
    signal?.addEventListener("abort", hookEnded, { once: true });
    turn.abort.signal.addEventListener("abort", turnEnded, { once: true });
    const decision = await decided;
    signal?.removeEventListener("abort", hookEnded);
    turn.abort.signal.removeEventListener("abort", turnEnded);
    if (decision === "accept") {
      entry.accepted = true;
      return undefined;
    }
    turn.escalations.delete(toolUseId);
    if (decision === "decline")
      this.emitEscalation({
        kind: "completed",
        identity: entry.identity,
        exitCode: null,
        durationMs: null,
      });
    return decision === "decline"
      ? "The operator declined running this command outside the sandbox"
      : "The escalation ended before an answer";
  }

  /** Ends an unanswered escalation once; nobody can answer it after. */
  private endEscalation(entry: ClaudeEscalation, reason: string): void {
    const settle = entry.settle;
    if (!settle) return;
    entry.settle = undefined;
    settle("ended");
    this.emitEscalation({ kind: "ended", identity: entry.identity, reason });
  }

  private endEscalations(turn: ClaudeTurn, reason: string): void {
    for (const entry of turn.escalations.values())
      this.endEscalation(entry, reason);
    turn.escalations.clear();
  }

  private emitEscalation(event: SandboxEscalationEvent): boolean {
    try {
      return this.sandboxEscalation?.(event) === true;
    } catch {
      return false;
    }
  }

  /** An accepted escalation's completion, with Claude's exit code; Claude reports no duration. */
  private completeEscalation(
    turn: ClaudeTurn,
    toolUseId: string,
    exitCode: number | null,
  ): void {
    const entry = turn.escalations.get(toolUseId);
    if (!entry?.accepted) return;
    turn.escalations.delete(toolUseId);
    this.emitEscalation({
      kind: "completed",
      identity: entry.identity,
      exitCode,
      durationMs: null,
    });
  }

  /**
   * A classifier decision on a flagged call an escalate-auto-review hook passed through. It has no
   * risk level or rationale of its own and no overrule; a call routed to the operator is not one.
   */
  private recordClassifierDecision(
    turn: ClaudeTurn,
    toolUseId: string,
    decision:
      | { status: "approved"; exitCode: number | null }
      | { status: "denied"; rationale: string | null },
  ): void {
    const call = turn.reviewed.get(toolUseId);
    const generation = this.generation;
    if (!call || !generation) return;
    turn.reviewed.delete(toolUseId);
    if (call.routed) return;
    const target = {
      runtimeGeneration: generation,
      threadId: turn.threadId,
      turnId: turn.turnId,
      targetItemId: toolUseId,
    };
    try {
      this.sandboxReview?.({
        kind: "review",
        identity: { ...target, reviewId: toolUseId },
        command: String(call.fields.command),
        cwd: call.cwd ?? turn.workspace[0] ?? "",
        status: decision.status,
        riskLevel: null,
        rationale: decision.status === "denied" ? decision.rationale : null,
        overrulable: false,
      });
      if (decision.status === "approved")
        this.sandboxReview?.({
          kind: "itemCompleted",
          target,
          exitCode: decision.exitCode,
          // The approval is inferred only after the command ran, so the service cannot time it
          // from the decision; this span from the hook also includes the classifier's decision.
          durationMs: Math.max(0, Date.now() - call.passedAt),
        });
    } catch {
      // Evidence only: a failing listener never alters the turn.
    }
  }

  /** Records the tool outcome; the result is always `{}` so capture never steers the turn. */
  private async postToolUse(turn: ClaudeTurn, raw: unknown) {
    const input = postToolUseSchema.safeParse(raw);
    if (!input.success) return {};
    const call = input.data;
    if (call.hook_event_name === "PostToolUseFailure") {
      const code = /^Exit code (\d+)(?:\n|$)/.exec(call.error);
      const exitCode = call.is_interrupt || !code ? null : Number(code[1]);
      this.emitTool(turn, "completed", call, {
        status: "failed",
        exitCode,
        output: code ? call.error.slice(code[0].length) : call.error,
      });
      this.completeEscalation(turn, call.tool_use_id, exitCode);
      // It ran with no permission ask, so the classifier approved it.
      this.recordClassifierDecision(turn, call.tool_use_id, {
        status: "approved",
        exitCode,
      });
      return {};
    }
    if (call.tool_name === todoTool) {
      if (!call.agent_id) this.emitPlan(turn, call.tool_input);
      return {};
    }
    const bash = bashResponseSchema.safeParse(call.tool_response);
    const exitCode =
      bash.success &&
      !bash.data.interrupted &&
      bash.data.returnCodeInterpretation === undefined &&
      bash.data.backgroundTaskId === undefined &&
      bash.data.timedOutAfterMs === undefined
        ? 0
        : null;
    this.completeEscalation(turn, call.tool_use_id, exitCode);
    this.recordClassifierDecision(turn, call.tool_use_id, {
      status: "approved",
      exitCode,
    });
    this.emitTool(turn, "completed", call, {
      status: "completed",
      exitCode,
      ...(bash.success
        ? {
            output:
              bash.data.stdout +
              (bash.data.stderr ? `\n${bash.data.stderr}` : ""),
          }
        : {}),
    });
    return {};
  }

  /** The lead's applied todo list as a plan event; a subagent's or invalid list feeds nothing. */
  private emitPlan(turn: ClaudeTurn, toolInput: unknown): void {
    const input = todoInputSchema.safeParse(toolInput);
    const plan =
      input.success &&
      normalizePlan(
        input.data.todos.map(({ content, status }) => ({
          text: content,
          status,
        })),
      );
    if (!plan) return;
    try {
      this.conversation?.({
        threadId: turn.threadId,
        turnId: turn.turnId,
        kind: "plan",
        plan,
      });
    } catch {
      // History is diagnostic: a consumer failure must not alter runtime control.
    }
  }

  /**
   * Best-effort diagnostic item for a built-in tool. Never throws, never awaits,
   * and carries no input except a Bash command and allowlisted targets (relative
   * paths, patterns, subagent types); cab's own tools are recorded as
   * coordination records instead.
   */
  private emitTool(
    turn: ClaudeTurn,
    phase: "started" | "completed",
    call: {
      tool_name: string;
      tool_input: unknown;
      tool_use_id: string;
      agent_id?: string | undefined;
      agent_type?: string | undefined;
    },
    done?: { status: string; exitCode?: number | null; output?: string },
  ): void {
    if (
      !this.diagnostic ||
      call.tool_name.startsWith(mcpToolPrefix) ||
      call.tool_name === todoTool
    )
      return;
    try {
      const bash = call.tool_name === "Bash";
      const itemType = bash
        ? "commandExecution"
        : call.tool_name === "Write" || call.tool_name === "Edit"
          ? "fileChange"
          : "toolCall";
      const command = z
        .object({ command: z.string() })
        .safeParse(call.tool_input);
      const target = bash
        ? undefined
        : claudeToolTarget(turn.workspace, call.tool_name, call.tool_input);
      this.diagnostic({
        kind: "item",
        phase,
        threadId: turn.threadId,
        turnId: turn.turnId,
        itemId: call.tool_use_id,
        itemType,
        status: done?.status ?? "inProgress",
        ...(itemType === "toolCall" ? { tool: call.tool_name } : {}),
        ...(itemType === "fileChange" && target !== undefined
          ? target.length > maxToolPathChars
            ? { paths: [], pathsTruncated: true as const }
            : { paths: [target] }
          : {}),
        ...(target !== undefined ? { target } : {}),
        ...(call.agent_id
          ? {
              subagent: {
                id: call.agent_id,
                ...(call.agent_type ? { type: call.agent_type } : {}),
              },
            }
          : {}),
        ...(bash && command.success
          ? {
              command: capDiagnosticField(
                command.data.command,
                maxDiagnosticCommandBytes,
              ),
            }
          : {}),
        ...(bash && done?.exitCode !== undefined
          ? { exitCode: done.exitCode }
          : {}),
        ...(bash && done?.output !== undefined
          ? {
              aggregatedOutput: capDiagnosticField(
                done.output,
                maxDiagnosticOutputBytes,
              ),
            }
          : {}),
      });
    } catch {
      // Diagnostics are best-effort and never alter a hook's decision.
    }
  }

  private async handleTool(
    turn: ClaudeTurn,
    name: string,
    args: Record<string, unknown>,
  ) {
    const error = (text: string) => ({
      content: [{ type: "text" as const, text }],
      isError: true,
    });
    const key = inputDigest(name, args);
    const queue = turn.pendingToolUses.get(key);
    const callId = queue?.shift();
    if (queue?.length === 0) turn.pendingToolUses.delete(key);
    if (!callId)
      return error("Coordination call is not correlated with a tool use");
    turn.pendingCount--;
    if (!this.toolCall || turn.done)
      return error("Coordination call is not bound to current task work");
    try {
      const result = await this.toolCall({
        threadId: turn.threadId,
        turnId: turn.turnId,
        callId,
        tool: name,
        arguments: args,
      });
      return {
        content: [{ type: "text" as const, text: result.text }],
        isError: !result.success,
      };
    } catch {
      return error("Coordination call failed");
    }
  }
}
