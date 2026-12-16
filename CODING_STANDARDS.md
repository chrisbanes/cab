# Coding standards

Read when reviewing a diff. Each rule is a judgement call: apply it proportionally to
changed paths that touch **durable state transitions, external effects, or auth and
redaction boundaries**. Do not demand crash-between-any-two-writes hardening on ordinary
UI, layout, presentation, or early-stage feature flows where we are still validating the
product behaviour.

## Interrupted and retried operations

Assume any step can fail, the process can stop between any two writes, and the caller
will retry or replay.

1. **Record intent before a destructive effect; record "applied" only after it succeeds.**
   Journal the plan, or the proof that makes the effect safe, before deleting or
   overwriting anything.
   _Example:_ `resumeThreadScoped` in [`src/standalone/codex.ts`](https://github.com/chrisbanes/cab/blob/archive/legacy-task-service/src/standalone/codex.ts) records a thread's
   `mcpReview` as `"unknown"` until the reload that applies it completes. Recording the new
   value first let a failed reload's retry skip the reload.

2. **A keyed or idempotent replay resends exactly what the first attempt sent.** The first
   attempt records any state that can change; the retry sends that, never current state.
   _Example:_ `task workspace-maintenance-retry` in [`src/cli/task-workspace.ts`](https://github.com/chrisbanes/cab/blob/archive/legacy-task-service/src/cli/task-workspace.ts) takes the
   `--workspace-id` it sent. Reading the current workspace generation instead made a
   replay after a replacement conflict rather than return the original receipt.

3. **Recovery and reconcile check the world again; they don't trust the journal alone.**
   Read back each target, even one the journal marks succeeded.
   _Example:_ `reconcileRemoval` in [`src/standalone/workspaces.ts`](https://github.com/chrisbanes/cab/blob/archive/legacy-task-service/src/standalone/workspaces.ts) releases the Claude
   temporary base and reads it back in any journal state, as `docs/SPEC.md` requires.
   Skipping a base journaled "succeeded" missed one that had reappeared.

4. **Where cab sets a value over input it doesn't control (user or host configuration,
   environment, defaults), check whether a more specific key outranks cab's.** Set every
   key that could win.
   _Example:_ `mcpServerConfig` in [`src/standalone/codex.ts`](https://github.com/chrisbanes/cab/blob/archive/legacy-task-service/src/standalone/codex.ts) sets each enabled tool's
   `approval_mode` as well as the server's `default_tools_approval_mode`, because a user's
   per-tool `approval_mode = "approve"` outranks the server default.
