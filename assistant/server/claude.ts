import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { basename, dirname, isAbsolute } from "node:path";
import {
  createSdkMcpServer,
  type HookCallback,
  query,
  tool,
} from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { literalPath, within } from "./context.js";
import { resolveOnPath } from "./executable.js";
import {
  askStandingInstructionToolArgumentsSchema,
  listStandingInstructionsToolArgumentsSchema,
  reportCheckFailedToolArgumentsSchema,
} from "./contracts.js";
import { fileFindingToolArgumentsSchema } from "./findings.js";
import { offerNextStepsToolArgumentsSchema } from "./next-steps.js";
import { createTaskToolArgumentsSchema } from "./origins.js";
import {
  questionToolArgumentsSchema,
  setDeadlineToolArgumentsSchema,
} from "./questions.js";
import {
  askQuestionTool,
  askStandingInstructionTool,
  createTaskTool,
  fileFindingTool,
  listStandingInstructionsTool,
  offerNextStepsTool,
  reportCheckFailedTool,
  setDeadlineTool,
  type RunUsage,
  type Runtime,
  type TurnHooks,
  type TurnInput,
  type TurnOutcome,
} from "./runtime.js";

const mcpServerName = "cab";
/**
 * How long a stopped turn's Claude Code process may take to exit: the SDK sends SIGTERM 2 s
 * after closing its input and SIGKILL 5 s after that.
 */
const exitWaitMs = 10_000;

/**
 * Whether Claude Code exited as a stop asks: on its closed input (0) or on the SDK's SIGTERM,
 * which it handles by exiting 143. A crash, SIGKILL or an unhandled SIGTERM (a wrapper script
 * that does not `exec`, say) runs no cleanup and may leave the commands it ran running.
 */
const exitedAsAsked = (code: number | null) => code === 0 || code === 143;
const readTools = new Set(["Read", "Glob", "Grep"]);
const writeTools = new Set(["Write", "Edit"]);
const builtInTools = [...readTools, ...writeTools, "Bash"];
const turnTools = [...builtInTools, "Agent", "TodoWrite", "Skill"];
const disallowedTools = [
  "AskUserQuestion",
  "WebFetch",
  "WebSearch",
  "EnterPlanMode",
  "ExitPlanMode",
];

const assistantMessageSchema = z.object({
  type: z.literal("assistant"),
  uuid: z.string().min(1),
  parent_tool_use_id: z.string().nullable(),
  message: z.object({ content: z.array(z.unknown()) }),
});
const textBlockSchema = z.object({ type: z.literal("text"), text: z.string() });
const resultSchema = z.object({
  type: z.literal("result"),
  subtype: z.string(),
  is_error: z.boolean().optional(),
});

const tokens = z.number().int().nonnegative();
const resultUsageSchema = z.object({
  usage: z.object({
    input_tokens: tokens,
    output_tokens: tokens,
    cache_creation_input_tokens: tokens.nullish(),
    cache_read_input_tokens: tokens.nullish(),
  }),
});
const resultCostSchema = z.object({
  total_cost_usd: z.number().nonnegative(),
});

/**
 * A result's usage as cab records it: every input token, cache writes and reads included, with
 * the reads as `cachedInputTokens`. The SDK's `usage` covers the main agent loop of this turn
 * alone. Its cost is cumulative over a resumed session, so it is kept only for a turn that started
 * its session. Undefined when the result carries no well-formed usage.
 */
export function resultUsage(
  message: unknown,
  newSession: boolean,
): RunUsage | undefined {
  const parsed = resultUsageSchema.safeParse(message);
  if (!parsed.success) return undefined;
  const u = parsed.data.usage;
  const cached = u.cache_read_input_tokens ?? 0;
  const inputTokens =
    u.input_tokens + (u.cache_creation_input_tokens ?? 0) + cached;
  // A crash or startup-error result may carry zeroed values: that is no report.
  if (inputTokens + u.output_tokens === 0) return undefined;
  const cost = newSession ? resultCostSchema.safeParse(message) : undefined;
  return {
    inputTokens,
    outputTokens: u.output_tokens,
    cachedInputTokens: cached,
    ...(cost?.success ? { costUsd: cost.data.total_cost_usd } : {}),
  };
}

