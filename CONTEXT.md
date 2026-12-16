# cab

cab-assistant organises a person's work into subject threads. Each task has one agent,
and one Inbox and Today gather what those agents need from the person. Agents decide how
work proceeds; cab owns durable coordination.

## Language

### Personal assistant

[ADR-1041](docs/adr/1041-subject-threads-and-decisions.md) defines the accepted
target. `cab-assistant` ([ADR-1042](docs/adr/1042-assistant-own-modules-and-database.md))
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
outcome, and it can span several **Agent runs** on the same session. A task that is moved
keeps its **Messages**, runs and **Decisions**.
_Avoid_: Decision, project, assignment

**Agent**:
The Claude Code or Codex setup that works a **Task**: the runtime configured in the
service's `config.json`, with an optional model and instructions. A started task continues
on the agent it started on. Its authentication, skills, plugins and MCP servers come from
the service user's native harness setup, which cab's action tools do not confine.
_Avoid_: Assistant, delegate, lead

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
