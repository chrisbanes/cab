# S04a command and view boundary

`StandaloneService.domain()` exposes `DomainStore` only after the standalone
directory owner is acquired and the SQLite migrations have completed. The domain
tables share `standalone.sqlite`; there is no second service database or runtime
process. `DomainStore.migrate()` uses its own `domain_schema` version and runs
under the directory owner. The legacy core tables share the same database.

## Command receipts

`DomainCommands.execute(command)` is the async command boundary. `DomainStore.execute`
is its synchronous SQLite implementation. Every command has a UUID key, actor,
scope, and validated payload. Command receipts are keyed by scope and UUID;
matching retries replay the stored result before checking an obsolete expected
version. Changed payloads conflict. Concurrent calls through one `DomainCommands`
instance share the original promise. A SQLite `BEGIN IMMEDIATE` transaction makes
the receipt and state change atomic across service restarts. Callers must keep a
command key stable for a logical retry.

## Authority and configuration

Operator-only commands create and configure projects, tasks, and agents; change
a project's Permitted agents; apply current instruction/agent revisions to an
assignment; and edit local dependencies. Assignment creation may come from a
scoped agent, but its task and project identities must match and its agent must
be the project lead or an operator-configured permitted candidate. A nested
assignment must remain on its requester's task; an explicit lead allocation may
omit the requester. Local tasks start unready, projects start paused, and an
assignment record grants no execution admission. Agent
revocation is checked against current agent state even when an assignment
retains older revision snapshots. A draft project may have no lead, but it cannot
admit work until its configured lead agent exists and is active; the
existing-project form can set or replace it.

## Admission eligibility

`admission(taskId)` returns a structured eligibility result with project pause,
active project lead, task readiness/state, imported-blocker state, and unfinished
local dependencies. `assignmentAdmission(assignmentId)` adds current agent
revocation and assignment hold state. These are read-side inputs to the
scheduler; the scheduler also checks its own writer, runtime, capacity, and
permission holds at effective admission. Imported-blocker `unknown` is persisted
and holds execution after restart. Live GitHub blocker observations come from the
source integration.

## Routing history

Routing was removed by [ADR-1039](../adr/1039-one-agent-per-task-behind-one-inbox.md):
no command records a routing operation and nothing calls TypeSafe. `routing_operations`
and the routing attempt tables keep what earlier builds recorded, and project deletion
still clears them. A task is given its project's default agent as lead, or the permitted
agent its creator named through `task.create`'s initial assignment.

## Operator forms

`LocalOperatorUi` supplies project, task and agent forms plus HTML read
views over the same commands. The authenticated `LocalOperatorHttp` mounts on
`127.0.0.1` only; the `operator` CLI mode starts it while the standalone runtime
is active. Its web allowlist does not expose assignment, dependency or
imported-blocker commands; runtime and coordination controls are separate
extension routes ([S04c](s04c-operator-ui.md), [S04d](s04d-operator-integration.md)).
Each rendered form carries a command key, and create forms also carry their
record ID. Reposting the same form payload replays one receipt after a lost
redirect; a changed payload with that key conflicts. A fresh form gets a new key.
The read view reports credential availability, never a credential value or
environment-variable reference. Configuration accepts only `env:NAME`
references. Private remote access qualification is separate from the form
interface.
