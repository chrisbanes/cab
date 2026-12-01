import { z } from "zod";
import { commandNetworkDisclosure } from "../operator/command-network-copy.js";
import {
  claudeLocalListeningLine,
  codexLocalListeningLine,
  localListeningLimit,
} from "../operator/local-listening-copy.js";
import {
  autoReviewCostLine,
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
  unsandboxedRiskLines,
} from "../operator/sandbox-level-copy.js";

export interface PolicyDisclosure {
  lines: string[];
  limits: string[];
}

/** What `taskGitWritableRoots` adds to a task turn, in both harnesses. */
const taskGitDisclosure =
  "In a task repository, Git commands can also write cab's per-project repository's objects/ and reftable/ and the worktree's own worktrees/<name>/ directory. Its root, config, info/ and hooks stay read-only, and the operator's checkout is never written.";

const taskGitLimits = [
  "Tasks of one project share their repository's objects and refs: an agent can move another task's branches and delete or corrupt its unpushed commits, and a changed alternates file stops new workspaces until the operator repairs it. Older workspaces have no Git write access.",
  "The repository reads the operator's objects through an alternate, so pruning objects a task's base needs breaks it. git fetch, pull, gc and worktree add fail, because they write the repository root. Git LFS content is not available, and submodule metadata is not writable.",
  "The source checkout's own Git config, including a repository-local user identity, does not apply in task worktrees. cab keeps a project's repositories after the project is deleted; the operator can remove them.",
];

const nativeSetupDisclosure =
  "Authentication, personal instructions, skills, plugins, MCP servers and hooks use the service user's native harness setup.";
const nativeExtensionLimit =
  "Inherited extensions are trusted and may act outside cab's tools. Command restrictions do not confine every extension effect; cab provides no independent sandbox.";

/** The retained Codex disclosure; `executionPolicy` in codex.ts is what it describes. */
export function codexPolicyDisclosure(): PolicyDisclosure {
  return {
    lines: [
      "Default policy: workspace writes with broad host-permitted reads.",
      "Command network access is disabled unless the project enables it. Approval policy is never.",
      codexLocalListeningLine,
      localListeningLimit,
      codexUnsandboxedLine("task"),
      ...unsandboxedRiskLines("task"),
      codexEscalateApprovalLine("task"),
      ...escalateApprovalRiskLines,
      codexEscalateAutoReviewLine("task"),
      ...escalateAutoReviewRiskLines,
      taskGitDisclosure,
      nativeSetupDisclosure,
    ],
    limits: [
      ...taskGitLimits,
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
): PolicyDisclosure {
  const policy = claudePolicySchema.parse(input);
  const extra = policy.writableRoots.filter((root) => root !== workspace);
  const roots = [
    ...(policy.writableRoots.includes(workspace) ? ["the task workspace"] : []),
    ...(extra.length ? ["a per-task temporary directory"] : []),
  ];
  return {
    lines: [
      `Commands run in Claude Code's sandbox and can write only ${roots.join(" and ")}, with broad host-permitted reads.`,
      ...(policy.sharedWriteRoots.length
        ? [
            "A shared sandbox temporary directory is also writable; it is shared across tasks, not isolated per task.",
          ]
        : []),
      "Command network access is denied. Only an escalation at an escalate level asks for an interactive approval.",
      claudeLocalListeningLine,
      localListeningLimit,
      claudeUnsandboxedLine("task"),
      ...unsandboxedRiskLines("task"),
      claudeEscalateApprovalLine("task"),
      claudeEscalateScrubLine("task"),
      claudeBashTimeoutLine,
      ...escalateApprovalRiskLines,
      claudeEscalateAutoReviewLine("task"),
      claudeAutoReviewEvidenceLine,
      autoReviewCostLine,
      nativeSetupDisclosure,
      "File-editing tools are confined to the same roots by cab's hook, not by the operating system.",
      taskGitDisclosure,
    ],
    limits: [...policy.limits, ...taskGitLimits, nativeExtensionLimit],
  };
}
