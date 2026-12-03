# Coding standards

Read this when reviewing a diff. Each rule is a judgement call, not a lint rule: ask the
question of every changed path the rule touches. `AGENTS.md` covers conventions,
validation and test placement; this file covers bugs that pass those checks.

## Interrupted and retried operations

A path is not done when it works once. Assume any step can fail, the process can stop
between any two writes, and the caller will retry or replay. Then check each rule below.

1. **Record intent before a destructive effect; record "applied" only after it succeeds.**
   Journal the plan, or the proof that makes the effect safe, before deleting or
   overwriting anything. Mark a setting or effect applied only once it has taken effect.
   _Example:_ `resumeThreadScoped` in `src/standalone/codex.ts` records a thread's
   `mcpReview` as `"unknown"` until the reload that applies it completes. Recording the new
   value first meant a failed reload made the retry skip the reload, and connector calls
   bypassed the reviewer. Likewise, `reconcileRemoval` in `src/standalone/workspaces.ts`
   journals the proofs it collects (`resumeOperation` in `src/core/workspace-lifecycle.ts`)
   before it resumes deletion. Without that, removing one repository and failing on the
   next leaves the first with no proof to reconcile.

2. **A keyed or idempotent replay resends exactly what the first attempt sent.**
   Never rebuild the payload from current state. If the payload depends on state that
   can change, the first attempt must record it, and the retry must send that.
   _Example:_ `task workspace-maintenance-retry` in `src/cli/task-workspace.ts` takes the
   `--workspace-id` it sent. Reading the task's current workspace generation instead made
   a replay after a replacement workspace conflict rather than return the original receipt.

3. **Recovery and reconcile check the world again; they don't trust the journal alone.**
   A journal says what cab did, not what is true now. Read back each target, even one the
   journal marks succeeded, and handle it reappearing.
   _Example:_ `reconcileRemoval` releases the Claude temporary base and reads it back in any
   journal state, as `docs/SPEC.md` requires. Skipping a base journaled "succeeded" missed a
   base that had reappeared.

4. **Where cab layers its settings over user or host configuration, check whether a more
   specific key outranks cab's.** Find the precedence rules of the configuration being
   merged into, and set every key that could win.
   _Example:_ `mcpServerConfig` in `src/standalone/codex.ts` sets each enabled tool's
   `approval_mode` as well as the server's `default_tools_approval_mode`, because a user's
   per-tool `approval_mode = "approve"` outranks the server default and would skip the
   reviewer.
