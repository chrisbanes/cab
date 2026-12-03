import { z } from "zod";
import { type TaskNoun, taskWords } from "./task-noun.js";
import { commandNetworkDisclosure } from "./command-network-copy.js";
import {
  claudeLocalListeningLine,
  codexLocalListeningLine,
  localListeningLimit,
} from "./local-listening-copy.js";
import {
  autoReviewCostLine,
  claudeAutoModeWaitLine,
  claudeAutoReviewEvidenceLine,
  claudeBashTimeoutLine,
  claudeEscalateApprovalLine,
  claudeEscalateScrubLine,
  claudeEscalateAutoReviewLine,
  claudeUnsandboxedLine,
  codexEscalateApprovalLine,
  codexEscalateAutoReviewLine,
  codexUnsandboxedLine,
  escalateApprovalRiskLines,
  escalateAutoReviewRiskLines,
  newProjectSandboxLevelLine,
  unsandboxedRiskLines,
} from "./sandbox-level-copy.js";

export interface PolicyDisclosure {
  lines: string[];
  limits: string[];
}

/** What `taskGitWritableRoots` adds to a task turn, in both harnesses. */
const taskGitDisclosure = (noun: TaskNoun) =>
  `In ${taskWords(noun).aTask} repository, Git commands can also write cab's per-project repository's objects/ and reftable/ and the worktree's own worktrees/<name>/ directory. Its root, config, info/ and hooks stay read-only, and the operator's checkout is never written.`;

const taskGitLimits = (noun: TaskNoun) => [
  `${taskWords(noun).Tasks} of one project share their repository's objects and refs: an agent can move another ${taskWords(noun).task}'s branches and delete or corrupt its unpushed commits, and a changed alternates file stops new workspaces until the operator repairs it. Older workspaces have no Git write access.`,
  `The repository reads the operator's objects through an alternate, so pruning objects ${taskWords(noun).aTask}'s base needs breaks it. git fetch, pull, gc and worktree add fail, because they write the repository root. Git LFS content is not available, and submodule metadata is not writable.`,
  `The source checkout's own Git config, including a repository-local user identity, does not apply in ${taskWords(noun).task} worktrees. cab keeps a project's repositories after the project is deleted; the operator can remove them.`,
];

const nativeSetupDisclosure =
  "Authentication, personal instructions, skills, plugins, MCP servers and hooks use the service user's native harness setup.";
const nativeExtensionLimit =
  "Inherited extensions are trusted and may act outside cab's tools. Command restrictions do not confine every extension effect; cab provides no independent sandbox.";

/** The retained Codex disclosure; `executionPolicy` in codex.ts is what it describes. */
export function codexPolicyDisclosure(noun: TaskNoun): PolicyDisclosure {
  return {
    lines: [
      "Default policy: workspace writes with broad host-permitted reads.",
      "Command network access is disabled unless the project enables it. Approval policy is never.",
      codexLocalListeningLine,
      localListeningLimit,
      codexUnsandboxedLine(noun),
      ...unsandboxedRiskLines(noun),
      codexEscalateApprovalLine(noun),
      ...escalateApprovalRiskLines,
      codexEscalateAutoReviewLine(noun),
      ...escalateAutoReviewRiskLines,
      newProjectSandboxLevelLine,
      taskGitDisclosure(noun),
      nativeSetupDisclosure,
      codexConnectorServersLine,
    ],
    limits: [
      ...taskGitLimits(noun),
      codexConnectorServersLimit,
      connectorSteeringLimit,
      "Stricter isolation, exhaustive ambient access containment, and universal descendant containment are not proved.",
      "Codex preserves HOME and CODEX_HOME, native credential storage and configured extensions. Codex subagents remain disabled; native tools requiring an interactive approval are unavailable under approval policy never.",
      "Codex configuration refresh follows the App Server lifecycle; restart the runtime after changing its configuration.",
      "Plan capture relies on Codex's tools.update_plan.enabled setting, as qualified on codex-cli 0.166.0. The agent decides whether to plan, so a Codex turn may show no plan.",
      commandNetworkDisclosure,
      nativeExtensionLimit,
    ],
  };
}

