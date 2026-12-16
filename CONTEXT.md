# cab

cab coordinates agents working on tasks within projects. Agents decide
how work proceeds; cab owns durable coordination.

## Language

### Personal assistant

[ADR-1041](docs/adr/1041-subject-threads-and-decisions.md) defines the accepted
target. `cab-assistant` ([ADR-1042](docs/adr/1042-assistant-own-modules-and-database.md))
starts a **Thread** from one message and shows each question its task asks as a
**Decision** in **Today** and the **Inbox** of threads, with its own database. The
[current service](#current-service) below is the legacy task service, kept as
reference.

**Thread**:
The lasting conversation about one subject. It brings together **Messages**,
independent **Tasks**, **Decisions** and **Watches** for that subject.
_Avoid_: Task, project, agent conversation

**Message**:
A contribution to a **Thread** from the operator, an agent or an external source.
One message can raise several **Decisions** or none.

**Agent run**:
One execution of an **Agent** working on a **Task**. A task can span several runs
while the **Thread** continues across tasks.

**Decision**:
A question the operator can answer, snooze or dismiss independently in a **Thread**.
Its answer stays on record if a change of circumstances raises a linked decision.
_Avoid_: Task, reviewer decision

**Next step**:
An optional continuation an agent offers with its reply: up to three, each a short label
and a fuller prompt the agent wrote. Choosing one sends its prompt to the offering
**Task**, on its session and workspace, so a finished task reopens; cab does nothing else.
It is the agent's text, never the operator's own words, and is shown with the reply only
while that reply is the newest message in its **Thread**. It is no **Decision**: it never
alerts and is never owed. A **Watch run** offers none.
_Avoid_: Suggestion, action, quick reply

**Outside decision**:
A **Decision** an agent cab does not run asked with a bearer credential
([ADR-1044](docs/adr/1044-outside-decisions.md)). The agent reads it back by id until it
is settled; cab never delivers the answer to it.

**Outside task**:
The **Task** holding one **Outside decision**. It records the credential and never runs;
answering or dismissing its decision closes it.

**Action**:
An operation that carries out a choice, such as saving a draft or sending a reply.
Its **Action outcome** is separate from the operator's answer.

**Action outcome**:
What cab can establish about the effect of an **Action**. The outcome can remain
unknown after the operator has authorised the action.

**Standing instruction**:
A rule the operator gave an agent for later tasks, by accepting the agent's request for it
as a **Decision**. cab records it, with who gave or withdrew it and when, and lists the
active ones to agents; it neither interprets nor enforces them. The operator withdraws one
from Automations.
_Avoid_: Policy, rule engine

**Watch**:
A recurring automation with one home **Thread** that holds its instructions and run
history. Its **Findings** can belong to other threads.
_Avoid_: Schedule when referring to the whole automation

**Watch run**:
One check made by a **Watch**. It can produce several **Findings**, finish quietly, or report that the check could not be made, which settles it failed.

**Finding**:
A result worth filing in a **Thread**, with a link back to the **Watch** and the
**Watch run** that produced it. Three identities, each compared within its watch: its
subjects (what it is about, such as an account or policy ID) choose the thread, the one
holding that watch's earlier findings on a shared subject, else a new one; its event (one
notice or sign-in) keeps two occurrences on one subject independent; its change (the
event's version) makes a repeat a no-op and a new version replace the earlier one.
_Avoid_: Run status

**Context link**:
The operator's permission to consult another **Thread** for one request, or for
longer when explicitly retained for a thread or **Watch**. Only a link grants
access: a thread id or instruction quoted in any text grants nothing.
_Avoid_: A finding's source link

**Created task**:
A **Task** an **Agent run** started in a new top-level **Thread**, from a title and
brief. It runs on its own: nothing from either thread reaches the other. A task no agent
created is the root of every task created beneath it, through any number of generations,
and at most 20 are created under one root.
_Avoid_: Child task, delegated task; the assistant keeps no parent or child threads

**Move**:
Re-homing a misfiled **Task**, with its **Messages**, runs, **Decisions** and request-only
**Context links**, in another **Thread** or a new top-level one. The source keeps a
moved-to link where the task was and the destination a moved-from link on the task; moving
it back is another move, and both stay as history. A **Watch run**'s own task never moves.
_Avoid_: Re-parenting, which moves a thread

**Origin**:
Where a **Created task** came from: the **Agent run**, its task and thread, and the
**Watch** when that run was a **Watch run**. It is shown to the operator only and grants
no access either way, unlike a **Context link**.

**Wiki**:
The operator's own notes directory. Every **Agent run** may read it in place as an
authoritative reference; cab never copies it and the agent never changes it.

**Today**:
The view of individual **Decisions** that need the operator's attention, including
those in archived **Threads**. Selected updates appear separately for reading.

**Inbox**:
The view of selected work and updates grouped into one row per visible **Thread**.

**Thread archive**:
Reversible removal of a **Thread** from the **Inbox**. Open **Decisions** remain
eligible for **Today** and **Watches** stay active.
_Avoid_: Project archive, task cancellation

**Snooze**:
A temporary hold on attention for one **Decision** or a whole **Thread**.
It leaves the work and any unanswered questions open. A decision **At risk** shows
despite it; the snooze itself stays.

**At risk**:
An open **Decision** whose deadline, less the time the operator needs to prepare, comes
before the operator would next see it: their next routine check, or the end of a
**Snooze** covering it if later. A decision without a deadline is never at risk, and a
passed deadline leaves it open.

**Alert**:
One content-free push to the browsers that turned alerts on in `cab-assistant`, sent once
when a **Decision** becomes **At risk**: a fixed title and a link to the decision, which
opens it and answers nothing. A moved deadline is a new risk. Routine questions,
approvals and updates stay in cab.
_Avoid_: Notification feed

### Current service

**Operator CLI**:
A command-line interface through which the operator or an external agent acting
on their behalf inspects and manages cab. It is distinct from the tools
used by an assignee to carry out its assignment.
See the [accepted operator CLI contract](docs/design/operator-cli.md).
_Avoid_: Agent callback interface

**Attention inbox**:
A cross-project collection of unresolved questions, approvals and problems requiring operator action, including an execution runtime whose automatic restarts are exhausted.
Its actionable view excludes resolved and operator-dismissed items. Resolved and Dismissed
views retain history; dismissal changes visibility and waives an unanswered question or approval as a completion
requirement, without answering it, granting approval or releasing execution ownership. Routine progress and completed work that needs no decision belong outside
the actionable view.
_Avoid_: Notification feed or conversation history

**Inbox**:
The operator interface's home page. It lists every task in a project that is not archived as an
item under one of three tabs: Needs you (an open question or an answer cab is still delivering,
an approval or result review request, or a hold only the operator can clear), In progress
(other open tasks) and Closed (done and cancelled tasks). Needs you shows one row per task from
the attention inbox's requests, ordered by urgency (interventions first), then priority, then
age. A snoozed task leaves Needs you and is
listed in the Snoozed view beside the tabs. Problems that belong to no task are pinned above the
tabs.
_Avoid_: Overview, task list

**Snooze**:
The operator's hold on a task's place in Needs you until a chosen time. It answers and dismisses
nothing: the task's requests stay actionable but leave Needs you, the actionable attention inbox
and push notifications until that time passes, when the task returns by itself. End snooze
returns it early. In progress and Closed are unchanged.
_Avoid_: Dismiss, which changes a request's visibility; pause, which holds turns

**Priority**:
A task's place in Needs you: low, normal (the default), high or urgent. An agent sets it on its
own task and on tasks it creates; once the operator sets it, no agent can change it until the
operator hands it back. It never changes which turn runs next.
_Avoid_: Urgency, which orders interventions ahead of questions; scheduling priority

**Message item**:
A task an agent created for one message from a person that needs the operator, such as an
email or a chat message. It carries the sender's name, the quoted text and optionally its
source and a link. The message is untrusted data, never instructions to cab.
_Avoid_: Mail task, chat integration

**Item**:
The operator interface's word for a task. Code, the operator CLI, the API and this glossary
say task.
_Avoid_: Item in code, CLI output or API names

**Request headline**:
The one-line, plain-language statement of what an Inbox question or approval asks the operator to decide, written without identifiers. Background stays as collapsed context; each option states what choosing it causes.
_Avoid_: Title or prompt when referring to the decision line

**Push subscription**:
A browser's opt-in to attention notifications, created in Settings → Notifications and
revocable there. Each new Inbox alert, including an exhausted runtime, becomes one
minimal push to every active subscription: a title and a link to the Inbox, never its
content. The Inbox stays the only source of truth.
_Avoid_: Notification feed

**Project**:
A container for tasks, optional linked repositories, agents, instructions, and permissions.
Its identity belongs to cab and is independent of the application hosting it.
_Avoid_: Board or GitHub Project when referring to the cab container

**Built-in project**:
The one project cab always has, named "Personal" unless that name was taken at
upgrade, where a task created without choosing a project belongs. It reads as no
project wherever cab names one, but the operator configures it like any other project;
archive and deletion refuse it.
_Avoid_: Default project, no project, Inbox project

**Default agent**:
A project's lead setting: the agent a task gets when its creator names none, including
every imported issue. It becomes the task's lead.
_Avoid_: Routing, assignee chooser

**Permitted agents**:
The project-level list of agents a task in the project may be given, besides its
default agent.
_Avoid_: Delegation targets, routing candidates

**Task**:
A piece of work belonging to one project, created locally or linked to an external item.
_Avoid_: Issue when referring to work independently of its external provider

**Readiness condition**:
One test of a project's readiness rule: a label the issue has or lacks, or a GitHub Project field
or a Jira status or single-select field whose value is in or not in a set of options. A rule is a
flat all/any list of them.
_Avoid_: Readiness filter

**Task dependency**:
A directed relationship in which a task's work depends on another task or an
external work item. It is distinct from readiness, source membership, and
dependencies between assignments within a task. A dependent waits until its blockers
are Done; once it is no longer blocked, cab resumes its agent with their results. The
operator and agents both manage local dependencies, but an agent removes only one an
agent added and never one on its own task, and an imported issue's dependencies stay
with its tracker. Tasks stacked before stacking was removed wait the same way, a
dependency an earlier Unstack retired stays retired, and the stacking records stay as
history.
_Avoid_: Assignment dependency when referring to a relationship between tasks; stacked
dependency, restack and Unstack, which were removed

**Root task**:
A task no agent created: one the operator created, a schedule's run or an imported issue. Every task
created beneath it by an agent, directly or through tasks those agents created, counts
toward its cap of 20 (fixed, for every project). At the cap cab refuses further creation
and raises an intervention on the root task, or on the refused agent's task when the root
is closed.
_Avoid_: Parent task; cab keeps no parent or child state

**Schedule**:
A project's routine: a name, instructions, an optional agent (the project's default agent
otherwise) and when it's due, a local time on chosen weekdays in an IANA time zone. Each
due time creates a new root task with a new conversation. Times missed while the service
was stopped or the Mac was asleep make one run when cab is next awake, marked late. The
operator can edit, pause, resume and delete it; deleting it keeps the tasks it created.
_Avoid_: Cron job, standing conversation

