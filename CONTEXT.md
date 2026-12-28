# cab

cab is a Notification Centre for agents
([ADR-1045](docs/adr/1045-notification-centre-for-agents.md)). Agents that run elsewhere ask
the person through cab; cab decides when to interrupt, offers quick actions, clears an ask
handled elsewhere and links back to the source. Conversation, review and rich artifacts stay
in the source tool.

cab-assistant can also run agents itself: tasks, agent runs, watches, findings, created
tasks, next steps, context links, standing instructions and the thread composer. That execution is frozen, taking only fixes that block
the pilot ([#1982](https://github.com/chrisbanes/cab/issues/1982)), and is removed by default
after it ([#2232](https://github.com/chrisbanes/cab/issues/2232)). Terms marked _Frozen_
below describe that code.

## Language

### Personal assistant

[ADR-1041](docs/adr/1041-subject-threads-and-decisions.md) defines subject threads
and decisions. `cab-assistant` ([ADR-1042](docs/adr/1042-assistant-own-modules-and-database.md))
starts a **Thread** from one message and shows each question its task asks as a
**Decision** in **Today** and the **Inbox** of threads, with its own database.

**Thread**:
The lasting conversation about one subject. It brings together **Messages**,
independent **Tasks**, **Decisions** and **Watches** for that subject.
_Avoid_: Task, project, agent conversation

**Message**:
A contribution to a **Thread** from the operator, an agent or an external source.
One message can raise several **Decisions** or none.

**Task**:
One piece of work in a **Thread**, started by an operator message, a **Watch** occurrence
or an agent. It has one **Agent**, which holds its conversation and is accountable for its
outcome, and it can span several **Agent runs** on the same agent session. A task that is moved
keeps its **Messages**, runs and **Decisions**.
_Avoid_: Decision, project, assignment. The operator's word "task" in Today means a
**Repository task**, which is kept apart from these.
_Frozen_: tasks an **Agent** works are removed by default after
[#1982](https://github.com/chrisbanes/cab/issues/1982); an **Outside task** is not.

**Agent**:
The Claude Code or Codex setup that works a **Task**: the runtime configured in the
data directory's `config.json`, with an optional model and instructions. A started task
continues on the agent it started on.
_Avoid_: Assistant, delegate, lead
_Frozen_: removed by default after [#1982](https://github.com/chrisbanes/cab/issues/1982).

**Agent run**:
One execution of an **Agent** working on a **Task**. A task can span several runs
while the **Thread** continues across tasks.
_Frozen_: removed by default after [#1982](https://github.com/chrisbanes/cab/issues/1982).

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
_Frozen_: removed by default after [#1982](https://github.com/chrisbanes/cab/issues/1982).

**Outside decision**:
A **Decision** an agent cab does not run asked with a bearer credential
([ADR-1044](docs/adr/1044-outside-decisions.md)). The agent reads it back by id until it
is settled. It may say what it blocks, that the agent is stopped or what the answer holds up: the
agent's claim, which orders **Today** and never an **Alert**. While it is open the asker can
update it in place, by its id, or withdraw it, and
it leaves **Today** when it expires. An update replaces what it asks and keeps its **Thread** and
**Source**; a settled one is never updated, so the asker asks a new one. Once it is
answered, dismissed or expires, cab delivers the outcome back through the **Source**'s reply
route from a durable queue, as a **Reply**.

**Notice**:
A card an agent cab does not run posts with a bearer credential to tell the operator something,
such as a status or a result. It asks nothing, so it is no **Decision**: it is never alerted,
whatever the **Delivery policy**, never answered or snoozed, and never owed a **Reply**. It shows
in **Today** at once, or from the "N new" button if it arrives while the list is open, and stays
until the operator dismisses it, its poster withdraws it or it expires, which every Notice does
within seven days of being posted or last updated. Its poster can read it back and update it in
place while it is open.
_Avoid_: Notification, alert, message

**Source**:
The app an **Outside decision** or a **Notice** came from, such as a T3 thread, a GitHub URL or a web URL,
which its card opens. Each credential lists the apps its asks may name. A T3 thread on this
machine, or a web source with a webhook, can be sent a **Reply**; GitHub is open only.

**Reply**:
The outcome of an **Outside decision** that cab sends back to its **Source**: answered,
dismissed or expired, in cab's fixed frame quoting the headline, the chosen options and the
operator's text. Owed in the same commit as the settlement, retried for a day, and returned
to **Today** when it fails. Never sent on a snooze or the asker's own update or withdrawal.
_Avoid_: Callback, notification

**Delivery policy**:
How a credential's **Outside decisions** may interrupt: Scheduled Summary (wait for the
next check-in, never push-alerted), Time-Sensitive allowed (the default), or Muted (never
alerted). Set on the credential in Settings, which also counts its interruptions.

**Outside task**:
The **Task** holding one **Outside decision** or **Notice**. It records the credential and never runs;
answering, dismissing or withdrawing what it holds closes it.

**Repository**:
A GitHub repository the operator added to cab, with the T3 thread that leads it, its slots and
whether it merges without asking. Only the operator adds, changes or removes one; a removed one keeps
its tasks and brings them back when added again.
_Avoid_: Project

**Repository task**:
One piece of work agents do in a **Repository**, outside cab. cab holds its record, which agents add
and update: stage, note, issue, pull request, what it waits for, files, T3 thread and history. It is
not a **Task**: it belongs to no **Thread**, has no **Agent run**, and stays when cab's own execution
is removed. An **Outside decision** may name the one it is about. Shown to the operator as "task".
The operator's **Stop** or **Hold** on it is lifted only by their Resume or Release.
_Avoid_: Coding task, ticket

**Lead**:
The T3 thread the operator named to run a **Repository**'s tasks. It is quiet when tasks are under
way and neither it nor their threads has been active for 60 minutes.
_Avoid_: Agent, coordinator

**May I?**:
What an agent asks cab before it starts or merges a **Repository task**. cab answers yes, or no with
the reason; no reply is a no.

**Wake**:
A short message cab sends a **Lead**'s or a task's T3 thread after the operator presses a button or a
task becomes free. It carries no authority: the agent reads cab.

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
_Frozen_: removed by default after [#1982](https://github.com/chrisbanes/cab/issues/1982).

**Watch**:
A recurring automation with one home **Thread** that holds its instructions and run
history. Its **Findings** can belong to other threads.
_Avoid_: Schedule when referring to the whole automation
_Frozen_: removed by default after [#1982](https://github.com/chrisbanes/cab/issues/1982).

**Watch run**:
One check made by a **Watch**. It can produce several **Findings**, finish quietly, or report that the check could not be made, which settles it failed.
_Frozen_: removed by default after [#1982](https://github.com/chrisbanes/cab/issues/1982).

**Finding**:
A result worth filing in a **Thread**, with a link back to the **Watch** and the
**Watch run** that produced it. Three identities, each compared within its watch: its
subjects (what it is about, such as an account or policy ID) choose the thread, the one
holding that watch's earlier findings on a shared subject, else a new one; its event (one
notice or sign-in) keeps two occurrences on one subject independent; its change (the
event's version) makes a repeat a no-op and a new version replace the earlier one.
_Avoid_: Run status
_Frozen_: removed by default after [#1982](https://github.com/chrisbanes/cab/issues/1982).

**Context link**:
The operator's permission to consult another **Thread** for one request, or for
longer when explicitly retained for a thread or **Watch**. Only a link grants
access: a thread id or instruction quoted in any text grants nothing.
_Avoid_: A finding's source link
_Frozen_: removed by default after [#1982](https://github.com/chrisbanes/cab/issues/1982).

**Created task**:
A **Task** an **Agent run** started in a new top-level **Thread**, from a title and
brief. It runs on its own: nothing from either thread reaches the other. A task no agent
created is the root of every task created beneath it, through any number of generations,
and at most 20 are created under one root.
_Avoid_: Child task, delegated task; the assistant keeps no parent or child threads
_Frozen_: removed by default after [#1982](https://github.com/chrisbanes/cab/issues/1982).

**Move**:
Re-homing a misfiled **Task**, with its **Messages**, runs, **Decisions** and request-only
**Context links**, in another **Thread** or a new top-level one. The source keeps a
moved-to link where the task was and the destination a moved-from link on the task; moving
it back is another move, and both stay as history. A **Watch run**'s own task never moves.
_Avoid_: Re-parenting, which moves a thread
_Frozen_: removed by default after [#1982](https://github.com/chrisbanes/cab/issues/1982).

**Origin**:
Where a **Created task** came from: the **Agent run**, its task and thread, and the
**Watch** when that run was a **Watch run**. It is shown to the operator only and grants
no access either way, unlike a **Context link**.
_Frozen_: removed by default after [#1982](https://github.com/chrisbanes/cab/issues/1982).

**Wiki**:
The operator's own notes directory. Every **Agent run** may read it in place as an
authoritative reference; cab never copies it and the agent never changes it.
_Frozen_: removed by default after [#1982](https://github.com/chrisbanes/cab/issues/1982).

**Today**:
The view of individual **Decisions** that need the operator's attention and open **Notices**,
including those in archived **Threads**. Selected updates appear separately for reading.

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
One content-free message from `cab-assistant`, sent once when a **Decision** becomes
**At risk**: a push to the browsers that turned alerts on, and a Mac notification from the
Mac app while it runs signed in. It holds a fixed title and a link to the decision, which
opens it and answers nothing. A moved deadline is a new risk. Routine questions,
approvals and updates stay in cab.
_Avoid_: Notification feed