const claudePolicySchema = z
  .object({
    writableRoots: z.array(z.string().min(1)).min(1).max(16),
    sharedWriteRoots: z.array(z.string().min(1)).max(16),
    network: z.literal("denied"),
    fileToolConfinement: z.literal("hook"),
    limits: z.array(z.string().min(1).max(300)).max(20),
  })
  .strict();

/**
 * Maps `ClaudeRuntime.effectivePolicy(workspace)` to disclosure text. Raw roots are
 * named by category only, so no private data-directory path is rendered.
 */
export function claudePolicyDisclosure(
  input: unknown,
  workspace: string,
  noun: TaskNoun,
): PolicyDisclosure {
  const w = taskWords(noun);
  const policy = claudePolicySchema.parse(input);
  const extra = policy.writableRoots.filter((root) => root !== workspace);
  const roots = [
    ...(policy.writableRoots.includes(workspace)
      ? [`the ${w.task} workspace`]
      : []),
    ...(extra.length ? [`a per-${w.task} temporary directory`] : []),
  ];
  return {
    lines: [
      `Commands run in Claude Code's sandbox and can write only ${roots.join(" and ")}, with broad host-permitted reads.`,
      ...(policy.sharedWriteRoots.length
        ? [
            `A shared sandbox temporary directory is also writable; it is shared across ${w.tasks}, not isolated per ${w.task}.`,
          ]
        : []),
      "Command network access is denied. Only an escalation at an escalate level asks for an interactive approval.",
      claudeLocalListeningLine,
      localListeningLimit,
      claudeUnsandboxedLine(noun),
      ...unsandboxedRiskLines(noun),
      claudeEscalateApprovalLine(noun),
      claudeEscalateScrubLine(noun),
      claudeAutoModeWaitLine(noun),
      claudeBashTimeoutLine,
      ...escalateApprovalRiskLines,
      claudeEscalateAutoReviewLine(noun),
      claudeAutoReviewEvidenceLine,
      autoReviewCostLine,
      newProjectSandboxLevelLine,
      nativeSetupDisclosure,
      "File-editing tools are confined to the same roots by cab's hook, not by the operating system.",
      claudeConnectorToolsLine,
      taskGitDisclosure(noun),
    ],
    limits: [...policy.limits, ...taskGitLimits(noun), nativeExtensionLimit],
  };
}

/** Who decides a listed connector call, for the agent's connector settings (#1876). */
export const connectorReviewLevelLine =
  "At the escalate-auto-review level the harness reviewer decides each listed connector call; at other levels a listed call runs without review.";
/**
 * Why the name rule holds on both harnesses (#1876): the live probe showed each reviewer deciding
 * a listed connector call, but never refusing one a message steered the agent to make.
 */
export const connectorSteeringLimit =
  "A message the agent reads can steer it to use any tool on its list. No reviewer refusal of such a call is proven, so tools that send or delete stay off a list by name only.";

/** What cab enforces on Codex MCP servers (ADR-1039). */
export const codexConnectorServersLine =
  "A turn gets only the servers from the service user's Codex configuration that its agent's connector tool list grants, none by default. cab turns every other server, plugin server and app off for the thread, withholds a granted server's tools that send or delete, and refuses a thread offering more.";
const codexConnectorServersLimit = `A Codex server is granted whole. Its calls go to auto_review at the escalate-auto-review level (approval mode prompt, mcp_elicitations true) and are approved at others. Disabling a plugin also removes its skills. Qualified on codex-cli 0.173.0.`;

/** What cab enforces on Claude MCP tools (ADR-1039). */
export const claudeConnectorToolsLine =
  "A turn can call only the tools on its agent's connector list from servers Claude Code reports as claude.ai, none by default; cab's hook refuses every other MCP tool. At the escalate-auto-review level Claude's classifier decides each listed call; one it leaves undecided waits in the Inbox.";

