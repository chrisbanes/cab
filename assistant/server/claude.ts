import { createHash, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import {
  createSdkMcpServer,
  query,
  tool,
} from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { resolveOnPath } from "./executable.js";
import { questionToolArgumentsSchema } from "./questions.js";
import {
  askQuestionTool,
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
 * Claude Code reads only its working directories, so a read-only directory is added as one, with
 * its file edits denied. Sandboxed commands still write only where `allowWrite` lets them.
 */
export function readOnlyDirectory(path: string | undefined): {
  additionalDirectories?: string[];
  disallowedTools: string[];
} {
  if (!path) return { disallowedTools: [...disallowedTools] };
  // `//` starts an absolute path in a permission rule.
  const rule = `/${path.replace(/\/+$/, "")}/**`;
  return {
    additionalDirectories: [path],
    disallowedTools: [...disallowedTools, `Edit(${rule})`, `Write(${rule})`],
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

/**
 * Claude Code through the Agent SDK, trimmed from the legacy runtime to thread turns: one
 * `query()` per turn in the task's workspace, sandboxed to it, with `cab_ask_question` as the
 * only cab tool. The task's session id is the Claude session id.
 */
export class ClaudeRuntime implements Runtime {
  private readonly turns = new Set<AbortController>();
  private stopped = false;

  async runTurn(input: TurnInput, hooks: TurnHooks): Promise<TurnOutcome> {
    if (this.stopped) throw new Error("Runtime stopped");
    const executable = await resolveOnPath("claude");
    const sessionId = input.sessionId ?? randomUUID();
    // A short per-task base, so `<base>/claude-<uid>` fits an AF_UNIX socket path.
    const base = `/tmp/ens-${createHash("sha256").update(input.workspace).digest("hex").slice(0, 16)}`;
    await mkdir(base, { recursive: true, mode: 0o700 });
    // Stopped while finding the executable: launch nothing.
    if (this.stopped) throw new Error("Runtime stopped");
    const abort = new AbortController();
    this.turns.add(abort);
    let result: z.infer<typeof resultSchema> | undefined;
    try {
      hooks.dispatched();
      const stream = query({
        prompt: input.prompt,
        options: {
          cwd: input.workspace,
          pathToClaudeCodeExecutable: executable,
          env: turnEnvironment(base, input.env),
          ...(input.sessionId ? { resume: sessionId } : { sessionId }),
          ...(input.agent.model ? { model: input.agent.model } : {}),
          permissionMode: "dontAsk",
          tools: [...turnTools],
          allowedTools: [...turnTools, `mcp__${mcpServerName}__*`],
          ...readOnlyDirectory(input.wiki),
          sandbox: {
            enabled: true,
            failIfUnavailable: true,
            // The SDK allows retrying a command unsandboxed unless told not to.
            allowUnsandboxedCommands: false,
            autoAllowBashIfSandboxed: true,
            network: { allowedDomains: [] },
            filesystem: { allowWrite: [input.workspace, base] },
          },
          mcpServers: {
            [mcpServerName]: createSdkMcpServer({
              name: mcpServerName,
              tools: [
                tool(
                  askQuestionTool.name,
                  askQuestionTool.description,
                  askQuestionShape(),
                  async (args) => {
                    const answer = hooks.ask(args);
                    return {
                      content: [{ type: "text" as const, text: answer.text }],
                      ...(answer.success ? {} : { isError: true }),
                    };
                  },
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