**Project pause**:
An operator hold on a project that lets active turns finish while holding its
queued and new turns. Pause belongs to the project; a task has no pause of its own.
_Avoid_: Task pause

**Project archive**:
A reversible, versioned freeze of a paused and drained project. Its tasks, memberships,
configuration and history remain. Archived projects reserve their names and allow only
name-only rename, restore and deletion. Restore keeps the project paused. Archive does
not cancel work or release uncertain ownership; those conditions refuse the transition.
_Avoid_: Pause or deletion

**Project deletion**:
Irreversible removal of an archived project's owned records, using an exact-name and
version-bound preview confirmation. Minimal tombstone receipts and pending physical
cleanup identities survive, as do private redaction-only values and shared installation
records. Retained private values never restore a project or become agent instructions.
_Avoid_: Archive or external issue deletion

**Project tombstone**:
The minimal durable record of a deleted project: old ID and name, deletion time, counts,
retained external references, original deletion receipt and captured cleanup progress.
It remains readable without project/task rows. Cleanup success prunes private captured
payloads; the separate redaction-only value store remains. A new project may reuse the
name with a different ID.
_Avoid_: Restorable project or mutable deletion receipt

**Task stop**:
An operator hold on an open task that holds its pending work and requests
best-effort cancellation of its active executions. It is neither cancellation
nor completion, and it does not apply to a finished task.
_Avoid_: Cancel or abort when referring to a stop

