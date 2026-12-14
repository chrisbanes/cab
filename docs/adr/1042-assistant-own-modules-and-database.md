---
status: accepted
---

# Give the assistant its own modules and database

The [personal assistant](1041-subject-threads-and-decisions.md) started inside the
legacy service. A thread's task was ordinary project work, decisions were coordination
questions, and the assistant API was mounted next to `/api/operator`. Each slice then
had to work through the legacy task, execution and Inbox models that
[ADR-1039](1039-one-agent-per-task-behind-one-inbox.md) is replacing. Building and
testing that legacy code also dominated every change.

## Decision

The assistant is a separate program, `cab-assistant`, in `assistant/`:

- `assistant/server` holds its HTTP server, API, runner, database and the Claude and
  Codex runtimes, trimmed to thread turns.
- `assistant/web` holds its web app.
- `assistant/test` holds its tests.

It has its own data directory (`~/.cab-assistant` by default) and its own SQLite
database, `assistant.sqlite`, with migrations starting at 1. Nothing under `assistant/`
imports code outside it; a test enforces this. Shared code was copied in and trimmed to
what the assistant uses.

The legacy service no longer contains the assistant. `src/`, `web/` and `test/` stay in
the repository as reference only. They are not type-checked, linted, built, tested or
released. The [assistant API v1](../design/assistant-api.md) contract is unchanged, apart
from the four changes below.

## Deliberate behaviour changes

1. **One configured agent.** The agent in the data directory's `config.json` (Claude or
   Codex, with an optional model and instructions) replaces the built-in project's
   default profile. A started task with a stored agent continues on it; a new task, or any task while
   `config.json` is unreadable or invalid, waits (`waiting`).
2. **Exclusions are the agent's secrets.** Redaction excludes the secret values the
   assistant passes to its agent, from `config.json` (none by default), instead of a
   project's configured exclusions. Codex's commands see them; Claude's tool
   subprocesses do not, because the subprocess scrub strips them, as in legacy. Redaction, `null` withholding and
   `503 redaction-limit` are unchanged.
3. **Dismissal is final.** A dismissed decision cannot be restored; the assistant has no
   restore entry point.
4. **Restarts fail runs in flight.** A run queued or running when the service stops is
   `failed` at the next start. Finished runs whose reply was not recorded still have it
   recorded at the next start.

An answer to a plain or form question reaches the agent as a new run on the task's
session, because there is no project pause to deliver it into the turn that asked.
That run appears in the thread's task runs. A native question is withdrawn once the
turn that asked it ends.

## Consequences

- The assistant has no projects, assignments, delegation, delivery, sandbox escalation
  or connector review. Agent execution relies on the runtime's own sandbox settings, as
  before; cab adds no isolation of its own.
- Existing operator data is not migrated: the assistant starts with an empty database.
- Fixes to legacy code no longer reach the assistant, and the reverse; shared behaviour
  is maintained in `assistant/` only.
