---
status: accepted
---

# Review by default, connector calls included

[ADR-1034](1034-harness-native-sandbox-escalation.md) gave each project a sandbox level with
`strict` as its default, and kept MCP prompts out of every level.
[ADR-1039](1039-one-agent-per-task-behind-one-inbox.md) kept that default, kept projects that read
other people's messages `strict`, and grants no connector tool that sends or deletes. cab enforces
that last rule by matching words in a tool's name (`toolSendsOrDeletes`). The rule both misses
writes whose names hide them, such as Gmail's `mark_message_spam`, and refuses harmless reads,
such as read-only `trash_*` listings (#1860).

Chris wants the harness's reviewer to decide what an agent does nearly all the time, connector
calls included, rather than cab keeping its own list of tool names. Neither reviewer sees a
connector call today. On Claude, cab's PreToolUse hook allows a listed connector call itself. On
Codex, cab sets a granted server's `default_tools_approval_mode` to `approve`, so its calls never
reach `auto_review`.

## Decision

- **`escalate-auto-review` is the default.** A new project starts at `escalate-auto-review`.
  `strict`, `escalate-approval` and `unsandboxed` remain per-project choices. Existing projects,
  the built-in project included, keep their level until the operator changes it; there is no
  migration. A project that reads other people's messages is no longer kept `strict`.
- **Connector calls follow the sandbox level.**
  - At `escalate-auto-review`, the harness reviewer decides each call to a listed connector tool.
    On Claude, cab's hook leaves a listed connector call to Claude's permission flow instead of
    allowing it. On Codex, a granted server's tools go to the reviewer instead of being
    pre-approved.
  - At `strict` and `escalate-approval`, the agent's tool list is the only gate, and a listed tool
    runs without review.
  - At every level, a turn can call only the connector tools its agent's list names, and the list
    is empty by default.
- **The name rule goes per harness, once qualified.** cab stops refusing tools by name on a
  harness only after a live probe on that harness shows its reviewer deciding a connector call,
  including refusing a send that a message steered the agent into. Until then that harness keeps
  the name rule. If a harness can't send its connector calls to the reviewer, it keeps the rule,
  and the gap is recorded as a limit.
- **Reviewer decisions on connector calls are evidence.** cab records them on the task as it
  records escalation decisions, as far as each harness reports them.

This supersedes ADR-1034's `strict` default and its exclusion of MCP prompts from the escalate
levels, and ADR-1039's `strict` default, its rule that message-reading projects stay `strict`, and
its rule that no tool that sends or deletes is granted.

## Consequences

- An agent that reads a message can be steered into using any tool on its list. At
  `escalate-auto-review` the reviewer judges each call; at the other levels nothing does. Settings
  say which applies.
- On Claude, escalate turns run without `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` (ADR-1034), so by
  default sandboxed Bash can read the service's environment, from which cab removes only its own
  and Claude's credential variables.
- A turn whose model lacks Claude's auto mode waits with a named reason (ADR-1034), so by default
  such a model can't run a task until its project is moved to another level.
- Reviews cost extra model calls on every connector call, not only on escalations.
- A reviewer can misjudge a call, and Claude's classifier denials have no overrule.