/**
 * The read-only directories (the wiki and the configured ones) a turn may read: those a
 * permission rule and sandbox path would read literally.
 */
const granted = (readOnly: readonly string[]) => readOnly.filter(literalPath);

/**
 * What a turn may read and write. Sandboxed commands write only to the workspace and the
 * temporary base. The file tools are confined by `fileAccessHook`; each read-only directory
 * (the wiki or a configured one) is also kept read-only by its Edit and Write deny rules and the
 * sandbox's denyWrite, and is added as a working directory to name it as one to read. A path a
 * rule would read as a pattern is not granted at all. Sandboxed commands reach only
 * `allowedDomains`; with any listed, WebFetch is offered for them alone (`webFetchHook`
 * enforces it). WebSearch is never offered.
 */
export function permissionOptions(
  workspace: string,
  base: string,
  readOnly: readonly string[],
  allowedDomains: readonly string[] = [],
) {
  const dirs = granted(readOnly);
  const fetches = allowedDomains.length > 0;
  return {
    ...(dirs.length ? { additionalDirectories: dirs } : {}),
    disallowedTools: [
      ...(fetches
        ? disallowedTools.filter((t) => t !== "WebFetch")
        : disallowedTools),
      // `//` starts an absolute path in a permission rule.
      ...dirs.flatMap((dir) => [`Edit(/${dir}/**)`, `Write(/${dir}/**)`]),
    ],
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      // The SDK allows retrying a command unsandboxed unless told not to.
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: true,
      network: { allowedDomains: [...allowedDomains] },
      filesystem: {
        allowWrite: [workspace, base],
        ...(dirs.length ? { denyWrite: dirs } : {}),
      },
    },
  };
}

/**
 * cab's action policy for Claude's file tools, and for subagents' calls, which reach the same hook: Read, Glob and Grep
 * stay within the workspace, the base or a granted read-only directory, and Write and Edit within the
 * workspace or the base. Read, Glob and Grep may also reach the session's own persisted tool
 * results (`persistedToolResults`). Paths are judged as the system resolves them (`within`), never
 * lexically. Allowing returns no decision, so the read-only directories' deny rules still apply;
 * anything that cannot be judged is refused.
 */
export function fileAccessHook(
  workspace: string,
  base: string,
  readOnly: readonly string[],
): HookCallback {
  const writable = [workspace, base];
  const readable = [...writable, ...readOnly];
  return async (input, _toolUseId, { signal }) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const tool = input.tool_name;
    const writes = writeTools.has(tool);
    if (!writes && !readTools.has(tool)) return {};
    const results = persistedToolResults(
      input.transcript_path,
      input.session_id,
    );
    const dirs = writes
      ? writable
      : results
        ? [...readable, results]
        : readable;
    try {
      signal.throwIfAborted();
      if (
        await fileAccessAllowed(tool, input.tool_input, input.cwd, dirs, signal)
      )
        return {};
    } catch {
      // Fails closed.
    }
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `${tool} is limited to ${dirs.join(", ")}.`,
      },
    };
  };
}

/**
 * cab's action policy for WebFetch: a fetch goes ahead only when its URL is http(s) and its host
 * is exactly a listed one, whatever the service user's settings allow. Anything else is refused.
 */
export function webFetchHook(allowedDomains: readonly string[]): HookCallback {
  const hosts = new Set(allowedDomains);
  return async (input) => {
    if (
      input.hook_event_name !== "PreToolUse" ||
      input.tool_name !== "WebFetch"
    )
      return {};
    try {
      const url = (input.tool_input as { url?: unknown } | null)?.url;
      // WHATWG parsing lowercases the host, as the fetch will read it.
      const parsed = typeof url === "string" ? URL.parse(url) : null;
      if (
        parsed &&
        (parsed.protocol === "https:" || parsed.protocol === "http:") &&
        hosts.has(parsed.hostname)
      )
        return {};
    } catch {
      // Fails closed.
    }
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `WebFetch is limited to ${allowedDomains.join(", ") || "no hosts"}.`,
      },
    };
  };
}

/**
 * cab's action policy for MCP tools: cab-assistant has no connector tool lists, so a call goes
 * ahead only when its name is exactly one of `allowed`. Every MCP name form (cab's own, plugin and
 * connector servers, any case) and the built-in tools that read MCP resources are refused
 * otherwise; any other tool is left to the other hooks. The name is the model's: compared, never parsed.
 */