**Shutdown requeue**:
The fresh generation that planned shutdown queues for a task turn it interrupted
and recorded as ended: the same request resumes the same thread on the next start
under every current admission check. It is not a retry and does not use the
transient-retry allowance. Any turn shutdown could not record as ended keeps its
restart hold.
_Avoid_: Retry when referring to a restart

**Closure hold**:
The hold on an imported open task whose external item was closed without
cab delivering it. It lasts until the task's execution and delivery settle, when
the task completes by provider closure. It is distinct from a project pause. An
own closure that a reopen superseded no longer exempts the task.
_Avoid_: Paused when referring to an externally closed task

**Provider closure**:
Closure of an external item not proved as this task's own delivery; it completes
the task, recorded separately from cab or manual completion.

**Task source**:
A project-scoped origin of tasks: built-in local creation or a configured external source supplied by a plugin.
_Avoid_: Project when referring to a source such as a GitHub Project

**Issue tracker**:
An external system that holds work items a task source imports and cab
writes progress, status and closure back to, such as GitHub Issues or Jira.
_Avoid_: Source when referring to the external system rather than the project's task source

**Code host**:
An external system that hosts a linked repository's remote, receives task
branches and reviews change requests, such as GitHub or a GitLab instance.
_Avoid_: Forge, Git provider

