import assert from "node:assert/strict";
import { z } from "zod";
import type { ChildProcess } from "node:child_process";
import type {
  HookCallback,
  Options,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { ClaudeSdk } from "../../src/standalone/claude.js";

/** A scripted Claude Agent SDK that spawns a real child for abort, loss and exit. */
export interface FakeTool {
  name: string;
  handler: (args: Record<string, unknown>, extra: unknown) => Promise<unknown>;
}

/** What a scripted fake query can do; mirrors the C0-observed SDK behaviour. */
export interface Session {
  options: Options;
  child: ChildProcess;
  prompt: SDKUserMessage | undefined;
  /** `agent` is set when the hook fires from within a subagent; `signal` replaces the hook's own. */
  hook(
    toolName: string,
    toolInput: unknown,
    toolUseId: string,
    agent?: { id: string; type?: string },
    signal?: AbortSignal,
  ): Promise<unknown>;
  /** Asks the permission callback, as auto mode's classifier does for an undecided call. */
  canUseTool(
    toolName: string,
    toolInput: Record<string, unknown>,
    toolUseId: string,
  ): Promise<unknown>;
  /** Invokes the PostToolUse or PostToolUseFailure hook the way the CLI does. */
  postHook(
    toolName: string,
    toolInput: unknown,
    toolUseId: string,
    outcome: { response: unknown } | { error: string; isInterrupt?: boolean },
    agent?: { id: string; type?: string },
  ): Promise<unknown>;
  callTool(name: string, args: Record<string, unknown>): Promise<unknown>;
  waitForExit(): Promise<void>;
}

export type Script = (session: Session) => AsyncGenerator<unknown>;

export const fakeModels = [
  {
    value: "default",
    displayName: "Default",
    description: "",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
  },
  {
    value: "haiku",
    displayName: "Haiku",
    description: "",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
    supportsAutoMode: true,
  },
];

export function fakeSdk(
  scripts: Script[],
  log: string[],
  options: {
    hangModels?: boolean;
    mcpSources?: string[];
    apiProvider?: string;
    apiKeySource?: string | null;
    /** Successive turn `mcpServerStatus` replies; the last one repeats. */
    mcpStatuses?: unknown[][];
    /** Replaces `accountInfo` on turn queries only; the settings read keeps passing. */
    turnAccountInfo?: () => Promise<unknown>;
    /** Delays each turn `mcpServerStatus` reply. */
    mcpStatusDelayMs?: number;
  } = {},
) {
  let mcpReads = 0;
  let readsAtPrompt: number | undefined;
  const metadata = {
    mcpServerStatus: async () =>
      (options.mcpSources ?? ["sdk"]).map((source) => ({
        name: "cab",
        status: "connected",
        source,
      })),
    accountInfo: async () => ({
      apiProvider: options.apiProvider ?? "firstParty",
      subscriptionType: "max",
      apiKeySource:
        options.apiKeySource === null
          ? undefined
          : (options.apiKeySource ?? "none"),
    }),
  };
  const turnMetadata = {
    mcpServerStatus: async () => {
      const statuses = options.mcpStatuses;
      mcpReads++;
      if (options.mcpStatusDelayMs)
        await new Promise((done) => setTimeout(done, options.mcpStatusDelayMs));
      if (!statuses) return metadata.mcpServerStatus();
      return statuses[Math.min(mcpReads, statuses.length) - 1];
    },
    accountInfo: options.turnAccountInfo ?? metadata.accountInfo,
  };
  const supportedModels = () =>
    options.hangModels
      ? new Promise<never>(() => {})
      : Promise.resolve(fakeModels);
  const sessions: Session[] = [];
  const queries: string[] = [];
  const optionsSeen: Options[] = [];
  const sdk: ClaudeSdk = {
    query: ({ prompt, options }) => {
      optionsSeen.push(options);
      if (!options.mcpServers) {
        // The model-free settings read: no prompt is ever released.
        queries.push("settings");
        return Object.assign(
          (async function* () {
            const signal = options.abortController?.signal;
            await new Promise((done) =>
              signal?.aborted
                ? done(undefined)
                : signal?.addEventListener("abort", done),
            );
          })(),
          { supportedModels, ...metadata },
        );
      }
      queries.push("turn");
      return Object.assign(
        (async function* () {
          const script = scripts.shift();
          assert.ok(script, "unexpected query");
          const forwarded = new AbortController();
          const abort = options.abortController;
          const aborted = () =>
            new Promise<void>((resolve) => {
              if (abort?.signal.aborted) resolve();
              abort?.signal.addEventListener("abort", () => resolve());
            });
          void aborted().then(() => forwarded.abort());
          const child = options.spawnClaudeCodeProcess?.({
            command: process.execPath,
            args: [
              "-e",
              "process.stdin.resume();process.stdin.on('end',()=>process.exit(0))",
            ],
            ...(options.cwd ? { cwd: options.cwd } : {}),
            env: options.env ?? {},
            signal: forwarded.signal,
          }) as unknown as ChildProcess;
          const exit = new Promise<void>((resolve) => {
            if (child.exitCode !== null || child.signalCode !== null) resolve();
            child.once("exit", () => resolve());
          });
          const iterator = prompt[Symbol.asyncIterator]();
          const first = await Promise.race([
            iterator.next(),
            aborted().then(() => "aborted" as const),
          ]);
          if (first === "aborted")
            throw new Error("Claude Code process aborted by user");
          if (first.done) {
            child.stdin?.end();
            await exit;
            return;
          }
          log.push("prompt");
          readsAtPrompt = mcpReads;
          const tools =
            (
              options.mcpServers?.cab as unknown as
                | undefined
                | {
                    instance: { tools: FakeTool[] };
                  }
            )?.instance.tools ?? [];
          const session: Session = {
            options,
            child,
            prompt: first.value,
            hook: (toolName, toolInput, toolUseId, agent, signal) => {
              const hook = options.hooks?.PreToolUse?.[0]
                ?.hooks[0] as HookCallback;
              return hook(
                {
                  hook_event_name: "PreToolUse",
                  ...(options.cwd ? { cwd: options.cwd } : {}),
                  tool_name: toolName,
                  ...(toolName.startsWith("mcp__cab__")
                    ? { mcp_server: { name: "cab", source: "sdk" } }
                    : toolName.startsWith("mcp__claude_ai_")
                      ? {
                          mcp_server: { name: "claude.ai", source: "claudeai" },
                        }
                      : {}),
                  tool_input: toolInput,
                  tool_use_id: toolUseId,
                  ...(agent
                    ? {
                        agent_id: agent.id,
                        ...(agent.type ? { agent_type: agent.type } : {}),
                      }
                    : {}),
                } as never,
                toolUseId,
                { signal: signal ?? forwarded.signal },
              );
            },
            canUseTool: (toolName, toolInput, toolUseId) => {
              assert.ok(options.canUseTool);
              return options.canUseTool(toolName, toolInput, {
                signal: forwarded.signal,
                toolUseID: toolUseId,
                requestId: `request-${toolUseId}`,
              });
            },
            postHook: (toolName, toolInput, toolUseId, outcome, agent) => {
              const failed = "error" in outcome;
              const event = failed ? "PostToolUseFailure" : "PostToolUse";
              const hook = options.hooks?.[event]?.[0]
                ?.hooks[0] as HookCallback;
              return hook(
                {
                  hook_event_name: event,
                  tool_name: toolName,
                  ...(toolName.startsWith("mcp__cab__")
                    ? { mcp_server: { name: "cab", source: "sdk" } }
                    : {}),
                  tool_input: toolInput,
                  tool_use_id: toolUseId,
                  ...(agent
                    ? {
                        agent_id: agent.id,
                        ...(agent.type ? { agent_type: agent.type } : {}),
                      }
                    : {}),
                  ...(failed
                    ? {
                        error: outcome.error,
                        ...(outcome.isInterrupt ? { is_interrupt: true } : {}),
                      }
                    : { tool_response: outcome.response }),
                } as never,
                toolUseId,
                { signal: forwarded.signal },
              );
            },
            callTool: (name, args) => {
              const definition = tools.find((tool) => tool.name === name);
              assert.ok(definition);
              return definition.handler(args, {});
            },
            waitForExit: () => exit,
          };
          sessions.push(session);
          const messages = script(session);
          try {
            for (;;) {
              const next = await Promise.race([
                messages.next(),
                aborted().then(() => "aborted" as const),
              ]);
              if (next === "aborted") {
                await exit;
                throw new Error("Claude Code process aborted by user");
              }
              if (next.done) break;
              yield next.value;
            }
          } finally {
            // Like the CLI, the child exits once its stream is finished.
            child.stdin?.end();
            await exit;
          }
        })(),
        { supportedModels, ...turnMetadata },
      );
    },
    createSdkMcpServer: ((options: { tools: FakeTool[] }) => ({
      type: "sdk",
      name: "cab",
      instance: { tools: options.tools },
    })) as never,
    // Like the MCP layer, arguments are parsed by the advertised object shape.
    tool: ((
      name: string,
      _description: string,
      shape: z.ZodRawShape,
      handler: FakeTool["handler"],
    ) => ({
      name,
      handler: (args: Record<string, unknown>, extra: unknown) =>
        handler(z.object(shape).parse(args), extra),
    })) as never,
  };
  return {
    sdk,
    sessions,
    queries,
    optionsSeen,
    mcpReads: () => mcpReads,
    readsAtPrompt: () => readsAtPrompt,
  };
}

export const init = (sessionId: string, permissionMode?: string) => ({
  type: "system",
  subtype: "init",
  session_id: sessionId,
  claude_code_version: "2.1.296",
  ...(permissionMode ? { permissionMode } : {}),
});
export const result = (
  sessionId: string,
  fields: Record<string, unknown> = {},
) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  session_id: sessionId,
  result: "done",
  ...fields,
});
export const sessionOf = (session: Session) =>
  String(session.options.sessionId ?? session.options.resume);