/** Disclosed with the effective policy; see ADR-1008 and the C0/T1 evidence. */
export const claudePolicyLimits = (noun: TaskNoun): readonly string[] => [
  "File-editing tools are confined by cab's PreToolUse hook, not by the OS sandbox.",
  "A sandbox that stops working mid-turn shows only as failed commands (exit 126), not a failed turn.",
  "The sandbox self-test proves Seatbelt can start, not the exact profile Claude Code applies.",
  "Untested: inertness of model-written Claude configuration (C0 F5.5), a missing sandbox-exec binary (F6.4), and whether Claude's auto-mode classifier also decides a call the operator approved; it can still refuse one, which then records no exit code.",
  "The subprocess environment scrub, off at the escalate levels, is qualified for sandboxed Bash only (#827): Bash saw neither the token variable nor its value, nor its parent's environment through ps. Other ways to read it, and what Claude Code adds to an unscrubbed environment, are untested.",
  "After a service crash, a running Claude CLI process can outlive the service (#827); verify it has exited before recovering the turn.",
  "Only the Claude Code version the pinned SDK declares was qualified. The installed claude is not version-checked, and another version may enforce the sandbox, tool and permission controls differently.",
  `Native instructions, skills, plugins and hooks are trusted and can act outside cab tools. ${connectorSteeringLimit}`,
  "Subagents share the turn's tool policy and sandbox and the same recovery boundary.",
  "cab refuses isolation, model, effort and mode overrides in a subagent call; a named agent definition's own settings, including a plugin's agent definitions, are untested.",
  "The service user's HOME and CLAUDE_CONFIG_DIR are preserved. Configuration refresh follows Claude Code's native per-query lifecycle.",
  "Background subagents are untested against Stop and resume; a turn resumed after a crash during a subagent did not complete in two attempts (undiagnosed).",
  `Whether processes started by sandboxed Bash keep the per-${taskWords(noun).task} temporary directory is untested.`,
  `The sandboxed agent can write the per-${taskWords(noun).task} temporary directory; cab checks only its top-level entries before each turn.`,
  `The per-${taskWords(noun).task} temporary directory has a predictable name under /tmp; another local user who creates it first makes Claude work wait, but never shares it.`,
  `If the sandboxed agent changes the per-${taskWords(noun).task} temporary directory's permissions, the ${taskWords(noun).task}'s Claude work waits as not private until the operator repairs or removes it.`,
  "Plan capture relies on the undocumented CLAUDE_CODE_ENABLE_TASKS and CLAUDE_CODE_ENABLE_TODO_TOOLS gates, as qualified on Claude Code 2.1.318; another version may not offer TodoWrite, and then no Claude plan appears.",
];

/**
 * Says a disclosure the service wrote with task again with `noun`. Each line is matched exactly
 * against the lines these builders write, for every harness and root combination; a line they
 * cannot write, such as one a runtime added, is kept as written.
 */
export function policyDisclosureAgain(
  policy: PolicyDisclosure,
  noun: TaskNoun,
): PolicyDisclosure {
  const map = sayings(noun);
  const say = (text: string) => map.get(text) ?? text;
  return { lines: policy.lines.map(say), limits: policy.limits.map(say) };
}

const sayingCache = new Map<TaskNoun, Map<string, string>>();

/** Every line the builders write with task, mapped to the same line with `noun`. */
function sayings(noun: TaskNoun) {
  const cached = sayingCache.get(noun);
  if (cached) return cached;
  const workspace = "/cab-task-workspace";
  const all = (n: TaskNoun) =>
    [
      codexPolicyDisclosure(n),
      ...[[workspace], [workspace, "/tmp/cab"]].flatMap((writableRoots) =>
        [[], ["/tmp/shared"]].map((sharedWriteRoots) =>
          claudePolicyDisclosure(
            {
              writableRoots,
              sharedWriteRoots,
              network: "denied",
              fileToolConfinement: "hook",
              limits: [...claudePolicyLimits(n)],
            },
            workspace,
            n,
          ),
        ),
      ),
    ].flatMap((d) => [...d.lines, ...d.limits]);
  const said = all(noun);
  const map = new Map(all("task").map((text, i) => [text, said[i] ?? text]));
  sayingCache.set(noun, map);
  return map;
}