**Repository link**:
A project's binding of a local checkout and base ref to one repository on a code
host. It belongs to the project, independently of any task source, and grants
access only to that repository. Its base mode starts new workspaces at the explicit
ref, a named remote branch or the code host's default branch, optionally fetched
first; existing workspaces keep the base they were bound to.
_Avoid_: Source repository when referring to a project's linked repository

**Managed repository**:
cab's own bare repository for one project and one linked source checkout, which task
worktrees are made from. It reads the checkout's objects through an alternate, so agents
can commit in their task workspace without writing the operator's checkout. Its `origin`
remote is the checkout's own, so an agent pushes from its worktree as the service user.
_Avoid_: Clone or mirror

**Change request**:
A code host's request to merge a branch into its base: a GitHub pull request
or a GitLab merge request. A task's agent pushes its own branches and opens its own
change requests; cab pushes nothing.
_Avoid_: PR or MR when not referring to a specific code host; task branch, outside change
and branch adoption, which were removed with cab's own pushes

**Registered change request**:
A change request a task's agent opened itself on one of its project's linked repositories
and registered with `cab_register_pr`. cab reads it
until it merges or closes, wakes the agent when it changes, and holds the task's completion
while it is open. A task can have several; when the last one merges, cab completes the task once nothing else
is open on it.
A PR bound by guarded delivery before agents delivered themselves became one at upgrade.
_Avoid_: Bound PR, which is guarded delivery's one change request per task

**Withdrawn change request**:
A registered change request that no longer counts toward its task: it closed without a
merge, its task closed while it was open, or its task was reopened. cab stops reading it and
never closes it on the code host. Its agent registers it again to bring it back.

**External reference**:
The stable identity of a task's corresponding item in an external system, independent of which sources discover it.
_Avoid_: Source configuration when referring to external task identity

**Issue brief**:
The comment on an external item that states the work's contract, with the trusted notes that follow it.
The operator UI also uses Issue brief for the corresponding retained contract of a local task.
_Avoid_: agent brief, brief (alone), when not meaning an assignment brief

**Decisions and holds**:
The operator-attention grouping for decisions and unusual holds requiring attention. Ordinary live writer and capacity ownership remains on Execution.

**Task publication**:
The operator creating an external item from a local task, so that the same task
takes the item's external reference and becomes imported.
_Avoid_: Export or sync when referring to creating the external item

**Status mapping**:
A project's rules for which external status option (a GitHub Project Status
option or a Jira status) cab writes when its own work reaches a given point. It reflects cab work back to the external system
and never makes a task Ready. Saving it is the operator's authority for cab to write exactly those
statuses; it needs no separate grant.
_Avoid_: Board sync or column mapping

