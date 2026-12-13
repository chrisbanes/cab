import { createHash, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import {
  createSdkMcpServer,
  query,
  tool,
} from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { literalPath } from "./context.js";
import { resolveOnPath } from "./executable.js";
import {
  questionToolArgumentsSchema,
  setDeadlineToolArgumentsSchema,
} from "./questions.js";
import {
  askQuestionTool,
  setDeadlineTool,
  type Runtime,
  type TurnHooks,
  type TurnInput,
  type TurnOutcome,
} from "./runtime.js";

const mcpServerName = "cab";
const builtInTools = ["Read", "Glob", "Grep", "Write", "Edit", "Bash"];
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

/**
 * What a turn may read and write. Sandboxed commands write only to the workspace and the
 * temporary base. The bare Read, Write and Edit allow rules are not confined to the workspace,
 * so a read-only directory (the wiki) is kept read-only by its Edit and Write deny rules and
 * the sandbox's denyWrite; it is also added as a working directory to name it as one to read.
 * A path a rule would read as a pattern is not granted at all.
 */
export function permissionOptions(
  workspace: string,
  base: string,
  readOnly: string | undefined,
) {
  const wiki = readOnly && literalPath(readOnly) ? readOnly : undefined;
  // `//` starts an absolute path in a permission rule.
  const rule = wiki && `/${wiki}/**`;
  return {
    ...(wiki ? { additionalDirectories: [wiki] } : {}),
    disallowedTools: [
      ...disallowedTools,
      ...(rule ? [`Edit(${rule})`, `Write(${rule})`] : []),
    ],
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      // The SDK allows retrying a command unsandboxed unless told not to.
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: true,
      network: { allowedDomains: [] },
      filesystem: {
        allowWrite: [workspace, base],
        ...(wiki ? { denyWrite: [wiki] } : {}),
      },
    },
  };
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
 * `query()` per turn in the task's workspace, sandboxed to it, with `cab_ask_question` and
 * `cab_set_deadline` as the cab tools. The task's session id is the Claude session id.
 */
export class ClaudeRuntime implements Runtime {
  private readonly turns = new Set<AbortController>();
  private stopped = false;

  private readonly executable: () => Promise<string>;
  private readonly start: typeof query;
  private readonly baseRoot: string;

  /** Tests replace finding the executable, the SDK's `query()` and where temporary bases go. */
  constructor(
    seams: {
      executable?: () => Promise<string>;
      query?: typeof query;
      baseRoot?: string;
    } = {},
  ) {
    this.executable = seams.executable ?? (() => resolveOnPath("claude"));
    this.start = seams.query ?? query;
    // Short, so `<base>/claude-<uid>` fits an AF_UNIX socket path.
    this.baseRoot = seams.baseRoot ?? "/tmp";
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
    const { text, wiki } = input.prompt([input.workspace, base]);
    const abort = new AbortController();
    this.turns.add(abort);
    let result: z.infer<typeof resultSchema> | undefined;
    try {
      hooks.dispatched();
      const stream = this.start({
        prompt: text,
        options: {
          cwd: input.workspace,
          pathToClaudeCodeExecutable: executable,
          env: turnEnvironment(base, input.env),
          ...(input.sessionId ? { resume: sessionId } : { sessionId }),
          ...(input.agent.model ? { model: input.agent.model } : {}),
          permissionMode: "dontAsk",
          tools: [...turnTools],
          allowedTools: [...turnTools, `mcp__${mcpServerName}__*`],
          ...permissionOptions(input.workspace, base, wiki),
          mcpServers: {
            [mcpServerName]: createSdkMcpServer({
              name: mcpServerName,
              tools: [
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
              ],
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
          // Diagnostics may contain private data; drain without keeping them.
          stderr: () => {},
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
        if (parsed.success) result = parsed.data;
      }
    } catch {
      // An error result throws after it is yielded; the outcome is decided below.
    } finally {
      this.turns.delete(abort);
    }
    return result?.subtype === "success" && !result.is_error
      ? "completed"
      : "failed";
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const abort of this.turns) abort.abort();
  }
}