export function mcpToolHook(allowed: readonly string[]): HookCallback {
  const names = new Set(allowed);
  const resourceTools = new Set([
    "ListMcpResourcesTool",
    "ReadMcpResourceTool",
    "ReadMcpResourceDirTool",
  ]);
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const name: unknown = input.tool_name;
    if (
      typeof name === "string" &&
      (names.has(name) || !(/^mcp__/i.test(name) || resourceTools.has(name)))
    )
      return {};
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `\`${String(name)}\` is not in this agent's connector tool list`,
      },
    };
  };
}

/**
 * Where Claude Code saves a tool output too large to return: `<session_id>/tool-results` beside
 * the session's own transcript. Nothing unless both values fit that shape.
 */
function persistedToolResults(
  transcript: unknown,
  session: unknown,
): string | undefined {
  if (
    typeof transcript !== "string" ||
    !isAbsolute(transcript) ||
    typeof session !== "string" ||
    !session ||
    session === "." ||
    session === ".." ||
    /[/\0]/.test(session) ||
    basename(transcript) !== `${session}.jsonl`
  )
    return undefined;
  // Concatenated, not joined: `join` would resolve `..` lexically before `within` follows links.
  return `${dirname(transcript)}/${session}/tool-results`;
}

async function fileAccessAllowed(
  tool: string,
  input: unknown,
  cwd: unknown,
  dirs: readonly string[],
  signal: AbortSignal,
): Promise<boolean> {
  // Claude Code resolves a relative path, and runs a search without one, from the session's
  // current directory, which a Bash `cd` moves; the hook input carries it.
  if (typeof cwd !== "string") return false;
  const args =
    typeof input === "object" && input !== null
      ? (input as Record<string, unknown>)
      : {};
  const searches = tool === "Glob" || tool === "Grep";
  if (tool === "Glob") {
    const { pattern } = args;
    // Absolute, home-relative or `..` patterns, brace alternatives included.
    if (
      typeof pattern !== "string" ||
      /(^|[{,])[/~]/.test(pattern) ||
      /(^|[/{,])\.\.($|[/},])/.test(pattern)
    )
      return false;
  }
  const path = args[searches ? "path" : "file_path"];
  if (searches && path === undefined) return within(cwd, dirs, signal);
  if (typeof path !== "string" || !path || path.startsWith("~")) return false;
  // Joined, not resolved: the system resolves `..` through links.
  return within(path.startsWith("/") ? path : `${cwd}/${path}`, dirs, signal);
}

/**
 * Native homes and login only: API keys and tokens never reach the agent. Secrets are applied
 * first, so none can override a control variable or restore a removed credential.
 */
export function turnEnvironment(
  temporaryBase: string,
  secrets: Readonly<Record<string, string>>,
  base: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base))
    if (value !== undefined) env[key] = value;
  Object.assign(env, secrets);
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  delete env.CLAUDE_CODE_OAUTH_TOKEN;
  env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB = "1";
  // Claude Code offers TodoWrite, the plan source, only with the task tools off.
  env.CLAUDE_CODE_ENABLE_TASKS = "0";
  env.CLAUDE_CODE_ENABLE_TODO_TOOLS = "1";
  // Moves the sandbox $TMPDIR to <base>/claude-<uid>.
  env.CLAUDE_CODE_TMPDIR = temporaryBase;
  return env;
}

/** The SDK takes an object shape; the question tool's union is advertised as optional fields. */
function askQuestionShape(): z.ZodRawShape {
  const shape: Record<string, z.ZodType> = {};
  for (const branch of questionToolArgumentsSchema.options)
    for (const [key, field] of Object.entries(branch.shape))
      shape[key] = (field as z.ZodType).optional();
  return shape;
}

/** A cab tool's result as the SDK returns it to the agent. */
function toolResult(answer: { text: string; success: boolean }) {
  return {
    content: [{ type: "text" as const, text: answer.text }],
    ...(answer.success ? {} : { isError: true }),
  };
}

/**
 * Claude Code through the Agent SDK, trimmed from the legacy runtime to thread turns: one
 * `query()` per turn in the task's workspace, sandboxed to it, with `cab_ask_question`,
 * `cab_set_deadline` and `cab_create_task` as the cab tools. The task's session id is the Claude session id.
 */