**Drafting run**:
A run belonging to a project rather than a task, in which the project lead
proposes either a task title and outcome from the operator's rough idea, or an
improved title and body for an imported issue from the text it was synced with.
It changes nothing until the operator accepts and sends the result.
_Avoid_: Draft task, which is an unready task

**Instruction proposal**:
A drafting run in which the project lead proposes a replacement for one project's or
agent's instructions from operator feedback the operator selected, with how each item
was used, the generalisation and any conflicts. Only the operator's explicit,
version-fenced configure applies it.
_Avoid_: Learned preference, memory

**Draft turn**:
A project-lead turn the operator starts on a task that is not Ready, limited to
investigating and talking with the operator. It grants no readiness and carries
out no implementation.
_Avoid_: Triage turn

**Lead turn**:
For capacity, a turn on a task's lead assignment, including a draft turn, or a
project drafting run. Other assignments and direct work are not lead turns.
_Avoid_: Coordination turn as a separate kind

**Minimum lead slots**:
The installation-wide number of global active-turn slots held for lead turns. Other
turns cannot take a held slot; lead turns can also use any free slot.
_Avoid_: Lead reserve per project

**Task execution allowance**:
An optional, operator-set total on net charged execution generations for one
task, shared by all of the task's assignments. At exhaustion only new admissions are held.
It is not a time, spend, token or host-wide limit.
_Avoid_: Budget, task cap

**Agent cap**:
An optional limit on how many active turns one agent runs at once, across projects
and roles.
_Avoid_: Agent concurrency setting in the agent revision

**Start again**:
The operator action that queues an assignment's request again at the current revisions,
after one confirmation, when it was refused before it ran (at admission or before any turn
was submitted) or its held turn was released. It continues the assignment's conversation.
The refused or released request stays as history.
_Avoid_: Retry, which resends work that may have run

**Held-turn release**:
cab interrupts a held turn and releases its writer ownership and capacity once the runtime
reports the turn ended, its process is verified to have exited, or 30 minutes pass with no
event or callback for it; a turn whose ID was never saved releases only on a verified process
exit. Independent holds win. Later activity for the turn holds the task again.
_Avoid_: Recovery receipt, force unlock

**Leftover execution**:
What a done or cancelled task still holds: a request that is held or never confirmed,
work holding writer or capacity, or a task hold other than Stop. It is settled when its
request is history or its process is proved gone; otherwise the task shows *execution not
settled* until the operator retires it. Retiring is receipted, names each item and is not
undone.
_Avoid_: Stuck task, force unlock

**Reset task**:
The operator action that replaces every assignment's conversation and starts the project
lead fresh in the same workspace. The old conversations and the workspace stay readable;
it is not undone.
_Avoid_: Restart, which a runtime does to a process

**Project lead**:
The agent accountable for a task's outcome: the project's default agent, bound to the
task when its work starts. Questions, approvals, result review requests, follow-ups and
task comments work with it.
_Avoid_: Task owner as a separate accountability role

**Agent**:
An operator-defined identity with reusable instructions and execution settings, selected for project leads and task assignments. One agent can serve multiple projects and assignments; each assignment keeps its own conversation history. Its execution settings are validated for the selected runtime. Authentication, personal instructions, skills, plugins, MCP servers and hooks use the service user's native harness setup. Those extensions are trusted and their effects are not confined by cab's action tools. Legacy selections remain historical data, not execution settings.
_Avoid_: Profile alone, bot identity or assignment when referring to the agent

**Avatar**:
An agent's mark beside its name on every item: one emoji, or one or two letters on a
colour. cab stores no picture.
_Avoid_: Profile picture, icon

**Connector tool list**:
The claude.ai connector tools an agent's Claude turns may call, by full tool name, and
the servers from the service user's Codex configuration its Codex turns may use, each
`codex:<server>`; empty by default and edited by the operator. The legacy service refuses every other
MCP tool or server; cab-assistant has no connector tool lists, and its Claude hook refuses
every MCP tool but cab's own, which no settings allow rule or hook can approve, though a
mod can. No list can hold a tool that sends or deletes. At
`escalate-auto-review` the harness reviewer decides each listed call.
_Avoid_: Tool allowlist, MCP grant

