import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { HookCallback, Options } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeRuntime } from "../server/claude.js";
import { recordingHooks } from "./fixtures.js";

const cabTools = [
  "mcp__cab__cab_ask_question",
  "mcp__cab__cab_set_deadline",
  "mcp__cab__cab_offer_next_steps",
  "mcp__cab__cab_create_task",
  "mcp__cab__cab_file_finding",
  "mcp__cab__cab_report_check_failed",
  "mcp__cab__cab_ask_standing_instruction",
  "mcp__cab__cab_list_standing_instructions",
];

/**
 * Runs one turn of the real runtime and returns its PreToolUse configuration, with a function
 * from a tool call to the decision of all its hooks, a deny from any of them winning.
 */
async function mcpTools(t: TestContext) {
  const dir = async (prefix: string) => {
    const path = await mkdtemp(join(tmpdir(), prefix));
    t.after(() => rm(path, { recursive: true, force: true }));
    return path;
  };
  const workspace = await dir("cab-workspace-");
  let configured: Options | undefined;
  const runtime = new ClaudeRuntime({
    executable: async () => "/nonexistent/claude",
    query: ((params: { options: Options }) => {
      configured = params.options;
      return (async function* () {
        yield { type: "result", subtype: "success", is_error: false };
      })();
    }) as unknown as NonNullable<
      NonNullable<ConstructorParameters<typeof ClaudeRuntime>[0]>["query"]
    >,
    baseRoot: await dir("cab-base-"),
  });
  t.after(() => runtime.stop());
  const outcome = await runtime.runTurn(
    {
      sessionId: null,
      workspace,
      prompt: () => ({ text: "Tidy the notes" }),
      agent: { runtime: "claude" },
      env: {},
    },
    recordingHooks().hooks,
  );
  assert.equal(outcome, "completed");
  const matchers = configured?.hooks?.PreToolUse ?? [];
  const decide = async (tool_name: unknown, tool_input: unknown = {}) => {
    let reason: string | undefined;
    for (const hook of matchers.flatMap((matcher) => matcher.hooks)) {
      const output = (await (hook as HookCallback)(
        {
          hook_event_name: "PreToolUse",
          session_id: "s",
          transcript_path: "/nonexistent",
          cwd: workspace,
          tool_name: tool_name as string,
          tool_input,
          tool_use_id: "t",
        },
        "t",
        { signal: new AbortController().signal },
      )) as {
        hookSpecificOutput?: {
          permissionDecision?: string;
          permissionDecisionReason?: string;
        };
      };
      if (output.hookSpecificOutput?.permissionDecision === "deny")
        reason ??= output.hookSpecificOutput.permissionDecisionReason;
    }
    return reason;
  };
  return { workspace, matchers, decide };
}

test("Claude refuses every MCP tool but cab's own, in any name form", async (t) => {
  const { decide } = await mcpTools(t);
  for (const tool of [
    "mcp__claude_ai_Gmail__search_threads",
    "mcp__github__create_issue",
    "mcp__plugin_p_s__t",
    "MCP__x__y",
    "mcp__cab__unknown",
    "mcp__cab__*",
    "mcp__cab_x__cab_ask_question",
    "mcp__cab",
    "MCP__cab__cab_ask_question",
    "mcp__cab__cab_ask_question ",
    "ListMcpResourcesTool",
    "ReadMcpResourceTool",
    "ReadMcpResourceDirTool",
  ])
    assert.equal(
      await decide(tool),
      `\`${tool}\` is not in this agent's connector tool list`,
    );
});

test("Claude refuses a tool call whose name is not text", async (t) => {
  const { decide } = await mcpTools(t);
  for (const tool of [undefined, null, 7, { name: "Bash" }, ["Bash"]])
    assert.match(
      (await decide(tool)) ?? "",
      /is not in this agent's connector tool list$/,
    );
});

test("Claude runs cab's own tools", async (t) => {
  const { decide } = await mcpTools(t);
  for (const tool of cabTools) assert.equal(await decide(tool), undefined);
});

test("Claude's other tools are left to the file and fetch policies", async (t) => {
  const { workspace, decide } = await mcpTools(t);
  for (const tool of ["Bash", "Agent", "TodoWrite", "Skill"])
    assert.equal(await decide(tool, { command: "ls" }), undefined);
  assert.equal(
    await decide("Read", { file_path: join(workspace, "notes.md") }),
    undefined,
  );
});

test("A failing MCP tool hook blocks the call", async (t) => {
  const { matchers } = await mcpTools(t);
  const entry = matchers.find(
    (matcher) => !matcher.matcher && matcher.onFailure,
  );
  assert.equal(entry?.onFailure, "block");
});
