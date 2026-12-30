# cab behavioural specification

This is the reviewed product behaviour contract for the standalone service. The
product scope, the minimum S01 integration contract, and one accountable agent per
task ([ADR-1039](adr/1039-one-agent-per-task-behind-one-inbox.md)) are confirmed. Runtime-specific implementation contracts remain subject to S01 evidence.
[ADR-1004](adr/1004-standalone-service.md) removes BB from the target architecture.
This specification preserves the product policies from ADR-1001, ADR-1002 and
ADR-1003 with that ownership change. The BB prototype is preserved on branch
`cb/pipeline-implementation`.

## Implementation state

The standalone service implements durable scheduling, capacity admission,
supervision and conservative recovery; task coordination (durable results and
recipient inboxes, human requests, retained-assignee follow-up and revision-bound lead
completion); the authenticated operator UI; GitHub discovery
and scoped delivery; and an offline operations CLI. Release and cutover are not
qualified: access from an independent device, physical sleep/wake behaviour, final
operations and cutover still need evidence. Requirements below are product
obligations, not passing acceptance claims; where a behaviour is unimplemented or
unproved, it says so in place. See the [README](../README.md) for the current
summary, [epic #1799](https://github.com/chrisbanes/cab/issues/1799) for delivery
scope and status, and the [acceptance plan](acceptance.md) for required evidence.

## Purpose and scope

cab is one standalone service coordinating multiple projects for a trusted
single operator. It owns tasks, scheduling, assignments, execution supervision,
workspaces, durable conversations and an operator interface. Keep TypeScript,
Node.js and SQLite. The first deployment runs on Chris's Mac and serves a web
operator interface, using the service user's native harness configuration and
subscription login. Codex App Server qualification remains a runtime gate. No BB
installation is required by the target product. Private remote access uses
Tailscale plus a separate cab operator login. An explicitly configured IPv4 LAN
listener also permits HTTP access on the loopback port; credentials on that listener
travel without TLS. An opt-in wildcard instead listens on every IPv4 interface and
admits only configured hostname origins. The standalone installation starts with a fresh database;
historical BB record import is outside the first release.

Agent instructions determine how to plan, implement, review and revise work.
Those activities are not required stages or assignment types. Projects contain
optional linked repositories, reusable agents, instructions and permissions.
The project's default agent is each task's lead and is accountable for its outcome,
using a separate conversation per task. There is no separate task-owner role, and
agents cannot delegate, create agents or expand project authority. An agent's
in-turn harness subagents ([ADR-1021](adr/1021-profile-skill-plugins-and-subagents.md))
are part of its own turn.

Local tasks are built in. GitHub.com repository issues and GitHub Projects are the
first external sources. Import the selected backlog, excluding PRs and draft
items; readiness is separate. Jira Cloud imports issues by JQL: a project uses one
tracker. The status mapping on Jira issues is delivered (see the Jira
delivery paragraph and the status mapping below); Jira issue edit and publication are planned and
not implemented.
A project can link a GitLab checkout and deliver its branches, open, edit, ready,
discuss and merge its merge requests ([ADR-1020](adr/1020-code-hosts-and-issue-trackers.md)). Linear, GitHub Enterprise,
a plugin marketplace, multiple execution machines, team/RBAC administration and
migration of old live runs are outside the first release. Source interfaces follow
concrete integrations.

## Distribution

The first release uses one npm package, `@chrisbanes/cab`, containing the server,
built web UI and one `cab` executable for service management, offline operations
and authenticated operator commands. Users provide a supported Node.js LTS runtime;
no checkout or local build is required. Installing the package does not start a
service. The same package supports connecting to a remote service without a local
server installation. macOS Apple Silicon remains the first qualified service target.

Service upgrades must preserve data and recovery holds, stop the old service
before changing its runtime/files, and take and verify an offline snapshot before
migration. Package replacement must not mutate files used by a running service.
Service uninstall keeps data, auth and snapshots; reinstall finds retained state.
Migrations remain forward-only with the fix-forward recovery boundary in
[ADR-1011](adr/1011-packaging-and-distribution.md).

Service startup takes and verifies the offline snapshot before migrating (see
[ADR-1011](adr/1011-packaging-and-distribution.md)). The npm service lifecycle (staging,
Node.js binding, upgrade, uninstall) is implemented and covered by automated tests; the tag-gated
publish job is implemented and its gating checked structurally, but its publish step has
never run, no version is published and the lifecycle is not
qualified on a published package. The existing bundled-Node tarball is an optional channel. The Mac app is
a client of the installed service ([ADR-1019](adr/1019-mac-app-channel.md)), built from
[`mac/`](../mac/README.md) and not yet released, and does
not gate the npm release. Its [release](../mac/README.md#release) is a separate workflow and tag.
While it runs signed in, it shows as Mac notifications the alerts the service would push to a
browser ([alerts](../mac/README.md#alerts)).

## Operator CLI

The accepted [operator CLI design](https://github.com/chrisbanes/cab/blob/archive/legacy-task-service/docs/design/operator-cli.md) and
[ADR-1010](adr/1010-operator-cli.md) specify an additional operator interface for
external agents and terminal users. Its authentication foundation and read-only
browsing are implemented. Shared service startup now creates protected,
installation-bound local access material beside the data directory, outside
snapshots and task workspaces. Foreground CLI clients under the service OS account
can automatically read and write through the live HTTP API without token login or
Keychain. `--local --local-state DATA_DIR` selects a custom foreground installation;
`connection local NAME` deliberately adopts it after live identity validation.
Saved token selection, scope, expiry, revocation and logout retain priority and
never fall back on failure. Local access preserves route, session, CSRF, revision,
receipt, approval and hold rules; managed assignments are refused before secret
reads or authenticated HTTP. This trusts the OS account and claims no process
isolation. With no saved selection the CLI discovers the default installed service
from its protected install record, checked against the published loopback origin and
live installation identity; `--local --local-installation RECORD_FILE` selects any
other installation. `cab service install` uses local access by default, minting no
token, and keeps an explicit `--access token` / `--token-file` setup; doctor and
upgrade readiness use the selected connection's mode. Settings issues, lists, rotates and revokes CLI credentials,
and the packaged `cab` executable supports `auth login|status|logout`,
`connection list|use|remove`, project and `profile` list/get/instructions/revisions,
task list/search/get/messages, assignment get/history/instructions, result
list/get and artifact get. Supported agent, project, Permitted agents and
capacity configuration is changed through prepared, digest-bound change documents
applied once by request key; `assignment apply-current` adopts current instructions
for the next turn, and `operation get` reads configuration and adoption receipts
back by scope, type and key. `execution list|get|inputs` and `logs` read bounded,
redacted execution diagnostics captured for task-bound executions, with resumable
cursors, JSONL output and bounded following. `task create|configure|add-dependency|
remove-dependency|message|follow-up|draft-turn`, `inbox list`, `question get|answer`,
`approval get|decide` and `task stop|resume` operate tasks and attention through the
service's existing commands, plus receipted `task.stop` and `task.resume` commands
that share the web UI's Stop hold; Resume clears only the operator Stop.
`project sources|prepare-source|preview-source|place-task` inspect and change GitHub
sources (a `github.configure` change document applied with `project apply`), activate
a selection and place a conflicting imported task; `project prepare-repositories`
changes the project's repository links (a `repositories.configure` change document
applied the same way);
`delivery get|refresh` inspect delivery and drive the existing refresh;
`result deliver` delivers an undelivered result to its permitted recipient; and
`delivery publish-review|publish-confirm|publish-send|publish-link|publish-abandon`
publish a local task as a GitHub issue with the operator UI's own commands. `recovery
get|release|restart` inspect an assignment's held generations, release one that
never sent a turn after confirmation, and confirm Start again once for a released held
turn or a refused request; release dispatches no work. Further CLI
delivery sequencing belongs in GitHub under
[epic #893](https://github.com/chrisbanes/cab/issues/893).

The CLI uses the running service locally or over the existing private network,
with revocable read-only or read/write credentials. It covers everyday task
operations, supported configuration, diagnostics and recovery, retaining the service's policy, revision and receipt checks. Service
process management and offline backup/restore remain host-local.

Dedicated authenticated instruction views reconstruct current, historical and
assignment-bound instructions from retained revision records. New task-bound
executions capture their cab-supplied inputs before submission, observed
settings and available runtime, tool and service events under bounded retention,
unless a project reduces capture to the baseline. General conversation history retains its current
instruction redaction; historical gaps remain explicit. The diagnostic payload
retention policy does not delete durable safety records or change existing
result/review evidence contracts. [ADR-1028](adr/1028-reasoning-summaries.md) accepts
opt-in provider reasoning summaries for enhanced-capture projects. The versioned,
operator-only `reasoningSummaries` setting is off by default and applies to later
admitted turns. Enabling it requires enhanced diagnostic capture; switching capture
to baseline resets it to off atomically. Settings and `project get` expose it;
`cab project prepare --reasoning-summaries true|false` prepares its configuration.
Settings also offers **Delete collected reasoning** (`project.reasoning.delete`), with revision checking and
explicit, irreversible confirmation. Deletion is safe to repeat and leaves the
setting unchanged. An admitted on/enhanced Claude turn requests provider summaries;
only completed, explicit lead `thinking` blocks contribute. Codex requests and
ordinary assignment-history and nonverbose CLI reads contain no summary text. The task timeline
exposes a bounded, re-redacted summary only on its exact historical turn. Execution
detail and events report `collected` for valid retained exact-bound summaries with current
redaction available, `unavailable` for an admitted on/enhanced turn without them,
and `not-requested` for off/baseline or no recorded eligible admission. Unknown
historical metadata cannot prove the setting was off. Current settings and diagnostic
pruning do not rewrite these facts; confirmed erasure changes collected to unavailable.

Summaries are stored separately, bound to the exact task, assignment, conversation
and turn, with admission and stored-content facts. Each turn retains at most the
first 16,000 Unicode characters, redacted before persistence with turn-start,
current and deleted-project exclusions and again on reads. A truncated turn is
marked. Bounded original context protects values crossing the cut or provider
block boundaries; unavailable redaction stores no text. Summary failures do not
change execution ownership or outcome. Retention follows assistant history,
including replaced conversations, rather than diagnostic pruning. Project deletion
removes summaries. **Delete collected reasoning** atomically erases stored text
and advances a durable fence: buffered or late output from earlier admissions
cannot restore it, including after restart. Later opted-in admissions can collect.
This erases cab's collected text; it does not securely erase provider history or
independent backups. `logs --verbose` requests the optional exact-turn summary via
`includeReasoningSummaries=true` on the existing execution-events read, under the
same capabilities and assistant-text redaction. Absent/false omits it; invalid or
duplicate query values are refused. A summary is attached only to a returned
`service`/`execution-settled` event, after conversation capture flush, including
failed runtime turns. Its sequence, kind/severity/time filters, cursor and diagnostic
retention govern display. Missing settlement because of a crash, absent capture,
execution item/byte limits, failed writes or pruning has no summary fallback.

Verbose human logs show the full retained multiline text below that event, with a
retained-prefix notice only when truncated. Verbose JSON/JSONL carry the optional
`reasoningSummary: {text, truncated}` on the event. Follow prints it once; resuming
past it never replays it. Terminal safety and valid JSON escaping apply without
another truncation. Cursor fingerprints, quiet-mode reads/output, capture notes,
coverage and list/get behavior stay unchanged. Turning verbose off stops these
reads; already printed output cannot be retracted.
The design defines capture limits, credential lifecycle, command
semantics and required acceptance evidence.

## First local-task journey

The operator opens cab, creates a project, links optional repositories,
configures agents and permissions, and creates a task with an expected outcome.
New projects start paused; new tasks start unready. Create and start may mark a
task Ready, but cannot bypass project pause. Enablement admits eligible work.

An eligible task starts with the permitted agent its creator named, or otherwise its
project's default agent, as its lead. The lead may investigate, yield writer access,
receive results and continue, and decides when to request completion.
Questions appear in the attention inbox and task detail; answers resume the correct assignment. Outcomes,
evidence, conversations and artifacts remain available after restart. The operator
need not enter conversation IDs, poll workers or manually nudge each activity.

Test this entire journey with a disposable repository and a summary artifact,
plus separate repository-free, question, pause, stop and restart scenarios.
Artifact completion is not proof of GitHub delivery. The implementation agent runs
automated service/UI integration and bounded real-runtime validation before handback.

## Built-in project

cab has one **built-in project**, named "Personal". A fresh installation creates it at
first start and an existing installation gains it at upgrade, as "Personal 2" (or the
next free number) when a project already has that name. Its ID is the same on every
installation, and project reads mark it with `builtIn: true`. A task created without
choosing a project belongs to it: the composer selects it by default, shown as
**No project**, and `task create` without `--project` uses it.

It reads as no project wherever cab names a project: task list rows and cards, Inbox
requests, the Inbox detail header and context panel, search results, push notification
titles, the composer's inherited settings and the capacity notice name no project for
it, and the Inbox's "across N projects" count leaves it out.

Underneath it is an ordinary project. It starts running (not paused), at the new-project
sandbox level `escalate-auto-review` (an existing installation's built-in project keeps its
level), with no default agent, no permitted agents, no task sources and no repository links, so
nothing it holds can start until the operator configures it in its project Settings
like any other project: default agent, permitted agents, sandbox level, pause,
instructions and repositories. Until a default agent is set, an item created there
without a named agent waits with the existing "project lead not configured" hold.
The operator may rename it or link a task source to it; imported issues still belong
to the project their source is attached to. Archive and deletion refuse it.

## Default agent and accountability

A project's lead setting is its **default agent**. A task has one agent, its lead,
which is accountable for the task's outcome. Questions, approvals, result review
requests, follow-ups and task comments work with that agent.

Each project has one **Permitted agents** list, editable on its own tab in project
Settings and during project setup. It names the agents a task in the project may be
given besides the default agent. Whoever creates a task (the composer's **Agent**
field, `task create --agent PROFILE_ID`, or `initialAssignment.profileId` on the
`task.create` command) can name the default agent or one of the permitted agents;
the service refuses any other agent, or a revoked one, and records nothing. The named
agent is bound as the task's lead when the task is created. Imported issues and tasks
created without naming an agent are bound to the default agent when their work first
starts. Admission checks the task's agent, so a task with a named agent starts even when
the project has no default agent or its default is revoked. A later change to the default agent or the Permitted agents list doesn't
rebind a task. Choosing a task's agent does not authorize execution or grant
readiness: every admission control is checked again before work starts. The operator
CLI prepares changes with `project prepare-permitted-agents --permitted-agents
ID,ID|none`.

Every item shows its agent's name and avatar: task list rows and cards, Inbox rows,
the task page, and by name `cab task get` and `cab task list`. An avatar is one emoji,
or one or two letters or digits on one of a fixed set of colours (gray, red, orange,
amber, green, teal, blue, violet, pink); cab stores no picture. An agent without one
shows its name's first letter on gray. The operator sets the avatar in the agent's
settings or with `profile prepare PROFILE_ID --avatar EMOJI|INITIALS:COLOUR|none`;
the service validates it. An avatar-only change saves no agent revision, so no
assignment goes stale and running work continues; the last write wins. The same holds
for the agent's [connector tool list](#connector-tool-list).

There is no delegation and no routing: an agent cannot assign work to another agent,
and cab chooses no agent for a task. An agent that wants a review or a split creates
another task.

### Tasks that agents create

An agent creates a task in its own project with `cab_create_task`: a title, an outcome
(its brief, at most 16,000 characters), optionally `blockedBy`, the tasks it waits for, and
optionally `agent`, the name or ID of the default agent or one of the permitted agents.
Without one the task gets the default agent. A name that matches no agent, or more than
one, is refused with the agents it may use, each as `name (id)`; the service refuses an
agent the project doesn't permit as it does for the operator. The task is Ready and is
admitted like any other, under pause, capacity, dependencies and the execution allowance.

A task's priority is low, normal (the default), high or urgent. An agent sets it with an
optional `priority` on `cab_create_task`, and with `cab_set_priority` on its own task or a
task it created. cab records whether the operator or an agent set it; once the operator has,
an agent's change is refused, so the operator's choice stands until the operator hands it back. Priority orders Needs you only:
admission and the order turns run in ignore it. Text an agent reads can steer it into raising
its own priority ([ADR-1039](adr/1039-one-agent-per-task-behind-one-inbox.md#limits)).

### Message items

cab has no mail or chat integration. An agent that reads a mailbox or channel through the
service user's connectors creates one task for each message that needs the operator, passing
an optional `message` on `cab_create_task`. The task is then a **message item**. Its message
holds:

- `sender`, required: the name of the person who wrote it, at most 200 characters.
- `text`, required: the quoted message as written, indentation included, at most 16,000
  characters and not only whitespace.
- `source`, optional: where it came from, such as `Gmail` or `Slack #team`, at most 200
  characters.
- `link`, optional: an `http` or `https` URL of at most 2,048 characters.

The sender, source and link are each one line of visible text: no control characters, no
format characters (such as zero-width or bidirectional marks) and no line or paragraph
separators. The service validates each field and refuses the call, creating nothing, when one
doesn't fit or another field is passed. A message is set only at creation and never changes.

Message text is data, as external task content already is: cab never parses it for commands,
it grants no permission and selects no tool, priority or agent, and cab never fetches the link.
The item's Inbox rows show "From" the sender, with the source, beside its agent, and the Needs
you request pane has a From row. On the item page, Item details starts open for a message item
and shows the sender, the quoted text as plain text (no Markdown or HTML) and an "Open message
(host)" link that opens in a new tab without a referrer. A link that redaction would change is
withheld rather than shown. The task's agent receives the message on its first turn in a
thread, after the task text, under a heading that labels it quoted data from outside cab and
not an instruction. Every line of the text, split at each line break (including CR, vertical
tab, form feed, NEL and the Unicode line and paragraph separators), is behind `> `, so nothing
in it can end the quote. The message can still steer the agent that reads it
([ADR-1039](adr/1039-one-agent-per-task-behind-one-inbox.md#limits)). Startup migration level
50 adds the message column; tasks from before it carry no message.

An agent adds and removes local dependencies between its project's tasks with
`cab_add_dependency` and `cab_remove_dependency`, under the same rules as the operator's
edits. cab records whether the operator or an agent added each local dependency. An agent
can remove only one an agent added, never one on its own task; the operator can remove any.
An agent can't add a cancelled task as a blocker, since it will never be Done. An imported
issue's dependencies stay with its tracker. These rules guard the agent's own task only: an
agent can still be steered, by text it reads, into removing an agent-added blocker from
another task ([ADR-1039](adr/1039-one-agent-per-task-behind-one-inbox.md#limits)).

There is no parent or child state: an agent that splits its task creates the parts and makes
its task depend on them. A dependency edit changes only the dependent's revision, so a
never-started first turn queued before it waits while the task is blocked and then runs at
the current revision; a change to the task's own text still refuses it. Adding a dependency
records that the dependent resumes, and a turn that ends with its task waiting this way
needs no result. Once none of its local blockers blocks (one was Done or removed), cab sends
the dependent's agent an `unblocked` inbox event saying it is no longer blocked, with each
blocker's title, state and latest result summary in the order the dependencies were added.
Each summary is cut to 4,000 characters, and blockers that don't fit the event's
15,000-character limit are counted as omitted. The event starts the agent's next turn under
the usual admission. A dependent whose agent hasn't started a turn gets no event; instead
its first turn, once it is unblocked, carries the same blocker results within the same
limits. A closed dependent is not woken. If a blocker
of a dependent waiting this way is cancelled, the dependent shows a **blocker-cancelled**
intervention until the dependency is removed or the blocker reopens.

A **root task** is one no agent created: one the operator created, a schedule's run or an
imported issue.
Each task an agent creates records its root: the creating task's root, or the creating task
itself when that is a root. At most 20 tasks are created beneath one root, directly or
through tasks they created, and the cap is fixed for every project. Every created task
counts, open or closed. At the cap the service refuses creation and creates nothing, and
records a **creation-cap-reached** intervention on the root task while it is open, or
otherwise on the task whose agent was refused; the refusal names that task. The operator
can dismiss it, and a later refusal on the same task raises it again.

### Schedules

A **schedule** belongs to a project, the built-in one unless another is chosen. It has a
name, instructions (up to 16,000 characters), an optional agent and when it's due. The
agent must be the project's default agent or one of its permitted agents; without one each
run gets the project's default agent. When a run is due and its named agent is no longer
permitted or is revoked, that run gets the default agent instead.

Times are written as a 24-hour local time (`HH:MM`), the weekdays it runs on (every day,
weekdays, or any set of days) and an IANA time zone. The operator UI uses the browser's
time zone and the CLI the CLI host's, unless `--time-zone` names another. Times follow the
zone's clock across daylight saving changes: a time repeated when clocks go back runs once,
at its first occurrence, and a time skipped when clocks go forward runs when the clock
reaches the same time after the gap (02:30 becomes 03:30).

Each due time creates a new root task, Ready, with the schedule's name as its title and its
instructions as its outcome, bound to the schedule's agent, in a new conversation. It is
admitted like any other task, under project pause, capacity, dependencies and the execution
allowance. The task records the schedule and the time it was due, and the task page marks
it **Scheduled**. The service checks schedules every 30 seconds and at every scheduler
wake. A time missed while the service was stopped or the Mac was asleep runs once when cab
is next awake: several missed times make one run, recorded against the earliest missed
time and marked **ran late** (`late` in reads). A run that starts two minutes or more
after its due time is late. Schedules follow the Mac's wall clock: if it jumps forward by
mistake, the times it passes over run once, late, and a correction back leaves the schedule
silent until the clock reaches the later time again.

The operator creates, edits, pauses, resumes and deletes schedules in Settings ›
Schedules, with `cab schedule`, and with the `schedule.create`, `schedule.configure`
(edits, and `paused`) and `schedule.delete` commands; `GET /api/operator/schedules`
lists them with their next due time (none while paused or while the project is archived)
and latest run. Each change names the schedule's
version. Pausing lets due times pass without a run, and resuming owes only times after
it; new times likewise apply from the edit, so a time already missed does not run. Deleting
is irreversible and keeps the tasks the schedule created. A schedule of an archived project
creates nothing, and its missed times are dropped; deleting the project deletes its
schedules.

### Delegated assignments from before removal

Tasks from before delegation was removed can hold delegated assignments. Their
conversations, results and withdrawal records stay readable on the task view, in
`cab assignment get`/`history` and in the task timeline. Each delegated assignment
still open at upgrade is settled by one rule: cab withdraws it as soon as it is idle,
deepest first, with the withdrawal reason that delegation was removed, and its
requester gets a `delegate-withdrawn` Inbox event, or the task lead when that requester
has completed. A delegate with live, held or uncertain execution, an ownership or
recovery hold, an open question or approval, or unfinished delegates of its own stays
until that clears; a held turn is released or recovered as usual, and an answered
question lets its turn run. A delegate that reports first completes as before and
its result reaches its requester. A withdrawn delegate takes no further turns,
follow-ups or comments.

Initial assignment results return to the task-scoped lead conversation. A delegated
assignment's results return to its requester; when that requester has completed,
new result events go to the same-task lead if it is pending or running. Otherwise
the event remains undeliverable history with reason `recipient-completed`, addressed
to the original requester. Result provenance keeps its original recipient. This
also applies to explicit unresolved-result reconciliation; existing events are not
rewritten. No completed assignment is revived, and normal pause, hold and admission
controls still apply. These destinations survive restart. All lead
turns, including draft turns, use normal admission, including project pause, task
stop and writer controls. For capacity they are lead turns: they may use the slots
held for lead turns as well as any free slot, they count against the global cap and
agent caps, and they do not count against a project cap. Project-wide coordination uses project context, separate from
individual task histories. The lead assesses initial results and requests further
work or task completion; the service enforces completion conditions and permissions.

## Project archive and deletion

Archive and deletion refuse the built-in project. Archive freezes a paused, drained
project without cancelling work or removing its open tasks, configuration, source
memberships or history. Refuse while assignments,
executions, ownership/recovery holds, pending effects, reservations, drafting,
agent requests or provider writes remain unresolved. Unknown inspection is a refusal.
A read-only workspace inspection is not in-flight work and does not refuse archive; a
hold it would record after archive is refused instead.
Check durable and in-flight service facts again inside the archive transaction; do
not hold that transaction across network or filesystem operations.

Archived projects reserve their case-folded names and admit only name-only rename,
restore and deletion. Restore increments the version and leaves the project paused.
Internal ownership and privacy enumeration includes archived projects; public lists
and pickers hide them by default and offer explicit archived-history access. Late
source reads cannot commit after archive, or after archive followed by restore under
a different project version. An active project's selection of a shared item may
record its own membership without rewriting the archived owner's task or brief.

Deletion is archived-only, irreversible and addressed by project ID. It requires the
exact current display name and a version/digest-bound ownership and cleanup preview.
Remove all owned records atomically while preserving shared agents, installation
and authentication state, provider identity exceptions and private redaction values.
Capture minimal worktree, Claude temporary-directory and qualified native-origin Codex
thread cleanup identities before removing their source rows. Postcommit cleanup is
retryable from tombstones; failure never restores the project. Completed cleanup
drops captured path/binding payload. No code-host branch/PR or tracker item is removed.

Core archive/restore commands, durable lifecycle migration, service effect registration,
store admission and retention-sweep guards, and versioned source-read fences are authored.
The archived-only service deletion
preview and atomic explicit ownership traversal are implemented.
The traversal checks every table and column against a fixed inventory, captures detached
receipt keys before removing parents, and retains validated private exclusion strings
with the tombstone in the same transaction. An unprovable ownership identity refuses
deletion. Immediate, startup and periodic cleanup passes use durable captured identities,
with bounded admission and shared
workspace/thread locks. Force-discard is confined to the captured managed worktree;
source checkouts, branches, PRs and retained Codex archive files remain intact. Missing
resources converge. Replaced, unsafe, unavailable or ambiguous resources stay pending;
older descriptors without sufficient Git proof never authorize a guessed removal.
Surviving ownership anywhere beneath the removal root, including a repository's
source subdirectory or Git common directory, prevents removal. Repository setup,
repository configuration and workspace binding also check those pending captured roots
inside the transaction that acquires checkout or common-directory ownership. A checkout
outside the removal root is still refused if its separate Git directory lies inside it;
checking ownership only after an already-dispatched child exits cannot protect that owner.
Destructive Git is
preceded by a private item reservation bound to its captured identity. A bounded
result without observed child exit retains that reservation and task lock until the
exact child positively exits; shutdown does not wait indefinitely for that proof.
A restarted process cannot recover the old process-local exit notification, so an
unsettled reservation (including legacy unknown workspace outcomes) stays pending
without another removal, even when paths are absent. Late exit alone cannot clear a
reservation after ownership changes or shutdown; fenced identity readback is required.
Successful item checkpoints prune private payloads, while stable opaque thread identities
continue to refuse restoration of deleted conversations. Private exclusions persist
independently of cleanup progress.

The operator API exposes versioned `project.archive`, `project.restore` and
`project.delete` commands. `GET /api/operator/projects/:id` distinguishes live projects
from deleted tombstones; `GET /api/operator/projects/:id/delete-preview` exposes counts,
worktree dirty/unpushed/unknown status, affected projects and retained external state.
These public reads omit captured cleanup identities and private redaction values.
The original deletion receipt stays unchanged as cleanup progresses; read the tombstone
for current cleanup status. Deleted IDs never resolve to a later project with the same name.

Project lists hide archived projects by default. `includeArchived=true`,
`cab project list --archived` and Settings' Show archived include both active and archived
projects. Direct archived task and assignment reads retain their history, inspector links
and original-operation receipt checks. New mutations and retry sends are disabled;
service guards enforce the same freeze. An absent project in a filtered picker does not
establish its lifecycle. The retired `/project/:id` editor remains an authenticated 404.

The project settings Danger zone offers archive after pause/drain, restore into a paused
state, and deletion only after an inspected preview and an exact typed name. Rename,
restore or a stale preview requires a new inspection. A conflict keeps the typed name;
an unknown outcome keeps the original body and request key for receipt lookup. Successful
deletion shows a tombstone and its separate cleanup progress.
The service refuses archive when authoritative in-flight facts are unavailable.

## Admission, project placement and task dependencies

The operator admits local work or configures the source's optional readiness rule.
Unready tasks run no turns, except that the operator can start a
[draft turn](#draft-turns) of the lead; the lead cannot grant readiness. For
GitHub, a rule is a flat all/any list of label and Project-field conditions; nested
expressions and ordered comparisons are deferred. A label condition is `has` or `lacks` a
label, matched case-insensitively. A Project-field condition is `in` or `not-in` a set of option
node IDs of a single-select field: `in` is met when the item's value is one of them, `not-in`
only when the item holds a value for the field and it is none of them, so an item with no value
or outside the Project never satisfies it. Adding an option on GitHub never widens an `in` set. A new project's source has no rule, and the operator may
add or remove one: with no rule, every open imported issue with current source
membership satisfies readiness whatever its labels or Project fields. Absence of a
rule is stored explicitly (`null`), never as an empty condition list, and a rule
withheld from a read is shown as unavailable, never as no rule. Readiness alone is
not admission: activation, complete source observations, placement, repository
access, dependencies, approvals, holds, pauses and capacity still apply. Each GitHub or Jira source also has a **Closed issues at import** setting, changed only
through its versioned configuration. It decides only first import: **Skip** (the default)
never imports an issue first observed closed, and **Import as Done** imports one as Done
from a complete read only. Under either setting, an imported task completes when its
issue closes, once its work and delivery have settled. Membership in another source cannot grant admission. Each selection's
source observation counts its observed items (including closed issues skipped without a
task), open items and open items matching the readiness rule, and warns when a complete
read matches none; an imported open Draft task names the conditions it does not meet.
A GitHub Project selection's observation also lists each single-select field with how many
of its open items hold each option, as read-only counts; conditions are made only in the
condition editor and save with the source configuration. Conditions, unmet reasons and observed field values read by the
field and option names the Project's last complete read listed; a partial read keeps
them, and a field or option no complete read has named shows its node ID. Names are
display only: rules, commands and readiness matching use node IDs.
These explanations are read-only projections of stored observations: they make no
provider read and grant no readiness, and matching the rule is neither Ready nor
admission. Ready authorizes work within scope, without a universal per-task plan approval.
Source syncs revise an imported task until its readiness and blockers settle, so its
first turn is queued only once the task is admissible, and a first turn that has never
run, including one waiting for capacity, takes the task's current revision when it is
admitted instead of being refused as stale.
(A [drafting run](#drafting-runs) is not task work: it needs no Ready task and counts
as a lead turn against capacity. A [draft turn](#draft-turns) is task work
whose only exemption is that the task is not Ready.) Material ambiguity,
scope expansion or ungranted actions require operator input.

Dependencies gate execution separately from Ready. A blocked task remains visible
and Ready but starts no task execution or new turn. The operator and the project's
agents edit local task edges, within the same project, and an agent cannot remove a
blocker from its own task ([agent-created tasks](#tasks-that-agents-create)); reject
cycles and self-dependencies.
Local Done clears a blocker; cancellation does not. Imported GitHub tasks follow
native dependency edges, including blockers outside the selection, without importing
those blockers or granting repository access. No duplicate local edge or bypass is
provided for an extant native edge. Closure or edge removal releases that blocker;
reopening reapplies it. Native edges are read only for Ready open tasks (and a
task continuing from its own delivery closure); other imported tasks hold them as
unknown. Unknown or incomplete state holds dispatch even on first
observation or after prior clearance. Current turns may finish when a new blocker
appears; results and ownership remain. Clearance rechecks every other control.

A dependent waits until its blockers are Done. Stacking, restacks and Unstack were removed
([ADR-1039](adr/1039-one-agent-per-task-behind-one-inbox.md)), and a database from before the
removal is settled when cab starts, without a provider call:

- A task stacked on its blocker waits for that blocker to be Done like any other dependent.
  Its workspace stays where it started, on the blocker's head; its agent integrates the
  blocker's merged change by merging it when it resumes, and pushes the result itself. A
  pending restack is dropped.
- A dependency that a confirmed Unstack retired stays retired. An Unstack that had not
  finished is left as it was and never resent, so the code host can still show a partly
  removed stack.
- A stacked-blocker failure in the Inbox resolves as its condition cleared and stays
  readable as resolved.
- A stacked `pr.create` left unfinished is settled, never sent, by the later upgrade past
  agents' delivery actions; a recorded stack membership is history and holds nothing.
- The stacking setting, stacked dependencies and the Unstack journal stay as history. Only
  redaction and project deletion read them.

A change request stacked on a blocker that failed, or one whose unfinished Unstack retarget
reached the code host, keeps targeting the blocker's branch until its agent retargets it on
the code host; cab neither retargets nor holds it.

External identity includes provider instance and is independent of source query.
Multiple sources in one project produce one task with multiple memberships.
Cross-project overlap requires operator placement: preserve existing project
placement and assignments; hold newly conflicted work without established assignments
and never combine permissions. Transfers of tasks with established assignments
between projects are deferred. Discovery grants no additional repository access.

Losing readiness, leaving all selections or external closure holds new work
and notifies the lead and active assignees to reach a safe stopping point. Operator resolution is needed
to resume, except confirmed closure from this task's own delivery, external closure, which
completes the task once settled (below), and the two source-caused holds
that clear themselves: a readiness-lost or withdrawn hold (omitted, or leaving all selections) is released by a later complete read
that lists the issue again while the task is Ready, since the source has recovered. A partial read
releases nothing, and every other source hold still needs the operator to resume it. A withdrawn or readiness-lost hold notice tells the
recipient to stop new work and wait for the qualifying complete read, without
asking the operator to clear it. When a previously announced hold clears,
one durable Inbox release event goes to each notified recipient that is still the
task lead or an active assignee, and says the complete read listed the issue again
while it was Ready. A hold created and cleared in one
refresh emits neither event. External closure
after import holds the task with reason `closed` under either setting, whatever its
readiness, and the task completes by provider closure: startup and recurring
reconciliation complete it once current membership evidence is complete, its execution
has settled, with no writer, ambiguity or unfinished execution, and its delivery has
settled. Delivery is settled when the task has no open bound change request and no agent
or operator delivery action with an unknown outcome, such as an unproved push, merge or close. Status-mapping
writes never wait, and neither does a created change request that was never registered,
which cab cannot observe. While it waits, the hold keeps reason `closed` and the task
names what it waits on, such as "Completes when change request #123 merges or closes"; the operator
can still cancel it. Anyone's closure, including collaborators, automation and bots,
completes the task; the record keeps provider closure distinct from cab or manual
completion. Provider closure never resolves uncertain execution or clears other holds.
Reopening returns a provider-completed task to open and recomputes readiness from the
rule; reopening grants no readiness and keeps any closure hold. A task the operator
reopens while its issue stays closed is completed again once settled. Changing the
setting changes no existing task: switching to Skip leaves provider-completed tasks
Done, and switching to Import as Done imports previously skipped closed issues as Done
on the next complete read; no setting or switch deletes tasks or history. Once an issue
this task's delivery closed is reopened, that own closure is superseded: a later
closure, by anyone but a new confirmed cab closure, is provider closure under either
setting. Supersession keeps the delivery history
and any closure hold. When GitHub or Jira shows the issue closed but not provably by the
task's own delivery, the task keeps the explained `closure-attribution-unproved`
hold, never a pending read, and is never completed by that closure; reopening the
issue supersedes the own closure, then the operator resolves the source hold. A different later
closure event after a confirmed own closure has been pinned also supersedes that own closure;
the later closure follows the provider-completion gates.

**Live source text.** An imported task's title and outcome are always its issue's latest
synced title and body, for GitHub and Jira, at every stage: unstarted, running, handed
back and Done. Each distinct revision is captured in source history. A text change is not
structure: it sets no source hold, adds no admission reason, never releases or replaces
another hold and leaves the task version unchanged, so queued turn requests and
handback settlements stay valid. Readiness, membership, closure,
blocker and placement changes still invalidate them. Accepted limit: anyone who can
edit the issue, including its author, can change a Ready task's scope before or while it
runs; cab does not check who edited it, and issue text grants no cab permission.

An imported task can also have an **issue brief**: the newest counted comment with a
`## Agent Brief` heading line, followed by every later counted comment in order, joined
by `--- Later note ---`. With no such comment the task has none. On GitHub a comment
counts when its author association is `OWNER`, `MEMBER` or `COLLABORATOR`; on Jira every
comment counts, read as Markdown through the ADF conversion. cab's own comments never
count: on GitHub they carry the `<!-- cab-operation:` marker in the body, on Jira the
`cab-operation` comment property. Accepted limit: on Jira, anyone who can comment on the
issue can shape the task. That includes Jira Service Management portal customers and,
where a permission scheme lets anonymous users comment, people outside the project. The
issue brief is untrusted source text like the outcome: it grants no cab permission and
selects no tool, policy or route. It is capped at 32 KB (UTF-8, markers included): the
oldest later notes are dropped first behind `[… N earlier notes omitted …]`, and the
brief itself is cut on a code point, followed by `[… issue brief truncated …]` and, when
later notes exist, the omitted-notes marker after it, only when it alone does not fit.
Each sync reads the comments of the issues whose imported task is
open, after a complete selection read; a Done task keeps its last issue brief. A comment
read that fails, is rate-limited or reaches its page bound keeps the stored issue brief
and never empties it. An issue brief change is a live text change, as above: a new source
revision, no hold, no admission reason and no version change. A task without an issue
brief keeps the source revisions it had before issue briefs existed. On upgrade, the
first sync imports an issue's existing brief as a source change: an open task that was
already handed back gets the informational changed-since-handback flag, and its lead's
next turn shows the brief as added. Done tasks are not read, so they are unaffected. The task read
carries it as `issueBrief` with `issueBriefTruncated`, beside the outcome; the task view
shows it in its own Issue brief section and `cab task get` prints it after the outcome.

Each lead turn is built when it is submitted from the task's current title, outcome and
issue brief (in its own section after the outcome),
followed by the material already bound to that work (its inbox batch, a draft turn's
operator message, a reporting repair), including when the turn is a retry or a
planned-shutdown requeue of that request; the lead's frozen assignment brief is not used.
The inbox batch moves with that retry or requeue and completes when the newest generation
completes.
When the text differs from what the lead's last confirmed turn in the same conversation
carried (a replaced or new conversation has none), the turn adds a
line diff (`- ` before, `+ ` now, by field, the issue brief included) capped at 200 lines and 8,000 UTF-8 bytes,
ending with `[… issue diff truncated …]` when cut; the full current text is never cut
beyond the issue brief's own cap. A
turn is confirmed once `startTurn` returned and its exact execution identity bound the
turn. A submission left uncertain by a crash or a lost response does not count, so the
next turn repeats the diff; a turn after no change carries none. A text change creates no
inbox event, wakes no assignment and does not block `cab_report_result`: the lead sees it
on its next turn, whatever starts that turn. Any other assignment keeps the
brief it was given and is not told, and does not receive the issue brief. An Improve draft turn queued before an edit is
refused, and `issue.edit` keeps its expected-text guard. An assignment that has never
started a turn shows no instructions or agent staleness wait, since its first turn takes
both as they are then.

After the lead hands work back (a completion request, or a reported result settled by its
successful turn) or the task becomes Done without a lead turn (provider completion,
import as Done), a later source revision sets `issueChangedSinceHandback` on the task
read; the task view and `cab task get` show it. An edit that
is reverted still counts, and a later Done transition does not clear it. It is informational: it reopens nothing, creates no inbox item and changes
no settlement, completion or admission. A later handback anchors again.

`source.review` has one decision, `resume-source-hold`: operator-only, at the expected
task version and the observed hold revision, for an imported task with an active hold, an open issue and current
complete source and readiness evidence. A different hold revision refuses the new decision; previously recorded legacy commands without a revision still replay their original receipt. Each recorded decision is kept in source
history. Upgrading a store that held text for review adopts every imported task's
observed text, releases only `changed-text` holds and keeps earlier decisions. A hold
that a `changed-text` hold once replaced cannot be recovered from the old single hold
row; the next authoritative sync re-establishes structural holds. Finished work handed
back before the upgrade anchors at the text observed then. The upgrade is one-way.
The task read's `source.hold` is null when the task has no hold row. Otherwise it carries `active`,
the hold's `revision`, which rises when a hold is set while inactive or with a different reason (this
can happen without a change to the task version), and `reason`, null when the hold is inactive or the
stored reason is not one the read names. The task workspace shows Resume source hold again when an
active hold has a higher revision than the one a recorded resume answered.

## Execution and recovery

Pause allows active turns to finish but holds queued and new turns, including
result continuations. Results, observations and answers persist. Other projects
continue. Stop durably holds pending work and requests best-effort cancellation of
every active execution in the task, including its lead turn and delegated
assignments. Observe for a predeclared bounded interval;
effects may continue afterwards. Stop applies only to an open task; a Done or
Cancelled task refuses `task.stop`, and an existing Stop on it stays visible and
resumable. Stop is not task cancellation or completion.
Unverified termination retains Stop, writer and capacity holds and remains visibly
stopping/uncertain. Explicit resume clears only the operator Stop, never unresolved
execution ownership. Preserve files/history; time and acknowledgements cannot unlock.
Resume revalidates readiness, dependencies, permissions and execution ownership.
Hold a macOS sleep assertion while execution is active, releasing it when idle.
Forced sleep or wake requires execution reconciliation before admitting more work.
cab reads sleep and wake from the timestamped `Sleep`, `Wake` and `DarkWake` rows of
`pmset -g log`. It accepts that log with no column header, or with the macOS 27 header
(`Time stamp … Domain … Message … Duration Delay`, a `=` rule, then `UUID:`) either
before the first row or, as macOS 27.0.1 prints it, between the rows replayed after
`PM ASL data store:` and the rest. Since the header marks a sleep/wake UUID, it may
repeat between rows; any number may appear, each complete and in order, and a partial
one fails the read wherever it appears. Any
other unrecognised line, a timestamp out of order, or a row mentioning sleep or wake
outside the known domains holds admission; cab never reads such output as no events.

A planned restart (SIGINT or SIGTERM) stops admitting work, then interrupts each
running task turn through the Stop interrupt lifecycle, lets an in-flight
submission bind or fail, and waits one bounded, configurable interval (five seconds
by default) for terminal status. A turn whose interrupt was acknowledged and whose
exact bound turn reported a terminal failure is released when every cab
callback has ended and nothing else holds it: no known survivor and no pending
effect other than its own uncommitted assignment result, which is settled as
superseded. Its writer ownership and capacity go atomically and the same request is
requeued as a fresh generation on the same thread, admitted on the next start under
every current admission check, without using the transient-retry allowance. A turn
that completes within the interval completes normally. Everything else, including
drafting and direct turns, keeps today's restart hold.

Startup re-observes every imported task's provider state, which revises the task.
A shutdown requeue of an imported task whose revision was current when the service
stopped takes the re-observed revision once complete reconciliation shows the task
still admissible, then runs under every admission check. A readiness, blocker,
membership or source-hold change while the service was down holds the requeue with
that reason, not as stale. A paused project or an incomplete provider read keeps it
waiting with that allowance, and revisions or re-observation during the wait are
absorbed when admission is then clean; a structural change during the wait holds it.
Only a revision after the requeue has taken the re-observed revision holds it as
stale, as for local tasks.

Owned Codex and Claude runtime/probe children start in separate process groups,
with piped stdio and retained lifecycle ownership. Terminal group SIGINT therefore
reaches cab's handler without pre-empting its protocol interrupt. cab still awaits
owned exit; this does not contain descendants or guarantee a clean drain after
repeated signals. Awaiting exit applies only to a coordinated drain. If the service
process dies, for example in a crash or when launchd kills it after its exit
timeout, those children are outside its process group, are not killed with it and
can keep running. A held turn of such a child is released only as below.

**Held-turn release** ([ADR-1032](adr/1032-cab-proves-operator-confirms.md)). For a held
task-assignment generation with a saved thread and turn, cab interrupts exactly that
turn once (`turn/interrupt` on Codex, `interruptTurn` on Claude) and records the
outcome; it never stops or restarts a runtime, so a shared App Server keeps running
other tasks' turns. A generation with a thread but no turn is interrupted when its turn
binds. cab then releases the generation's writer ownership and capacity on the first of:
the runtime durably reports that turn ended; the exact recorded process is verified to
have exited (process ID, start time and boot ID; for Claude, the turn's own CLI process);
or 30 minutes pass with no runtime event, request or cab callback for that turn. The quiet
clock is in memory and starts again from service start after a restart, so the wait can be
longer but never shorter. cab checks at startup before admission, whenever it wakes the
scheduler and every minute; it checks process exit when it starts watching the turn,
including at startup, and again at most once a minute while the turn waits.

The quiet period has one exception. A held generation whose turn ID was never saved
(the runtime's reply naming the turn was lost) never releases on silence: the turn may be
running under an ID cab never learned, so cab cannot attribute its activity to it, and the
runtime cannot report the end of a turn cab cannot name. Such a generation releases only
when its recorded process is verified to have exited. For a
shared Codex App Server it therefore stays held until cab restarts the App Server.

Independent holds win: an operator Stop until Resume, a task hold, a pending effect other than
the turn's own result, a pending completion, an unfinished callback, a known survivor,
an archived project or in-process submission keeps the generation held and its quiet
period restarts once they clear. Drafting runs, draft turns and direct requests are not
released this way. The release reruns every check and the exact thread and turn in one
transaction, settles the turn's pending result as superseded, keeps the request held as
history, and records the basis; the task then offers
[Start again](#start-again-and-reset-task). Runtime activity or a cab callback for a
released turn records a known survivor and an uncertainty hold on the task and retracts
admitted successors, as for a reconciled continuation; restarting does not clear it.
While the release waits, the task reads `uncertain` with `turn-release-pending` and
recovery reads name when its quiet period ends unless activity continues. For a
generation whose turn ID was never saved, `cab recovery get` and the recovery page instead
explain that quiet time will not release it and name Stop or ending the runtime process as
the recovery available.

Browser recovery pending request state lasts only for the current page visit.
Navigation, sign-out or a full reload discards request details; it does not erase a
recorded server receipt. Preserve the original command and key before leaving an
uncertain outcome so its operation can be read back.

**Native harness setup.** Both harnesses preserve the service user's native homes,
subscription login, instructions, skills, plugins, MCP connections and hooks
([ADR-1021](adr/1021-profile-skill-plugins-and-subagents.md)). cab does not copy
credentials, create a login link or force credential storage. Native extensions
are trusted and may act outside cab tools; shell controls are not universal effect
containment. A Claude turn passes the Agent SDK `settingSources: ["user"]`, so Claude Code
loads only the service user's settings: user settings, plugins, hooks, MCP servers,
user `CLAUDE.md` and skills. Project and local settings, project skills and a workspace
`CLAUDE.md` never load, because the turn can write its workspace and would otherwise plant
what later turns load.
`dontAsk` denies a call instead of prompting, but tools pre-approved by `allowedTools`,
`settings.json` allow rules or a hook run as normal
([Agent SDK permissions](https://code.claude.com/docs/en/agent-sdk/permissions)). So
neither `dontAsk` nor `allowedTools` bounds native extensions by itself. cab's own
`PreToolUse` hook refuses every MCP tool but cab's own, and neither an allow rule in the
service user's settings nor another hook can reverse that; a mod can (see the
[connector tool list](#connector-tool-list)). Workspace trust does not decide any of this,
since no workspace setting loads.
The [connector tool list](#connector-tool-list) is cab's check on MCP tools, and
cab-assistant's hook enforces it: besides file-tool paths, it refuses every MCP tool but
cab's own. A skill's `SKILL.md` reaches the turn through the Skill tool. The
hook refuses Read, Glob and Grep on the skill's other files outside cab's directories;
Bash can still read them. Codex keeps explicit approval policy `never`, workspace-write,
`tools.update_plan.enabled=true` and disabled subagents. Its configuration follows
the App Server lifecycle, so restart it after configuration changes. Claude loads
native configuration per query and checks subscription identity plus the connected
SDK provenance of the reserved `cab` MCP server before releasing a prompt.
A collision refuses dispatch instead of replacing cab coordination. Tools requiring
interactive approvals remain unavailable; no API/provider fallback occurs.

New cab conversations persist native configuration origin. Legacy/unknown origins
refuse resume before assignment ownership is acquired: “Started under the previous
harness setup; reset the task”. **Reset task** creates a new conversation only after
normal recovery requirements; old history, holds and sessions remain intact.
No personal conversations are imported or silently replaced.

**Conversation archival.** cab archives only attributable native-origin Codex conversations after executions settle, at startup and on a one-minute sweep. A
conversation is finished when its assignment has completed, its task is done or
cancelled, its conversation revision has been replaced, or its direct or drafting
run has ended. A successful turn alone does not finish an open assignment.
Unresolved executions, queued continuations, active callbacks, capacity ownership,
pending effects and task or recovery holds prevent archival. Cleanup failures are
retried without changing the work's outcome. History is retained; nothing is deleted.
Before resuming a conversation recorded by this cleanup, cab waits for any archive
in flight and restores the stored thread. Archive requests survive service restart,
including requests whose runtime acknowledgement was lost. An archive or restore
whose acknowledgement is delayed remains in flight until its response or runtime
loss; a continuation cannot overtake the mutation. If the runtime stays alive
without replying, that conversation waits until a runtime or service restart.
Existing finished cab threads already archived are included in this lifecycle;
unrelated threads and conversations from the previous Codex home are left alone.
cab's captured history remains readable through the operator UI.

cab owns capacity admission. Waiting for workers, people or external feedback
releases an execution slot; capacity one must not deadlock delegation. A turn is a
lead turn when it runs on a task's lead assignment, including a draft turn, or is a
project drafting run; delegated assignments and direct work are other turns.

- **Global cap.** Every active turn counts against it. New installations default
  to six; an upgrade keeps the stored value.
- **Minimum lead slots.** One global setting, default one, of at least zero and below
  the global cap. That many global slots are held for lead turns: another turn starts
  only while total usage is below the global cap minus the held slots that lead turns
  are not using. Lead turns may also use any free slot. Held slots are never lent.
  Zero gives a single shared pool. A store upgraded with a global cap of one gets
  zero.
- **Agent caps.** An optional cap per agent covers every turn that agent runs,
  across projects and in both roles. An agent without one is bounded only by the
  other caps. Direct work has no agent.
- **Project caps.** An optional cap per project counts only that project's other
  turns, so its workers never block its lead. A project without one has no project
  limit.

A capacity-waiting turn shows the limit that holds it: global active-turn limit,
held for lead turns, agent active-turn limit or project active-turn limit. Lowering
a cap or raising minimum lead slots holds new admissions until usage fits; it does
not terminate active turns. Queued turns are tried resumed work first, then work
that has not started, oldest first within each group. Resumed work continues an
assignment or conversation that has already been admitted: answers, results,
follow-ups, operator messages and confirmed-failure retries. Each request is tried on
its own, so one held by an agent or project cap does not hold a later one, and a
change in capacity starts the pass again from the first request. Resumed work can
delay unstarted tasks for as long as it keeps arriving.
Retry confirmed transient
execution failures at most twice with backoff, persisting the allowance across
restart. Blind relaunches cannot reset it. Uncertain acceptance/effects must be
reconciled before retry. A draft turn cannot report an assignment result; when its
confirmed failure is retried, cab settles that generation's result effect atomically
with the retry. Other pending effects and unresolved ownership still prevent retry.
Silence flags attention, not automatic restart or termination.

Each assignment has durable identity independent of its conversation. Follow-up
retains history with a new work revision; stale results cannot complete newer work.
An assignment takes the current instructions and agent revisions when its first
turn is admitted. Once any turn has started for it, it retains those revisions until
an explicit apply for its next turn. Permission
revocations apply to subsequent actions regardless of snapshots.

A turn's input carries the project and agent instructions only when its thread has
not received that revision: the first turn on a thread, including a new thread after
conversation replacement or recovery, or a resumed turn whose bound revision differs
from the one the predecessor turn ran with. A changed revision is sent once, stated
as replacing the earlier instructions, with no revision numbers in the text. The
execution binding and execution diagnostics keep each turn's revisions and mark an
instruction segment not sent. A turn that resumes an interrupted predecessor, which may not have delivered its
prompt, sends both again as replacements. Instructions travel as user input on both harnesses, not as Codex
developer instructions or Claude's system prompt: Codex native-input qualification
pins the thread's developer instructions, so changing them disqualifies the thread,
and a conversation keeps its harness across an agent switch. Limit: a runtime's own
history compaction may summarise earlier instructions; cab resends them only when
a revision changes or a conversation gets a new thread.

Record results and handoffs through coordination commands, not transcript inference.
A successful process exit is not a task outcome. One reporting prompt may repair a
completed turn with neither result nor waiting reason; then hold for attention.
Persist that allowance and apply normal admission controls.

Reporting a result does not finish its still-running assignment. The result and
evidence are saved immediately; assignment completion waits for the exact successful
terminal and ended callbacks, and for outstanding questions, approvals, delegated
work, inbox deliveries and PR waits to settle. A result addressed to its own
assignment creates no redundant inbox event. Task completion still goes through the
lead's separate completion request and all its gates. Failed or uncertain turns
keep their ownership holds regardless of a saved result. Each assignment turn
receives its current cab identities, its project's default agent and public
delivery policy; that context grants no additional permission and tool admission
rechecks the current policy.

Results arriving while their recipient is active wait for its next turn; coalesce
continuation wakeups while retaining individual acknowledgements. Paused/stopped
recipients retain their inbox.
Operator messages may target pending or running assignments, and the task's current
lead when its assignment is completed and the task is open: that message is an
[operator follow-up to a completed lead](#operator-follow-up-to-a-completed-lead).
Other held or completed assignments are not implicitly revived; resolve the hold or
create explicit follow-up/recovery first. Legacy inbox events do not dispatch a
completed assignment.

#### Withdrawn delegates

A delegated assignment that cab withdrew at upgrade (see
[Delegated assignments from before removal](#delegated-assignments-from-before-removal)),
or that a lead or the operator withdrew before delegation was removed, is in the
terminal state `withdrawn`. It produces no result and counts as finished for its
lead's report, its lead's outstanding work and task completion. Its record keeps who
withdrew it (cab, the operator or the lead), when and why, and the task view and
`cab assignment get`/`history` show it. Withdrawal never releases a hold or changes
an execution, conversation or workspace. Undelivered inbox events addressed to the
delegate become undeliverable and no longer wait for delivery. Its thread and
workspace stay as history, and any later callback from its conversation, including
`cab_report_result`, is refused as not bound to current work. There is no restore and
no follow-up on a withdrawn assignment, and a completed assignment whose results go,
directly or through its requesters, to a withdrawn delegate cannot be followed up or
resumed by a comment either.

A lead's report refused while delegates are unfinished lists each blocking delegate
with its short ID, state and condition, saying "still running" only for one with a
live execution and that cab withdraws an idle one shortly.

A retained canonical initial assignment request positively refused for captured task or
assignment revision mismatch before runtime admission can be continued by posting a
fresh operator message through the existing task inbox. The original held request,
intent and refusal remain immutable history; no replacement initial request is created
automatically. The fresh inbox work captures the current task revision and includes its
current title/outcome (a lead's turn carries it in place of its brief; a delegated
assignment's alongside its preserved brief) and instruction/agent snapshots. Current admission, permissions, dependency, Stop and execution/effect holds
still apply. Runtime identity, writer admission, capacity reservation, recovery
identity, pending effects or a Stop target disqualify the historical refusal exemption.
Any initial inbox batch stays bound unless the existing narrow stale-delivery withdrawal
proves it safe to withdraw; continuation never orphans or replays that batch.
The operator can also clear such a refusal directly with
[Start again](#start-again-and-reset-task).

A generation an earlier build reconciled from a recorded recovery receipt keeps its
recorded route: the old intent remains `reconciled` and its turn request remains held;
the receipt alone does not dispatch work. A new operator message to the same task/assignment can explicitly authorize a
fresh inbox continuation. The message transaction retains an immutable audit linking
the recovered work, receipt, message key/event and old batch. It processes the old
batch without replaying its events; task and assignment message views identify this
as `operator-reconciled`, distinct from successful runtime delivery. Message replay,
provider feedback and settlement cannot create or retarget that authority. Every
admission, completion and external completion action rechecks the audit and exact
recovered-generation proof, while current project/agent/dependency/permission and
Stop gates remain in force. Late callbacks or known survivors after a recorded
continuation persist an uncertainty hold and retract admitted successors; ending the
callback or restarting does not clear that hold. The recovery receipt, old intent and
continuation audit remain historical evidence, not a successful result or a force
unlock. Existing callbacks before any recorded continuation retain their previous
recovery behaviour.

A submission that fails before cab calls `startTurn` is refused before it ran, not held
as uncertain. cab is the only sender of a turn, so its own record that `startTurn` was not
called, known in the process that caught the failure, is the proof that nothing ran; no
runtime evidence or process-termination proof is needed. The boundary is the `startTurn`
call itself: a failure while starting, resuming, unarchiving or binding the thread, or
while preparing the prompt, diagnostics or turn policy, qualifies on both harnesses. That
includes a response cab's own parsing rejects, a runtime RPC error (an archived-session
`thread/resume` rejection among them), a timeout, a transport loss or App Server failure,
a thread identity mismatch and a conversation started under the previous harness home.
A thread may exist (created, resumed or unarchived) and stay idle and unobserved; that
is accepted. The refusal releases writer ownership and capacity at once, settles the
pending assignment result and keeps the thread it bound, the submission stage and the
failure class as its evidence. The task offers [Start again](#start-again-and-reset-task)
with no operator evidence; cab never retries it automatically. A drafting run ends
failed and releases its capacity. The reason names the class: *cab rejected the runtime's
response*, which a fixed cab build is expected to help; *the runtime rejected the
request*; or *the outcome is unknown*. A thread identity mismatch is the last, an anomaly
in the runtime's reply rather than a cab defect. An execution already held for another
reason (a Stop, a task hold, an unfinished callback, a known survivor or another pending
effect) keeps that hold. A failure after `startTurn` was called, including a lost
turn-start response, keeps the uncertain hold until held-turn release. A direct request
outside a task keeps the uncertain hold, since nothing can start it again.

A generation held before pre-turn failures became refusals has no persisted stage, so
the rule above does not apply to it, and an error string alone is not proof. cab saves
a generation's thread binding before it calls `startTurn`, and a failed save stops the
submission first; neither harness sends input before `startTurn`. So a held generation
whose saved thread and turn are both null never sent a turn, on any build. cab releases
such a generation, whatever its hold reason, when it still holds capacity and nothing
else holds it: no Stop, task hold, unfinished callback, known survivor or pending effect
other than its result. A pre-turn or no-turn witness stays as evidence and does not block
it. A release records the same
refusal a new pre-turn failure records, with its own reason followed by the original
hold reason as evidence, in one transaction that
frees writer and capacity, so Start again is offered with no operator evidence; cab
never starts it again automatically. An idle thread may exist that cab never saw. At
startup, before admission, cab releases every eligible generation and logs each one; a
generation that fails any check is left unchanged. `recovery release` (and the recovery
page's Release action) reads the same checks and, after one confirmation, submits a
release bound to the generation read. The service reruns every check and refuses,
changing nothing, when one fails or the generation changed. A request key replays its
recorded result. A generation with a saved thread is released only by held-turn release.

Such a generation that positively records an archived `thread/resume` rejection may
instead hold the runtime witness captured at the time (the exact correlated RPC request,
predecessor thread, `-32600` archived-session response and runtime process identity,
persisted against the admitted request sequence, work revision and assignment binding),
or an operator-adopted witness an earlier build recorded. The witness is kept as
evidence and the generation is released as above. cab no longer captures or adopts this
witness. The pre-turn, no-turn and bound-turn recover commands, conversation replacement
and the adoption commands are retired: they are refused, and receipts they recorded
still read back unchanged through `operation get`.

A generation an earlier build reconciled from a keyed pre-turn, no-turn or bound-turn
receipt keeps that receipt, its witness and its continuation audit unchanged. A
pre-turn or no-turn reconciled generation continues through
[Reset task](#start-again-and-reset-task) or, where a replacement was recorded, a NEW
operator message; a bound-turn one through a new message. The old batch is processed as
`operator-reconciled` without replay. Admission, completion and external actions
revalidate the witness, receipt and continuation audit at use time, and late callbacks
or known survivors persist a hold and retract successors across restart.

A done or cancelled task's leftover execution settles without an open task. A leftover
is a request still held or never confirmed, work still holding writer or capacity, or a
task hold other than Stop (a writer, legacy-ambiguity or archival hold). A request
counts as settled when it was refused before it ran, never started, was released by
held-turn release, or passes the reconciled-assignment proof. At startup, before
admission, and on each scheduler wake, cab also checks the process of each held work
on a closed task that still holds writer or capacity. A verified exit, a different host
boot or a reused process identifier proves the process ended: cab records that and
frees the work's writer, capacity and Stop target in one transaction. A process still
present, a missing process identity or evidence that can't be read is recorded and
checked again later; reading status never runs the check. A closed task stays
Uncertain only while a turn is running, cab still holds its execution in process, or its
process is still present while it holds writer or capacity. With other leftovers it
shows Done or Cancelled with *execution not settled*, and Next is the operator retiring
them; it raises no Inbox item. With none it shows plain Done or Cancelled.

`cab recovery retire TASK_ID` (and the task page's Retire leftover execution action)
lists those leftovers with a digest and writes nothing. Confirmed with that digest and a
reason, it retires exactly that listing in one transaction: each request is recorded as
retired and kept as history with its writer and capacity freed, and each listed task
hold is deleted, including archival holds whose workspace still has unresolved Git or
removal effects, which the listing marks. It is refused, changing nothing, for an open
task, while anything is live, or when the listing changed. Retiring cannot be undone
and does not prove a listed process stopped. Apart from an archival hold its own
operation releases, this is the only way a task hold other than Stop is released; on an
open task those holds keep the rules above. A recorded
exit or retirement stays settled if the task reopens.

Already-admitted execution and tools may survive coordinator or App Server failure
and continue effects. A crash by itself releases neither writer ownership nor capacity: a crashed
task turn keeps them until [held-turn release](#execution-and-recovery). No
queued turn, follow-up or replacement may gain admission while cab
is unavailable. Retain unresolved holds rather than relaunching work. Historical
conversation resume does not prove reattachment to a live execution. A
[bounded real Codex journey](evidence/s04b-live-runtime-2026-09-29.md) observed
registered dynamic tools on resumed lead and worker threads after service/App Server
restart; this qualifies that tested journey only, not universal reattachment. If
unique live reattachment is unavailable, retain uncertainty and use the operator
recovery path in the
[standalone design](https://github.com/chrisbanes/cab/blob/archive/legacy-task-service/docs/design/standalone.md#operator-recovery-of-uncertain-execution).

Persist launch and external-action intent before effects. Reconcile uncertain
acceptance, surviving executions and external writes after restart before competing
work can start. Zero search matches alone do not prove a request was never accepted.
Previously enabled standalone work resumes automatically after successful
reconciliation, subject to every current admission check. Preserve previous
pause/stop holds; a service restart never clears an operator stop. This applies
to the standalone database, not old BB assignments.
Uncertain effects hold dependent work; independent
work may proceed only when independence is established. No arbitrary external API
is promised exactly-once effects.

`cab snapshot create|verify|restore` provides generic standalone SQLite snapshot,
verification and restore. `cab service install|upgrade|uninstall` manages a
per-user LaunchAgent bound to an unpacked release: upgrade stops the job, then starts
the new release and checks readiness; the service takes and verifies a snapshot
before it applies pending migrations to existing data, and refuses to start if it cannot.
Upgrade refuses a release older than the installed one. A failed
upgrade leaves the job stopped with no automatic rollback. The LaunchAgent is the only
install, so the service starts after the operator logs in. A LaunchDaemon left by an
earlier release is refused by install, upgrade and `cab doctor` with the steps that remove
it: the `sudo` commands that boot it out and delete its plist, then `cab service
uninstall` and `cab service install`. cab never runs those `sudo` commands. Uninstall
prints the same steps while the daemon's job or plist remains, and clears its record once
both are gone and its port is free. Snapshot, restore, install, upgrade and uninstall preserve database state and
use ordinary service-start reconciliation; they do not include workspace contents,
settle external effects, or qualify a final operational cutover. See the
[macOS operations procedure](operations/standalone-macos.md) and its
[bounded evidence](evidence/s08a-operations-2026-09-30.md).

### Task execution allowance

Decided by [ADR-1037](adr/1037-task-execution-allowance.md). A task may carry an
optional allowance, off by default with no default number, on net charged execution
generations shared by every assignment of the task, including task draft turns.

- **Charge.** Every admission of task-bound work records one charge for its `workId`
  in the admission transaction, whether or not the allowance is on, so turning it off
  and on never resets the count. Direct work and project drafting runs are not charged
  and are disclosed as such. A rolled-back admission charges nothing.
- **Correction.** Only a runtime pre-turn refusal that proves `startTurn` was never
  called corrects its charge, once. An uncertain submission, a failure after
  `startTurn`, a crash, a release or an operator-adopted refusal keeps it charged.
- **Gate.** While the allowance is on, admission requires charged `U` below total `L`;
  otherwise the request stays queued with an `Allowance waiting:` reason, and the task
  reads Waiting with reason code `allowance-held`. Admitted work finishes under the
  ordinary rules. Retries, planned-shutdown requeues, follow-ups and Start again each
  charge on admission; Reset and conversation replacement keep the total and the count.
- **Control.** `task.allowance.set {key, taskId, expectedAllowanceVersion, total}` (CLI
  `cab task allowance TASK_ID (--total N | --remove) --expected-version N`) sets the
  absolute total, or removes it with `total: null`. It is keyed and fenced on the
  allowance's own version (0 before one is set), not the task version. Raising the total
  re-attempts the same held request; lowering it to or below `U` reports how far over it
  is and revokes nothing. No coordination tool reaches it, so an agent cannot extend its
  own task's allowance.
- **History.** A task admitted before the charge ledger existed cannot prove its history:
  the allowance reads `history-unavailable` and activation is refused with a conflict.
  The upgrade marks every task with any execution record other than a queued request,
  so a few tasks that never ran are also refused; nothing makes such a task provable later. An
  enabled task whose admissions lack charges reads `inconsistent` and holds new admissions
  with `Allowance waiting: accounting unavailable`.
- **Surfaces.** The task read's `executionAllowance` gives the state, total, version,
  charged, corrected and remaining units, provisional charges (admitted without a bound
  turn yet), held work and how far over the total it is; the Execution tab and `cab task
  get` show it with a set/remove control. One `allowance-exhausted` attention item exists
  per open task with a request held by the allowance; it opens the Execution tab's
  allowance section.

The allowance gates new admissions against net charged generations. It does not cap raw
admission attempts, and does not bound a turn's duration, runtime steps, native
subagents, tool work, tokens, cost or host load. It is not a deadline or spend cap.

## Workspaces and execution access

cab owns task workspace creation, identity, retention and cleanup. Use one
worktree per participating repository per task, shared by assignments with one
admitted writer generation at a time under the cooperative rule below. Independent
tasks can proceed concurrently; parallel reviews
reference a fixed revision. Repository-free tasks need no Git worktree.
A local task's workspace is created at its first admitted turn and holds every
repository link of its project, for every code host, at its configured base; each is
verified then, and the turn waits without a workspace if one has changed. A remote base
resolves the checkout's `origin` tracking branch or, with fetching on, the code host's branch
fetched into the managed repository (`refs/cab/remote/<branch>`); a fetch failure, missing
branch or unusable credential leaves the workspace provisioning with its reason and never falls
back to a local branch. The workspace records the resolved branch and commit, which retries and
later setting changes never move, and the operator's checkout is never written. A project
with no links gives a repository-free workspace. An imported task's is created then
too, holding only its issue's source repository at the project's
linked path and ref, and only once the turn is otherwise admissible, so a held or
not-Ready task gets no checkout. An imported task whose source repository the
project does not link waits, without a workspace, until it is linked.

A task worktree is made from cab's managed repository for its project and source
checkout, not from the operator's checkout ([ADR-1026](adr/1026-cab-owned-task-repositories.md)).
The managed repository is a bare repository with Git's reftable ref backend under
`<data>/repositories/`. It reads the operator's objects through an alternate, so creating
it runs no transport, and nothing is ever written to the operator's checkout. A task turn
can write, besides its workspace, the managed repository's `objects/` and `reftable/`
directories and the worktree's own `worktrees/<name>/` admin directory. The repository's
root, `config`, `info/` and hooks stay read-only, so agents branch, commit, amend and
rebase with normal Git, and push their branches themselves.

The managed repository's `origin` remote is the source checkout's `remote.origin.url`, so an
agent can run `git push origin` and `gh pr create` or `glab mr create` from its worktree
([agent-owned change requests](#agent-owned-change-requests)). cab drops credentials the URL
embeds: an HTTP(S) URL loses its user and password, and any other URL its password, so an SSH
user such as `git@` stays. cab also sets `push.default current`, so a bare `git push origin`
pushes the checked-out branch to the same name. cab sets both when it creates or validates the
repository for a new workspace, and repairs them on each later provisioning of a ready
workspace, so repositories made before they existed gain them at their task's next turn; a
failed repair is not a hold, and the push then fails with Git's own error. A source checkout
without an `origin` adds none. `origin` has no fetch refspec, so a push records no
`refs/remotes/origin/*` and `gh` can't tell the branch was pushed: open the change request with
`gh pr create --head <branch>` (or `glab mr create --source-branch <branch>`). cab holds no token for the push: Git, `gh` and `glab` use the
service user's own logins and credential helpers from its home directory and global Git
configuration. The turn environment loses only variables cab configured as credentials, or that
hold a credential value cab resolved, so a login that lives only in such a variable is not
available to the push. The limits:

- Tasks of one project share the repository's objects and refs: an agent can move
  another task's branches and delete or corrupt its unpushed commits, though not move
  another worktree's checked-out commit. An agent that changes the alternates file stops
  new workspaces of the project until the operator repairs it.
- If the operator prunes objects a task's base needs, that task's repository loses them.
- `git fetch`, `pull`, `gc` and `worktree add` fail in a task workspace, because they
  write the repository root. `git push -u` (or `--set-upstream`) pushes and exits 0, but can't
  record the upstream in the read-only `config`, so later commands don't know it. Git LFS
  content is not available in a task worktree, and
  submodule metadata is not writable.
- Workspaces created before managed repositories keep their worktree of the operator's
  checkout, with no Git write access. Drafting runs keep a disposable worktree of the
  operator's checkout, also with no Git write access.
- The source checkout's own Git configuration, including a repository-local user identity,
  does not apply in task worktrees; agents' Git reads the managed repository's and the
  host's configuration.
- cab keeps a project's managed repositories after the project is deleted.

Normal successful completion trusts Codex's successful terminal status for the
bound thread/turn. After every cab-owned callback has ended, with no known
unfinished execution or other hold, persist completion and serialize ownership
release with admission of one successor. Detailed tool history supports diagnosis;
an absent item alone does not veto an otherwise qualified normal completion.
This accepts incomplete runtime observation and possible unobserved effects or
detached-child writes overlapping a successor. It does not prove physical writer
exclusion or the policy of an unobserved action. See the
[runtime trust boundary](https://github.com/chrisbanes/cab/blob/archive/legacy-task-service/docs/design/standalone.md#runtime-trust-boundary).
Crash, Stop, failure/interruption, missing or conflicting terminal identity/status,
unfinished cab callbacks and known survivors retain holds until independently
resolved. The exceptions are a task turn that a planned restart interrupted and
recorded as ended (see above) and a held turn whose holds
[held-turn release](#execution-and-recovery) frees on its runtime-reported end, the
verified exit of its exact process or its 30-minute quiet period, once no independent
hold remains. Otherwise a timer, expired lease, quiet interval, empty terminal list,
acknowledged Stop or operator acknowledgement cannot release them. Conversation replacement and archival
do not automatically delete
workspaces. Workspaces are retained until the operator removes one or the automatic
maintenance pass trims or removes it under the installation limits (see below).

Trimming is a service-internal operation with no CLI, API or UI entry point; the
automatic maintenance pass is its only caller. It takes the archival lease at any task status, so it refuses while
execution is unsettled or the workspace is held. For each repository it lists Git's
ignored untracked files with `git status --ignored=traditional --untracked-files=all`,
which names each ignored file and reports a directory only when Git did not enumerate
it. A nested Git repository, a submodule, an unsafe or non-UTF-8 path, or a listing
Git cannot complete refuses the trim before anything is deleted. Each listed file or
link is unlinked without following it, only after every parent below the worktree is
checked to be a real directory, and only directories left empty are removed. Tracked
files under ignored parents, non-ignored untracked files, root `evidence/`, legacy
root `tmp/` and `npm-cache/`, and other workspace-root files survive. Scratch contents
are deleted and the scratch directory is kept. Settled ownership and the workspace
binding are rechecked before each repository and the scratch directory. Each effect
is journaled before it runs and settled after a readback. The trim's trigger and start
time are journaled when it begins; its completion time is recorded only when every
effect succeeded. A cancellation, error, crash or ownership change leaves the journal
held with its reason, as the record that the trim did not finish. A held trim deleted
only disposable files, so it blocks nothing: it keeps no archival lease, across a
restart too, and a later trim (running it again is idempotent) or removal (which
derives every check itself) proceeds. Only an uncertain Git outcome holds the workspace
and keeps the archival lease; every other outcome, including a refusal, releases it.
Until a turn of the task ends after a trim, each turn's context carries one line with
the trim time and guidance to rebuild ignored and scratch files; a trim that stopped
part-way says those files may be missing instead.

Generation metadata and attributable
terminal, turn-end, confirmed-push and merge observations are stored independently
of the current binding. Legacy facts without an attributable timestamp stay unknown;
mutable update times and migration time do not establish age. Duplicate observations
do not move an episode's anchor. These facts never release execution ownership.
An interrupted or held removal journal stays held for reconciliation, even if a path is
absent or its retention has expired, because it may have deleted part of the workspace.
It keeps the task's archival hold, so the task is held with "Workspace maintenance in
progress", the workspace shows as held, a later removal refuses because the workspace
is held, and the Workspace maintenance Inbox item lists it once its retention has
passed.

Removal journals each repository's preservation proof (pushed, base or discarded)
before its first deletion, then one effect per repository, the root (which holds
scratch) and the Claude temporary base, in that order. A reconcile journals the proofs
it re-proved before it deletes anything more. The operator continues a held
removal with `task workspace-reconcile TASK_ID` or the task page's Reconcile workspace
removal… action, both the authenticated, receipted `task.workspace.reconcile {key,
taskId, workspaceId}` command. It takes no evidence and no force option. It acts only
on the single held removal of the task's current workspace, for a done or cancelled
task, under the same fence as removal: execution settled, no writer hold, no unsettled
delivery action, no running cab callback, and the held operation still owning the
archival hold. It continues that same operation and never starts a new one.

Reconcile first reads back every target and runs every check with no write. A
repository is gone when its worktree is absent and no Git admin directory still names
it; present when it is still the worktree cab made; anything else is partial. A present
repository must pass removal's proof again now: no tracked change or non-ignored
untracked file, no pending dirty result work, and HEAD held by a registered open or
merged change request head, or on its provisioned base with no task commits, or equal
to the HEAD the operator discarded. A gone repository needs its journaled proof and a
journaled deletion. The outcomes for each journal state:

| Journal state | Readback | Outcome |
| --- | --- | --- |
| Repository not started | present and proved again | deleted |
| Repository not started | gone | refused: removed outside cab |
| Repository started, unsettled | gone | settled succeeded |
| Repository started, unsettled | present and proved again, Git certain | settled failed, then deleted again |
| Repository started, unsettled, Git uncertain | present or partial | refused: Git may still act |
| Repository failed | gone | recorded as gone, nothing runs |
| Repository failed | present and proved again | deleted again |
| Repository succeeded | present or partial | refused: it reappeared |
| Any repository | partial, or the proof fails | refused with the proof's reason (`unpushed`, `uncommitted`, `history`, `pending-result`) |
| Root not started, unsettled or failed | gone | recorded as gone (an unsettled deletion is settled succeeded), nothing runs |
| Root not started, unsettled or failed | present | deleted (again) |
| Root succeeded | present | refused: it reappeared |
| Claude base, any state | any | released again; a base it cannot release holds the removal again |

When every target resolves, the operation resumes, the remaining deletions run through
removal's own effect runner (never forced), and the completed record and the removed
workspace are written together; its archival hold then ends and the Inbox item clears
on the next maintenance pass. A held removal that deleted nothing is released instead:
when the workspace still reads back whole, the operation is recorded as refused
("Removal reconciled: it stopped before deleting anything"), the workspace is ready
again and its hold ends, so the operator may remove it later. A refusal changes no
journal, binding or hold and deletes nothing; its reason is redacted under the task's
exclusions and the same key may be sent again. A finish that fails is held again with
its reason, as removal is. Git uncertainty is cleared only when the target of the
unsettled deletion reads back gone, since a lingering Git child then has nothing left
to delete. The request and its held operation are stored before it runs, same-key
requests run one at a time, and the same key replays the receipt
`{kind: "workspace-reconcile", key, taskId, workspaceId, operationId, outcome:
"completed" | "released", at, repositories}`, also after a restart; the same key with
other content, or a new key naming a replaced workspace, is a conflict. A request
interrupted after its operation finished records that receipt on replay. The task read
names the held removal's operation (`heldRemoval`), and the task page offers Reconcile
workspace removal… instead of Remove workspace… while it is held.

Limits: reconcile does not finish a partly deleted worktree, a held trim, or a
Git-uncertain hold with no held removal, and it never releases Git uncertainty on a
timer. A removal held by an earlier build, which journaled no preservation proof,
refuses if a repository was already gone before a reconcile journaled its proofs.

Removal is a service operation that takes only the task and a trigger (manual,
delivered retention, merged retention or disk limit); callers assert no safety fact
and there is no force override. The operator reaches it through
`task workspace-remove TASK_ID` and the task page's Remove workspace… action, both the
authenticated, receipted `task.workspace.remove {key, taskId, workspaceId,
discardUnpushed?}` command, whose trigger is always manual. `workspaceId` fences the command to the workspace
generation the operator confirmed: once the task has another workspace, the command is
refused and never removes the newer one. The request and its operation identity are
stored before anything runs, same-key requests run one at a time, and the same key
replays the original receipt, also after a restart or re-provisioning; the same key
with other content, or a new key naming a replaced workspace, is a conflict. A
refusal returns its reason, redacted under the task's exclusions, with no receipt; a
refused request may be sent again. A removal held part way is reported to the same
key with its operation ID; a new key gets the general reason that execution is not
settled or the workspace is held. Neither runs it again until `task.workspace.reconcile`
continues it. The task page's
confirmation lists what goes (each worktree with its ignored files, scratch, other
workspace-root files and the Claude temporary base) and what stays (the branches the
agent pushed, its change requests, results and conversations), and says removal
cannot be undone. A refusal for unpushed work lists every unpushed repository with
its HEAD, and the error carries them as `unpushed`. When each of them has a provisioned
base to return to, the confirmation offers "Discard unpushed work and remove", which
sends the command again with `discardUnpushed` naming exactly those repositories and
HEADs and warns that the listed commits cannot be recovered; Cancel keeps the workspace
and its work. The CLI refusal prints the exact command, with
`--discard-unpushed REPOSITORY=HEAD` once per listed repository. The service discards
only when the named HEADs are exactly the repositories unpushed now, at the same HEADs;
a HEAD that moved, or another repository that became unpushed, refuses with the new
list and nothing is deleted. A repository whose binding recorded no base commit (from an
earlier build) cannot be discarded: its refusal says so and offers no discard. The task read, task page and `task show` (an alias of `task get`)
show the latest removal as "Workspace removed TIME (manual / delivered retention /
merged retention / disk limit)" with each repository's pushed branch and commit,
untouched base, or the base it reprovisions at and the discarded HEAD, and the latest trim as "Trimmed TIME (manual / idle limit / disk
limit)"; both records survive re-provisioning. These reads carry no paths or sizes.
Removal, manual or automatic, applies only to a done or cancelled
task. It takes the archival lease under its own operation identity and refuses unless
execution is settled, no cab callback is running, no delivery action of the task is
unsettled and no result's uncommitted changes are left neither committed nor
delivered (see [Result workspace identity](#result-workspace-identity)). Every
repository is checked before any is deleted: a modified, staged or deleted tracked
file or an untracked file Git does not ignore refuses, ignored files do not, and a
nested repository or submodule refuses. cab never pushes: HEAD must equal or be an
ancestor of the head of a change request the task's agent pushed and registered in that
repository (open or merged, as last read; a closed one's branch may be gone), or have
no commits beyond its provisioned base, proved from rehashed commit objects rather than
refs or a commit graph. The proof uses the last stored read of each change request, not a fresh one. A
workspace that pulled its base after its change request merged has HEAD beyond the
merged head, so it stays `unpushed`; discarding is the way out. Committed work no such head holds keeps the whole workspace
with the reason that it is unpushed (code `unpushed` on the Workspace maintenance Inbox
item), until the agent pushes and registers it, or the operator removes the workspace
with `discardUnpushed`; an automatic removal never discards. A discard records the
repository's provisioned base branch and commit and the discarded HEAD. Each worktree removal (never
forced), the root deletion and the Claude temporary base release are journaled before
they run and settled only after readback shows them gone; the completed record, with
each repository's pushed head, base or discard, and the archived binding are written
together, and asking again returns that record. A failure or uncertain Git outcome
after an effect started holds the workspace and the journal, keeps the lease and is
never reported as removal; after a restart it stays held with nothing more deleted.
A task whose workspace was removed gets a new one, under a new workspace ID and path,
when it is provisioned again or for a turn that admission would accept, as after the
task is reopened. Before provisioning, admission checks the turn's task and assignment
revisions and state, draft text, recovery continuation, previous work and its harness
home, and any workspace the request already recorded; a turn refused there provisions
nothing. Capacity, writer and submission checks follow provisioning, as for any turn. Each repository starts at its removal record's commit: the registered change
request head that held its work, or the provisioned base when it had no task commits or
its work was discarded, never a branch's current tip. The task keeps its repositories, each source must still match its
recorded Git identity, and the project must still link each repository exactly, verified
as a first workspace's links are, for a local or imported task. A
commit missing from the managed repository is fetched from the recorded branch through
the code host's isolated branch fetch where one is configured, and only exactly the
recorded commit is accepted; otherwise the removed binding stays and admission waits
with the reason. Concurrent provisioning and admissions create one workspace. Only a
workspace with a completed removal record is replaced; a missing, held or interrupted
workspace is not. The removed generation and its record are retained. A conversation
that ran there resumes in the new workspace, with its working directory and scratch,
rather than starting again, and a queued request that recorded the removed workspace
runs in the new one; a continuation from any other workspace is still held.
Missing workspaces hold affected execution visibly.
Each task workspace root has a `scratch` directory, created when the workspace is
provisioned or, for an older workspace, before its next turn. An occupied scratch path
that is not a real directory refuses the turn and is left as it is. Every task turn on
either runtime gets the directory as `CAB_SCRATCH_DIR`; Codex turns also get it as
`TMPDIR`, set per thread rather than for the whole App Server. Project drafting turns
get no scratch.
A workspace held only because Git could not read its worktree identity is rechecked
at startup, before admitting a turn and by `task workspace-recheck`, and returns to
ready once the check passes; every other workspace hold still needs a person.

The service loads four installation-wide workspace maintenance settings: idle hours
(default 24), delivered retention hours (24), merged retention hours (1) and disk cap
in decimal GB (10). Each accepts a positive safe whole integer or exact `off`, and
its conversion to milliseconds or bytes must remain safe. Invalid values refuse
startup. The supported installation and low-level LaunchAgent render paths preserve
explicit values, including `off`; an omitted upgrade option keeps its recorded value.
Manual removal is independent of the limits.

The automatic maintenance pass applies them. It starts after startup recovery and wakes
once a minute; one pass runs at a time and new tasks never wait for it. A pass reads
stored facts only, reads them again after each effect and decides each next effect from
that latest read, and yields between candidates. Its decisions never authorize an
effect: under the effect's archival hold, the trim and removal entry points derive every
safety check again for the generation it chose, and re-derive its trigger from current
stored facts and the service's current limits by the pass's own rules: the retention or
idle limit has passed, or the latest measured usage is still over the cap. They check
again before the first deletion when the effect awaited Git or a push in between. A
turn end, push, reopening, terminal transition or merge since the pass decided refuses
the effect. Each effect reads the service's current limits, which change only when the
service restarts. Such a refusal is not listed and does not wait, and the next pass decides
again. Manual removal has no trigger to re-derive.
In order, it:

- removes a done or cancelled task's workspace once its delivered retention has passed
  since the task's last confirmed push, or since it became terminal when nothing was
  pushed, or once its merged retention has passed since cab first observed every
  repository's change request merged at cab's last confirmed push to it, whichever
  expires first (merged on an exact tie). A later push makes that repository unmerged
  again until its change request is observed merged at the new head.
  cab no longer pushes, so a confirmed push is one an earlier build's branch delivery made;
  a push made by removal never restarted the clock.
  Each fact belongs to one workspace generation: a turn end and a confirmed push to the
  generation the work ran in, a
  removal's push to the generation it removed, and a terminal or reopening transition
  to the task's current generation, including one provisioned again that is not yet
  ready. A change request observation belongs to the
  current generation, unless that generation's removal has completed or the observed
  head is a confirmed push that only a replaced generation holds. A repository of a
  generation provisioned again starts holding the confirmed push it starts at, as a
  removed generation of the task recorded it, so a merge at that commit, or at a later
  push of its own to the same change request, counts for it.
  A removed generation's clocks are history: no later observation marks it merged, and
  no fact about it moves its replacement's clocks. A workspace whose needed time fact
  predates cab's records is never expired; only the disk cap or removal by hand removes
  it. While delivered retention is on, the Workspace maintenance item lists a done or
  cancelled workspace with no delivered time, in a writable project, with the
  unknown-time reason and says to remove it by hand (Remove workspace… or
  `cab task workspace-remove`). With only merged retention on, a workspace
  with no observed merge is not listed, because cab cannot tell missing history from an
  unmerged change request;
- trims a workspace once its idle limit has passed since its last turn ended, once per
  ended turn;
- over the disk cap, trims eligible workspaces oldest idle first, then removes done or
  cancelled ones oldest idle first while usage stays over the cap, measuring the trimmed
  workspace again after each trim and dropping a removed one, and stopping at the first
  measurement within the cap. Workspaces of unknown idle time or unmeasured size are not
  ranked.

A refused trim or removal is not tried again while its task version, delivery policy,
last turn end and last push are unchanged: it waits 5 minutes, then twice as long after
each further refusal, up to an hour, and is still listed meanwhile. A changed fact or a
service restart retries it at once. The Workspace maintenance Inbox item and
`cab inbox list` show each such blocker's next automatic retry time; a blocker no
refusal produced (an open task, removal off, a read-only project, an unmeasured size or
an unknown time) has none.

**Retry now** (`task.workspace.maintenance.retry`, `cab task
workspace-maintenance-retry TASK_ID`) asks the next pass to try the task's current
workspace generation again, ignoring its backoff once; a request made during a pass is
taken by the pass that follows. The pass decides and runs every effect as usual, from
current facts; the command adds no trim or removal path and records no safety fact. A
refusal in that pass backs off from 5 minutes again. The command names the workspace it
targets and is refused when that is not the task's current, unremoved workspace or
when automatic maintenance is not running; a same-key replay returns the original
receipt, even after the workspace is replaced, and wakes nothing.

Disk usage is the allocated bytes of each task workspace root and its Claude temporary
base, measured in a worker thread that has only the paths: links are not followed and
an inode reached twice in one measurement counts once. A root is walked again only when
its last measurement is 15 minutes old, its last turn ended or it was trimmed since,
or its size was unknown; a hard link between roots measured at different times may
count twice. Managed repositories, drafting workspaces and other
installation directories are not counted, and a measurement error is unknown usage,
never zero. When known usage is within the cap but some root could not be measured, the
cap is unconfirmed: the pass does not resolve it and lists each such workspace as
unmeasured. Each limit set to `off` disables only its trigger. With both retentions off
nothing is removed automatically, including over the cap, while cap trimming still
runs; with the disk cap off the pass measures nothing and raises no cap attention.
Workspaces of archived or deleting projects are not trimmed or removed. Shutdown stops
new candidates, cancels a measurement in flight and drains the effect in flight before
the database closes.

The operator's disk-use read (`workspace list`, Settings › Runtime & recovery) also
measures on request, cap or no cap, with the same worker measurer and reuse. It waits at
most 2 seconds: a workspace still being walked then reads as measuring, and the walk
continues so a later read returns it. It lists each task workspace's size, unknown when
it could not be measured, and the time its last turn ended; the total counts measured
bytes only and says how many workspaces it leaves out. The read never trims, removes or
changes the Workspace maintenance item, and its output carries no paths.

While usage stays over the cap after a pass, a workspace still past its retention at
the end of the pass was refused, or a done or cancelled workspace's retention time is
unknown, the Inbox has exactly one installation item, Workspace
maintenance. It belongs to no project, so project filters exclude it, and it lists each
blocking workspace by task with cab's fixed reason (open task, unsettled execution,
uncommitted work, pending result work, refused push, unproved history, unsettled
delivery, held maintenance, read-only project, unknown time, unmeasured size, automatic
removal off), never a path or Git output. The item reflects the facts the pass read
last: a workspace whose facts changed under an effect is left for the next pass to list.
Task names are resolved on each read; a deleted task's entry is dropped, and project
deletion prunes its tasks' entries in the same transaction. A later pass refreshes the
same item in place; it cannot be dismissed and resolves once every condition clears, and
a recurrence reactivates the same item. Each task link opens the task page; nothing is
removed from the Inbox.

Every Git subprocess the service starts (workspace provisioning, cleanup and
identity checks, file and comparison reads, setup probes and repository
verification) clears inherited `GIT_*` variables, never prompts on a terminal,
lazily fetches objects or allows transport protocols, never looks inside a
submodule's working tree (`--ignore-submodules=dirty` on its status and diff reads, and
`diff.ignoreSubmodules=dirty` for every other command, so the configuration of a submodule
an agent created never runs), and uses bounded time and output. A repository that needs the network to supply objects therefore fails
closed. This governs cab's own Git; agent processes run their own Git with
their runtime environment. The one exception is [task commit
publication](#github-and-completion): a single bounded HTTPS push to the verified
github.com repository, in a scratch repository that reads the worktree's objects, with
the delivery credential in that push child's environment only (never in argv, Git
configuration, a file or an agent environment) and no other transport.

New projects default to Codex `workspaceWrite` with explicit task writable roots,
command network access disabled and approval policy `never`. Broader command
sandbox escalation is denied; expanding that policy requires separate operator
approval and fresh admission.
Three operator settings expand it, command network access, local listening and skipping
the sandbox. Each is
a per-project, versioned `project.configure` field, off by default, that only the
operator can change through project configuration or the operator CLI; agents have
no tool for any of them. A turn records them when it is admitted, so a change reaches only
later admissions and a running turn keeps its policy.
Each Codex task turn sends command network access as that turn's `networkAccess`.
Claude Code turns, drafting runs and any turn without a task binding always run with
it denied. Every place the effective policy is shown states the setting and that
network-enabled commands can reach whatever credentials and logins the host exposes.
Local listening ([ADR-1027](adr/1027-local-listening-for-test-fixtures.md)) lets a
Claude Code task turn's commands bind local ports, for test fixtures, while outbound
network stays denied. Claude Code does not limit the bind address, its control is
macOS only, and a listening command can also connect to other services on the host's
loopback interface. Codex has no loopback-only control: a Codex command can listen
only when command network access is on, and then on any interface, so local listening
never changes a Codex turn. Draft turns, drafting runs and turns without a task binding
never listen. Every place the effective policy is shown states what local listening does
in that harness and that other processes on the host can reach a listening port.
A project's sandbox level ([ADR-1034](adr/1034-harness-native-sandbox-escalation.md)) is
`strict`, `escalate-approval`, `escalate-auto-review` or `unsandboxed`. A new project starts at
`escalate-auto-review` ([ADR-1040](adr/1040-auto-review-by-default.md)) unless its creation
gives a level; an existing project keeps its level, and one with no stored level reads
`strict`. At `unsandboxed` a project's task turns run host tools that a harness sandbox blocks, such as browsers and Android emulators
([ADR-1029](adr/1029-skip-sandbox-for-host-tools.md)).
A Codex task turn at `unsandboxed` sends `sandboxPolicy: { type: "dangerFullAccess" }` with approval policy
still `never`. A Claude Code task turn runs with its sandbox disabled; its permission mode,
tool allowlist and disallowed tools, and the cab tool checks do not change, and the
PreToolUse hook still confines Write and Edit to the task's writable roots and refuses a
Bash call that sets `dangerouslyDisableSandbox`. That confinement guards against accidental
edits and is not a boundary, because commands are no longer confined. The level is recorded
at admission and applies to task turns only: draft turns, drafting runs, read-only turns and
turns without a task binding are always `strict`, and a change after admission does not
reach a running turn. At `unsandboxed` it supersedes command network access and local
listening, whose stored values are kept and apply again at `strict`. An unsandboxed
turn has the service user's full filesystem, process, network and credential access, and
untrusted text such as issue and pull request bodies can drive it through prompt injection.
Processes the agent starts, such as emulators and browsers, can outlive the turn and cab
does not clean them up. The Claude subprocess environment scrub, confinement to the per-task
temporary directory, whose qualification depended on the sandbox, no longer hold for an
unsandboxed turn. The Claude sandbox self-test does not gate such a turn. Only macOS is qualified. Choosing `unsandboxed` in Settings
needs a confirmation that states the risk; choosing `strict` applies at once. Every place the
effective policy is shown states the level, its grant and these risks in that harness.
At `escalate-approval` a Codex task turn keeps its `workspaceWrite` sandbox policy and sends
the granular approval policy `{ granular: { sandbox_approval: true, rules: false,
mcp_elicitations: false, skill_approval: false, request_permissions: false } }` with
`approvalsReviewer: "user"`; a resumed thread may report `never`, that exact policy or the
connector-review policy below, and no other.
Each `item/commandExecution/requestApproval` of that exact admitted turn becomes an Inbox
approval with action `sandbox.escalate`, a sandbox escalation. Its material is the command,
the working directory relative to the task workspace, the agent's reason and the workspace's
HEAD, branch and uncommitted-changes flag, cut to the 8 KiB approval limit with the cut
marked. The operator's approve answers `accept` and decline answers `decline`, exactly once;
cab never answers `acceptForSession` or with an execpolicy amendment, and agents cannot request
the action themselves. An escalation unanswered for 15 minutes is declined and its Inbox item
resolves as expired. It is withdrawn as obsolete, unanswered, when its turn ends, is stopped or
interrupted, when Codex resolves it first, when the runtime is lost, or when the service stops
or restarts. A waiting escalation holds its turn's slot and writer. Its decision is history
and never reaches the agent, which learns the outcome from the command itself. Every other
server request, including a command approval that also asks for network access or extra
permissions, keeps the unexpected-request denial and hold. Each escalation's evidence (decider,
decision, delivery, exit code and duration, from Codex when it reports one and otherwise
measured by the service) is shown on the task's Execution tab and by `cab task get`; no output
is stored. A Claude Code task turn at `escalate-approval` keeps its sandbox and runs in `auto`
permission mode with `allowUnsandboxedCommands: true`, and Bash leaves its allowed tools, so only
`autoAllowBashIfSandboxed` admits sandboxed Bash. If the settings read does not report
`supportsAutoMode` for the turn's model (looked up by the model's `value`), the turn waits with
the named reason `auto mode is not available for model <model>` and is never started in another
mode. A turn whose start reports another permission mode fails with that reason. Until its start
confirms `auto`, the hook refuses every Bash call that sets `dangerouslyDisableSandbox`.
At both escalate levels the turn environment omits `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`, because
Claude Code does not start in `auto` with it set
([live record](evidence/2026-11-13-claude-escalation-live.md)). Sandboxed Bash in such a turn can
therefore read the service's environment, from which cab removes only its own credentials and
Claude's API and token variables; what Claude Code itself adds to an unscrubbed subprocess
environment is untested. Strict, draft and read-only turns keep the scrub.
Afterwards, cab's PreToolUse hook holds each such call of the exact admitted turn and process as
the same `sandbox.escalate` approval. Its identity is the call's `tool_use_id`. Its material is
the command, the hook's working directory and the call's description as the reason. The hook
matcher has a 960-second timeout and `onFailure: "block"`, so the 15-minute expiry answers
first, and a hook failure refuses the call.
- Approve allows that one call. Decline, expiry or withdrawal refuses it.
- The exit code comes from Claude Code's post-tool hook. Claude reports no duration, so the
  service measures it.
- Claude's auto-mode classifier can still refuse an approved call. cab does not observe that
  refusal, and the approval then records no exit code
  ([probe](evidence/2026-11-12-claude-auto-hook-allow-probe.md)). If the classifier asks cab
  about an accepted call, cab allows that one call once.

At both escalate levels and at `unsandboxed`, a Claude Code task turn sets
`BASH_MAX_TIMEOUT_MS=3600000`. That is a request ceiling, not an execution bound: a command that
times out moves to the background and keeps running. An approved command runs with the service
user's full access, and processes it starts can outlive the turn.
At `escalate-auto-review` a Codex task turn sends the same sandbox and granular approval policy
with `approvalsReviewer: "auto_review"`: Codex's reviewer decides each escalation instead of the
operator, as an extra model call on the operator's account whose availability depends on the
account and model. The reviewer judges the command; it does not contain agent-written code, and
an approved command runs with the service user's full access. cab records each reviewer
decision of the exact admitted turn, runtime generation and process as evidence: decider
`reviewer`, the decision (`accept` when approved; `decline` when denied, timed out or aborted),
the risk level and rationale, the command, the working directory relative to the task
workspace and the workspace state, cut to fixed limits with the cut marked, and for an approved
command the exit code and duration of the command item whose id equals the review's target. No
output is stored. Codex marks the review notifications unstable, so cab checks their shape: a
review on a turn not started with this reviewer, of an action other than a command or an MCP
tool call, of a command without a target item, with a relative working directory or of another shape gets the unexpected-request
hold, and one that arrives after its turn ended is dropped. A denial of a command in the task
workspace (or of a connector call, below) offers the operator an advisory overrule in the Inbox, an approval with action
`sandbox.overrule`, while the denied turn runs. Approve calls
`thread/approveGuardianDeniedAction` once, on the denial's runtime, generation and process and
never after the turn ends; Codex tells the agent the exact action is approved, and its retry is
reviewed again as a new review. Decline keeps the denial. The overrule has no expiry and holds
neither slot nor writer; it is withdrawn as obsolete when its turn ends, is stopped,
interrupted or replaced, when the runtime is lost, or when the service stops or restarts, and
agents cannot request the action. The overrule is not proven against a live denial: the
[probe](evidence/2026-11-12-auto-review-overrule-probe.md) proved only that a review names its
command item. An escalation that still reaches cab at this level follows the
`escalate-approval` path.
A Claude Code task turn at `escalate-auto-review` runs with the same options and auto-mode
checks as at `escalate-approval`. Its PreToolUse hook still refuses every call outside cab's tool
policy, so Claude's auto-mode classifier decides only a Bash call that sets
`dangerouslyDisableSandbox` and a listed connector call (below); the hook passes that call
through and remembers it.
- A call the classifier leaves undecided reaches `canUseTool` and becomes the same
  `sandbox.escalate` approval, with the 15-minute expiry.
- A remembered call that runs with no `canUseTool` callback is recorded as a reviewer decision
  `approved` once it has run, with the command's exit code. Its duration is measured by the
  runtime from the hook passing the call on to its post-tool hook, so it includes the
  classifier's decision. Its workspace state is read after the command ran. A repeated
  `tool_use_id` is refused.
- A `system` / `permission_denied` message for it with `decision_reason_type: "classifier"` is
  recorded as `denied`, with Claude Code's reason as the rationale.
- Neither has a risk level, and a denial offers no overrule. The review id and target are the
  call's `tool_use_id`.
- Claude Code shows no classifier decision directly: an approval is inferred, a denial is
  recorded only when Claude Code reports it (best-effort, per SDK 0.3.319), and a live denial and
  an undecided call are untested ([probe](evidence/2026-11-12-claude-auto-hook-allow-probe.md)).

At `escalate-auto-review` the harness reviewer also decides each call to a tool on the agent's
[connector tool list](#connector-tool-list) ([ADR-1040](adr/1040-auto-review-by-default.md)).
At every other level a listed call runs without review.
- **Codex.** When the agent has a granted server, each granted server gets
  `default_tools_approval_mode = "prompt"` instead of `"approve"`, and each of its enabled tools
  `approval_mode = "prompt"` in place of any per-tool mode in the user's configuration (the
  key is checked offline on `codex-cli 0.173.0`; the live record predates it). The turn sends the
  granular policy with `mcp_elicitations: true` as well as `sandbox_approval: true` (rules, skill
  approval and permission requests stay false), so each call goes to `auto_review`. A thread
  loaded for the other setting is unloaded and resumed once. This is qualified on
  `codex-cli 0.173.0`. Only a legacy `managed_config.toml` (its file or its MDM preference)
  outranks a thread's configuration. Just before each `thread/start` or `thread/resume` of a
  thread with reviewed connector calls, the reload's included, cab reads Codex's configuration
  layers (`config/read` with `includeLayers`). It works out each granted server's effective
  default and per-tool approval mode among the layers that outrank the thread's: where two set a
  key the higher wins, and a layer from a source cab doesn't know is ranked above and hides
  nothing. If one of those modes is anything but `prompt`, or such a layer can't be read, cab
  refuses the turn before that thread request. A Codex conversation archived earlier may
  already have been restored by then. The refusal is recorded as a definite refusal naming those
  servers (at most 500 characters of names). A granted server the listing shows without tools,
  such as one a requirements allowlist switched off, is switched off for the thread and isn't
  checked. A thread Codex already loaded may keep a server an allowlist disabled later, because
  Codex doesn't apply new requirements to a loaded session. That server's calls still go to the
  reviewer. A listing that offers a server or tool named `__proto__` is refused, since cab can't
  scope that name. A change to the managed layer after that read is not detected, whether it comes
  before the thread loads or while the thread stays loaded. Managed requirements that forbid
  `auto_review` or the granular policy make Codex reject the turn's start. A managed layer that
  re-enables a server, plugin, apps or tool is caught by the check of the thread's servers
  below. These are checked against the source of `codex-cli 0.177.3`
  ([record](evidence/2026-12-13-codex-managed-config-connector-review.md)).
  A review of an `mcpToolCall` action is recorded like a command review,
  with `server/tool` as its subject, the workspace root as its working directory and no exit
  code; one without a target item takes its review id as its target. Its denial offers the
  same advisory overrule, unproven for connector calls too.
- **Claude.** Once auto mode is confirmed, cab's hook passes a listed claude.ai call to the
  classifier with no decision, refusing a repeated `tool_use_id`. An approval is inferred as
  for Bash, a classifier denial is recorded with Claude Code's reason, and a call the
  classifier leaves undecided becomes a `sandbox.escalate` approval headlined "Call a connector
  tool", with the same expiry. A live undecided connector call is untested.
- Each review and escalation records whether it decided a command or a connector call; the
  Execution tab and `cab task get` name a connector call as one, with no workspace location.
- The [live record](evidence/2026-12-02-connector-review-live.md) shows each reviewer approving
  a requested read. It does not show either refusing a call a message steered the agent to
  make: the agent never made one. So the send/delete name rule still applies on both harnesses
  at every level, and a message the agent reads can steer it to use any tool on its list.

Each
reviewer decision (decision, risk level, rationale, an approved command's exit code and
duration, and the outcome of a denial's overrule) is shown with the escalations on the task's
Execution tab and by `cab task get`; the command, working directory, branch and rationale are
withheld under the privacy exclusions, and a review whose turn ended before it completed reads
as obsolete.
cab enforces only what it sends the runtime; none of the three settings is an allow-list,
a proxy or a host filter, and MCP and app tools, web tools and model transport are
separate surfaces.
Reads retain Codex full read access subject to host permissions; outside-read
denial is not implied. Runtime temporary write roots and protected paths must be
disclosed with the effective policy. See the [default execution policy](https://github.com/chrisbanes/cab/blob/archive/legacy-task-service/docs/design/standalone.md#default-execution-policy)
for supported controls, qualification and ambient-access limits.
cab enforces project policy on its own tools and integrations. Runtime and
OS/deployment controls govern shell, filesystem, network and ambient credentials;
disclose their actual limits and do not claim an independent sandbox. External
content is data, never authority. Runtime choice must establish caller identity
without trusting agent-supplied project or assignment IDs.

A [drafting run](#drafting-runs) works in a disposable worktree of the project's
linked repositories. The host-read disclosure above applies to it unchanged. A
[draft turn](#draft-turns) uses the task workspace read-only with command network
access off; the same disclosure applies, and cab's own refusals cover its tools.

## Operator interface and human requests

Make the next decision obvious, and keep its evidence close.

Provide the Inbox as the home page, project task lists, task detail, conversations and
execution history, and configuration. Show capacity, source health, the lead, assignees,
results and artifacts. Distinguish empty, loading, stale, failed, paused, waiting,
stopping, disconnected and uncertain states. Provide both list and Kanban board
views, with the list as the initial default.
Keep known state and uncertainty legible and retain unfinished drafts across
transient failures. The assistant web app keeps a tab's unsent drafts when its session
ends and the operator signs in again; an explicit Sign out removes every draft the tab
stores.

The operator interface calls a task an item (ADR-1039); the CLI, the API and text the
service writes keep task. Copy in `src/operator` that both the web and the CLI show takes the
noun as an argument (`TaskNoun`): the web asks for item and the CLI and service for task.
Copy only the web shows says item. Text the service writes into an API field, such as an
Inbox reason, hold or refusal text, or a policy disclosure, says task, because the CLI prints
the same JSON. The web says item for such a field by writing its own sentence from the
structured facts the read already carries: a code (an Inbox item's `attentionCode`, a
publication, issue edit or maintenance blocker `reasonCode`, a retire refusal), or the facts the
text was built from (a maintenance item's usage and blockers). Where the only code is the
sentence itself, the web replaces a field's text only when it is exactly one of cab's own fixed
sentences (a `not-started` cause, a task hold reason, a readiness fix, a policy disclosure line)
and keeps any other text. It never rewrites text by pattern, and text a user, an agent or a
provider wrote is always shown as written.

The operator UI is a React application at `/`, served with same-origin
`/api/operator` JSON by the production `operator` command. Approval decisions, handback
settlement, result-destination reconciliation and messages to delegated assignments
are task-view controls, and the CLI offers the same commands. A local task's title, outcome
and Ready are edited from Edit item… in the task header, and an imported task's active source hold
is resumed from the decision card in its Overview, through the receipted `task.configure` and
`source.review` JSON commands. Edit item… is offered only for a local task whose title and outcome
the task read discloses exactly (`task.textExact`); text the service redacts or withholds is never
offered for editing or written back, and the dialog sends only the fields the operator changed. A
task with redacted text changes Ready through `cab task configure TASK_ID --ready true|false`.
There are no server-rendered operator pages apart from the public React shell.
`/command` and the legacy login/logout and recovery form POSTs return ordinary not-found
responses without creating sessions or redirecting; any other unknown `GET`/`HEAD` address,
including the retired `/runtime` and `/profile/:id` pages, gets the public shell with status 404.
Old `/app` and `/app/*` addresses permanently redirect (308) to the same path at the root, keeping the query; the browser keeps the fragment. A task's Execution tab (`/tasks/:id?section=execution`)
shows its execution status, admission gates, lead, holds, task-wide recovery evidence and
local dependencies, with Add and Remove; the task header offers Stop… and, while the task
is stopped, Resume…, and a stale row of a started assignment applies current instructions
for its next turn. Active and unsettled recovery records appear first; known terminal,
effect-free records with no recorded holds are collapsed under a settled count. The
evidence caveat stays visible, and every record remains available in the disclosure. These
use the same receipted JSON commands as the CLI. Settings is one page at
`/settings` with four sections, Check-ins, Notifications, Repositories and Connected agents (the Mac app adds This Mac), each
a heading and description beside compact summaries. Check-ins, alerts, a repository's slots and
Merge without asking, and a credential's delivery and sources are edited in place. Adding a
repository, changing its lead, connecting an agent and issuing a credential open a dialog, a
bottom sheet on a phone, which then shows a new token once or what connecting did.
The separate cross-project admission summary is dropped; List/Board
per-task waiting reasons and project views replace it. Assignment recovery shows curated task status, the accountable lead, task-wide holds and their available reason, destination and lifecycle with its admission caveat. It links to task-wide Execution and the exact inspector row for a stale started assignment. Advanced identities and uncurated reasons remain available through the existing bounded CLI recovery options where supported; the recovery page offers Release for a generation that never sent a turn and the same Start again as the task page once cab has released a held turn. The former assignment HTML pages and Apply form route are not found. Project Settings edits delivery policy at `/projects/:id/settings?tab=delivery`. The technical
contracts are the [foundation](https://github.com/chrisbanes/cab/blob/archive/legacy-task-service/docs/design/ui02-foundation.md),
[tasks](https://github.com/chrisbanes/cab/blob/archive/legacy-task-service/docs/design/ui03-tasks.md), [configuration and recovery](https://github.com/chrisbanes/cab/blob/archive/legacy-task-service/docs/design/ui06-configuration.md),
[components and tokens](https://github.com/chrisbanes/cab/blob/archive/legacy-task-service/docs/design/ui08-foundation.md) and
[operator integration](https://github.com/chrisbanes/cab/blob/archive/legacy-task-service/docs/design/s04d-operator-integration.md) designs. The operator listener requires a validated web bundle. The `operator` command checks
it before starting the service; a missing or invalid bundle fails with
`operator web UI not built; run npm run build:web`. Other service commands retain
their startup behavior. The application is served at `/`; `/login` serves its public
shell, and login/logout use `/api/operator/login` and `/api/operator/logout`.

### Everyday navigation and attention

The daily operator flows each state their entry points, steps and an interaction
budget the interface must meet: [first run to first task](https://github.com/chrisbanes/cab/blob/archive/legacy-task-service/docs/user-flows/first-run.md),
[create a task](https://github.com/chrisbanes/cab/blob/archive/legacy-task-service/docs/user-flows/create-task.md),
[find tasks](https://github.com/chrisbanes/cab/blob/archive/legacy-task-service/docs/user-flows/find-tasks.md),
[import issues from GitHub](https://github.com/chrisbanes/cab/blob/archive/legacy-task-service/docs/user-flows/import-issues.md),
[answer a question](https://github.com/chrisbanes/cab/blob/archive/legacy-task-service/docs/user-flows/answer-question.md),
[approve an exact action](https://github.com/chrisbanes/cab/blob/archive/legacy-task-service/docs/user-flows/approve-action.md),
[inspect changes and reply](https://github.com/chrisbanes/cab/blob/archive/legacy-task-service/docs/user-flows/inspect-changes.md),
[review a result](https://github.com/chrisbanes/cab/blob/archive/legacy-task-service/docs/user-flows/review-result.md),
[unblock waiting work](https://github.com/chrisbanes/cab/blob/archive/legacy-task-service/docs/user-flows/unblock-work.md),
[remove a finished task's workspace](https://github.com/chrisbanes/cab/blob/archive/legacy-task-service/docs/user-flows/workspace-maintenance.md) and
[triage an uncertain execution](https://github.com/chrisbanes/cab/blob/archive/legacy-task-service/docs/user-flows/triage-uncertainty.md). A flow's
budget never overrides the rules in this specification; it bounds the path to them.

Open on the Inbox at `/inbox`, the home page. `/` and the former cross-project task list
`/tasks` open it: `/tasks?state=Done` or `?state=Cancelled` opens Closed and any other task
list address In progress, so no old link, notification or push subscription is left dead.
The Inbox lists every task, which the operator interface calls an item, under one of three
tabs. **Needs you** holds the items for which the attention inbox described below lists an
actionable request: an open question (or an answer cab is still delivering), approval or
result review request, or an intervention for a hold only the operator can clear. It shows
one row per item, led by its most urgent and then oldest request, and the request pane lists
the item's other requests. Within each urgency, items are ordered by priority (urgent, high,
normal, low), then by age; a row names a priority other than normal; Previous/Next and J and K move between items. Dismiss on an item
dismisses its dismissible actionable requests and Restore restores its dismissed ones, each
through its own `inbox.dismiss` or `inbox.restore` command. **In progress** holds the other
open items and **Closed** the done and cancelled ones. The service decides each task's tab
once and returns it as `inboxTab` on the task list read, from the same actionable requests
the Inbox lists, so dismissing or resolving an item's last one takes it out of Needs you.
**Snoozed**, beside the tabs at `/inbox?tab=snoozed`, lists the items the operator snoozed and
when each returns, with End snooze. The request pane, and the item page's Execution panel for
an open item, snooze it until a chosen time (09:00 tomorrow is offered first; a time that has
passed is refused with that reason) through `task.snooze`, and set its priority through
`task.priority.set`, sent with Set priority. "Let the agent decide" (`priority: null`) keeps
the priority and lets its agent change it again. Only an open item can be snoozed. A snoozed
item leaves Needs you and the actionable attention inbox, and so sends no push notification,
without anything being answered or dismissed; In progress and Closed are unchanged. An Inbox
read with `snoozed=include` lists its requests too, and the task list read takes
`snoozed=true` for the Snoozed view. The service compares the snooze end with the time of each
read, so the item returns when that time passes, by the Inbox's poll and the push pass already
running. A push announces it again when it returns, and the same holds when End snooze
(`task.snooze` with no time) returns it early, provided a complete push read ran while it was
snoozed; with no such read, it is not announced again.
Tab counts and the Inbox count are items, not requests; the Inbox count also includes the
pinned problems, which no tab counts. Answering a question from the home
page takes three interactions: the item, a choice and Submit. Each tab is an address (`/inbox`, `/inbox?tab=in-progress`,
`/inbox?tab=closed`), so links, Back and reloads keep it, and the tabs follow the ARIA tabs
pattern: arrow keys, Home and End move between them and focus stays on the chosen tab.
Problems that belong to no item, such as an execution runtime whose automatic restarts are
exhausted or workspace maintenance, are pinned above the tabs on every tab and open their
detail, which leads to the fix. Keep projects in the desktop sidebar, each with its own
List/Board page. Present task activity, assignments, dependencies, results and relevant
controls together in task detail. Cover attention needed, normal work in progress and
first-project/first-task experiences.

The attention inbox contains unresolved questions, approvals, result review requests and
problems requiring operator intervention, including an execution runtime whose automatic
restarts are exhausted. Routine progress, completions requiring no decision and
normal dependency waiting do not create attention items. Order attention by
urgency, then the task's priority, then age: execution uncertainty and problems requiring
intervention first, then questions, approvals and result reviews oldest first. Show project and task context on each
task item, or the runtime for a runtime problem. Unresolved questions, pending approvals and failures remain visible even
when related history is collapsed.

The Actionable view excludes Done/cancelled tasks and operator-dismissed items. Resolved
and Dismissed views retain history with reasons and times, without timed deletion. On a wide
layout, the initial fresh read may open its first request once; the status select
explicitly arms its chosen status. Status links and Back/Forward cancel a pending
initial arm, polling never rearms it, and an explicit request link takes priority.
Phone layouts never auto-open a request. A
terminal task's execution holds remain accessible through Execution and recovery. Clearing
one delegate's hold does not clear the lead's: a remaining intervention names the actual
assignment/work or task hold still requiring action.

Dismiss records a time and optional note. A dismissed question or approval remains unanswered
but no longer blocks completion as an open interaction. A dismissed result review stays pending
with no response recorded; it never blocked completion. A withheld question is dismissible
without disclosing or reconstructing its form. Restore reinstates the completion requirement
only while the request remains actionable. Completion rejection identifies the blocking
interaction and links to its answer/dismiss controls; historical rejections without captured
identities label any listed blockers as current. Other result-review and ownership gates remain.
Dismiss sends no answer, decision or agent input,
starts no work and releases no ownership. Ownership-blocking interventions cannot be
dismissed, including when a hold arose after the operator read the item. Restore brings
back only a still-actionable dismissed item; obsolete items stay resolved. Dismissal is
scoped to the request or failure episode and survives refresh/restart, so a new episode
can alert again. Unanswered dismissed requests remain on task detail, and genuine blockers
remain on List/Board. Inbox badges count actionable items; task blocker counts describe
underlying blockers and can differ.

A successful current provider read confirming the exact approval target PR merged or
closed supersedes its pending approval. Unknown/stale observations and unrelated PRs are
insufficient. On an open task, the requesting assignment receives one durable notice that
no approval was granted, through ordinary scheduling and its existing admission/hold checks.
Obsolete requests cannot accept new answers or decisions. Actual refusals retain manual
Start again under ADR-1031; ordinary capacity waiting continues automatically.

Unresolved external actions with unknown outcomes use the existing intervention kind,
derived from current state without a recorded refusal. Their operator-owned attention
code ranks after Not started, before approvals and questions, and says "Refresh delivery
or check the action". Independent status-mapping writes do not raise this intervention.
It clears with its condition, and clearing wakes an open task's retained lead once with
what changed. Delivery tools refused by this typed hold name
the cause, say the operator was notified in the Inbox, and tell the agent to stop
and not raise a question. Other refusal guidance is unchanged.

Each attention item explains the decision or intervention needed, its requester
when known, why the operator is needed, and the available response. Keep relevant
evidence beside the response or directly accessible within the task context.
Use the same meaning and action wording in the Inbox, project List/Board and task
detail. Returning from a request preserves the previous filters and position.

Distinguish work progress, the next actor and operator attention. Derive them from
recorded facts, showing unknown responsibility explicitly. Running activity alone
does not establish that an agent owns or is repairing a particular failure. A
failed check with an agent-owned repair does not itself create operator attention;
an independent question, approval or recovery problem remains visible. Capacity
waiting is normal progress unless a separate intervention is required.

### Kanban board

Provide a List/Board switch for project task views. Both views
show the same tasks and respect the current project and task filters. Switching
views preserves those filters and does not change task state. The browser
remembers the filters per device and restores them on a task view opened without
any; Readiness defaults to Ready, so Draft tasks are shown by choosing Not Ready or
Any readiness.

Group board cards by cab work state into columns in the order work flows: Draft,
Ready, In progress (Running, Stopping), Waiting (Waiting, Paused), Needs you
(Uncertain, Not started) and Closed (Done, Cancelled). A card in a column with
several states names its own. Show the task title, project, lead,
source identity when imported, and the reason for waiting or intervention. Keep
readiness and dependency holds distinct: a Ready task can still be blocked. Keep
uncertain and stopping work visible rather than implying completion. Cards open
the same task detail as list rows; the attention inbox remains available in either
view. Provide readable narrow-screen navigation between columns.

Attention appears alongside work state rather than replacing it. Keep actionable
readiness, successful completion, cancellation and provider closure without
delivery visibly distinguishable. Provider closure completes an imported
task only once its work and delivery have settled, and records it as completed by
provider closure, distinct from cab or manual completion. Prioritise the task's meaning, current situation and next actor;
supporting identifiers and timestamps must remain readable and accessible without
competing with that information. These refinements do not change the existing
board state mapping.

Board columns describe cab work, not GitHub issue state or Project fields.
The board does not grant arbitrary status changes or require drag-and-drop for the
MVP. Any offered transition must use an existing permitted command and preserve
readiness, dependency, approval and source-ownership rules; moving a card cannot
bypass a hold or silently write to GitHub. A project's [status mapping](#github-and-completion)
reflects cab's work onto a Project's Status without changing these columns.

### Task creation and project setup

Provide a simple initial task composer that supports a substantial brief. Keep
project selection, title and desired outcome prominent. Progressively disclose
optional context, reference links, the task's agent (default or permitted) and task
dependencies; show a summary of supplied optional settings when collapsed. Keep
entered values and field errors accessible through disclosure. Use Create and start
as the primary action and Save draft as the secondary action. Before submission,
state whether the task would start now or wait, with the reasons a new task in the
project and its chosen dependencies would have. Show the persisted state and the
reasons for any wait after submission; creation does not imply running. Task
detail, Inbox and the operator CLI list the same wait reasons in one fixed order,
the first primary. Where the operator can clear a wait (paused project, missing or
revoked project lead, unavailable runtime, unavailable native Claude login, unconfigured
agent runtime), the reason carries a Fix that performs that one action: Resume
project confirms and sends only the project resume, and every other Fix opens the
screen that clears it (the CLI prints the command or Settings path). Dependency,
approval, source and capacity waits link to what blocks them and have no Fix. A power
supervision hold, which applies to every task while the supervisor holds admission, has
no Fix and shows the supervisor's hold reason. An assignment that is waiting to run
but is not admissible for its own reasons shows its own wait, named for its agent.
A revoked or changed agent opens that agent, which does not re-bind the
assignment; changed instructions, an agent the project does not permit and
a held assignment have no Fix; a held assignment is explained whether or not a turn
is queued for it. Revoked repository access (an imported task's ready workspace uses a
repository the project no longer links) opens the project's repository settings, names no
repository and grants nothing by itself. An assignment whose operator-reconciled
recovery has no recorded continuation has no Fix and links to its recovery; opening
it releases nothing. A request refused before it ran, because the captured task or assignment
revisions changed or because its submission failed before any turn was sent, is shown as **Not started** (`not-started`, reason
`refused-before-start`), not as a wait or as uncertain execution. Start again, a recovery
or a fresh operator message clears a revision refusal; a pre-turn refusal is cleared by
Start again or Reset task. A Fix never clears
holds or grants access by implication. These controls must preserve existing
readiness and admission rules.

Until a task has started a turn, the Inbox's Needs you tab shows a getting-started
checklist derived from current service state: runtime readiness, GitHub discovery, lead
agent, an enabled project and the first task, with Claude optional, in place of the request
queue, unless an item already needs the operator. Afterwards Needs you lists the items, and
only the checklist rows that need attention show above the Inbox tabs. The account menu opens the checklist until the
operator dismisses it for the installation; Show getting started undoes that. A readiness check,
shared by Settings and the operator CLI, reports what the running service can use
and one fix per problem. The [user flows](https://github.com/chrisbanes/cab/tree/archive/legacy-task-service/docs/user-flows) define these journeys.

Use a short guided project setup: project name, lead agent, task tracker, instructions and
optional repository access. Choose each repository and ref from lists discovered
on GitHub, with the default branch preselected, and choose its local checkout with
a folder picker. The service verifies that the folder is a checkout of the chosen
repository and that the ref is available. Setup may link a GitHub Project
discovered from the chosen repositories or owner; linking adds an inactive
discovery source, and preview, readiness and activation follow in project
configuration. When discovery is unavailable or a list is truncated, setup accepts
typed values and says so. The service lists folders only under the operator's home folder, and a typed
repository is recorded with a provisional identity until discovery can name it.
Advanced external source configuration can follow later.
Task tracker defaults to GitHub. Jira Cloud records the chosen tracker without a site,
credential or selections; the ready check links to Item source to configure them
and shows the informational Jira credential line for the chosen site.
Repository/code-host setup remains independent of the task tracker. Jira setup never
links a GitHub Project or records a GitHub source credential.
The Item source tab configures either tracker and shows a top-level chooser, locked
while any saved selection remains (including inactive selections). Imported tasks also
prevent changing tracker. Old `?tab=github` links, including `tracker=jira`, remain aliases.
A project name is unique after trimming and Unicode default case folding after
normalization (Straße matches STRASSE, ς matches σ; dotless ı and dotted İ are not
unified with I, and lookalike letters from other scripts and spacing inside a name
stay different). Setup and
configuration refuse a name another project has, naming that project, and a project
can always be saved under its own current name. Projects created before the rule
keep their names; lists and selects tell them apart by the lead's name, or by the
first eight characters of the project ID when the leads match or are missing
(longer only when two IDs start alike); no two projects ever show the same label,
and a unique name stays plain (except when it equals another project's full-ID label); IDs that differ only in letter
case get " #1", " #2" after the full ID.
When no agent exists, including revoked agents, setup offers an inline lead
agent form with a prechecked option to add Implementer and Reviewer. The option
names their resolved runtimes: Implementer uses the lead runtime; Reviewer uses the
other runtime only when enabled, available and its executable and authentication
checks pass (including native Claude subscription login), otherwise the lead runtime. A
pending readiness read holds checked creation; an unreadable read uses the lead.
The lead instructions remain blank; workers use ordinary editable/revocable agent
revisions with default model and effort; native harness skills and extensions
apply without a cab selector. Reviewer instructions to
avoid file changes are advisory, not an enforced restriction. cab prescribes no
worker order. Unchecking preserves ordinary lead creation.
The three agents and the original keyed receipt commit atomically. An unknown
bundle outcome retains the frozen IDs and command and re-reads its operation;
missing or unreadable receipts retain the hold without resending creation. Creating
the lead selects it without losing other setup values. Agent and project creation
remain separate submissions. The subsequent project starts with both workers
checked in its **Permitted agents** list, whichever default agent is selected. The operator can change that list before creation. If a worker is revoked before project creation,
setup offers an explicit way to continue without starter candidates while preserving
the lead and remaining draft. Later projects use ordinary candidate selection.
While discovery is unconfigured the repository step starts collapsed behind "Add
a repository". The project is created paused; the ready check replaces setup and
its primary action resumes the project and opens the composer; its secondary keeps
it paused.
Discovery reads with an installation credential reference: `env:NAME`, or the GitHub
CLI login (`gh:github.com`), which Settings recommends, and which setup (step 3, opened or not), the Settings
discovery credential row, the Readiness GitHub discovery row and the project-configuration
readiness conditions each offer in one step, with the keychain caveat, when the service
detects it. These surfaces share one credential state: while a save from any of them is
unconfirmed, the others keep their offer and controls but do not act, until it is checked.
Discovery never reads with a login the operator did not choose for it. The discovery credential is excluded from agent and helper environments.
Discovery, source selection and a linked GitHub Project do not grant repository
access; access is exactly the repositories the operator adds. See
[ADR-1009](adr/1009-project-setup-discovery.md).

A Jira Cloud site's credential is installation-wide and uses three `env:` references:
the site address (an `https://` origin of a `<site>.atlassian.net` or `<site>.jira.com`
Jira Cloud site, with no path, port or credentials; credentials are never sent to
another host), the account email and an API token. cab resolves them on every use, fails closed with
`site-mismatch` when the site variable later names another host, and removes all
three variables from agent and helper environments and the email and token values
from receipts, logs, errors and captured text (the site address is not secret: it is
the task's link). A Jira project's source is its site and up to 30 JQL
selections, saved and activated together; Jira's strict JQL parse must accept every
new or changed query before anything is saved, and the preview reads at most 20
matches without saving. An issue is closed when Jira's status category is Done. A
read that is incomplete for any reason (rate limit, credential, network, malformed
or truncated pages) never withdraws a task. A Jira project's optional readiness rule is
the same flat all/any list as GitHub's, over the issue's labels (by name, case-insensitive),
its status (by status ID) and its single-select custom fields (`customfield_N`, by option
ID); `not-in` on a select field needs a value. A status or field no read has
observed never satisfies a condition. Names shown for IDs come from the project's imported
issues and are display only. Losing readiness applies the ordinary readiness-lost hold and
a later complete read releases it. A Jira "is blocked by" link makes the linked issue a
source-owned dependency, open until its status category is Done, shown by Jira key and
linked to Jira with no local override; every other link type and direction is ignored.
Links are read with every selection read, so a committed complete read replaces an issue's
dependencies; a failed, partial, truncated, rate-limited or malformed read keeps the
existing ones and leaves imported blockers unknown. Imported Jira tasks keep unknown
imported blockers until their first complete read. A project that
has Jira selections or imported tasks cannot switch tracker, and a GitHub project
with selections or imported tasks cannot become a Jira project.

Project GitHub sources independently choose `env:NAME` or exactly `gh:github.com`.
Guided setup shows the GitHub CLI login a new project's source would use once a
repository is added and, when it is signed in and the project has at least one
repository, records `gh:github.com` as that source's credential at creation.
Otherwise the source starts without one: with a repository the ready check says it
cannot sync until one is set, and a repository-free project shows no credential line
and records none. Creates from the HTML fallback or CLI record no default. Existing,
environment-selected and cleared sources are never re-defaulted.
For a linked GitHub Project the ready check also offers the Import
issues panel before Resume, whose Preview and import now is an explicit press that
previews and activates the source and refreshes it; Resume stays primary and available
without it and opens the composer, since imported tasks wait while the project is
paused.
The discovery credential never supplies a missing source credential. Source settings
offer the detected GitHub CLI account or an environment variable, with Change,
Cancel and Clear. Every selection, preview, issue-status and blocker read resolves
the chosen credential afresh. Missing or unusable credentials show an actionable
reason in source settings, Sync & placement and preview, including before the first
sync attempt; unavailable provider knowledge is incomplete and blockers are unknown.
Change or Clear uses the versioned, keyed source save, preserves definitions and
imported history, invalidates activation and requires preview at the new version.
Unknown save outcomes retain the draft and reconcile the same request.

Guided setup also records a delivery default, stated beside the source credential
before Create: each task's agent pushes its branch and opens its own change request, and,
when the GitHub CLI login is signed in and a GitHub repository is linked, `gh:github.com`
is the project's GitHub delivery credential for cab's own writes. The project's delivery
policy is written at version 1 in the create transaction with no grants: cab pushes nothing,
and its other writes need grants added in the Delivery tab. The server trusts the operator's stated login as it does for the source credential and runs no
`gh` probe of its own. Creates from the HTML fallback or CLI, projects created without a
repository, and repositories linked after setup record nothing. The ready check adds an
informational delivery line that reports a missing or unusable GitHub delivery credential, linking to the Delivery tab; it never
blocks Resume. A GitHub project's
delivery credential is `env:NAME` or exactly `gh:github.com`; GitLab repositories keep
using the installation's GitLab credential.

All source and delivery credentials are excluded by name and value from Codex spawn, Claude turns
and helper environments, independently of discovery. Successfully resolved gh values
remain in process memory solely for exclusion and redaction after Clear or rotation;
they are never reused for reads or persisted. Each value is bounded to 512 bytes,
while distinct rotations grow this retained set until restart. Existing Codex spawn
environments need a service restart to apply changed exclusions. Runtime permissions
may still let agents reach the host gh login or keychain. A GitHub delivery credential is `env:NAME` or `gh:github.com`, resolved afresh
on each delivery action, read and refresh and excluded by name and value like a source
credential; a failed resolution never falls back to another credential, `GH_TOKEN`
included. Agents running as the same OS user can reach the host's GitHub CLI login; cab
supplies no separate host sandbox. There is no `file:` GitHub reference.

Each GitLab host has one installation-level credential, set in Settings → GitLab
credentials through the receipted `code-host-credential.configure` command: `env:NAME`,
or `glab:<host>` for that same host, which runs
`glab auth status --hostname <host> --show-token` whenever a credential is read (delivery keeps the token it
gets for a few minutes, see the GitLab delivery paragraph below), with no stdin and an
8-second limit, and parses one token line from its combined output. Reads report the
kind, whether the credential is usable, a fixed reason when it is not, and the account
the token acts as (from `GET /api/v4/user`); never the variable name, token or glab
output. A host that does not answer is reported as unreachable: for glab when it is
killed at its 8-second limit or prints a network error, and for cab's own GitLab
reads when the request fails or exceeds 15 seconds. Those reads, and GitLab branch
delivery, authenticate with `Authorization: Bearer`, which GitLab accepts for
personal access tokens and for OAuth tokens such as a glab web login. Fake-host tests
prove the header, and a bounded live run on gitlab.com accepted both a personal access token and a glab web login
([evidence](evidence/2026-10-31-gitlab-delivery-live.md)). A `GITLAB_TOKEN`, `GITLAB_ACCESS_TOKEN` or `OAUTH_TOKEN` in the service
environment overrides a stored glab login; Settings and `cab doctor` (GitLab
credentials) warn when it does, and the account shown is the token's. The credential
lists GitLab projects for guided setup, shows the account, and is the identity GitLab
branch delivery acts as (below): it grants no repository access (access is exactly
the links the operator adds) and no delivery authority, which comes only from the
project's delivery grants. Guided setup offers a GitLab repository row for each configured host, takes
the project and its numeric ID from the discovered list, verifies the chosen checkout's
`origin` against the host and project path, and records the link in the same atomic
`project.create`; a GitLab-only project records no GitHub source credential. GitLab
credential names and values, including every value glab has resolved, are excluded
like source credentials. Helper, `gh`, `glab` and Claude turn environments apply a
changed credential at once. A running Codex runtime keeps the environment it was
spawned with, so when it inherited a configured credential's variable or value,
Settings (GitLab credentials and Readiness) and `cab doctor` report that the service
needs a restart, and the notice clears after it. Agents may still reach a glab login
or config file on the host. A configured GitLab credential that fails, or a `glab`
login shadowed by `GITLAB_TOKEN`, fails the readiness check and so blocks
`cab service upgrade`, as a failing configured GitHub discovery credential does; an
unconfigured one does not.

Settings present each project's repository links and GitHub discovery sources as
separate sections. Repository links are project configuration, not part of any
source: each link records its code host and host name (GitHub on `github.com`, or
GitLab on a configured host with the project's full path and numeric ID), and links
change through one versioned, receipted `repositories.configure` command that
verifies every checkout before anything is recorded. Web and CLI repository-link
configuration accept `~` and `~/…` checkout paths, which the service resolves
against its home directory before verification and storage; omitting a saved
link's path keeps the saved path. Settings, `project prepare-repositories`
and the API each add GitHub and GitLab links, change a link's ref (and, in Settings, its
local path) and remove links through that command; a saved link's code host, host, project
path and project ID are its identity, so changing one means removing the link and adding
another. Each link also has a base mode and a fetch policy, set in guided setup, Settings,
`project prepare-repositories` (`setBases`) and the API and shown by the configuration read and
`project get`: **Explicit ref** starts new workspaces at `ref`; **Remote branch** at the `origin`
branch `ref` names (a bare branch name, never `refs/…` or `origin/…`); **Remote default branch**
at the code host's current default branch, with `ref` recording the default known when saved.
**Fetch latest before creating workspace** is available only for the remote modes and fetches
that branch through cab's isolated transport first; without it a remote mode needs the
checkout's `refs/remotes/origin/<branch>`, which saving verifies. Links saved before base modes
read as an explicit ref without fetching. A base change previews "Applies to workspaces
created after saving; existing workspaces keep their recorded base." A GitHub link's
`repositoryId` is the repository's node ID; a new link with an
`owner/name` ID is refused with the `gh api` command that prints the node ID, while a saved
link keeps its ID (guided setup's provisional `github.com/owner/name` links re-save). The
configuration read names each GitHub link with a verified `owner/name`, the newest one an imported
issue of that repository observed, else the one guided setup verified, and withholds the name as it
withholds the ID. Settings, Delivery, the task workspace and `project get` label a link by that name and fall back to
its ID. A Delivery grant row is chosen by name, as the Delivery tab below states. IDs remain
the identity in stored links, commands, grants and requests. A GitLab link must also have an
`origin` remote on its host whose full project path matches, case-insensitively, and
a refusal names the link and reason without echoing a path or remote. cab takes no action
on a code host: it reads the merge requests agents register in a GitLab project, and fetches
a recorded branch commit to re-provision a removed workspace, with the host's credential (an
`env:` variable is read on every use, a `glab:` login's token is kept for up to 5 minutes).
Only merge requests inside the linked project are read, never a fork's. Saving the
GitHub source neither changes nor needs repository links, and saving links neither
deactivates a selection nor changes the source version.

Agents are reusable identities; assignments and their conversations remain distinct.
The UI calls them agents. For compatibility, CLI commands retain `cab profile`,
API routes and fields retain names such as `/api/operator/profiles` and `profileId`,
and command types, reason codes, stored IDs and revision records retain their existing
names and meanings. Existing web routes remain valid.

An agent has a name, an optional short summary, an optional avatar, private
instructions and capabilities. Settings and Permitted agents lists show the name with its summary
(for example "Eli · Repairs"). Like capabilities, the summary describes
suitability; it grants no permission or repository access. An agent also selects
its execution runtime, by default the first enabled runtime (Codex, then Claude;
Codex when none is enabled), with a model and reasoning effort for either runtime
(blank uses the runtime's default). Each runtime reports the values it supports (Codex
from its App Server model list), a value outside them waits visibly and never falls
back to another model, effort or runtime, and an agent without settings runs on the
runtime's default exactly as before. An assignment conversation keeps the runtime that
started it; work for an unconfigured or unavailable runtime waits visibly and never
falls back to another. The operator UI selects and shows each agent's runtime,
the runtime of each assignment and each runtime's effective policy. Native login
guidance replaces cab-specific token configuration.

Extensions use native harness configuration. cab has no skill/plugin picker or
`--skills-file` flag, discovery adapter or per-turn selected-skill refresh. Legacy
profile selections, immutable revisions, token references and receipts remain
readable; exact completed commands replay, while new selection/token writes fail
with native setup guidance. They do not control new execution. No migration deletes
user files, old cab homes, personal sessions or unresolved execution ownership.

Claude retains its in-turn `Agent` tool with the same built-in execution/recovery
boundary, and rejects isolation, model, effort and mode overrides. Background
subagents and named-agent settings remain unqualified limits. Native loading grants
no new background authority. Native hooks are trusted; cab cannot promise to confine
their external effects through its shell policy.

#### Connector tool list

Claude turns run under the service user's own Claude Code login, so the claude.ai
connectors that login has connected load in every Claude turn
([live record](evidence/2026-12-01-claude-login-connectors-live.md)). The installed
service reads that login across a restart and a login refresh
([live record](evidence/2026-12-01-claude-login-installed-repeat-live.md)). That login is
the only one: the subscription token is retired, including for installations that use no
connectors. Each agent has a connector tool list, empty by default. A Claude turn can
call only the MCP tools its agent's list names; cab's `PreToolUse` hook refuses every
other MCP tool before it runs, with the reason "`<tool>` is not in this agent's connector
tool list", whether it comes from a claude.ai connector or from the service user's or a
project's own MCP servers. Those servers' tools were callable before the list existed
and are now always refused. A listed tool runs only when Claude Code reports `claudeai`
as its server's source, so a project or user server that takes a connector tool's name
is refused too. At `escalate-auto-review` Claude's classifier decides each listed call
([sandbox levels](#workspaces-and-execution-access)). cab's own `cab` tools are unaffected, subagent calls get the same
checks, and the hook fails closed: an error in cab's check, or a hook the CLI cannot
run, blocks the call. The model still sees unlisted tools; it can't run them. Draft
turns and project drafting runs get no connector tools.

cab-assistant has no connector tool lists, so every agent's list is empty. Its Claude
`PreToolUse` hook refuses every MCP tool but cab's own `cab` tools, whether it comes from
a connector, a plugin or a project server and whatever the case of its name, and refuses
the built-in `ListMcpResourcesTool`, `ReadMcpResourceTool` and `ReadMcpResourceDirTool`,
with the reason above. It runs for subagent calls and fails closed: an error in its check
blocks the call. A settings allow rule, another hook, the permission mode and
`allowedTools` cannot reverse its refusal; a mod can. Per Claude Code's
[permissions documentation](https://code.claude.com/docs/en/permissions), section
"Precedence among rules, hooks, and mods", without managed settings, a
`managed-mcp.json` or a Team or Enterprise login as the session credential, a
user-installed mod that handles `tool.check` can approve a call the `PreToolUse` hook
blocked. cab sets none of those, because they change the operator's own Claude Code
beyond cab's turns, so a mod the operator installed can still approve an MCP tool.

A list holds full tool names, each `mcp__claude_ai_<connector>__<tool>` (for example
`mcp__claude_ai_Gmail__search_threads`), and Codex servers, each `codex:<server>`; at
most 200 names in all, each once. Claude turns can be given only claude.ai connector
tools. The operator edits the list in the agent's settings or with
`profile prepare PROFILE_ID --connector-tools TOOL|codex:SERVER[,...]|none`, and
`profile get` prints its Claude tools and Codex servers on separate lines. A change
carries the list it was based on; if the stored list has changed since, the save is
refused as a conflict, so a stale edit can't re-grant a tool removed meanwhile. The service validates every list and refuses, with nothing saved, any tool
that sends a message, deletes something or acts for the operator. Such a tool is
identified by its name. Every word after `mcp__claude_ai_<connector>__` is taken,
split at `_`, `-` and case changes (`SENDMessage` is send, message), and compared
without a trailing s, es, d, ed or ing and without a leading re (`deleted` is delete,
`resend` is send). A tool is refused when a word is one of send, forward, reply,
respond, post, publish, share, unshare, invite, notify, comment, schedule, meeting,
spawn, delete, trash, remove, erase, purge, destroy, archive, cancel, revoke or
unsubscribe (so `notion-spawn-session` is refused); when it changes labels (label or
unlabel, unless the tool starts with list, get, search or read), because removing a
mail's inbox label archives it and a label can trash it; when it creates, updates or
inserts an event or calendar item, which mails the attendees; or when its words join
to request access (`request_access`, `requestAccess`), which mails a file's owner. The
rule refuses some read-only tools too, such as one that lists posts or comments. It
is name-based: cab does not inspect what a tool does, so a tool whose name hides a
send or delete is not caught, and a listed tool can still change what it reaches, such
as saving a draft. When a stored list fails the current rule, for example after the
rule grew, the agent's turns get none of it; settings and `profile get` say the stored
list is invalid and grants nothing, and name the refused tools. A list change saves no
agent revision: running assignments don't go stale, and the agent's next Claude turn
uses the new list. A turn already running keeps the list it started with; the change
doesn't stop it.

The same list grants Codex servers, each `codex:<server>` with the server's name from the
`mcp_servers` table of the service user's Codex configuration (for example `codex:arr`);
Codex's apps server, `codex_apps`, can't be granted. Settings shows these as a separate
"Codex servers" field, one name per line; Claude tools apply only to Claude turns and
Codex servers only to Codex turns. Each time a Codex thread starts or resumes, cab lists
every server the App Server would give it (`mcpServerStatus/list`), then configures the
thread so it gets only the granted servers: every other configured server is set
`enabled = false`, each plugin that brings a server is disabled (a plugin server can't be
granted, and disabling the plugin also removes its skills from that turn), and apps are
switched off (`features.apps = false`). A granted server gets `enabled_tools` set to the
tools the listing showed, which already reflects the user's own tool lists, less those that
send or delete by the rule above applied to the tool's own name. That can only narrow: a
tool the server adds later stays off, and a granted server left with no tool is switched
off. Outside `escalate-auto-review`, where the reviewer decides each call
([sandbox levels](#workspaces-and-execution-access)), a granted server's calls are approved
(`default_tools_approval_mode = "approve"`):
Codex turns run with approval policy never, under which Codex refuses an MCP call that
needs approval, so the grant is the approval. A per-tool `approval_mode` in the user's
configuration still applies there; at `escalate-auto-review` cab sets each enabled tool's
`approval_mode` to `prompt` as well, so a per-tool `approve` can't skip the reviewer. With no
grant a Codex turn gets no MCP server. cab then lists
the thread's servers and refuses the turn before it starts if the thread still offers a
tool from a server that isn't granted, from a plugin or the apps server, or outside what
that start or resume allowed from the listing (a tool that sends or deletes, or one the
listing didn't show). The refusal names only those servers (at most 500 characters of
names), says cab refused the thread, and suggests checking the agent's list or restarting
the runtime; it is recorded as a definite refusal, and the refused thread is unloaded. A thread still loaded in the App Server
keeps the servers it loaded with, so when its servers don't match the current grant cab
unloads it (`thread/unsubscribe`) and resumes it once more before checking. Each listing
page waits at most five minutes, longer than Codex's own per-server startup bound; a
listing that fails or times out refuses the turn. A granted server is otherwise
granted whole, and its tools are withheld by their names only. Draft turns and project
drafting runs get no servers. This is qualified on `codex-cli 0.172.0`, and reviewed calls on
`codex-cli 0.173.0`; a Codex App
Server without `mcpServerStatus/list` for a thread refuses every Codex turn. The
[live record](evidence/2026-12-01-codex-connectors-live.md) shows a granted server's read
tool running in a Codex turn and an ungranted server unavailable.

The operator enables or disables each execution runtime for the installation in
Settings → Runtime or with `cab runtime enable|disable`
([ADR-1012](adr/1012-operator-controlled-runtime-enablement.md)). A missing setting
means enabled. No runtime is required: the service starts and serves the operator UI
with none enabled, and an enabled runtime that fails to start, Codex included, is
unavailable without stopping the service. An enabled runtime that exits, or fails to
start at boot or in a retry, is restarted automatically after 30 s, 2 min and 10 min, and
the count starts afresh once a restarted runtime has stayed available for 10 minutes. A
restart replaces only the runtime process: held turns stay held for the recovery path,
queued work is admitted only after the new runtime passes the usual startup checks, and
nothing is relaunched or resumed implicitly. A disabled runtime is never restarted, and
disabling it or stopping the service cancels pending retries. After the third failed
attempt cab stops retrying and raises one runtime item in the attention inbox. The
item is derived from in-memory state, appears under All projects only and clears as soon
as the runtime recovers; turning the runtime off and on, or restarting the service,
starts a fresh schedule. The item is also delivered to subscribed browsers as one
notification per exhaustion episode. Restart state is never persisted. The Runtime page, the shell
alert and `runtime list` show "Restarting · attempt N of 3 · next at HH:MM" or "Retries
exhausted", and a failure is described by one of four fixed reasons, never by runtime
error text. Disabling takes effect at once for new
admissions; running turns finish and are never cancelled, the runtime stops once no
execution it owns remains, and work bound to it waits as not enabled until it is
enabled again. Disabling a runtime that bound tasks use asks for confirmation with
their count (`--yes` on the CLI). Enabling starts the runtime in the running service,
and is refused, with nothing saved, while its binary does not resolve on the service
`PATH`. Readiness fails "An execution runtime is enabled" when none is; a disabled
runtime's checks are Not configured and raise no alert. The Claude runtime is
qualified, with limits, by bounded live journeys
([evidence](evidence/issue-827-claude-journeys-2026-10-12.md)). Claude work without
native subscription authentication waits visibly. It runs the `claude` that resolves on the
service's fixed `PATH`, looked up when the runtime starts; without one the Claude
runtime is not enabled (Claude work waits as not enabled and never falls back),
and Codex is unaffected. Readiness reports the version it finds and never
compares it: only the Claude Code version the pinned SDK declares was qualified, and
another version is a disclosed limit
([ADR-1011](adr/1011-packaging-and-distribution.md)). Its execution policy differs from
Codex's ([ADR-1008](adr/1008-claude-code-execution-harness.md)):

- `dontAsk` permissions with an explicit tool allowlist and a `PreToolUse` hook.
  cab-assistant's hook checks file-tool paths and refuses every MCP tool but cab's own,
  and gives no decision on other tools; the legacy service's hook denies calls outside policy, including MCP tools off the
  connector tool list, and its task turn at `escalate-approval` uses `auto` instead.
  cab-assistant has no sandbox levels
  ([ADR-1042](adr/1042-assistant-own-modules-and-database.md)). The allowlist and
  `dontAsk` do not bound native extensions, and a mod can still approve an MCP tool
  cab-assistant's hook refuses under the [connector tool list](#connector-tool-list): see
  [Native harness setup](#execution-and-recovery).
- Shell commands run in Claude Code's Seatbelt sandbox with no network and no
  unsandboxed retry. In the legacy service at `escalate-approval`, a command runs outside
  it only after the operator approves it. cab-assistant sets `failIfUnavailable`, so a
  turn without a working sandbox fails instead of running unsandboxed.
- In the legacy service, a sandbox self-test runs before each turn; if it fails, the work
  waits visibly. cab-assistant has no self-test.
- Each task has its own sandbox temporary directory (`CLAUDE_CODE_TMPDIR`); its shell
  sees `TMPDIR` as the CLI's per-user directory inside it.
- File-editing tools are confined by the hook, not by the OS sandbox.
- Claude loads trusted native user, project, local and plugin configuration alongside cab
  instructions; the service user's MCP servers, plugins and hooks start in every turn.
- Agents ask questions only through `cab_ask_question`.

Each runtime's effective policy lists its disclosed limits. For Claude, the
subprocess environment scrub is qualified for sandboxed Bash only and is not applied at the
escalate levels; inherited hooks may perform external effects beyond cab tools, and a
listed connector tool runs with whatever the connector allows. On both harnesses a reviewer
refusing a connector call a message steered the agent to make is unproven
([live record](evidence/2026-12-02-connector-review-live.md)), so tools that send or delete stay
off a list by their names only. A Claude CLI process can outlive a crashed service,
so cab releases the crashed turn only through
[held-turn release](#execution-and-recovery), normally once it verifies that CLI process
exited, and the operator continues it with [Start again](#start-again-and-reset-task).
Start again continues
from the assignment's latest completed turn, so a crash during its first turn
continues in a fresh session. Surfaces the journeys did not test remain limits.
Native Claude subscription metadata is checked without a model prompt. A missing
login waits with fixed, value-free guidance; cab exports no native credential.
Anthropic's terms do not explicitly address a single-operator service driven by its
owner; the [current terms](https://code.claude.com/docs/en/legal-and-compliance)
are rechecked when self-hosting by others is considered.

Configuration forms edit current values in place rather than requiring a complete
replacement. Permitted agents edits retain the full saved set within the existing
request-size limit. The signed-in operator may reveal and edit instructions
and saved search queries in place, and local paths display plainly: the web session is
the operator's own private origin. Reveal is a dedicated read that requires that
session; no CLI credential can make it, whatever its scope. Reveals are not recorded.
Private values stay excluded from lists, exports, CLI coverage output, history and
agent environments, which are the surfaces the exclusions protect. GitHub Project
filters stay kept. Before saving, list every change, including access added or
removed and sources added inactive. Removing all repository access needs explicit
confirmation. A save is keyed against the loaded version: a conflict keeps the
input and shows the newer version, and an unknown outcome blocks further edits
until the original save is checked. Saving never resumes work, clears holds or
grants access by implication.

Every operator write gives one outcome message, sized to its outcome and in plain
language: a quiet inline line on success, and one alert with a single action when
a save is rejected, conflicts or has an unknown outcome. The change list is the
confirmation; consequences are stated there, before the action, not after it.
Identifiers, versions, command names and error codes stay available under a
Details disclosure rather than in the message. A task-view command whose outcome is
unconfirmed (approval, settlement, result delivery, assignment message, Start again,
Reset, question answer, viewing reference and delivery refresh) stays checkable after the
operator leaves the task and returns in the same session, on the task page even when the
service already acted and the item has left its list; a reload, sign-out or session
change discards it. The check resends the original key and body, and settles as refused
only on a definite domain refusal (a conflict or an invalid-input, body-too-large,
unsupported-media or redaction-limit rejection); an authentication, session, availability
or transport failure keeps it unconfirmed. See [action feedback](https://github.com/chrisbanes/cab/blob/archive/legacy-task-service/docs/user-flows/feedback.md).

Project, task list, composer, runtime settings and assignment recovery reads
rebuild once if project or agent instruction revisions or a project's linked
repositories change while the read is in flight; a second change makes the read
unavailable. Project, task list,
composer, runtime settings, Inbox, search and execution list reads capture their
redaction exclusions once per attempt and derive every task's list from them; a
rebuild captures them afresh, and no exclusion list outlives its read. A task's prose is
withheld when its own retained turn requests or recovery identities exceed 128
(each counted separately); other tasks' history never counts. Operator reads redact
with every project's and agent's retained instruction revisions, every declared
credential and every repository path, not only the task's own, so one project's private
material never appears unredacted in another's prose. The installation bound is 4096
distinct values and 16 MiB; past it, reads and actions fail with `503 redaction-limit`
and agent result reports with review metadata fail with "Redaction exclusion limit
exceeded". Archived workspace bindings never count toward it. Credential and workspace
fences still reject changed access material. Comment send receipts recheck
visibility, task version and workspace after loading their redaction exclusions;
a conflict does not undo the recorded provider operation or authorize a resend.

Phone layouts support checking progress, creating tasks, messaging, answering
questions and reviewing approvals. Complex configuration and recovery are
desktop-first; narrow screens must still explain the current state and next step.

#### Drafting runs

In the composer, **Draft with lead** hands a rough idea to the project lead. A
**Drafting run** belongs to its project, not to a task: it creates no task,
assignment, task workspace, result, delivery or GitHub write. It is not a Draft task
whose first assignment writes its own brief: Draft tasks still never run and Ready
keeps its meaning ([ADR-1013](adr/1013-project-owned-drafting-runs.md)).

- **Agent.** The run uses the project lead's agent and runtime, Codex or Claude,
  with a fixed drafting instruction added to the lead's own instructions. A project
  with no active lead cannot draft: the composer says so without starting a run and
  the service refuses the start.
- **Access.** The lead works in a disposable detached worktree of exactly the
  project's linked repositories at their configured refs, each identity-checked like a
  task workspace, with command network access off. It is offered one result tool and
  no coordination, delivery or GitHub tools. A draft never widens repository access.
  This is not a read-only sandbox: reads keep the runtime's normal host access (see
  [Workspaces and execution access](#workspaces-and-execution-access)), and writes
  land only in the throwaway copy. The composer and docs say so.
- **Capacity.** A drafting run is a lead turn: it may use the slots held for lead
  turns, counts against the global cap and its agent's cap but not the project cap,
  and waits, with the same wait reason as any turn, when a limit is full. A
  paused project holds it like any other turn. Stop is available while it waits.
- **Result.** The lead returns a title and an outcome through the result tool. The
  service validates them against the composer's field limits, with a non-blank outcome
  as the composer requires, and lets the lead retry an invalid call; the last valid
  proposal wins. A proposal holding text the service withholds from the operator, such
  as a private path or credential, is refused the same way. A turn that ends without
  one fails the run with Retry.
- **Stop, the time cap and restart.** The operator can Stop a run, and the service
  stops it after a fixed 10 minutes from admission (a constant, not a setting). A
  service restart also ends it. In every case the run is held until the runtime is
  seen to end: terminal status, or verified termination of the recorded process after
  a runtime loss or restart. Acknowledging Stop, the cap expiring or a restart never
  releases capacity by itself. Only then is capacity released, the worktree deleted
  and the run settled as interrupted, with no recovery page or Inbox alert. If
  termination cannot be verified, or the working copy cannot be removed, the run keeps
  its capacity and the composer keeps showing it as stopping; the next service start
  retries the removal and settles the run as interrupted, so a proposal held back
  this way is not offered. Drafting has no operator recovery. A queued run that has
  not been admitted has no runtime to wait for: it is interrupted (or failed,
  after a workspace failure) as soon as its working copy is removed, and stays stopping, with Stop or the next start retrying, if
  the removal fails. A restart that finds a
  run's turn still live is held the same way, whether the runtime reports it live or
  cannot say: nothing interrupts a turn of a previous runtime process, since Codex
  and Claude Code cannot inspect or interrupt a historical execution by its recorded
  identity. The run keeps its capacity and its copy, shown as stopping, until a start
  verifies the recorded process ended. This is an accepted limit. The panel shows a run in progress from its own state even when
  the project has lost its lead; the lead only gates starting another.
- **Fill.** Nothing is saved or created until Save draft or Create. An empty title or
  outcome field is filled. A field the operator already typed in shows the proposal
  beside it with Replace or Keep, so typed text is never overwritten silently. An
  interrupted or failed run shows "Draft interrupted" or the failure with Retry, and
  keeps the operator's idea, title and outcome. The operator can cancel instead. A
  proposal that still cannot be shown when read, because the operator's exclusions
  would change it, is withheld whole: it is never shown empty or altered, never filled
  and never accepted automatically, and the operator can discard it. A run whose
  working copy could not be prepared settles as failed, however late its copy is
  finally removed.
- **Reattach.** The composer's local draft stores the run id, so leaving, reloading
  or locking a phone reattaches to the run. The service keeps a proposal until the
  operator accepts or discards it, or it expires 24 hours after it arrived. A draft
  belongs to the project it was started for: changing the composer's project, or
  discarding recovered input, stops or discards it, and the composer says so.
- **Issue runs.** Improve with lead is a second kind of drafting run with the same
  agent, access, capacity, Stop, cap, restart and reattach rules. `issue.draft.start`
  names an open imported task and an optional operator note (up to 16,000 characters). The
  run records the synced title and body it starts from, which the lead is shown with the
  note, and it may run while the task has work running. Its own result tool, not the
  brief tool, proposes a replacement title (1 to 512 characters) and a non-blank body (up
  to 64,000), the `issue.edit` limits; the text it replaces may be up to GitHub's 65,536
  characters, and a longer issue cannot start a draft; a brief run is offered only the brief tool and an
  issue run only the issue tool. A proposal is validated, checked against the operator's
  exclusions before it is stored, and withheld whole, never shown empty or accepted, if it
  cannot be shown. The operator's edited text is held in the browser session with the run
  id until it is reviewed or discarded; Redraft starts a new run from the current text.
  An issue run creates no task, assignment, result or delivery record.
- **Instruction runs.** An **Instruction proposal** is a third kind of drafting run, with
  the same agent, access, capacity, Stop, cap, restart and reattach rules, started from a
  project's Settings, Instruction proposals tab. It is a bounded, operator-requested
  suggestion, not continuous learning: the lead never searches history, and nothing
  infers a standing preference from what was selected.
  - *Evidence.* The operator selects 1 to 20 items, at most 64,000 characters in all, of
    one project's recorded operator feedback: ordinary operator messages (including
    contextual feedback and sent local reviews), operator follow-ups, and shared
    comments, a comment once rather than per recipient. Question answers, approval
    decisions, agent messages and results are not eligible. The list is newest first,
    redacted like task messages; an item whose text the operator's exclusions would
    change is listed with its text withheld and cannot be selected. An optional note
    takes up to 16,000 characters. A missing, foreign, ineligible, duplicate,
    undisclosable or over-limit selection is refused whole, with no run and nothing
    truncated.
  - *Target.* `instruction.draft.start` names the project's own instructions or one
    non-revoked agent that is the project's lead or a permitted agent. The run records
    the target's version, the project's instructions revision (project targets), its
    exact current text and a snapshot of each selected item with its kind, task title,
    recipient agents, recorded time and text. The lead is shown exactly that, with the
    note. The read lists, for an agent target, every project using the agent as lead or
    permitted agent, and the number of open-task assignments bound to the target.
  - *Proposal.* Its own result tool proposes a summary (1 to 512 characters), the full
    replacement instructions (up to 16,000), a non-blank rationale and generalisation
    (up to 4,000 each; the generalisation says why the change is reusable, or why it is
    not), any conflicts (up to 4,000) and whether the evidence is insufficient, with one
    evidence entry for each selected item: supports, conflicts or not used, with a note
    of up to 1,000 characters. Evidence that does not name each selected item exactly
    once, or unchanged text without insufficient evidence, is refused so the lead can
    retry. Only the target's own text is disclosed in the proposal and its read, as in
    the target's instruction view; other instructions stay withheld.
  - *Review and accept.* The operator sees each item's provenance and use, the
    generalisation, the conflicts, the current and final text with the changed lines,
    who saving reaches and how to restore earlier wording, and may edit the text.
    Generating, reading, editing or rejecting a proposal changes no instructions,
    permissions or assignments. Accept is the ordinary version-fenced
    `project.configure` or `profile.configure` with the reviewed text, offered only while
    the target is unchanged since the run started (the same instructions revision for a
    project, the same text for an agent) and the final text differs; an unknown outcome
    freezes the original key and body and offers Check outcome. Reload recovery first
    reads that exact operation by scope, command type and key; browser-stored commands
    and receipts alone never establish a save. Only an explicit check may resend the
    frozen command under current write gates. It creates the target's next
    revision; new assignments use it and existing assignments keep their captured
    revision until Apply current instructions. Earlier wording is restored with the
    existing restore-revision workflow. After a confirmed save the run is settled as
    accepted; a failed or unconfirmed close remains distinct from the confirmed save
    and retains its close key across reload. Confirmation names only the verified
    save's revision, or says the instructions were saved when that exact revision is
    unavailable. A later independent edit is shown separately.
    Reject discards it and Redraft starts a new run from the same selection. The tab
    retains the previous reviewed run and its edited draft until the replacement is
    confirmed: a definite refusal restores it; an unknown start keeps both identities
    and checks the original request. Run-read failure alone is not a refusal.
    Recovery uses bounded per-tab session storage for the current and previous run,
    only opting proposal drafts into configuration persistence. Storage failure keeps
    current-page edits and discloses the reload limit. New selection prunes run recovery;
    sign-out, expiry and replacement of an accepted authentication identity purge it
    and fence late callbacks. Initial session acceptance after reload permits recovery.
    A changed target makes Accept unavailable and offers Redraft. Loading or failed
    project lifecycle reads show their resource status and Retry, never archived
    truth; mutation tabs need usable direct-ID project data. A failed refresh retains
    a mounted draft while the last usable lifecycle remains available.
- **Operator CLI.** The CLI does not offer drafting, Improve with lead or instruction
  proposals; see [Operator CLI](https://github.com/chrisbanes/cab/blob/archive/legacy-task-service/docs/design/operator-cli.md).

Status: implemented, on Codex and Claude with fake-host tests and on Codex in one
bounded live run ([evidence](evidence/2026-10-18-drafting-live-run.md); [acceptance plan](acceptance.md#drafting-runs)).
The operator API carries `drafting.start`, `drafting.stop` and `drafting.settle`
commands, plus `issue.draft.start` for an issue run and `instruction.draft.start` for an
instruction run, receipted by key, one read of a run by id that says its kind and carries
a brief, issue or instruction proposal, and a paged read of a project's operator feedback
(`GET /api/operator/projects/{projectId}/operator-feedback`). Instruction runs are
covered by fake-host tests on Codex and Claude and one bounded live Codex run
([evidence](evidence/2026-11-11-instruction-proposal-live-run.md)). A run that is held because its
end cannot be verified stays held until a later start verifies it; there is no operator
recovery for drafting.

### Imported issues and source ownership

Make the distinction between local tasks and imported issues visible. Imported task
detail shows the provider, repository and issue identifier, a source link, the last
successful sync, refresh and any sync failure or stale state. Present external
issue status and Project fields separately from cab execution state; an open
GitHub issue can have work waiting for approval in cab.

For the MVP, imported titles and descriptions are read-only in the operator UI,
with Edit on GitHub linking to the source. The local task composer does not edit
imported issue content or create a competing local brief. This UI restriction does
not replace the separate approval required for any integration title/body edit.

**Improve with lead.** On an open imported task the operator can ask the project lead to
draft a better title and body, edit the draft, review it against the issue's current text
and send it as one GitHub issue edit ([drafting runs](#drafting-runs), [operator issue
edit](#github-and-completion)). It is offered on any open imported task, including one
with running work, one that is not Ready and a held one: an edit waits for none of them.
It needs the repository's `issue.edit` grant, a project lead and a delivery credential,
and is unavailable while an earlier GitHub action on the task has an unknown outcome. The
task read gives the first reason that applies, in that order: no source issue, task not
open, no edit grant, no project lead, an unresolved action, no delivery credential.
cab keeps no copy of the edited text and no local override: the edit goes to
GitHub, and the next sync observes the new title and body like a hand edit: the task takes
them without a hold. Nothing is sent without the operator reviewing it.

**Publish to GitHub.** The operator can turn a local task into a GitHub issue
([ADR-1018](adr/1018-task-publication-in-place.md)). It is initiated only from task detail
and the CLI, never by an agent, and the same task becomes that issue's imported task, so the
next sync matches it instead of importing a duplicate. This is the one place a task changes
from local to imported; its title and description are source-owned from then on.

- **Eligibility.** A never-started open local task: not imported, not started (no workspace
  or execution binding, which a draft turn creates), with no local dependency edges as a
  dependent (a task that blocks others may be published; edges are neither dropped nor
  converted), no unresolved publication, a GitHub source with a linked repository and a delivery
  credential. The task read gives the first reason that applies, in that order.
- **Targets.** Each `repository` selection whose repository is linked, and each unfiltered
  `project` selection crossed with each linked repository. `search` and filtered `project`
  selections are listed disabled (`selection-unpredictable`), because whether a new issue
  would match cannot be predicted. A target is also disabled without an `issue.create` grant on
  the repository, a `project.item.add` grant for the Project, or the `project.field` grants its
  readiness writes need; when no write this target can make satisfies a Ready task's rule
  (`readiness-unsatisfiable`, below); and for a Draft task where a new issue with no labels or field values would already meet the
  readiness rule (no rule, or a `lacks` condition that satisfies it), since it would then be Ready
  (`would-become-ready`). Every enabled target predicts
  that the new issue matches the selection and that the task stays as Ready as it is.
- **Ready.** A Draft task never receives readiness labels or fields. A Ready task gets what its
  rule needs on the new issue: under `all`, every `has` label and the first option of every `in`
  condition on the target Project (one write per field), with `lacks` writing nothing; under `any`, a `lacks`
  condition first (a new issue has no labels, so it needs no write), else the first `has` label,
  else the first `in` condition on the Project. The planned writes must satisfy the whole
  rule: a `not-in` condition nothing satisfies, an `in` condition on another Project, or a write
  that contradicts another condition (a `has` label a `lacks` condition names, case-insensitively,
  or two `in` conditions on one field whose sets the first `in` condition's first option does not
  satisfy together) makes the target `readiness-unsatisfiable`. The task keeps its Ready flag through conversion and the next sync recomputes it from
  GitHub; a write that did not land leaves the ordinary readiness-lost or withdrawn hold
  ([ADR-1017](adr/1017-non-agent-readiness-writes.md)).
- **Review, confirm, send.** Review freezes the exact issue (title, body, labels), the target and
  the operation ids of its steps; confirm is the approval in either grant mode and names the
  repository, the text, the labels and fields, the predicted selection and Ready, and that nothing
  reverses it. Send creates the issue, then for a Project target adds the item and sets each
  readiness field, each as its own recorded delivery action with intent before effect. Until the
  outcome is known the write shows as pending, the task is held, and its title, outcome, Ready,
  state and dependencies cannot be changed.
- **Conversion.** After the create is confirmed and the other steps are recorded (confirmed,
  failed or unknown), the task is converted in one transaction. No field is written to an item that is
  not known to exist. GitHub's lists trail a create, so a converted task is forgiven **one** complete
  read of a selection that omits its issue: it keeps its membership, its Ready flag and no hold. A
  second consecutive complete read that omits it (a failed or unknown item add leaves the predicted
  Project membership exactly this way) removes the membership and the ordinary withdrawn hold applies.
  A read that lists the issue again resets the count, and a complete one releases the withdrawn hold
  when the task is Ready, as on any imported task.
- **Unknown create.** The read-back confirms nothing from an empty list. The task stays held and
  nothing is sent again, across restart; a sync skips a new issue carrying an unresolved
  publication's marker. The operator can **Link** a named issue, which must carry the marker and the
  exact text, after which the remaining steps run and the task converts, or **Abandon**, which
  returns the task to local with a warning that GitHub may still have created the issue (the next sync
  would then import it as a separate task). A create GitHub provably refused leaves the task local.
- **Irreversible.** Closing the issue on GitHub is the only recovery. Bounded live evidence: [task publication live run](evidence/2026-10-22-task-publication.md). Publishing is offered only on
  task detail and by the CLI; the board, list and context menus do not offer it.

Label native GitHub dependencies as source-owned and link to the source; do not
offer local overrides. Messages to the lead and task comments stay in cab: cab posts
no comment to the external item, and a message never edits the issue. Keep assignments, conversations,
execution controls and results distinct from provider-owned fields.

Show remote writes as pending until their outcome is known, then as confirmed
success, confirmed failure or uncertain. Do not present local or optimistic state
as a confirmed GitHub update. Refreshing or retrying must preserve the existing
remote-write reconciliation and permission rules.

### Task detail

The task Overview is the task's conversation
([ADR-1022](adr/1022-task-conversation-view.md)). The pinned Decisions and holds
card lists open questions and approvals, pending result review requests, execution
uncertainty or Stop, active source holds, interventions, wait reasons and operator-action
recovery. A review link (`?request=` naming a review) opens the review panel in the card:
the decision, the lead's recommendation, what changed, criteria, evidence and remaining
uncertainty, then Mark reviewed or Send feedback. The same panel serves the Inbox;
conversation stays one link away. Normal writer and
capacity holds while a turn starts or runs stay on Execution, and waiting for capacity
is named by the strip, never pinned. Beneath the card the lead's conversation runs oldest
to newest. First arrival shows the newest entry with Reply docked at the bottom of
the conversation column; returning and incoming updates preserve the existing reading
position. Explicit section, record, request and legacy conversation links keep their
targets. An opened question or approval owns the reading area: its form scrolls
without the docked Reply covering its controls. Reply resumes docking when the
interaction ends or is left; retained receipts alone do not undock it. On phones,
Latest result and Item details follow the conversation. Item details starts closed at
all widths; explicit targets and retained disclosure choices win. Results and assignments
use redacted names and supplied summaries or responsibility. Local Details retains exact
result, assignment, work and source identities, revisions and provenance. Revision pickers
appear only for multiple retained records; unavailable exact selections remain explicit.
The subtitle is the first meaningful outcome sentence, skipping headings, quoted
context and source metadata. The one-line strip shows the state badge, at most one
distinct reason, a clickable operator next action and one source identity chip. A lead
name appears there only when it differs from the project default. Meaningful cab-owned
next actions remain plain text. Stop is offered for pending, active or recovery-owned
work, not an idle Ready task; an open confirmation or uncertain send keeps its control.
Resume stays available for an existing Stop hold. Refresh source,
Focus mode and Improve with lead share More task options; polling and New updates
replace a separate Refresh task control. The brief,
evidence, delivery observations, artifacts, dependencies and assignments stay in the
inspector. Understanding current work must not require reading raw runtime output.

The conversation interleaves captured assistant text (sanitized Markdown with a
raw-text view), operator messages and follow-ups, questions and answers, approvals,
results, delegations and curated tool activity, from one paged service timeline read.
A question or approval is answerable from the attention card or from its place in the
conversation, with one shared request state. Tool activity shows each command's
summary, exit status and duration, with bounded redacted output on request;
consecutive calls are grouped with a failure count and total duration; file changes list
their repository-relative paths, each opening that file in Changes (in a side pane at 1024px and wider, otherwise the tab); a non-command tool shows one
allowlisted target (a path, pattern, query, MCP server and tool, or subagent type),
capped at 128 characters and redacted, with "outside workspace" for a path outside the
workspace and unknown tools name-only; and cab's own coordination calls appear as the
records they produce. A pending or running delegated
assignment takes a durable message from its sub-conversation header.

A turn with safely readable retained reasoning has one collapsed **Reasoning summary**
disclosure on its earliest captured assistant item. A summary-only turn retains its
agent attribution and missing-text context. Expanded summaries are plain text, with
line breaks and a retained-prefix notice only when truncated; they are separate from
assistant Copy/Raw text. Expansion choices and reading position survive routine
refreshes and tab navigation. A successful visibility-changing read replaces the
retained window, including older loaded pages, so erased or newly withheld summaries
are removed. A failed read keeps the existing stale/error notice and Retry; it does
not promise instant retraction of already read browser text. Signing out purges the
session's retained conversation and rejects late responses.

A completed assistant item can gain its summary when its turn finishes. The timeline
read exposes a stable `reasoningSummaryRevision` for exact readable canonical IDs,
turns, text and truncation. Cold reads, matching newest reads and older pages carry
no out-of-page summary text. A changed or `unknown` newest request carries a complete
`reasoningSummaryAnchors` overlay, including authoritative absence, for at most 128
retained turns. It updates only already-loaded exact anchors at any retained depth;
it does not insert unpaged rows. Older pages from another content revision retain
ordinary progress and reconcile once before acknowledging the expanded window.
Privacy resets, session fences, reading position, cursor, draft and expansion choices
retain their existing semantics. The unchanged response adds 94 JSON bytes; a changed
complete overlay can add up to 12,318,458 JSON bytes. Genuine changes need not be rare.

The lead's latest plan is pinned above the composer as a collapsible card, labelled as
the agent's working plan and never as a requirement or the task brief. Its ordered
steps show a symbol and a word for pending, in progress or done, and the card appears
only while the lead has a plan. A compact "Plan updated · 3/7 done" line marks each
change in the conversation and expands to that assignment's current plan. Plans come
from Codex `turn/plan/updated` notifications and Claude `TodoWrite` calls, each behind
a CLI gate cab sets and discloses as a limit; the agent decides whether to plan, so an
absent plan is not evidence that none was made. Only the latest snapshot keeps its
steps, which are redacted and capped.

The task view follows changes through an authenticated per-task stream of content-free
notices ([ADR-1025](adr/1025-conversation-activity-plans-and-change-notifications.md)):
a notice says the task read or its timeline changed, and the page refetches through the
same reads, which stay authoritative. The page polls every 15 seconds while the stream
is not healthy, including after the page has been hidden for a minute, which closes it,
and every 60 seconds while it is, because a change keyed only by another record, such as
a delivery operation or a runtime question, carries no notice.

Preserve the task, assignment and conversation hierarchy: the task retains the
outcome and accountable lead, assignments identify their responsibility, and each
delegated assignment from before delegation was removed appears where its lead
delegated it as a collapsible
sub-conversation with its agent, harness, state and the brief's first sentence, with
the full brief on request. Do not invent narrative
summaries, recommendations or ownership when the evidence is absent. Unavailable or
stale evidence remains explicit: omitted items, expired tool activity and activity a
harness does not capture are inline gaps, and an absent tool row is not evidence
that no tool ran. This presentation adds no terminal, embedded browser or
complete-transcript capability.

Every entry point that opens a task (the Inbox, project List/Board, Search, recovery
links and assignment links) reaches the same task workspace at `/tasks/:id`. There
is no History tab: a link that names the conversation (`#conversation`), an assignment
(`?assignment=`) or a request (`?request=` with `#conversation`) opens the Overview at
that place, reading earlier pages first when it is not in the part already loaded, and
`?section=context` and `#context` open Captured context on Execution. Captured-record
links reveal the same retained material. `#review` and `?section=review` retain Latest result
on Overview; `?section=viewing-reference` opens the viewing comparison and write recovery
on Review beside Local review. A link keeps working in the
former forms `#history` and `?section=history`.
Preserve visible actionable requests, reading position, disclosure choices and
unfinished replies as the task updates. Existing execution, recovery and
exact-material approval controls remain reachable.

### Draft turns

A **draft turn** is a turn of a task's project lead that the operator starts while the
task is not Ready ([ADR-1015](adr/1015-draft-turns.md)). It lets the lead read the task
and its repositories, investigate and ask the operator questions before anything is
admitted for work. It is not a new kind of request: it is a mode of the lead
assignment, so it keeps the lead's conversation, task workspace, questions, receipts and
history.

- **Entry points.** On a Draft task the task page's reply becomes **Start draft turn**,
  with the reason in its place when a draft turn is not available. A project without a
  lead, or a lead that has started, keeps the ordinary reply and its own sentence.
  `cab task draft-turn TASK_ID --expected-version N --message-file FILE
  [--request-id UUID]` does the same. Both send `task.draft-turn {key, taskId,
  expectedVersion, message}`; the message is trimmed and 1 to 16000 characters. The
  receipt records the lead assignment and the work ID and is replayed for the same key
  and content. The command cannot be retracted; Stop holds a queued draft turn and Resume
  releases it.
- **Availability.** The task must be open and not Ready, and have a configured,
  unrevoked lead that has not started ordinary work. One draft turn is queued, held or running
  per task; one that its completed retry or planned-shutdown requeue replaced no longer
  counts. Otherwise the command is refused with 409 `conflict` and a reason
  (`task-not-open`, `task-ready`, `lead-unconfigured`, `lead-revoked`, `lead-unavailable`,
  `draft-turn-active`), which the task read also reports. A Ready task keeps the ordinary
  reply. Project pause, task Stop and capacity do not refuse a draft turn; they hold the
  queued turn like any other.
- **Admission.** Admission drops the task-unready reason for a draft turn, and the
  task-revision-changed reason only while the task's title and outcome match the digest
  captured when the turn was queued, so making the task Ready never makes it stale and
  any edit does. A draft turn refused before it ran gives its messages back (they are
  pending again) and stops counting as the task's draft turn. Ordinary work on a Draft
  task keeps every gate. A draft turn never changes the
  lead assignment's state, creates assignments, results, completion requests or pull
  request bindings, edits task fields, or grants readiness.
- **Tools.** The lead may ask questions and request approval. The service refuses every other
  coordination tool with a deterministic message. The
  existing refusal of readiness labels and fields stays the only readiness protection; label names
  match case-insensitively, as on GitHub.
  An answer to a draft-turn question waits for the next draft turn or for Ready; it
  never starts a turn.
- **Access.** Codex runs the turn with a per-turn read-only sandbox policy and Claude with
  the workspace removed from its writable roots and file-edit hook. Command network
  access is off whatever the project setting says. Reads keep the runtime's host access.
  cab sends the policy and does not claim an independent sandbox. The Codex proof is
  [recorded](evidence/2026-10-19-codex-read-only-turn.md).
- **Ready.** The lead stays pending through draft turns. When the task becomes Ready,
  the lead's initial turn runs as ordinary execution and resumes the same conversation. A draft turn that is still queued or running when the task
  becomes Ready finishes read-only first. Draft prompts and the first ordinary turn after
  draft turns carry the task's current title and outcome.
  Automatic draft turns, triage procedures and readiness proposals are not part of this.

### Start again and Reset task

Two keyed, task-versioned operator commands restart work without a force unlock: there
is no way to release an execution that may still be writing. A held turn is released
only by [held-turn release](#execution-and-recovery); until then it stays held.

- **Start again** (`task.start-again {key, taskId, expectedVersion, workId}`) queues an
  assignment's newest request again when a witness-only proof shows it was refused before
  it ran: the request and intent are held with their matching refusal and an exact
  binding, and no turn, writer admission, capacity reservation, pending effect or stop
  target is recorded. A refusal at admission also records no thread or recovery
  identity. A captured-revision collision that never acquired an execution intent or
  binding has a request-only refusal instead: cab verifies that it has no capture,
  admission, capacity, recovery, stop or pending-effect evidence. This refusal preserves
  the old request and offers Start again, without creating an execution generation.
  Startup repairs eligible stale requests on the same evidence, including old task,
  assignment, agent and instructions captures and obsolete key collisions; it never
  retries them. A stale request with an existing intent and exact binding is refused
  only when its saved thread and turn are null and the admission proof passes. A saved
  thread or turn, ownership, recovery evidence, Stop or pending external effect keeps
  its existing recovery authority. Readiness waits and normal pre-admission source
  revalidation keep their existing behavior.
  A [released held turn](#execution-and-recovery) is a Start again target too: its
  intent is `resolved-failed`, its request held with the release reason, and it keeps no
  writer, capacity, Stop target or pending effect. Start again leaves the assignment's
  conversation revision unchanged, so the new request resumes the last completed turn's
  thread, or starts a thread when none completed; no conversation replacement, receipt or
  operator message is involved. The task read reports it as `not-started` with
  `held-turn-released`. The task page, Inbox, the recovery page and
  `cab recovery restart ASSIGNMENT_ID --yes` (the same `task.start-again` as
  `cab task start-again`) offer it after one confirmation.
  Task and recovery reads name the refusal and Start again or its independent blocker.
  A [pre-turn refusal](#execution-and-recovery) may keep the idle thread it bound
  and its turn-less recovery identity. It does not
  read the refusal's reasons; every current admission check applies again to the new
  request. The refused request and its refusal stay in the history, linked to the new
  request by a restart record, so the restarted work is historically resolved. The new
  request is captured at the current task, agent and instructions revisions, takes the
  assignment's inbox batch and any waiting events in order, and runs in the task's
  workspace. A conversation that has not seen the brief gets the task's current title and
  outcome with it. Nothing is sent to the lead. Replay returns the same receipt; another
  request under the key, a stale task version or a `workId` that is no longer the
  refused request is a conflict. When several assignments qualify the newest by sequence
  is the target.
- **Not offered** for a closed task (`task-not-open`), a source hold (`source-held`, review
  the source first), a held assignment (`assignment-held`), a request cut off during
  submission (`submission-interrupted`), any assignment's newest request that is held for another reason or a writer,
  ambiguity or archival hold (`execution-unresolved`) or when nothing was refused (`nothing-refused`).
  Each refusal is a 409 `conflict` with the reason, which the task read reports as
  `startAgain`, with the recovery that applies. A Stop hold, pause or capacity does not
  block it; the new request queues and is held like any turn.
- **Reset task** (`task.reset {key, taskId, expectedVersion}`) starts a new conversation
  for every assignment of the task: the existing conversation replacement, then a fresh
  first turn for the current lead only. Other assignments are not
  revived. A completed lead is reopened for it. The old conversations, results, history
  and the workspace stay readable and are kept, not reprovisioned; uncommitted work
  that earlier results recorded no longer holds workspace cleanup. The lead's refused
  request, if any, gets a restart record. Reset is available only on an open, Ready
  task whose lead has started, with no queued, running or unresolved execution, writer,
  capacity or effect state, and no task, Stop, source or assignment hold; otherwise it is
  refused with `task-not-open`, `task-not-ready`, `lead-unconfigured`, `nothing-to-reset`,
  `execution-unresolved` or `task-held`. It cannot be undone: there is no restore, and
  the operator UI and CLI say so before sending.
- **Entry points.** The task page's decisions and the Inbox intervention offer
  **Start again** for the `not-started` attention code; the task header
  offers **Reset item…** behind a confirmation. `cab task start-again TASK_ID
  --expected-version N [--work WORK] [--request-id UUID]` and `cab task reset
  TASK_ID --expected-version N [--request-id UUID]` send the same commands and print
  the same reason text.

### Task brief, evidence and assignments

The task workspace brings the brief, assignments, latest result and supporting
evidence together:

- **Issue brief.** Make the desired outcome, acceptance criteria,
  current approach, recorded decisions and unresolved questions easy to find.
  Preserve provenance: imported GitHub content remains authoritative and read-only
  locally, while agent plans and decisions are distinguishable from requirements
  (see [ADR-1025](adr/1025-conversation-activity-plans-and-change-notifications.md)).
  Do not create a competing editable specification or invent missing criteria.
- **Evidence beside results.** Present relevant screenshots, artifacts and
  validation alongside the result or acceptance criterion they support, when that
  relationship is recorded. Identify the reporting assignment and relevant work
  or artifact revision. Distinguish agent-reported claims from recorded verification;
  absent, unavailable, stale or redacted evidence cannot imply a passed criterion.
  Keep earlier results accessible without presenting them as the current outcome.
- **Readable assignments.** Show each assignment's responsibility, assignee,
  requester, known reason for waiting and result destination. Keep the accountable
  project lead identifiable and distinguish assignments sharing an agent. Use
  durable coordination and runtime observations rather than inferring ownership,
  waiting or completion from conversation text. Unknown state stays explicit.
  A [withdrawn delegate](#withdrawn-delegates) reads Withdrawn with its record.
- **Compact progress across tasks.** Summarize the current work state, known wait
  reason and latest available result using source-faithful text. Keep ordinary
  progress and dependency waiting separate from decisions needing the operator.
  List, Board and Inbox entry points must lead to a consistent task
  experience without losing project or source context.
- **Criterion outcomes.** Summarise acceptance criteria using their recorded
  evidence relationships. Distinguish supported, failed, unverified and stale
  evidence; expose the supporting result, assignment and revision. Do not infer
  an overall pass from agent claims, missing checks or a count of supported rows.
  Criterion extraction covers supported literal checklists only; without
  structured records, direct the operator to the supplied brief rather than
  claiming no criteria were supplied.
- **Before/after comparison.** Pair recorded captures with labels identifying
  their role, result and work/artifact revision. Keep the relevant criterion and
  evidence context reachable. Missing, unavailable, redacted or mismatched
  captures remain explicit; an image comparison does not itself verify a
  criterion. Comparison is also usable on phone.
- **Contextual feedback.** From a result, criterion or artifact, let the operator
  inspect the context and edit an “Ask lead for changes” draft before sending.
  Show the accountable lead destination and preserve the exact recorded anchors.
  This is an ordinary local message under existing permissions: it does not
  approve, reject, change task readiness or completion, or post to GitHub. To a
  completed lead on an open task it is an
  [operator follow-up](#operator-follow-up-to-a-completed-lead). A confirmed
  failure retains an editable draft for retry; an unknown send outcome requires
  existing reconciliation before another send, and confirmed delivery has a
  receipt.
- **Changes since viewed.** On Review, identify newer results, superseded evidence and
  changed source requirements relative to the recorded viewing reference.
  Keep earlier revisions accessible. Viewing is not approval. Show no baseline
  or unknown source comparison explicitly; a failed refresh cannot establish
  that requirements are unchanged.
- **Captured assignment context.** On Execution, show who supplied the brief, its captured
  version, recorded instruction/agent revisions and source references, with
  unavailable or incomplete capture explicit. Distinguish that assignment's
  captured context from current requirements. A reference being available does
  not establish that an agent read it. Do not expose secrets or imply complete
  runtime visibility.
- **Recorded changes and delivery.** Keep recorded files, commits, result diff,
  PR identity, checks and findings close to the result. Attribute repair ownership
  only when recorded. Identify provider state, the checked head/revision and
  stale or changed-head evidence; retain a useful no-PR state. Provider refresh
  is a read. A merged PR does not complete the cab task, and these views
  retain exact-material approvals and independent dependency/recovery holds.
- **Search recorded work.** Provide discoverable Search in shared desktop and
  phone navigation for retained tasks, decisions and results within permitted
  project access. Every match identifies its project, parent task and record type,
  including similar matches from different projects. Open the exact matching
  section and revision, with historical results labelled. Return preserves query,
  filters, selected match and reading position; returning to the originating
  workspace preserves its view state. Distinguish no matches, partial coverage
  and failed search. Search does not promise a complete runtime transcript or
  access to unavailable, redacted or unretained material.

Integrated editors, terminals, browsers, extra execution providers and remote
execution are outside this scope. The [task workspace evidence](evidence/ui04-task-workspace.md)
records deterministic qualification and its visual and runtime limits.

### Task workspace inspection and local review

The task workspace provides **Files**, **Changes** and **Local review** sections of the authenticated task route, so every entry
point that opens a task reaches them. This is post-MVP capability; it adds no
release or cutover gate. The Files, Changes and Review entries under the latest
result scroll in place and keep the entry's origin for "Back to originating view". Exact links accept `path` with optional
`repository`, comparison `target`/`repository`/`base`, `result`,
and a sent `review` operation; missing or unauthorised targets explain their
state and never substitute other bytes. At 1024px and wider the Overview's Changes
actions (a conversation's "Open in Changes" and the latest result's Changes link) open
the same Changes view in a resizable side pane beside the conversation, in place of
the inspector, with Close and Open full width; below 1024px, and for every deep link,
they select the Changes tab. The pane is page state only: it is not in the URL, nothing
is stored on the server, and a reload opens the normal layout. At 1024px and wider a
`Focus mode` button in the task tools row, and the `\` key (ignored in editable fields
and dialogs and with Ctrl, Alt or Meta held), hide the inspector and the Changes pane so
the conversation takes the whole row; the choice is remembered per browser, and a link
to an inspector section or a Changes action shows the panel it needs for that visit.
Below 1024px nothing changes.

- Give reviewing code changes and inspecting generated outputs equal weight,
  including repository-free task outputs.
- Preview text/code, Markdown, common raster images and PDFs. The Files tab is
  preview-only: unsupported files remain visible with metadata, without file
  downloads, workspace export or execution. Only files a result references can
  be downloaded (see [Files an agent produced](#files-an-agent-produced)).
- Read result-linked files from the workspace or the result's recorded commit
  and keep no copy, so a file never committed lasts as long as its workspace (see
  [Files an agent produced](#files-an-agent-produced)).
- Hide ignored clutter initially and allow the operator to reveal ignored files.
  Sensitive/private-path exclusions remain enforced in every inspection surface.
- Offer a comparison dropdown with Branch, Last turn and Uncommitted targets.
  Uncommitted supports staged and unstaged filters. Branch compares current
  contents against the merge base with the task's base branch, displaying that
  branch and exact baseline commit.
- Last turn means the actual most recent agent turn that could change the task
  workspace, not the latest reported result or completed assignment. It requires
  bounded before/after change capture, identifies the agent and discloses
  incomplete capture. Existing result/work revisions alone do not provide it.
- Keep only the latest finished turn's capture as turn history. Evidence retained
  with a result has its own lifetime and must not disappear when that turn
  capture is replaced.
- Keep the displayed inspection stable until explicit refresh, with observation
  time and known changes disclosed. Inspection does not pause agents or clear
  any execution, dependency or ownership hold.
- A capture that is excluded, oversized, unavailable or changing records a
  specific evidence gap rather than blocking the result. Never substitute later
  bytes for the missing historical capture.
- When the base branch cannot be established, show the missing baseline and let
  the operator select a locally available base branch for inspection. This does
  not fetch, check out a branch or silently substitute a guessed baseline.
- For a failed, interrupted or uncertain latest turn, show any available partial
  observation with its recorded outcome, time and unsettled state. Missing
  capture remains unavailable; observing a diff cannot establish that execution
  or further writes have ended.
- Identify each repository and its own comparison baseline. Repository-free
  workspaces support file inspection and turn capture; Git comparisons are
  unavailable there. Include untracked, deleted and renamed files where
  applicable, with truthful binary/unsupported states.
- Restrict every listing, preview and capture to authorised task contents.
  Reject unsafe paths and symlink escapes; enforce bounded reads and rendering
  without exposing excluded content or executing inspected content as the app.
  Existing historical results are not backfilled with later bytes. Editing,
  terminals, whole-workspace snapshots, arbitrary revision comparison and native
  desktop integration are outside this scope.

The [inspection acceptance scenarios](acceptance.md#post-mvp-task-workspace-inspection)
define the required evidence. The numeric limits below are engineering bounds
within these contracts.

#### Files and previews

Authenticated JSON GETs return a task workspace directory listing and one file
preview. Each request names a current task and either the repository-free
workspace root or an exact bound repository ID; clients cannot supply filesystem
roots. The session is checked again after the awaited read. These routes provide
no file download, terminal or edit action.

The server scans one directory level, with a maximum of 32 path segments and
2,048 UTF-8 path bytes, 4,096 entries scanned and 256 returned, a 2-second Git
ignore check with 1 MiB combined output cap, and a 2 MiB Git input cap. Text and
code are limited to 1 MiB; PNG, JPEG, GIF, WebP and PDF payloads are limited to
8 MiB. Raster dimensions are limited to 16 megapixels. PDF is returned only as
bounded base64 data with a 10-page display limit. Failed Git ignore
classification returns an incomplete availability result rather than revealing
entries whose ignore state is unknown.

Both workspace and repository scopes omit `.git`, `.ssh`, `.aws`, `.gnupg`,
`.netrc`, `.npmrc`, `.pypirc`, `.env`, `.env.*`, `*.pem` and `*.key` path
components, case-insensitively; direct requests return an empty excluded state.
`showIgnored` reveals Git-ignored repository files and the documented
repository-free clutter names (`.DS_Store`, `node_modules`, `.cache`,
`__pycache__`, `.pytest_cache`, `.mypy_cache`, `.ruff_cache` and `coverage`),
but never overrides private-path exclusions. Previews require a regular
single-link file, a no-follow open and stable file, root and task-binding
identity around the read. Text, Markdown and HTML are inert UTF-8 in JSON;
raster and PDF bytes are typed base64 data, never navigable file responses.
These checks enforce path-based exclusions and bounded current-file reads;
they are not semantic secret scanning or host-wide read isolation.

The Files section renders Markdown inertly with a Source view, fits/zooms/pans
rasters, and renders PDFs through a pinned `pdfjs-dist` worker onto an app-owned
canvas. Directory rows come first, then other entries, alphabetically within each
group; file sizes use readable units and retain exact bytes in row details. There
is no download, export or execute action. Read-only inspection
rechecks may reuse a successful Git worktree identity read for up to 1 second
while the worktree root and its `.git` entry keep the same filesystem identity.
Execution admission always rereads Git.

#### Comparisons and turn capture

Authenticated JSON comparison reads are served at
`/api/operator/tasks/{taskId}/comparisons`. Branch reads compare against the
exact merge-base commit of an operator-selected local base branch. Without a
selection they default to the task repository's configured ref when it names a
local branch; otherwise the operator selects one. They do not guess a base or
fetch or check out refs. Uncommitted reads support all,
staged and unstaged changes. Repository-free tasks can be observed around an
actual workspace-capable turn, while Git comparisons remain unavailable.
Comparison IDs stay stable until an explicit refresh; an old ID is never
silently redirected to newer workspace contents. Current exclusion, binding,
task-access and session checks apply again before stored comparison projections
are returned. Local Git reads follow the Git subprocess rule under
[Workspaces and execution access](#workspaces-and-execution-access) and also
disable fsmonitor and replacement refs. Before a working-tree diff, the service
discovers only configured clean/process filter names, applies empty command-line overrides with
`required=false`, and checks the names again afterward. Discovery accepts at
most 64 ASCII driver names of at most 64 bytes and 16 KiB of key-name output;
malformed, oversized or changed names produce a gap. This recheck reports
observed name changes but does not claim containment of concurrent Git-config
edits outside that observation. The reader does not execute those filters or
write Git configuration.

The Changes section reads these exact-ID comparisons. Each repository keeps its
own local base and change set. Split and unified diffs share line selection, and
phone shows only the unified diff.

The durable SQLite turn slots keep the latest finished capture and a separate
pending or unsettled capture. A capture records the admitted task/work revision,
request sequence, assignment and agent revisions/IDs, exact runtime thread
and turn IDs when bound, outcome, timestamps, before/after observations, and
immutable comparison sides. Capture or store failure remains an explicit gap;
it does not determine runtime completion, clear a hold, or replace the previous
finished capture. Exported side text is checked against its original byte hash,
size, line count, path, side and range before it is retained or returned. This
export feeds review context; the bounded copy remains distinct from the
latest-turn slot and from review delivery.

Comparison and each before/after observation scan at most 4,096 entries and
return at most 256. A text file or side is limited to 1 MiB, source bytes to
8 MiB per comparison/observation, combined Git-child output to 2 MiB, and
rendered diff output to 1 MiB. Diffs are limited to 2,048 lines per side and
4,000,000 diff operations. Each local Git child has a 1.5-second timeout, and
each comparison/observation has a 5-second clock. Durable serialized comparison,
side and capture payloads have a 20 MiB per-record limit.

The 5-second clock is an observation budget: when useful scan/read work exceeds
it, the comparison records a `time-limit` gap. Awaited workspace validation,
current-policy checks and bounded Git-child cleanup may extend beyond that
threshold, so it is not a strict wall-clock response guarantee. These limits
can produce incomplete comparisons and are engineering bounds, not a claim of a
whole-workspace snapshot. Real Codex turn capture is qualified by one bounded
repository-free journey ([evidence](evidence/wi03-turn-capture.md));
fake-runtime evidence does not establish broader native runtime behaviour.

#### Result workspace identity

Results reference Git instead of retaining copies
([ADR-1033](adr/1033-results-reference-git.md)). In the transaction that records
a native `cab_report_result`, the service records, for each repository of the
task's ready workspace, its HEAD commit, its branch (none when detached, as cab's
task worktrees are) and whether it had uncommitted changes, counting untracked
files and not ignored ones. Exact callback replay records nothing new. If the
workspace cannot be observed, the result is still recorded with no workspace
state, and its views say "Workspace state was not recorded"; results recorded
before this existed read the same way and are never backfilled. The task read,
the result page, `cab result get` and the task workspace show the same values; a
branch name is shown under the current disclosure exclusions, and withheld when they
cannot be established.

A linked artifact file is served from the workspace while its bytes still match
the recorded size and SHA-256 (`x-cab-evidence-source: recorded-workspace`).
Once the workspace copy has moved on or the workspace is removed, it is read from
the commit its result recorded, in the repository that owns the worktree
(`recorded-commit`), with the same size, hash and image checks. A result belongs to
the workspace generation its work ran in: after a removed workspace is replaced, its
artifacts are read only from that generation's repositories at the recorded commit,
never from the new workspace or from whichever repository a later workspace places at
the same relative path, and once a workspace has been replaced, a result whose
generation cannot be attributed is not read from a commit. A workspace-file review
anchor captured in a removed generation keeps its retained excerpt and reports an
unknown status rather than being compared with the new workspace. A gap anchor, which
records no root, is attributed by its work or, failing that, by its capture time against
each generation's creation and completed removal: it reads as a gap in the current
generation and as unavailable when it belongs to a removed one or cannot be attributed. Managed repositories keep automatic garbage collection off, so a
removed workspace's commits stay readable. A file that was
never committed and has changed since is not served. Both reads apply the current
policy first and again after reading: a repository the project no longer links
or an excluded or control path is withheld, and a policy change during the read
withholds the bytes.

#### Files an agent produced

The files an agent produced are the files its results reference: each
`review.artifacts[].file` names a workspace-relative path, its size (at most
5,000,000 bytes), SHA-256 and type. cab stores no copy
([ADR-1039](adr/1039-one-agent-per-task-behind-one-inbox.md)); the item page's
Evidence lists each file with its label and size and opens it by type. The task
read carries each file's type and size, never its path, and only for an artifact
whose label it discloses. A file is read once it is on screen, such as when the
Evidence section opens:

| Type | Shown as |
| --- | --- |
| `image/png`, `image/jpeg`, `image/gif`, `image/webp` | Inline image |
| `text/markdown`, up to 1 MiB | Rendered Markdown, without HTML, links or images |
| `text/plain`, `text/csv`, `application/json`, up to 1 MiB | Text |
| Larger text, `application/pdf`, `application/octet-stream` (anything else) | Download |

Every file can also be downloaded, named after its label's stem in safe characters
with the extension of its recorded type (`.bin` for `application/octet-stream`). A result records a path that is relative and
free of `..`; the read resolves it against the workspace's real path and refuses a
path that leaves the workspace, a symbolic link, anything but a regular file, a
size or hash that differs from the record, and content that is not its type: the
image or PDF signature, or UTF-8 text without NUL bytes for the text types. Every
type but the images is also withheld when its bytes, read as UTF-8, contain a
value the current disclosure exclusions withhold.
Responses carry `Content-Disposition: attachment`, `X-Content-Type-Options:
nosniff` and a Content Security Policy of `default-src 'none'; frame-ancestors
'none'; sandbox`, so workspace content never
renders as a page; HTML and SVG are not supported types.

Files last as long as their workspace. Once the workspace a result ran in is
removed, the task read marks that result `workspaceRemoved`, and a file its
recorded commit cannot supply, so its read is not found, shows "No longer
available" rather than an error. Any other failure, such as a withheld read, shows
that the preview is unavailable and offers a retry.

Workspace cleanup refuses while a result recorded uncommitted changes in a
repository and that work is neither committed nor delivered, naming the result:
committed means the repository's HEAD moved to a proved descendant of the
recorded commit; delivered means the head of a change request its agent pushed and
registered (open or merged, as last read) is one. An ancestry
Git cannot prove counts as neither. Task reset is the explicit discard: it marks
the task's uncommitted result work as discarded for cleanup, and cab never
commits, stashes or deletes workspace files for it.

Review context is limited to 256 KiB per anchor, 128 anchors and 16 MiB per
task, and 512 MiB per installation. Quota pressure records a gap for new
material and never evicts referenced bytes. These limits count logical BLOB
payloads; SQLite pages, indexes, WAL and filesystem overhead can increase disk
use. Offline SQLite backup, verification and restore include review-anchor
BLOBs; managed workspace contents remain outside the snapshot. Starting this
version drops the retained result evidence tables of earlier versions; their
space returns to SQLite's free list.

#### Local review

File inspection remains read-only; review drafts and submission are explicit local
feedback actions. The single-message contextual feedback workflow remains
available alongside batched reviews.

- Select a single line or range in supported text previews or either diff side,
  including deleted lines. Collect comments across files within the same task;
  add, edit or remove draft comments and supply an optional overall summary.
- Bind each comment to exact task/repository/file content identity, line range,
  applicable diff side and source comparison/result/turn context. Retain bounded
  reviewed context independently of latest-turn replacement or workspace cleanup;
  this extends retention to review anchors, not whole workspace snapshots.
- Later changes mark affected comments outdated without silently moving them to
  newer contents. Unavailable or unknown comparisons remain explicit; file paths
  and line numbers alone cannot establish exact identity. Retention limits and
  access exclusions still apply, and missing original context is never replaced
  with newer bytes.
- Let the operator inspect the complete draft and named project-lead destination
  before Send review. Submit the comments and optional summary together as one
  logical review, with a receipt and exact anchors available to the lead.
- Preserve drafts through navigation and refresh under existing session/privacy
  rules. Confirmed failures retain editable content; uncertain submissions keep
  their original payload and identity for reconciliation without duplicate sends.
  A draft write that is lost, or still unanswered when the operator leaves the
  task page, stays checkable from the Local review panel on return, and the check
  replays the same request. A browser reload discards that pending check; the
  server draft stays authoritative, so an anchor staged for a comment that was
  never saved is left unused.
- A review delivers local feedback only. It does not publish to GitHub, approve
  or reject work, change readiness, grant merge authority or clear holds, and it
  never reopens or completes a task. Sent to a completed lead on an open task, it
  resumes that lead assignment as an
  [operator follow-up](#operator-follow-up-to-a-completed-lead). Submitted reviews
  remain recorded feedback; draft removal does not retract a submitted review.
  Retraction, threaded resolution and formal review verdicts are not supported.

Review anchors retain a bounded original excerpt, exact source hash, line and
byte range, side, source identity and observation time. Comments stage exact
anchors through `review.anchor.stage` from a current file (`workspace-file`)
or a comparison side (`comparison-side`);
Shift extends a line range. Anchors are allowed for the repository-free root and
for repositories linked to the project, which is how production binds task
repositories. Drafts may select a current workspace file or
an exact comparison side without a result. A supplied result association is
validated against the task's recorded result and its work; a comparison-side
anchor remains comparison evidence even when associated with a result. Sealing moves the
exact anchor IDs into a durable submitted-context reference; it is not a review
delivery or receipt. Discarding a sealed draft preserves its submitted context.
Anchors continue to resolve their original excerpt after file edits, latest-turn
replacement, workspace archive/cleanup and service restart; missing comparisons
are reported as unknown or unavailable without retargeting to newer bytes.

- `GET /api/operator/tasks/{taskId}/review-draft` returns the current
  session's draft. `review.draft.save` and `review.draft.discard` carry the
  expected draft version. Limits are 32 comments, 4,000 characters per comment
  or summary and 16,000 serialized bytes per draft; oversized drafts are
  rejected before any anchor seal or event. A sent draft stays frozen until
  discarded, which starts the next review and keeps submitted context.
- A draft belongs to its authenticated session and to an access fingerprint
  made of the task, project, workspace binding, exclusions, linked repositories
  and control paths. Sign-out, expiry and restart remove an editable draft.
  After an access change the draft's text and anchors are rechecked: it is
  kept and rebound when still permitted, and removed only when something is
  now excluded. A "removed unsent draft" notice appears only when the removed
  draft had text or anchors, and clears on the next draft save. Unrelated task,
  agent or configuration version changes do not remove a draft.
- `review.send` freezes one operation for the named project lead, who must be
  the task's current lead assignment: pending or running, or completed on an
  open task, which the review resumes as an operator follow-up. Any outcome
  without a receipt is unknown. The draft read exposes the owning session's
  frozen operation, and the browser keeps only its identity, never comment text.
  Reconciliation uses `review.send.reconcile` with the same key and material. A
  rejected or not-recorded receipt returns to the editable draft.
- The lead's message gives each comment's exact source: repository or task
  workspace, path, lines, context, side, comparison or result item, turn,
  source hash and retained anchor ID, plus an original excerpt of up to 12
  lines or 800 characters. A shortened excerpt is marked as shortened. When
  excerpts would take the message past 16,000 bytes, all excerpts are omitted
  and the message says so. If identities alone still exceed the limit, the send
  is refused with `local-review-batch-too-large` before any operation is
  recorded, and the draft stays editable.
  `GET /api/operator/tasks/{taskId}/local-reviews/{operationId}` shows the sent
  review with original anchor context under current access policy, and a
  recorded one carries `recordedAt`, the time it was recorded. Text from a
  rejected or not-recorded operation is shown only to its own session.
  `GET /api/operator/tasks/{taskId}/local-reviews` (no query parameters) lists
  up to 50 recorded reviews newest first, each with `operationId`, `reviewId`,
  `recipientAssignmentId`, `eventId` and `recordedAt`. Unsent operations are
  never listed. Both reads apply the current session and access policy.
- Definitive no-delivery outcomes keep the draft editable. A frozen operation
  whose anchor is unavailable when sent is rejected with `anchor-unavailable`
  (an excluded anchor with `excluded-anchor`). When the named recipient is not
  the task's current lead, the lead is held, the task is not open, or a
  completed lead's latest result is not its newest unambiguous work, the send
  is refused with `local-review-recipient-unavailable` (409) before any
  operation exists.
- Review delivery queues one local operator message and receipt; to a
  completed lead it queues one operator follow-up instead. It never calls
  GitHub or changes approval, readiness, merge authority or holds, and it never
  reopens or completes a task.

#### Operator follow-up to a completed lead

Addressing feedback to the task's lead is the request to resume it. A review can
therefore change the lead assignment's state, but never the task's readiness or
completion.

- An ordinary or contextual operator message, or a local review, sent to the
  task's current lead whose assignment is completed, while the task is open,
  records an operator **follow-up**: the same lead assignment returns to pending
  under a new assignment version and work revision, linked to the lead's latest
  result. The message or review is delivered as the follow-up's instructions with
  exact anchors, and its receipt records that the send resumed the lead.
- Before sending, every entry point that addresses the lead states that the lead
  has completed and will resume. Send keeps its label; messages and reviews use
  the same wording.
- If the lead completes after the operator began composing, the send is still
  delivered as a follow-up and the receipt records the resume.
- Feedback is refused, with the draft kept editable, when the task is done or
  cancelled, the lead is held, the addressee is not the current lead, or the
  lead's latest result is not its newest unambiguous work. Feedback never
  reopens a task; that remains a separate explicit action.
- Receipts, idempotent replay and unknown-outcome reconciliation are unchanged;
  replaying a send never resumes the lead twice. A delivered follow-up cannot be
  retracted; the existing pause and stop controls are the recovery path.
- Holds, approval, readiness, merge authority and delivery settlement are
  unchanged. On a paused project, admission still holds dispatch.
- A local review does not resume a lead whose recovery continuation is waiting
  on an operator message. While that continuation waits, the Local review panel
  says that sending the review will not resume the lead and that an ordinary
  message is needed.

Contract details:

- The follow-up reuses the agent follow-up mechanism: one
  `assignment-follow-up` inbox event whose `instructions` are the message or
  the rendered review (with any contextual `reference`), and one
  `coordination_follow_ups` row whose `requester` is `operator`. The resumed
  turn's new work revision is allocated at admission, as for agent follow-ups.
- The `message` command's `coordination` receipt, the `review.send` and
  `review.send.reconcile` `local-review-operation` receipts and the local review
  operation read carry `resumedLead: true` when the send resumed the lead.
  Replay returns the same receipt.
- Refusals for a completed lead are definitive 409s: `conflict` for messages
  (`Follow-up unavailable: task is not open`, `Follow-up unavailable: latest
  result is not the newest unambiguous work`, or the existing
  pending-or-running refusal for a held lead or non-lead) and
  `local-review-recipient-unavailable` for reviews. A defensive guard also
  refuses a result that already has a follow-up (`Follow-up unavailable: latest
  result already has a follow-up`); a follow-up returns the lead to pending and
  any turn that completes it again has newer work, so this is not expected to
  occur.
- Resumability keys on the result's work identity, not the assignment version:
  the lead's latest result stays resumable while it is the newest unambiguous
  work of the current conversation. Adopting current instructions on a completed
  lead therefore keeps it resumable, and the resumed turn runs under the adopted
  revisions.
- The operator task read adds optional `leadFeedback`: `mode` is `receives`,
  `resumes` or `unavailable`, computed by the same rule that accepts the send,
  and `awaitingRecoveryMessage` is true while an ordinary operator message to
  the lead would record a waiting recovery continuation. A follow-up never
  records a recovery continuation.
- The operator task read adds optional `repositoryLinked`: true when the task's
  project links at least one GitHub repository. It carries no paths. It also adds
  optional `repositoryNames`: `{repositoryId, name}` for each of the project's GitHub
  links whose ID and verified `owner/name` are both disclosable under the task's
  exclusions; the task workspace labels repositories by it, display only. The
  task page shows delivery status and refresh only for a task with a GitHub
  source, a linked repository or a bound pull request.
- The task Reply composer (including contextual "Ask lead about …" drafts) and
  the Local review panel show one status line from `web/src/lead-feedback.ts`:
  "<Lead> has completed its assignment and will resume to address this
  feedback." A resumed send reports "Sent. <Lead> resumed with this
  feedback." in the composer and "<Lead> was resumed with this review as a
  follow-up." in Local review. Local review shows the recovery-continuation
  copy while `awaitingRecoveryMessage` is true; Send stays enabled.
- "Newest" is judged within the lead's current conversation: work revisions
  restart after a conversation replacement, and a result from an earlier
  conversation is never resumed.
- Follow-up messages in the operator task read carry `requester`
  (`assignment` or `operator`), shown in the task message history.
- A delegated assignment's sub-conversation offers Reply where a shared comment
  would reach it (pending, running, or completed and resumable); Reply selects it in
  the task composer, whose send, preview and unconfirmed-outcome check are the
  composer's own; the sub-conversation holds no second composer.

#### Shared task comments

A **task comment** is one immutable operator-authored contribution to the task's
shared conversation, with zero or more explicitly selected **recipients**: existing
assignments of that task, the lead or a delegate. It is the task Reply composer's
ordinary send. It does not change `message`, `follow-up`, `review.send` or the
explicit draft turn, which keep their single-recipient contracts, and contextual
"Ask lead about …" feedback and the Local review panel stay lead-only with their
exact references and anchors.

- The composer starts with the lead as a visible, removable `@lead` recipient. Other
  assignments are added from a task-scoped picker; two assignments of one agent are
  told apart by the brief's first sentence, and by short assignment ID only when that
  also matches. Removing every recipient is a deliberate record-only comment that
  wakes nobody, and a refresh never restores a removed
  recipient. An assignment's Reply action selects exactly that assignment.
- Recipients are chosen by assignment identity and expected version. A name, `@name` or
  agent in the text, whoever wrote it, resolves nothing and wakes nothing. A comment never creates an
  assignment, grants a permission, reopens a task or changes the lead binding.
- Before Send the composer previews each selected recipient from the task read's
  `commentRecipients`: `input` (a pending or running assignment receives the comment
  on its next eligible turn), `resume` (a completed assignment resumes as the same
  assignment through an operator follow-up) or `unavailable` with a bounded reason
  code (`task-closed`, `held`, `cancelled`, `no-resumable-result`,
  `already-followed-up`, `unresolved-destination`, `recipient-withdrawn`). A completed
  delegate also needs
  a resolved result destination, as an agent follow-up does. The preview is
  advisory; the service decides again at commit. Absent `commentRecipients` means the
  service has no shared comments, and a client must not fall back to another send.
- `task.comment.send` takes `{key, taskId, body, recipients:[{assignmentId,
  expectedAssignmentVersion}]}` and records, in one transaction, the comment, one
  delivery per recipient (an `operator-message` inbox event, or a follow-up and its
  `assignment-follow-up` event), each ordinary-input recovery continuation, and the
  receipt. Every recipient is validated first; one unavailable, unknown, wrong-task,
  duplicate or stale recipient, a held assignment or a task that is not open
  (even with no recipients) refuses the whole comment with nothing recorded, and the
  draft stays editable. Refusals are definitive: `conflict` (409), `forbidden` for an
  assignment outside the task (403) and `invalid-input` (400).
- Recording a comment starts nothing. Delivery rides the existing inbox and
  scheduler admission: pause, Stop, capacity, readiness, permissions, approval,
  instruction and agent revisions, execution ownership and terminal or callback
  uncertainty keep their authority, and a running turn is never overlapped. Later
  comments to a running assignment are input for its next turn.
- The `task-comment` receipt carries the comment ID, the canonical payload hash and
  each delivery's assignment, event, recorded effect (`input` or `resume`),
  resulting assignment version and follow-up. Recipients are canonicalised by
  assignment ID, so the hash is independent of selection order. Replay of the same
  key returns the stored receipt before any current eligibility is consulted, after
  a restart, task completion or lead replacement; the same key with different
  content conflicts. The receipt records enqueue or resume, not eventual execution.
- `GET /api/operator/operations` reads `type=task.comment.send` with
  `scope=task:<id>`. It never writes and returns the existing recorded or
  not-recorded envelope. The browser's Check reads it first, accepts only a receipt
  matching the frozen key, task, hash and recipients, and only on not-recorded
  replays the identical frozen command. A not-recorded read does not prove an
  in-flight request cannot commit, so a fresh key is never generated; a failed read
  or mismatched receipt stays unknown. When the receipt shows the comment was recorded but its post-commit scheduler wake-up was
  lost, the queued deliveries are admitted at the next scheduler wake-up (a later command,
  a source refresh or a restart); the check does not repeat the wake-up.
- A sent comment and its recipient set are immutable and cannot be recalled;
  correction is a new comment. Pause and Stop are the recovery controls once work may
  have started. An unsent draft stays editable after any definitive refusal.
- The conversation timeline shows each comment once at the task root, with its
  recipients and their effects (`kind: task-comment`, `assignmentId: null`, ordered
  after messages by creation time and sequence), even when the task has no lead. Its
  recipient events are execution input and are not separate posts; the task read
  marks them with `sharedCommentId`. Older messages are unchanged and no comment is
  backfilled from them.
- Storage adds `coordination_task_comments` and `coordination_task_comment_deliveries`
  and raises the startup migration level to 10; a database at a lower level is
  snapshotted first. Existing receipts, events and local review anchors are not
  rewritten.

### Readable task histories

Default to meaningful task activity and group conversation content by durable
assignment. Identify each group by assignment, assignee, latest status and time,
with a source-faithful excerpt rather than an invented summary. Older completed
groups can be collapsed. Opening a group initially shows a bounded recent preview
and its result, with Show earlier for the rest. The preview count is a presentation
choice, not a fixed acceptance requirement. Long messages have
expandable previews. Provide Expand all, Collapse all and a chronological view of
available captured conversation content, retaining omission and redaction notices.

Preserve expansion choices, unfinished replies and reading position as updates
arrive. Follow new messages only when the operator is already at the end of the
conversation; otherwise show a new-updates control without moving their position.
Updates must not reopen collapsed groups or replace unfinished replies.

The assignment view retains sanitized completed assistant text bound to the exact
task, assignment, work and runtime turn, including its instruction and conversation
revisions. Partial text is not persisted. Streamed byte counts for an unfinished
item are batched and written when the item completes or is omitted, at turn end or
shutdown, or about one second after the first unwritten delta, so a crash can lose
about one second of those counts; completed text is unaffected. The view labels unfinished or
omitted items and limits the displayed item history; it is not a complete model/tool
transcript. Known private instructions, GitHub
source and delivery credential references, their environment key names and values,
environment values whose names match `TOKEN|SECRET|PASSWORD|API_KEY|CREDENTIAL`,
and workspace/control paths are excluded before storage; current exclusions are
also applied when reading history. If safe redaction is unavailable, text is
omitted. A private redaction-only ledger retains exact removed project instruction
and exclusion values indefinitely, without project ownership or restoration metadata.
Only sanitization consumes these values; they are never instructions, model context,
public projections or ordinary exports. Existing database backups include the ledger.
The union of live and retained inputs fails closed above 4096 distinct nonempty values,
16 MiB UTF-8 total or 64 KiB per value, or when inputs are unavailable. Transactional
capture is implemented; project deletion and lifecycle controls remain planned.
Diagnostic capture failures and missing history cannot establish
completion, release ownership or bypass an execution hold.

### Human requests and execution controls

Support agent requests for user input as first-class durable questions, including
structured question interactions such as AskUserQuestion or the selected runtime's
equivalent. Adapt supported runtime requests into the same cab question model
as `cab_ask_question`; tool names alone do not establish runtime support.
Preserve the originating task, assignment, conversation and request identity, and
surface the question in the attention inbox and task detail.

Direct agents to structured forms, one question per decision with options and a
recommended option, for decisions with known alternatives; plain questions are for
open-ended input. The `cab_ask_question` description also advises agents to pass
what they checked as `evidence` (facts with a status and check time, sources with a
link and quote) rather than prose only, and to word each option label as the action
it takes; this is guidance only, and no question is refused for lacking either.
Evidence is display text: at most 8 items, links limited to http and https, and cab
fetches nothing. It is redacted like question text; a decision whose evidence holds
an excluded value is withheld whole. Each question and approval leads with a request headline: one
plain-language line stating the decision. `cab_ask_question` refuses a form question
label or plain question longer than 120 characters and an option label longer than
80 characters. It also refuses any of these that contains a line break, a UUID, a SHA
(a hex run of 7–40 characters with a digit), a `provider-<code>` failure code or a
GitHub node ID.
Every choice option needs a description stating what choosing it causes; a
recommended option stays optional. A plain question may carry background as
`context`. The refusal names each field and the limit or pattern so the agent can fix
its input, and writes nothing. `cab_request_approval` applies the same rules to an
`action` that is not a known delivery action kind; a known kind keeps its exact
`action` for approval and shows a headline written by cab. Questions from the
runtime's own question tool are not validated. Every Inbox headline is
shown on one line with the full text in the request pane. Background in a cab form
question's description or a plain question's context sits behind a collapsed Details
disclosure; a native question's text and option descriptions stay visible.

An agent cab does not run asks through `cab-assistant` with a bearer credential
([ADR-1044](adr/1044-outside-decisions.md)). Only a signed-in browser session can answer, dismiss
or snooze a question or Notice, or snooze a thread; a bearer credential is refused. This does not
stop an agent with full access to the same Mac, which can read the browser's session or cab's data
directly. While its decision is open, only that credential
can update it, by the decision's id: the new content replaces the old in place, on the same card
and thread, and an answer to the old content is refused. An update alerts again only for a new
risk and sends no reply. A settled or expired decision cannot be updated; the agent asks a new
one. The question may say that the agent is stopped without the answer, or what the answer holds
up. Today shows this as the agent's own words and lists such questions first, after those at risk;
it never changes whether or when an alert is sent. The rules are in
[assistant API v1](design/assistant-api.md#outside-decisions).

Each section of Today folds to its heading, which still says how many items it holds. Answered starts
folded, and the browser remembers each choice. Keyboard movement and the questions Today opens by
itself skip folded items; opening an item's address unfolds its section.

The operator can add GitHub repositories, each with the T3 thread that leads it, its slots and whether
it merges without asking. Settings lists the open threads of the T3 project holding a folder the
operator names for a repository, to choose its lead from, and takes a pasted thread id or link
instead. Settings › Repositories also takes an optional display name, when a repository is added and
later, and clearing the field removes it. The web app shows that name wherever it shows the
repository, and `owner/repo` without one; agents and the API still know it by `owner/repo`. Outside
agents then keep those repositories' tasks in cab. Today shows the open questions
no snooze hides in one Needs you section, in the order above, and the Tasks page shows every task:
those under way, stopped, up next, held, then finished today. Each task's row says its
stage, repository, pull request and time. The page also shows as a board, with a column for Up next,
Building, In review, Ready and Finished today: a stopped task stays in the column it stopped in, and held
tasks sit at the bottom of Up next. Cards cannot be moved
by hand. With no choice made a desktop or tablet width opens on the board and a phone on the list,
and the browser remembers a choice. The navigation lists the repositories, each
with how many waiting questions are about its tasks; choosing one keeps Today or Tasks to it, at an
address of its own. A question about a task
names it, while it waits and once it is answered. Opening a task shows its progress, details, the
agent's note and history. cab runs none of these tasks. It reads whether a pull request has merged from GitHub and
whether a thread is active from T3 Code, never from an agent, and says when it could not check. Today
says when a lead with tasks under way has gone quiet for 60 minutes; this never sends an alert. With no
repository added, Today is as described without them. The rules are in
[assistant API v1](design/assistant-api.md#repositories).

The same agent can post a Notice, a card that asks nothing, such as a status or a result. It shows
in Today at once, or behind the "N new" button like any question when it arrives while Today's
list is open, and never alerts, whatever the credential's delivery policy. It takes only a
dismissal, with the same Undo window as a decision's: no answer and no snooze. It expires 24 hours
after it is posted unless it names another time, at most 7 days ahead. Dismissing it or letting it
expire sends no reply. Its poster can read, list, update and withdraw it through the
outside-decision routes, as it can a decision; no other credential can through them.
The rules are in [assistant API v1](design/assistant-api.md#notices).

The web app formats inline Markdown in text an agent wrote: `` `code` ``, `**bold**` or `__bold__`,
and `*emphasis*` or `_emphasis_`. This covers question, Notice and task titles, context, option
labels and descriptions, evidence, what a question says it blocks, task notes and history, next
steps and an agent's thread messages, in Today and on a thread's page.

A marker opens before a non-space and closes after one on the same line, never inside a word, and
pairs with the nearest opener of its kind. So `a * b`, `snake_case` and a lone backtick show as
typed. Nothing is formatted inside a code span or a bare web address. A run of stars beside a
slash and no word, as in the path glob `**/*.ts`, is never a marker. Links, images, HTML and block
syntax such as lists, headings and fences stay as typed.

Places that show only plain text, such as the Undo bar and accessible names, drop the recognised
markers. Page titles and push notifications carry no agent text. What the operator typed, in a
message or an answer, shows as typed, as do thread titles and the thread list's search excerpts.
Stored text and what agents read back do not change.

Snoozing a `cab-assistant` decision, or ending its snooze, changes neither its status, answers nor
revision. Its snooze has a revision of its own that moves on every applied change. The web app sends
the revision it showed when the operator chose, on every attempt and replay, so an unconfirmed or
waiting snooze or End snooze never overwrites a newer one set elsewhere: it is refused, the question
says it changed, and the latest is read. A snooze set elsewhere during a waiting snooze's Undo
window cancels that window; a waiting answer or dismissal runs on. A caller that sends no revision applies as sent. The rules are in
[assistant API v1](design/assistant-api.md#attention).

Support a single question or a related set, free-text answers, single-choice and
multiple-choice answers. Preserve question text, option labels and descriptions,
selection constraints, and an explicit recommended option when supplied. Allow
custom text when the request permits it. A recommended or preselected option is
not a submitted answer. Validate each answer against its question and keep
unfinished input on submission failure.

The full cab question model is distinct from the selected runtime's supported
native inputs. The full form model is qualified through deterministic
service/browser tests or cab question tools. Native runtime input is supported
only for the bounded shapes qualified in the
[native input evidence](evidence/ui01-runtime-input.md): the observed
single-choice/custom-text round trip and deterministic grouped-shape coverage.
Native standalone free text, multiple selection and recommendation fields are not
MVP runtime-proof gates, and no broader native availability is claimed.
Unsupported native requests remain visibly unresolved, without fabricated answers
or silent chat conversion.

Persist answers before confirming submission and route them to the requesting
assignment/runtime request, rather than treating them as an unrelated message to
the lead. Replayed submissions must not answer or resume work twice. Restart must
preserve unresolved questions and recorded answers; stale, cancelled or already
answered requests must not accept a new answer as current. Answer delivery and
continuation respect pause, stop, dependencies and ownership holds. Present an
unavailable or unsupported runtime interaction explicitly rather than fabricating
an answer or silently treating it as ordinary chat. Structured runtime bridging
requires qualification; the existing plain-text question tool alone is not evidence
of support for these interactions.

The action Inbox at `/inbox` and the shared exact request view at
`/tasks/:taskId?request=:interactionId` present these requests. The summary
queue uses 100-row fingerprinted pages over the bounded 10,000-task catalog.
Selected forms are read independently of queue and history pages. Approval and
recovery items retain their exact existing material/control destinations. Unknown
ownership or age is labelled explicitly. Answers are durable decisions; correction
requires a new agent request. Transport failures reconcile the original frozen
command and key before editing can resume.

The version-1 cab form retains up to 32 questions, 100 options per question,
512-character IDs/labels, 16,000-character text fields, and independent 256 KiB
UTF-8 form/answer limits. Only the operator command JSON route allows the answer
limit plus its mechanically derived strict command envelope; other commands retain
their 64 KiB raw limit. Unsafe exact forms are withheld in full. Persisted answers
retain original requester/work/version attribution, and fresh responses reject
replaced, cancelled, completed-assignment or ambiguous identity. A successful
requesting terminal or ordinary continuation alone does not supersede an own-tool
question. Receipts replay before fresh eligibility checks. See the
[Inbox and questions evidence](evidence/ui05-inbox-questions.md) for validation and
retained limits.

Questions and approvals are durable and scoped. Approval includes the action,
target, requester and reviewed material; changed material invalidates approval.
Approval decisions retain and compare exact canonical material; legacy records
without retained material are deny-only. The task's approval review and `cab approval get`
present the bound material readably before its version and hash: rendered text, current and
proposed text as a diff for an edit that names the text it replaces, and named facts such as a
merge's method or a recovery's commits. Material that is not an action's lists its fields, and
the exact JSON stays available. Answers do not grant unrelated permission.
Denial persists. Replayed requests or responses cannot duplicate effects. Controls
acknowledge persisted outcomes.

A task lead asks the operator to review a completed result with an `operatorReview`
argument on `cab_report_result`
([ADR-1035](adr/1035-result-review-requests.md)). It is for a result that needs an
operator decision or intervention; routine completions report without it. The request
carries a `decision` headline under the question rules above, a `recommendation` of at
most 2,000 characters and up to 20 optional `uncertainties`; the result's `summary`
states what changed and why, and its `review` metadata carries the evidence. cab
records one pending review bound to that result and its work revision in the same
transaction and replay receipt as the result, and refuses a request from any other
assignment, or one whose decision breaks the headline rules, without recording the
result. The review is one actionable `result-review` Inbox item, at the urgency of
questions, opening `/tasks/:taskId?request=:reviewId`; the task read lists it under
`resultReviews` and its task carries the `result-review` attention code while it is
pending and not dismissed.

A review ends once. A newer result from the lead supersedes every pending review on
the task; a delegate's result does not. The lead withdraws a pending review with
`cab_withdraw_result_review`, giving a reason. A pending review closes when its task
is Done or Cancelled. The operator answers a pending review with `result-review.respond`
at its expected revision, choosing `reviewed`, with an optional note, or `feedback`,
with required text. A note or feedback reaches the lead as operator feedback anchored
to the result, resuming a completed lead as a follow-up does; `reviewed` without a note
is recorded and sends nothing. A response to a review that is no longer pending, or at
a stale revision, is refused as a conflict, so a response never covers a newer result.
The same command key replays its receipt; with different content it conflicts.
Viewing, dismissing or restoring the Inbox item, and an ordinary message that
references the result, leave the review pending. A review is not an approval or a
completion request: it authorizes no action, holds no completion and changes no task,
assignment or delivery state.

cab displays conversation history and accepts durable messages to the task-scoped lead conversation
for the next eligible turn. They cannot bypass pause, stop or other admission
controls. Live steering is deferred; stop is a separate control. Exact transcript
and message transport is part of Codex App Server qualification.
Stop is best effort; the UI must distinguish stopping from stopped and explain
uncertain execution. Recovery must not imply that Resume can clear unresolved
ownership or force a capacity release.

The durable attention inbox is the notification source of truth; suppress unchanged
alerts. Browser notifications are opt-in Web Push, turned on per browser from the alerts
bell in the top bar or in Settings → Notifications; nothing is sent until then. While a browser is subscribed the service
reads the same Inbox every 15 seconds and sends one push per newly seen alert to each
active browser: a question or approval once per interaction, an intervention once per
task and problem, a runtime whose restarts ran out once per exhaustion episode,
naming only the runtime, and workspace maintenance once per active episode with fixed
text, not again when the same item is refreshed. An alert already in the Inbox when the first browser subscribes
sends nothing (the first complete Inbox read, or the third partial read in a row, ends that
silent start), an unchanged alert is never sent again, and a request that resolves and
later returns is new. An alert is recorded before it is sent, so a crash can lose a push
but never repeats one. A push carries only a title ("Question in Relay: 2 waiting",
"Codex runtime unavailable") and an Inbox link, never question or approval text, a
reason, task content, error text or a credential; opening it shows that request after
sign-in, and it never answers, approves or changes anything. Pushes go over HTTPS only to
browser vendors' push services, encrypted with a key kept in an owner-only file beside
the operator auth file, with bounded concurrency, timeouts and retries; a push service
that reports a subscription gone revokes it. The operator can send a test, turn off this
browser, and revoke any other from Settings, and a revoked browser turns on again.
Settings → Notifications lists every browser with alerts on, also in a browser that can't take
alerts itself. A row shows the push service (Apple, Google, Mozilla or Microsoft, else its
host) and when alerts were turned on, and marks this browser, which keeps its own control;
each other row has "Turn off", which stops alerts to that browser, such as a lost phone's,
until they are turned on again there. cab stores no device name, and the list never carries an endpoint or keys. Where
the platform allows, the page closes a notification once its request leaves the Inbox.
The push worker is `/service-worker.js` with scope `/`. A browser turned on before the app
moved to the root still has a worker at scope `/app/`; on its first signed-in load the page
subscribes it at the root, and only after the service records that subscription revokes the
old row, unsubscribes and removes the old registration. Until that move succeeds, the old
registration keeps receiving pushes and Settings → Notifications says to turn notifications
on again.
On an iPhone or iPad, alerts need cab added to the Home Screen and opened from there;
Settings → Notifications says so in Safari. cab serves a web app manifest and Home Screen
icons for that.
Delivery is qualified on the host's browser only; phone and other-device delivery is not
qualified. Credentials must not
appear in UI payloads or exposed transcripts. The operator login, session and
request boundary is defined in the [operator UI foundation](https://github.com/chrisbanes/cab/blob/archive/legacy-task-service/docs/design/s04c-operator-ui.md).
Same-host private HTTPS access through a disposable Tailscale route has passed,
proving the private route and browser boundary from the fixture host only; access
from an independent device is not qualified.

## GitHub and completion

cab owns integration access independently of BB; reuse an explicitly configured
credential facility, keep secrets out of instructions and expose identity/access
failures. Initial discovery uses native issue search and Project-filter syntax,
validated with a preview. Poll and allow manual refresh; show last-success time.
Webhooks are deferred. Partial reads cannot imply task withdrawal or dependency
clearance. Recheck current remote state before consequential actions.

Imported content/status remain provider-authoritative. GitHub issue status and
Project fields retain distinct provenance. Permitted progress comments, labels
and field updates do not authorize granting readiness. Title/body edits require
separate approval. Issue closure is a separate project permission after completion
conditions; observed PR auto-closure is reconciled, not assumed to complete all work.
Writes record confirmed success, confirmed failure or uncertainty; local edits
cannot masquerade as confirmed remote updates.

The additive Settings Delivery tab (`/projects/:id/settings?tab=delivery`) edits the credential reference and scoped grants for cab's own writes. A grant names one of `issue.edit`, `issue.create`, `project.item.add` and `project.field`: agents push their own branches and deliver their own change requests, so no branch action, change request action, `issue.labels` or `issue.close` is granted, there is no branch prefix, and a project chooses no completion mode, merge method or required checks. Credential Preserve omits the reference; Set and Clear are explicit. Saved reference names and values are never disclosed. Unavailable policy rows are kept with version-bound references; removing a row is explicit and Discard restores the loaded draft. Unavailable grant references also carry an opaque format marker, `post-comment-removal-v1`. A reference read before an upgrade that settled the policy (unmarked, from before `issue.status` grants were stripped; `post-status-strip-v1`, from before agents' grants were dropped; `post-policy-removal-v1`, from before branch grants were dropped; or `post-branch-removal-v1`, from before comment grants were dropped) may index another grant now, so a save with it at the current version is refused as out of date; refresh the policy and discard the draft. A Delivery tab opened before the upgrade still sends the removed fields, so its save is refused as invalid input (400) and writes nothing; a full page reload discards its unsaved draft and loads the current tab. A request recorded before the upgrade is not replayed: its outcome is recovered through its operation receipt, which stays readable. Indexed validation focuses the first invalid field. Unknown saves check the original operation receipt before any same-key retry. The curated configuration read omits the status-mapping view when any projected mapping or scope identity cannot be disclosed; the persisted mapping remains unchanged. The tab states what the saved status mapping lets cab write as a read-only line ("Status mapping: cab may set Status to Ready on Project Atlas roadmap" or "…move issues to In Progress, Done") with an Edit status mapping link to the mapping editor, and reads the Project's title from discovery where it lists it, else the node ID. The line is withheld with the mapping view, and a delivery save never warns about status-mapping authority, because the mapping needs no grant. The former `/project/:id` editor returns an authenticated 404 without redirection. Its eight exclusive form commands and four Settings links are removed; JSON commands and shared form capabilities remain available.

A grant row reads as a sentence of names ("Allow: set Status to Ready on Project Atlas roadmap for issues in acme/atlas"); an ID no read names shows as "<ID> (name not found)", and a row still being filled in shows "(not chosen)". Its Action select shows each kind's plain label and a one-line description, from the one wording the task's delivery actions and `cab delivery get` also use (a recorded action whose kind this version does not know keeps its recorded text). Its Repository is chosen from the project's linked repositories and, when GitHub discovery lists them, the others the credential can see; its Project, field and options are chosen from what discovery lists, the Project from the owner's Projects as well as those linked, with Other… to type a Project's node ID. Where discovery cannot list a value, or the saved value is not in the list, the control is a typed node-ID field labelled as the fallback and stays typed while it is shown. A Jira container is a typed Jira project ID, as no read lists them. Stored grants, the `delivery.configure` command and replay are unchanged: names are display only, and every value stays an ID. A new grant row, and a row whose Action changes, starts in its kind's default mode: Allow for the reversible, cab-owned actions (`project.item.add`, `project.field`) and Require approval for `issue.edit` and `issue.create`. The operator can set any row to the other mode; `issue.edit` still needs exact-material approval under an Allow row. A save the service refuses for a named field shows the service's fixed sentence for it in the save outcome, as a refused status mapping does, with a Go to field action that focuses the first highlighted control; the draft stays.

The project lead's context for each turn lists the project's linked repositories and tells the agent that it delivers itself: it pushes with `git push origin`, opens the change request with `gh` or `glab` and registers it with `cab_register_pr`, and cab completes the task once every change request it registered has merged. The lead is told to ask the operator through `cab_ask_question` after three unsuccessful repairs of the same failure or when reviewers give conflicting direction. This guidance is advisory and not enforced; project instructions apply in addition. Assignee prompts do not carry it.

A store migration (startup migration level 27), also recorded once in `delivery_migrations`, switches each existing `approval` grant of the reversible, cab-owned kinds (`branch.push`, `pr.create`, `pr.edit`, `pr.ready`, `pr.thread.reply`, `pr.thread.resolve`, `issue.comment`, `issue.labels`, `project.item.add`, `project.field`) to `allow`. It adds and removes no grant and keeps every other field of each row, the delivery mode, credential, branch prefix and policy version, so settlements and approvals bound to the version stay valid and in-flight projects are migrated too; an open approval of a switched kind can still be decided. Grants of every other kind keep their mode. An operator who wants approval back sets the row to Require approval in project settings, and a later startup leaves it there; only the pre-migration startup snapshot restores every earlier mode at once.

A store migration (startup migration level 48), recorded once in `delivery_migrations` as `agent-policy-removed-v1`, settled each stored policy to what a project then configured: its credential reference, branch prefix and the grants of the kinds it still granted, in their order. It drops the completion mode, the project-wide and per-repository required checks, the per-repository merge methods and every grant of another kind (change request actions, `issue.labels` and `issue.close`). It is data only: the policy version stays, so approvals and settlements bound to it stay valid, and a saved-row reference read before it is refused by its format marker. A policy that cannot be read, or whose kept grants no current policy accepts, is left as it is and still reads as invalid; startup continues. Receipts and action records written before it stay readable; only the pre-migration startup snapshot restores the dropped settings.

`cab delivery configure PROJECT_ID` prepares a `delivery.configure` change document, as the other configuration commands do, and `cab project apply --file` sends it with the shared request ID, dry run, journal and exit codes. `--credential-ref env:NAME|gh:github.com|none` sets the credential; the grants, including those the read withholds, are kept. A command that changes nothing writes no document.

A read of a registered change request records its state, draft status, head, checks, feedback and review threads. cab takes no merge, so a read no longer records merge blockers, the checks a merge would require, the allowed merge methods or the issues a merge closed; an observation an earlier build recorded keeps them as history. A change in mergeability alone (a conflict, a base that moved, a merge rule) is no longer a new fact, so it does not wake the agent; a change in checks, feedback, review threads, head or state does.

A store migration (startup migration level 49), recorded once in `delivery_migrations`, does two things. It drops those fields from each registered change request's last observation and takes its digest again, keeping the revision, so the first read after the upgrade is not a new fact and wakes no agent (`merge-gate-fields-removed-v1`). And it supersedes every recorded own closure an earlier build's `pr.merge` made, one with a closer change request, so the task's provider closure completes it once its other gates clear: only a recorded `issue.close` with no closer stays cab's own. In the same step, an open task held for proof of an own closure (`closure-read-unavailable` or `closure-attribution-unproved`) with no own `issue.close` is held as `closed`, the provider-closure path, rather than until its issue is reopened (`merge-closures-not-own-v1`). That step runs once the source tables exist, so an older store whose legacy closures move into them during the upgrade is settled too. A change request row that does not parse is left as it is.

cab takes no change request action (`pr.create`, `pr.edit`, `pr.ready`, `pr.merge`, `pr.update-branch`, `pr.thread.reply`, `pr.thread.resolve`), no `issue.labels` and no `issue.close`: a request of one of those kinds is refused when it is parsed, before anything is recorded, and no provider implements them. An action of those kinds an earlier build took stays readable as history in `cab delivery get` and the task's Changes tab; the upgrade past agents' delivery actions settled every one left unfinished, and none is read back or retried. A guarded PR binding is history only: nothing reads it live, refreshes it or completes a task from it.

The service implements operator-owned, versioned project delivery policy. Absent
action grants deny cab's own writes, and guided setup grants nothing (see above). Imported identity and
repository access supply no write authority. Configured delivery credentials stay in
service memory and are excluded from the Codex spawn environment, including nonempty
exact-value aliases; a `gh:github.com` reference excludes gh's token variables and every
token value resolved. Adding a credential already inherited by a running runtime holds
activation until restart.
Host-permitted reads and the existing login boundary remain accepted limitations.

Issue actions (`issue.*` and `project.*`) go to the project's issue tracker and their grants are
scoped to its container, a GitHub repository today; they need no repository link. Pull request
and branch actions go to the code host of the target's repository link.

Agents no longer request actions through cab ([agent-owned change requests](#agent-owned-change-requests));
the guarded rules below govern operator and service actions and the records of earlier agent
actions until they are removed. Handback settlement is removed (below); feedback/CI failures wake the
task-scoped project lead. Project instructions may add the operator's merge conditions; empty
instructions add none. A refused completion action records each reason that held
it on its operation, shown by `cab delivery get` and the task's Changes tab. No
universal review count is imposed. Non-code tasks record the requested outcome and evidence; no universal
human acceptance is required beyond configured instructions and permissions.
Assignment completion alone cannot merge, close an issue, complete its task or
remove a workspace.

Stable operation IDs retain exact material and bound caller revisions, including
denied outcomes. Intent commits before an effect. Successful write responses alone
do not establish success: provider readback must prove the exact target. Ambiguous
creates retain uncertainty across restart; a missing marker cannot authorize replay.
Only positively confirmed transient no-effect failures receive up to two retries,
each made by reconciliation once any provider rate-limit resume time has passed.

On a GitLab link cab reads the merge requests an agent registers: the head pipeline is the one check, named `pipeline`; discussions are the feedback and resolvable discussions are the review threads; system notes are not feedback. GitLab clears a merge request's head pipeline when it retargets it after its target branch is removed, so a merge request with none reads its newest pipeline at the head from its pipeline list instead. A merged results pipeline is not a `pipeline` check, because its commit is the merge ref. Approvals are not read: `reviewDecision` stays null. An unchanged merge request has an unchanged observation, so a poll wakes the lead only for a new fact.

A GitLab request that is answered 429 was not processed, so cab sends it again, a write included, after the
wait the response names: `Retry-After` (seconds, or an HTTP date), otherwise `RateLimit-Reset` (a Unix time)
against its clock, and otherwise 20 then 40 seconds, because the Projects, Groups and Users APIs send no
rate-limit headers on a 429. It makes at most 3 retries and waits at most 60 seconds in all for one request,
and a stopping service ends the waits of delivery requests. Past either bound the 429 is the outcome: a read is unavailable (an
action's readback stays unproved), and a write is a definitive
`provider-http-429`. Only 429 is retried, and credential discovery's GitLab reads wait the same way.

To keep within GitLab.com's per-user request limits, a service reuses a few reads. It keeps a project's identity and
merge settings for 30 seconds, and the token a `glab:` login resolved to for 5 minutes, because resolving it runs `glab`, which asks GitLab to
check the token. A 401 drops the kept token, resolves the login again and sends the request once more, a
failed Git push or fetch drops it for the next attempt, and configuring the credential again drops it too. A
`glab auth login` as another account made outside cab can leave delivery acting as the previous account for up to
those 5 minutes, or until its first 401; Settings and readiness always resolve the login afresh. An `env:` credential is read as it is every time. Merge
requests, discussions, branches and pipelines are always read fresh, so no decision rests on a kept read.

On a Jira issue the issue actions use the same lifecycle, granted per Jira project: the target is the
Jira project ID as the repository, the key's number and the issue ID as the node ID. Only
the service-only `issue.status` of the
[status mapping](#github-and-completion), which needs no grant, is delivered; every other issue action on a Jira
task is refused as `issue-tracker-delivery-unavailable`. A closure an earlier build's `issue.close` made counts
as cab's own only when the issue is Done and exactly one status entry in its changelog since that
action's preflight, made by the credential account, moved it to that status. A rejection of the single request (400, 401,
403, 404 or 429) is a confirmed failure; any other failure after the request is sent is uncertain,
kept across restart and never resent. A Done transition by anyone else, or by GitLab's Jira
integration, is an external closure, which holds the task. Under either setting, startup and
recurring reconciliation then complete it under the current membership, execution-settlement,
delivery-settlement and independent-hold gates described above. The agent names its own
branch; naming the Jira key in it lets the code host link it. Two limits remain: a Done transition made in the browser, or by GitLab's Jira integration
under the same Jira account as cab's credential, cannot be told apart from cab's own; and closing
keywords or smart commits (such as `#close`) in commit messages are written by the agent, not checked
by cab, so a transition they cause is an external closure.
Bounded live evidence: [Jira delivery live run](evidence/2026-10-31-jira-delivery-live.md) on Jira Cloud (a team-managed project
with global transitions) with the merge request on gitlab.com. It does not prove several-transition or no-transition skips, a
managed workflow with conditions, or an outside closure.

The operator publishes a local task through three more actions on the same lifecycle,
sent by the **operator publication caller** and never by an agent or the service
([ADR-1017](adr/1017-non-agent-readiness-writes.md)): `issue.create` (granted per issue-tracker container),
`project.item.add` (per container and Project, using `addProjectV2ItemById`, which adds nothing a
second time) and the existing `project.field` for the readiness fields. The confirmed publication
review is the approval in either grant mode, and each step must be exactly one the review froze,
on the repository it recorded and, after the create, only on the issue it created. The create posts
`{title, body + marker, labels}`; read-back pages the credential user's issues since the record
was made (not the search index), ignores pull requests and requires exactly one issue whose body
is the posted body, with the same title and every label (names match case-insensitively), by the credential user. An item add is read
back from the issue's Project items. Link reads the named issue and requires the marker, the
exact text and every label (names match case-insensitively). A Ready task's publication is the only non-service caller exempt from the readiness
refusals, and only for the label or option the rule names.

cab sends no comment of the operator's to an external item: there is no comment
review, confirmation or send, and no `issue.comment` grant. A store migration, recorded once
in `delivery_migrations` as `comment-grants-removed-v1`, drops each policy's `issue.comment`
grants; it is data only and the policy version stays. A second one, recorded as
`operator-comment-sends-discarded-v1`, discards every unsent comment: a pending send is settled
as `operator-comment-send-removed` with its receipt kept, a review still pending or approved
with no send is deleted, and neither is ever sent or read back. An open task with a lead, in a
project that is not archived, gets a notice in its conversation for each one, delivered to its
lead as delivery feedback is, so its lead may take one turn on it; another task gets no notice,
and a settled send still shows in its delivery actions. Sent and finally failed comments stay
readable as history, in the task's delivery actions and `cab delivery get`.

The operator can edit the bound issue's title and body through `issue.edit` on the
delivery action lifecycle. `issue.edit.review` records the exact material: the
reviewed title and body and the title and body the draft started from. `issue.edit.confirm`
approves it, and `issue.edit.send`, keyed by the review's operation id, makes one PATCH.
The confirmed review is the approval and the repository's `issue.edit` grant is required in
either mode; agent callers cannot use this path, and `issue.edit` without a review keeps its
exact-material agent approval. A review is refused when the synced copy no longer shows the
text the draft started from, or when the operator could not be shown all of the text being
replaced because an exclusion would alter it. Before writing, the provider reads the issue
and refuses with `provider-issue-changed`, writing nothing and not retrying, if GitHub no
longer shows that text. GitHub has no conditional issue update, so a change between that
read and the PATCH is an accepted race. After that refusal the source is read again, so a
Redraft starts from what GitHub shows. Read-back requires both fields, an unknown outcome
stays uncertain and blocks further GitHub actions on the task until resolved, and nothing is
resent. The edit is irreversible from cab: the replaced text is kept only in the
review record and no restore action exists. Sending needs an open task, a current task
version and source revision, no unresolved action and an allowed credential activation, but
not task admission.

A project's **status mapping** reflects cab's work onto one GitHub Project's Status, or onto
a Jira issue's status. It is operator-owned and versioned, with one mapping per project. A GitHub
mapping is bound to one `project` selection of the project's source and that Project's
single-select field named `Status` (`status-mapping.configure`; a source without a `project`
selection reads the mapping as unavailable and nothing is written). A Jira mapping names target
status IDs and is bound to the project's Jira source, not to a selection, because JQL selections
can span Jira projects and status IDs are site-wide; a mapping of the other tracker is refused as
having no source, and the store reads it as unavailable once the project's source is not Jira (the
editor then shows no mapping, and saving one for the project's tracker replaces it). Four events each
map to a Status option (a Jira status ID) or to nothing: the first turn started (not a draft turn), the PR handed back for operator review,
the task stopped, uncertain or blocked by a dependency, and the task Done. The service, not
an agent, writes it as a distinct caller through the same delivery lifecycle, labelled
"Status mapping" on the task; projects without a mapping and unmapped events create no
records ([ADR-1017](adr/1017-non-agent-readiness-writes.md)).

- **Authority.** The saved mapping is the authority for these writes
  ([ADR-1024](adr/1024-status-mapping-write-authority.md)): saving it is the operator's
  authority for cab to write exactly the mapped options or statuses, and it needs no delivery
  grant. A save is refused only when the project has no source it can bind to or when an
  in-flight event names an option the readiness rule does not accept. A write still checks the
  mapping version it was prepared under, the exact option or status mapped for the event, the
  imported issue's own Project item (GitHub) or a current membership in the project's JQL
  selections (Jira), that the task is Ready (or Done on closure), the readiness of in-flight
  events, and the conditional write. It has no repository limit. A write prepared under a
  mapping that was changed or cleared since is refused when attempted
  (`delivery-authority-stale-or-held`) and shows on the task. A Jira status is written by
  `issue.status`, which only the service may submit (agents, the operator and publication are
  refused, and an agent's request is denied); `issue.status` is not a grant action. Its target
  is the Jira project ID, the key's number and the issue ID, and it carries the status the issue
  must still show. Agents and the operator keep the refusal of readiness labels and fields.
  The editor states "Saving allows cab to set Status to <options> on Project <title>" (or
  "…move issues to <statuses>"), and Delivery settings and `cab delivery get` show what the saved
  mapping allows. A store migration (startup migration level 11) deleted every stored
  `issue.status` grant, leaving other grants and the policy version unchanged; only the
  [startup snapshot](operations/standalone-macos.md#startup-snapshot) taken before it
  restores them.
- **Readiness.** The service writes only for a task that is Ready when it writes, so the
  mapping never makes work Ready. The one exception is Done on closure: a done task whose issue
  is observed closed (provider closure, `issue.close`, a closing-keyword merge) is no longer
  Ready, but its mapped Done option is still written, because a closed issue cannot be Ready.
  It follows the conditional-write rule below against the last Status cab wrote, or read while
  the task was Ready, so a Status a human set since is never overwritten and the skip is recorded;
  the authority check refuses it unless the Status sent as expected is exactly that one.
  It is refused if that option is one the readiness rule accepts, a done task that is not Ready
  while its issue is open writes nothing until the issue closes, and a task first seen already
  done (for example a closed issue an Import as Done source imports, or a Ready task done before the
  mapping was saved) was not worked on under the mapping and writes nothing for Done. Clearing the mapping, rebinding it to another Project or Status field, or a pass while its Project is no longer a source selection forgets what it watched, so a task that finishes in between writes nothing when a mapping returns. An in-flight event may name only an option the
  readiness rule accepts (an `in` set holding it, a `not-in` set leaving it out), checked at save and again at write against the task's stored facts with only
  that value replaced; for Jira the rule's `status` conditions decide, and a rule with none accepts
  any status. A terminal event may name an option that removes readiness, and the
  ordinary readiness-lost hold then applies on the next sync. A Project filter that excludes
  an in-flight Status drops the item from the selection on the next sync and the ordinary
  leave-selection hold applies: cab validates the readiness rule, not filter text.
- **Transitions.** The service derives each Ready imported task's current event from durable
  facts in the order Done, held, handed back, turn started. A write is due when the event
  changes to a mapped one, once per transition; leaving an event and re-entering it is a new
  transition. The operation id is stored before the write, so a restart resumes the same
  operation, once any older status write still in flight has settled. It runs after every GitHub refresh, when a turn binds and on scheduler wake. A
  task is handed back while one of its registered change requests (not withdrawn by a reopen) is
  out of draft, open or merged, until the task is Done. When every one has closed without merging
  it is sent back: the card stays handed back until a turn starts after the writer first sees it
  sent back (a turn that binds before that pass counts as already started), and then the event
  falls back to turn started. An unknown dependency read (a
  partial read) is not a block and keeps a held task held. A write needs the issue's current
  item in the mapped Project selection.
- **Conditional write.** Immediately before writing, the provider reads the item's Status. If
  it is not what cab last observed (its last confirmed write, unless a later read of that item
  replaced it, else the stored membership value; a read counts from when it began) it records `provider-project-field-changed`,
  writes nothing, does not retry, and the task shows "Skipped: Status changed on GitHub since
  cab last saw it". GitHub has no conditional update, so a move between that read and the
  mutation is an accepted race: readback then shows another option and the action stays
  uncertain.
- **Jira transition.** Before writing, the Jira writer reads the issue and, in this order,
  records a skip that sends nothing and is not retried: `provider-issue-status-current` when the
  issue already has the target status, `provider-issue-status-changed` when its status is not
  what cab last observed, then, from the issue's transitions to the target,
  `provider-transition-unavailable` when none and `provider-transition-ambiguous` when several
  apply. The task shows "Skipped: the issue is already in the mapped status", "the status
  changed in Jira since cab last saw it", "no available transition reaches the mapped status" or
  "several transitions reach the mapped status". Otherwise it posts that one transition and
  confirms it only when a read of the issue shows the target; a rejection of the request (400,
  401, 403, 404 or 429) is a confirmed failure, and any other failure after it is sent is
  uncertain, kept across restart and never resent. Jira has no conditional transition, so a move
  between the read and the request is an accepted race. Checking "already there" first makes the
  Done write after cab's own `issue.close` a recorded no-op. What cab last observed is its last
  confirmed write, unless a later source read of the issue while the task was Ready replaced it
  with the status stored from that read.
- **No hold.** Status-mapping records are excluded from the task's action blockers. An unproved
  write shows on the task and never holds admission, completion, edits or agent actions. A status
  write still in flight serializes the next one for that task; an unproved one does not, because
  the next write re-reads the Status and is skipped when the card moved. Status writes run in
  their own queue with a time limit on each provider call, so a slow or hung GitHub call never
  delays the task's agent actions or completion checks. Once a newer status write has been sent,
  an older unproved one stays uncertain on the task but is not inspected again.
  A preflight that times out is a `confirmed-failure` that is not retried for that transition, and
  shutdown can wait up to the status-write limit (30 s) for a hung write. A Jira preflight makes two
  requests of 20 s each, so it exceeds the limit only when both hang.

cab pushes nothing. A task's agent pushes its own branches from its task worktree, as the
service user, and opens and registers its own change requests
([agent-owned change requests](#agent-owned-change-requests)). Branch delivery is removed:
the `branch.push`, `branch.force-push` and `branch.adopt` actions, their grants, the
project's branch prefix, cab-assigned task branches, outside-change detection and
recovery, and the target-conflict check that ran before a push. An earlier build's branch
actions stay readable history in the task's delivery view, and its recorded task branches
stay in the store but are no longer read or shown. Upgrading settles them: every
unfinished agent branch action was settled as `agent-delivery-removed` at level 45, every
unfinished workspace-removal push is settled as `push-transport-removed` at level 51,
and at level 52 each stored policy drops its `branch.*` grants and branch prefix at the
same version, so publication and status-mapping settlements bound to that version stay
valid; a policy that cannot be read is left as it is. A Workspace maintenance Inbox
blocker an earlier build recorded for a refused removal push reads as `unpushed`.

Workspace maintenance changes for tasks from earlier builds. Committed work that exists
only on a branch cab pushed, with no change request its agent registered, no longer proves
the work kept, so an automatic removal past retention raises an `unpushed` Workspace
maintenance item instead of removing it; the agent registers the change request, or the
operator discards the work. With no new push to anchor it, delivered retention runs from
the task's last push an earlier build recorded, or else from when it became terminal. A
guarded binding converted to a registered change request proves its head kept, so such a
task's workspace can become removable sooner than before.

cab takes no merge and no issue closure: a task completes when every change request its
agent registered has merged and nothing else is open on it
([agent-owned change requests](#agent-owned-change-requests)). Changed heads, comments,
reviews and checks on a registered change request wake its agent; unchanged reads are
deduplicated. Merges and issue closures an earlier build took stay readable as history.

Handback settlement was removed with agents' delivery actions
([agent-owned change requests](#agent-owned-change-requests)); recorded settlements and
their receipts stay as history.

An own closure is history: only an `issue.close` an earlier build recorded, whose latest
ClosedEvent has no closer, still counts as cab's own closure, and an earlier build's merge
closure does not. The service obtains a fresh closed-issue snapshot before open-only
source reconciliation; the proved ClosedEvent is pinned to that recorded operation, and a
fresh read showing the issue open, or closed by a different ClosedEvent, proves a reopen
and supersedes the own closure. When a readiness rule exists, current label readiness
must still hold, and repository-selection proof must hold in every case. Field/search
cases without that proof and independent holds remain held. Every other closure is the
provider closure path.

On startup, after complete provider/source reconciliation and before scheduler
admission, a queued inbox request may receive one durable fresh generation when
only provider-derived task versions changed. The exact ready intent must never
have been admitted; captured source identity/digest, assignment/instruction/agent
revisions, immutable task-control command receipts and nonderived policy/repository snapshots must match. Independent
Stop/ownership, unfinished execution, effect or recovery evidence prevents this
supersession. The old captured request/context material remains immutable and historical, with an
explicit old-to-new receipt; retirement is not a successful terminal. Legacy
requests lacking the required anchor fail closed. Held or admitted work still
requires its existing recovery path.

Scoped delivery has deterministic service/provider/operator coverage. The bounded
real GitHub/Codex/browser handback and through-merge journeys and cleanup are
qualified in the [GitHub delivery evidence](evidence/s07a-github-delivery.md), with
its limits and failed checkpoints visible. The
[release-candidate inventory](evidence/s07b-release-candidate.md) records the
deterministic production-provider/UI integration; physical sleep/wake, final
operations and cutover are not qualified there.

### Agent-owned change requests

A task's agent delivers its changes itself
([ADR-1039](adr/1039-one-agent-per-task-behind-one-inbox.md)): agents have no
`cab_external_action` tool, so cab neither pushes, opens, merges nor comments for them. The
agent pushes its branch from its task worktree and opens the change request as the service
user, then calls `cab_register_pr` with the repository ID, its number (the IID on GitLab), its
node ID (GitLab's instance-wide merge request ID) and its current head commit. Every
registration is agent-owned, whatever the project's delivery grants say.

- **Registration.** Only the task's agent (its lead) may register. A repository that is not
  one of the project's linked repositories is refused, as is a read that does not show exactly
  the given repository, number, node ID and head. The registering work waits on the request,
  as it waits on a guarded delivery, so it needs no further durable action. A task can register
  several change requests; registering one again re-reads it.
- **Reopening.** Reopening a task, by the operator or because its imported issue reopened,
  withdraws every change request registered on it, merged, closed or still open: none is read,
  holds completion or completes the task. The agent registers again any it still wants tracked,
  which brings it back into play; only those complete the task again.
- **Reading.** Each poll reads every registered request that is still open on an open task,
  on GitHub and on GitLab, with the code host's credential that delivery reads use. A read that
  differs from the last one, such as new review feedback, a failed check, a merge or a close
  without a merge, wakes the agent with the request's state, checks, latest feedback and
  unresolved threads; a merge that leaves other registered requests open says how many. Each
  changed read is a new revision of the request, so a state seen again (a check that fails,
  passes and fails again) wakes the agent again. An unchanged read wakes nobody. A failed read
  keeps the last observation and records why, and while the request is open its completion
  blocker adds `delivery-provider-read-unavailable`.
- **Done rule.** A task with registered requests is Done when they have merged: once none is
  open and at least one has merged, cab completes the task itself, as it completes one whose
  imported issue closed, and the last merge wakes nobody. It completes only while nothing else
  holds the task: no turn is running or held, no publication is being sent, no question,
  approval or result review request is open, no wake-up is waiting for the agent, and no
  delivery blocker applies. Otherwise it completes at the first poll after they clear; it never
  answers or closes a pending request to do so. A request closed without a merge is withdrawn and no longer counts; the close wakes
  the agent, which decides what to do next. So a task whose registered requests were all
  withdrawn, and a task with none, completes on its agent's request as before, which an open
  registered request holds as `change-request-open`. cab reads the task's open requests again
  when its agent requests completion and when completion is finalized, so a request the agent
  just merged doesn't hold it; that read doesn't wake the agent for a request that merged or
  closed, because the wake would hold the completion it is making.
- **Withdrawal.** When a task closes some other way, such as its imported issue closing or
  the operator cancelling it, a request still open on it is withdrawn: cab stops reading it.
  cab never closes, merges or comments on a registered request.
- **Project deletion.** A registered request still open on an open task holds archive and
  deletion as an open change request, unless withdrawn, and deletion lists each registered request's branch and
  change request among the external remnants it leaves on the code host.
- cab doesn't record or approve the agent's own writes to the code host, and a change request
  the agent never registers isn't tracked. Registered requests drive the status mapping's
  handed-back event (below). The task's Changes view, its inspector and `cab delivery get` list
  them with their link and state, a withdrawn one marked so.
- **Upgrade.** A database from before agents delivered themselves is settled once, at
  startup migration level 45. Every guarded PR binding becomes a registered change request
  with the binding's last observation, so cab keeps reading it until it merges and the Done
  rule above applies; the binding stays as history that only the delivery view reads. A
  handback the operator had accepted no longer completes the task: it completes when the
  request merges. A binding already merged or closed is converted settled, as history: it
  neither holds nor completes its task, so a task reopened after its PR merged stays open, and
  the Changes view shows it merged. A binding on a repository the project no longer links is
  read through the default GitHub provider. Every task's recorded outside head is cleared, and
  an outside head or deleted task branch no longer holds completion or workspace removal: the agent
  pushes its own branches, and nothing could clear one. A converted binding is shown only where
  no registered request covers the same change request; elsewhere the request's live state is
  shown. For the status mapping, a converted open through-merge PR now counts as handed back,
  a converted merged one is settled history that counts as nothing, and a handback the operator
  settled as closed reads as handed back while its PR is still open. So an open task whose
  guarded PR had already merged writes one transition at upgrade: handed back to turn started. Every agent action cab had not finished (prepared, attempting, uncertain or
  waiting for a retry) is settled as a confirmed failure, `agent-delivery-removed`, keeping
  any receipt it had; it is never sent or read back, so an effect it had stays on the code host
  and the agent registers any change request it opened. Handback settlement is removed: the
  `delivery.settle` command, `cab delivery settle` and the Settle handback controls.