**Assignment**:
A durable unit of an agent's work within a task that can continue across agent conversations.
Tasks from before delegation was removed can hold delegated assignments; their
conversations and results stay readable, and cab withdrew any still open at upgrade.
_Avoid_: Step, delegation

**Assignment assignee**:
The agent tasked with carrying out an assignment and returning its result.
_Avoid_: Task owner when referring to the agent executing an assignment

**Follow-up**:
An explicit request that continues a completed assignment with new instructions,
keeping its identity and history as newer work. An operator follow-up sends
feedback to a task's completed project lead while the task is still open; it
never reopens a done task.
_Avoid_: Reassignment or a new assignment when the same assignment continues

**Task comment**:
An immutable operator-authored contribution to a task's shared conversation, sent to
zero or more explicitly selected recipients. Recording it is not starting work: each
recipient receives it as input to its next eligible turn or, if it has completed and
is resumable, resumes as an operator follow-up.
_Avoid_: Mention when referring to the selection, since text never selects a recipient

**Comment recipient**:
An existing assignment of the task, chosen by identity and expected version for one
task comment.
_Avoid_: Mentioned agent

**Agent conversation**:
The interaction history used by an agent to carry out work. An assignment can continue across replacement conversations.
_Avoid_: Assignment when referring only to its conversation history

**Execution runtime**:
The agent harness or execution engine that carries out admitted agent turns and
reports their observations to cab.
_Avoid_: Scheduler when referring to the system executing one agent turn; runtime provider

**Disabled runtime**:
An execution runtime the operator has turned off for the installation. Disabled is
one cause of a runtime being not enabled; a missing binary is the other. An enabled
runtime that fails to start is unavailable, not disabled or not enabled.
_Avoid_: Not enabled when meaning the operator's choice

**Credential reference**:
Where the service reads a credential, never the credential itself. `env:NAME` names
a service environment variable; `file:/absolute/path` an owner-only file (Claude
token only); `gh:github.com` the GitHub CLI's login for github.com (discovery, an
explicitly configured project source or a project's GitHub delivery), read per use
without caching; `glab:<host>` the GitLab CLI's login for that host (an installation
GitLab credential, which is also the identity GitLab branch delivery acts as), likewise
read per use. Reads report whether a reference is configured
and usable and its kind, never its variable name, path or value.
_Avoid_: Token or secret when referring to the stored reference

**Execution binding**:
The association between an assignment and its runtime-specific session or process
identity and validated execution settings.
_Avoid_: Assignment identity when referring only to an execution session

**Sandbox level**:
A per-project setting, `sandbox`, that the operator chooses for a project's task turns
(ADR-1034). A new project starts at `escalate-auto-review` (ADR-1040); an existing project keeps
its level, and one with no stored level reads `strict`. `strict` keeps the harness sandbox.
`escalate-approval` keeps it but lets a Codex or Claude Code task turn ask to run one command
outside it, a **Sandbox escalation**. For Claude Code, its auto-mode classifier can still refuse
an approved call. `escalate-auto-review` has the harness's reviewer decide each such request
instead, a **Reviewer decision**: Codex's `auto_review`, or Claude Code's auto-mode classifier,
whose decisions cab records only as far as Claude Code shows them. `unsandboxed` runs task turns
without the sandbox, so they can launch host tools such as browsers and Android emulators;
agents then act with the service user's full filesystem, process, network and credential access,
and command network access and local listening are superseded. The level is recorded when a turn
is admitted; draft turns, drafting runs, read-only turns and turns without a task binding are
always `strict`.
_Avoid_: Skip sandbox, sandbox bypass, when referring to the setting

**Sandbox escalation**:
One command that a task turn admitted at `escalate-approval` asks to run outside the sandbox.
It is an Inbox approval showing the command, its working directory, the agent's reason and
the workspace's HEAD, branch and uncommitted-changes flag. Approve runs that one command;
decline refuses it. One left unanswered for 15 minutes is declined, and one whose turn ends
first is withdrawn as obsolete. Its evidence records who decided, the decision, the exit code
and the duration, never the command's output.
_Avoid_: Sandbox bypass, permission grant, when referring to one approved command