export class ClaudeRuntime implements Runtime {
  private readonly turns = new Set<AbortController>();
  private stopped = false;

  private readonly executable: () => Promise<string>;
  private readonly start: typeof query;
  private readonly baseRoot: string;
  private readonly exitWaitMs: number;
  private readonly isolated: boolean;

  /**
   * Tests replace finding the executable, the SDK's `query()`, where temporary bases go, how
   * long a stopped turn's process may take to exit and whether turns run isolated from the
   * service user's settings files (evidence runs only; see docs/development.md).
   */
  constructor(
    seams: {
      executable?: () => Promise<string>;
      query?: typeof query;
      baseRoot?: string;
      exitWaitMs?: number;
      isolated?: boolean;
    } = {},
  ) {
    this.exitWaitMs = seams.exitWaitMs ?? exitWaitMs;
    this.executable = seams.executable ?? (() => resolveOnPath("claude"));
    this.start = seams.query ?? query;
    // Short, so `<base>/claude-<uid>` fits an AF_UNIX socket path.
    this.baseRoot = seams.baseRoot ?? "/tmp";
    this.isolated =
      seams.isolated ?? process.env.CAB_ASSISTANT_EVIDENCE_ISOLATION === "1";
  }

  async runTurn(input: TurnInput, hooks: TurnHooks): Promise<TurnOutcome> {
    if (this.stopped) throw new Error("Runtime stopped");
    const executable = await this.executable();
    const sessionId = input.sessionId ?? randomUUID();
    // A per-task base under the short root.
    const base = `${this.baseRoot}/ens-${createHash("sha256").update(input.workspace).digest("hex").slice(0, 16)}`;
    hooks.writable([input.workspace, base]);
    await mkdir(base, { recursive: true, mode: 0o700 });
    // Stopped while finding the executable: launch nothing.
    if (this.stopped) throw new Error("Runtime stopped");
    const prompt = input.prompt([input.workspace, base]);
    const readOnly = [
      ...(prompt.wiki ? [prompt.wiki] : []),
      ...(prompt.readOnly ?? []),
    ];
    const allowedDomains = input.allowedDomains ?? [];
    const abort = new AbortController();
    this.turns.add(abort);
    // The operator's stop ends the turn as the service's stop does.
    const stopTurn = () => abort.abort();
    input.signal?.addEventListener("abort", stopTurn, { once: true });
    if (input.signal?.aborted) abort.abort();
    let result: z.infer<typeof resultSchema> | undefined;
    // Whether the Claude Code process exited as asked (`exitedAsAsked`); true until it is spawned.
    let exited: Promise<boolean> = Promise.resolve(true);
    const cabTools = [
      tool(
        askQuestionTool.name,
        askQuestionTool.description,
        askQuestionShape(),
        async (args) => toolResult(hooks.ask(args)),
      ),
      tool(
        setDeadlineTool.name,
        setDeadlineTool.description,
        setDeadlineToolArgumentsSchema.shape,
        async (args) => toolResult(hooks.setDeadline(args)),
      ),
      tool(
        createTaskTool.name,
        createTaskTool.description,
        createTaskToolArgumentsSchema.shape,
        async (args) => toolResult(hooks.createTask(args)),
      ),
      tool(
        offerNextStepsTool.name,
        offerNextStepsTool.description,
        offerNextStepsToolArgumentsSchema.shape,
        async (args) => toolResult(hooks.offerNextSteps(args)),
      ),
      tool(
        fileFindingTool.name,
        fileFindingTool.description,
        fileFindingToolArgumentsSchema.shape,
        async (args) => toolResult(hooks.fileFinding(args)),
      ),
      tool(
        reportCheckFailedTool.name,
        reportCheckFailedTool.description,
        reportCheckFailedToolArgumentsSchema.shape,
        async (args) => toolResult(hooks.reportCheckFailed(args)),
      ),
      tool(
        askStandingInstructionTool.name,
        askStandingInstructionTool.description,
        askStandingInstructionToolArgumentsSchema.shape,
        async (args) => toolResult(hooks.askStandingInstruction(args)),
      ),
      tool(
        listStandingInstructionsTool.name,
        listStandingInstructionsTool.description,
        listStandingInstructionsToolArgumentsSchema.shape,
        async (args) => toolResult(hooks.listStandingInstructions(args)),
      ),
    ];
    try {
      hooks.dispatched();
      const stream = this.start({
        prompt: prompt.text,
        options: {
          cwd: input.workspace,
          pathToClaudeCodeExecutable: executable,
          env: turnEnvironment(base, input.env),
          ...(input.sessionId ? { resume: sessionId } : { sessionId }),
          ...(input.agent.model ? { model: input.agent.model } : {}),
          // The turn can write its workspace, so project and local sources would let it plant
          // settings, hooks, skills or CLAUDE.md that later turns load. Evidence runs also drop the user source.
          settingSources: this.isolated ? [] : ["user"],
          permissionMode: "dontAsk",
          tools: [...turnTools, ...(allowedDomains.length ? ["WebFetch"] : [])],
          allowedTools: [
            ...turnTools,
            `mcp__${mcpServerName}__*`,
            ...allowedDomains.map((host) => `WebFetch(domain:${host})`),
          ],
          ...permissionOptions(input.workspace, base, readOnly, allowedDomains),
          hooks: {
            PreToolUse: [
              {
                hooks: [
                  fileAccessHook(input.workspace, base, granted(readOnly)),
                ],
              },
              // cab-assistant has no connector tool lists: only cab's own tools may run.
              {
                hooks: [
                  mcpToolHook(
                    cabTools.map((t) => `mcp__${mcpServerName}__${t.name}`),
                  ),
                ],
                onFailure: "block" as const,
              },
              // WebFetch is offered only with a host listed; a hook that fails blocks the fetch.
              ...(allowedDomains.length
                ? [
                    {
                      matcher: "WebFetch",
                      hooks: [webFetchHook(allowedDomains)],
                      onFailure: "block" as const,
                    },
                  ]
                : []),
            ],
          },
          mcpServers: {
            [mcpServerName]: createSdkMcpServer({
              name: mcpServerName,
              tools: cabTools,
            }),
          },
          systemPrompt: {
            type: "preset",
            preset: "claude_code",
            ...(input.agent.instructions
              ? { append: input.agent.instructions }
              : {}),
          },
          abortController: abort,
          // Spawned here, as the SDK would, to know when the process exits: its stream can close
          // first. Diagnostics may contain private data, so stderr is discarded.
          spawnClaudeCodeProcess: ({ command, args, cwd, env, signal }) => {
            const child = spawn(command, args, {
              cwd,
              env,
              signal,
              stdio: ["pipe", "pipe", "ignore"],
              windowsHide: true,
            });
            // No pid: the spawn failed, so no process runs.
            if (child.pid !== undefined)
              exited = new Promise((resolve) =>
                child.once("exit", (code) => resolve(exitedAsAsked(code))),
              );
            return child;
          },
        },
      });
      let started = false;
      for await (const message of stream) {
        // The turn has its prompt once Claude Code answers.
        if (!started) {
          started = true;
          hooks.started({ sessionId, turnId: randomUUID() });
        }
        const assistant = assistantMessageSchema.safeParse(message);
        if (assistant.success && assistant.data.parent_tool_use_id === null)
          assistant.data.message.content.forEach((block, index) => {
            const text = textBlockSchema.safeParse(block);
            if (text.success)
              hooks.item({
                itemId: `${assistant.data.uuid}:${index}`,
                kind: "completed",
                text: text.data.text,
              });
          });
        const parsed = resultSchema.safeParse(message);
        if (parsed.success) {
          result = parsed.data;
          const usage = resultUsage(message, input.sessionId === null);
          if (usage) hooks.usage(usage);
        }
      }
    } catch {
      // An error result throws after it is yielded; the outcome is decided below.
    } finally {
      this.turns.delete(abort);
      input.signal?.removeEventListener("abort", stopTurn);
    }
    // Claude Code exiting as asked ends the commands it ran, background ones included.
    if (input.signal?.aborted) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const ended = await Promise.race([
        exited,
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), this.exitWaitMs);
        }),
      ]);
      clearTimeout(timer);
      hooks.halted(ended ? "ended" : "unconfirmed");
    }
    return !input.signal?.aborted &&
      result?.subtype === "success" &&
      !result.is_error
      ? "completed"
      : "failed";
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const abort of this.turns) abort.abort();
  }
}