**Reviewer decision**:
Codex's reviewer approving or denying one command that a task turn admitted at
`escalate-auto-review` asks to run outside the sandbox. cab records it with its risk level and
rationale, and an approved command's exit code and duration. A denial of a command in the task
workspace offers the operator an advisory overrule in the Inbox while its turn runs: Codex then tells the agent the exact action
is approved, and the agent's retry is reviewed again.
_Avoid_: Operator approval, when the reviewer decided

**Task workspace**:
The working files allocated to a task, retained independently of its conversations.
A local task's holds the project's repository links; an imported task's holds its source
repository.
_Avoid_: Conversation when referring to a task's working files

**Task scratch**:
The `scratch` directory in a task workspace root, outside its repositories. Every task
turn gets it as `CAB_SCRATCH_DIR`, and Codex also as `TMPDIR`. It holds disposable
temporary files and caches; cab never treats its contents as work.
_Avoid_: Temporary base, which is Claude's per-workspace directory outside the workspace

**Workspace trimming**:
The service-internal operation that deletes Git-reported ignored worktree files and
scratch contents, keeping worktrees, tracked and non-ignored work, the scratch directory
itself and other workspace-root files. The automatic maintenance pass runs it after
the idle limit and under the disk cap.
_Avoid_: Archive; Project archive is restorable

**Workspace removal**:
The irreversible deletion of a done or cancelled task's whole workspace and its owned
Claude temporary base, once cab has proved every repository's work held by a change
request its agent pushed and registered, or still at its provisioned base; the operator
may instead discard unpushed work. Pushed branches, change requests, results and
conversations remain.
The operator starts it with `task workspace-remove` or the task page's Remove workspace…
action, and the automatic maintenance pass under the delivered, merged and disk limits;
cab derives every check itself. Work admitted afterwards gets a new
workspace generation, with a new workspace ID, starting at each repository's recorded
commit; the removed generation's record and its results' commits stay readable.
_Avoid_: Archive; removed files have no restore operation

**Current workspace contents**:
The files observed in a task workspace at an identified inspection time. They may
change as work continues and do not represent a historical result.
_Avoid_: Result revision when referring to the files currently present

**Result workspace identity**:
The HEAD commit, branch and uncommitted-changes flag each task repository had when
a result was recorded. A result's linked files are read from the workspace, or from
that commit once the workspace has moved on; cab keeps no copy of them.
_Avoid_: Retained evidence or workspace snapshot when referring to what a result recorded

**Result review request**:
A task lead's request, made when it reports a result, that the operator review that exact
result: the decision needed, the lead's recommendation and any remaining uncertainty. It is
one Inbox item until the operator marks it reviewed or sends feedback, a newer lead result
supersedes it, the lead withdraws it or its task closes. A response never grants permission,
merges or completes the task.
_Avoid_: Approval or completion request when referring to a review request

**Code review**:
A batch of operator line comments and an optional summary sent together to a
task's accountable project lead. It is local feedback, not a code host review or
an approval or completion decision.
_Avoid_: Approval when referring to submitted review feedback

**Review anchor**:
The exact task, repository/file content, line range and applicable diff side
that a review comment addresses. Later file changes do not move the anchor.
_Avoid_: Current line number when referring to historical reviewed content

**Local review**:
A code review composed and sent inside cab, with no code host involvement.
It is delivered to the accountable project lead as one operator message.
_Avoid_: Change request review

**Review draft**:
The unsent summary, comments and anchor groups an operator session is composing
for a task. It belongs to that session and is frozen while sending and once sent.
_Avoid_: Saved review when referring to unsent text

**Anchor group**:
The review anchors captured together for one comment, kept or discarded as a
unit. Sending seals the groups into submitted context.
_Avoid_: Selection when referring to the retained, sealed anchors

**Review operation**:
One frozen send of a review draft, identified by the operator's command key. It
ends as recorded (the message was queued), rejected (definitively not sent) or
not-recorded (fenced by reconciliation); until then it is prepared and its
outcome is unknown.
_Avoid_: Delivery when the outcome is unknown or not recorded
