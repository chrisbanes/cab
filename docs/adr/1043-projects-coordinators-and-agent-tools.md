---
status: rejected
---

# Give the assistant projects, a coordinator per project and method-neutral agent tools

Rejected: [#1964](https://github.com/chrisbanes/cab/issues/1964) was closed as not
planned. Outside coding agents integrate through
[#1994](https://github.com/chrisbanes/cab/issues/1994),
[#2164](https://github.com/chrisbanes/cab/issues/2164) and
[#2110](https://github.com/chrisbanes/cab/issues/2110); standing instructions are
[#2101](https://github.com/chrisbanes/cab/issues/2101).
The text below is the rejected proposal.

`cab-assistant` runs personal work from subject threads
([ADR-1041](1041-subject-threads-and-decisions.md)), with one configured agent and no
projects, repositories or change requests
([ADR-1042](1042-assistant-own-modules-and-database.md)). Coding work runs elsewhere.

Chris wants a local equivalent of Claude Code's cloud Projects for asynchronous and
background coding work that feeds into Today. Such a project holds repositories,
instructions and memory; threads work on their own branches, open change requests and
keep moving on a schedule, while only the decisions and updates that need the operator
reach Today. The cloud version keeps the coordinator, memory and schedules off his Mac
and away from his local logins, connectors and tools.

cab does not try to replace interactive coding sessions (terminals, live diffs or inline
review). Coding projects plug background engineering work into the same attention model
([ADR-1041](1041-subject-threads-and-decisions.md)).

The way work is led, reviewed and merged differs between projects and changes over time.
That method belongs in agents' instructions
([ADR-1001](1001-agent-coordination-architecture.md)). cab should supply the durable
primitives a method needs and stay agnostic about which method uses them.

## Decision

### Projects in the assistant

- **What a project holds.** A project holds:
  - repository links
  - instructions
  - a default agent (runtime, model and instructions)
  - a sandbox level
  - a memory directory

  Its threads belong to it.
- **The built-in project.** It holds work that belongs to no other project. It takes over
  the agent configured today, and it reads as no project wherever cab names one.
- **Configuration.** The operator creates and edits projects through the versioned
  assistant API and the web app's Settings. A future client sees the same configuration.

### An optional coordinator per project

- **Explicit threads start at once.** A message sent inside an existing thread stays there
  and starts its task immediately. Starting a new thread explicitly also begins work at
  once, with no coordinator wait.
- **Unthreaded capture files before starting.** Each project may enable one coordinator
  thread, run by the project's default agent on the project's instructions (cab has no
  routing rules of its own). When the operator sends an unthreaded capture to a project
  with a coordinator enabled, the coordinator files it *before* starting worker runs: it
  opens a new thread, files the message into an existing thread so the first run has its
  history, or splits unrelated requests into separate threads. Without a coordinator
  enabled, unthreaded capture starts a new thread directly.
- **Every message gets a thread.** A quick question also becomes a thread, so every
  exchange keeps one home and one history.
- **What the coordinator can read.** When enabled, it reads every thread in its project in
  full. That is how it files well.
- **Moving.** The operator or the coordinator can move a misfiled message or task to
  another thread or a new one. The original thread keeps a link to where it went.

### Workers stay scoped

A task other than the coordinator's sees:

- its brief
- its own thread
- context links the operator granted
- the wiki
- its project's memory directory

Filing a task into a thread grants no access to any other thread
([ADR-1041](1041-subject-threads-and-decisions.md)). A child thread's agent does not read
its parent. The parent passes what is needed in the brief, or the operator links the
parent.

### A thread tree

- **One parent.** A thread has at most one parent thread. It is set when an agent creates
  the thread, or when the operator branches a thread off another.
- **What the link is for.** It supports navigation, grouping and notification. A parent
  shows no status derived from its children, and blocking stays a separate relation
  between tasks.
- **Re-parenting.** Moving a thread changes its parent.
- **The Inbox.** It shows one row per top-level thread, which expands into the tree of its
  children at any depth. A collapsed row adds up the open decisions and latest activity of
  its subtree. Today still lists each decision on its own and names the thread it belongs
  to.
- **Archiving.** Archiving a top-level thread hides its subtree from the Inbox. Its
  decisions stay in Today, and its watches keep running.

### Agent tools

Every tool acts only within the calling agent's own project. No tool names a method, and
cab stores no roles.

- **Create a task.** The task can go:
  - in the agent's own thread
  - in a new child thread
  - in a new top-level thread, with a link to the run it came from (for a new subject,
    such as a renewal found while reviewing mail)

  The creating agent chooses:
  - the runtime and model (the project's default agent otherwise)
  - a repository, base and worktree mode (none, read-only or writable)
  - an optional free-text label
  - whether its task is notified about the new task

  The cap of 20 tasks under a root task still applies.
- **Message a task.** A message is either queued, delivered as the task's next run and
  starting one if the task is idle, or stops the task. Every message records its sender.
- **Read.** Agents can read their project's threads, tasks, runs, messages, decisions and
  registered change requests.
- **Register a change request** with `cab_register_pr`.
- **Ask.** An agent can ask a question (`cab_ask_question`), ask for a standing
  instruction, and read the project's standing instructions.
- **Post an update for the operator.** The update goes to Today's reading list.
- **Move** a message or task to another thread.
- **Complete** its own task.
- **Watches.** An agent can create, pause, resume and delete its project's watches. The
  Automations view shows who created each watch, and the operator can pause or remove any
  of them. Scheduled checks, such as a coordinator's intake, are watches whose home is the
  agent's own thread.

### Who hears what

- **Replies go to whoever asked for the task.**
  - If the operator started it, the reply goes to Today's reading list and moves its
    top-level thread up the Inbox.
  - If an agent started it, the reply goes to that agent's task as a queued message.
    Anyone can still read the reply in the tree.
- **Events for the creating task.** When an agent creates a task, its own task is told
  when the new task finishes, fails or asks the operator something. This is on unless the
  creating agent turned it off. Explicit messages work as well.
- **Agents choose what reaches the operator.** A child's news reaches the operator only
  through a decision, a posted update or a reply to a task the operator started. Repeated
  identical updates are merged into one.
- **Failures.** A failed or stalled task notifies the task that asked for it. If no live
  task can act on it, because the asking task has finished, failed or stopped, cab flags
  the failure once on the top-level thread's row.

### Standing instructions

A standing instruction is a decision an agent asks for, describing what it covers. The
operator gives or withdraws it in Today, and cab records who gave what, and when. Standing
instructions belong to the assistant model (including the built-in project) and do not
depend on repositories or worktrees.

- Agents in the project can read standing instructions and the record of who gave them.
- cab neither interprets a standing instruction nor enforces it. An agent checks it
  before acting.
- Dismissing a request gives nothing.

### Coding work

- **Worktrees.** A task with a repository works in a worktree of the project's managed
  repository ([ADR-1026](1026-cab-owned-task-repositories.md)), read-only or writable as
  its creator chose. A follow-up on a task whose change request is still open continues
  that branch.
- **Agents' own access.** Agents push, open change requests and merge with the service
  user's own logins ([ADR-1039](1039-one-agent-per-task-behind-one-inbox.md)).
- **Following change requests.** cab reads each registered change request and wakes its
  task when review feedback arrives, a check fails or the request closes. The task
  completes by ADR-1039's done rule.
- **Sandbox levels.** Per-project levels return, with `escalate-auto-review` as the default
  ([ADR-1034](1034-harness-native-sandbox-escalation.md),
  [ADR-1040](1040-auto-review-by-default.md)).

### Project memory

- Each project has a memory directory outside every worktree. Every task in the project
  gets it, on Claude and Codex alike.
- Agents read and write it, and the operator can view and edit it in Settings.
- It is separate from the read-only wiki and from each harness's native memory.
- A method keeps its own working state there. cab doesn't read it.

### Qualification

Two live runs qualify this before coding work moves to cab.

1. **A plain run.** A coding request starts a thread in a project with a writable worktree,
   pushes, then opens and registers a change request. Review feedback wakes it, it merges,
   and the task completes, with any decision surfacing cleanly in Today. The project's
   instructions say nothing more than "implement, open a change request, merge when green".
2. **A demanding method.** A method with a lead, a worker and a reviewer on different
   runtimes delivers one change to cab's own repository using only these tools, with no
   change to cab.

Coding work stays on its current runtime until both pass.

## Limits

- **Thread content can steer filing.** When a project enables its coordinator, the
  coordinator reads every thread in full. Text in a thread, including mail an agent
  quoted, can steer where the coordinator files a message. Keeping workers scoped limits
  what a misfile exposes, but it doesn't prevent the misfile.
- **Standing instructions are intent, not enforcement.** Any agent using the service
  user's login can merge or push whatever that login can reach, instructed or not. Branch
  rules on each repository are the guard.
- **Agents act out of sight.** Agent-created watches and tasks can run before the operator
  has looked at them, within the cap and the project's sandbox level.
- **Unthreaded capture waits for and costs a filing run.** When a project enables its
  coordinator, an unthreaded capture spends one coordinator run before worker runs begin.
  Explicitly starting or replying in a thread avoids that latency and cost.
- **Memory is only as good as its writers.** Agents can write wrong or stale notes to
  project memory.

## Left to implementation

- the tools' names and schemas
- where the memory directory lives, and its size limits
- how a stalled task is detected
- what counts as a repeated update
- whether the coordinator keeps one session or starts fresh runs
- what moving a running task does to its current run

## Alternatives not chosen

- **Cloud Projects with Remote Control threads.** Threads can run on the Mac, but the
  coordinator, memory and schedules stay in the cloud.
- **Coding in the legacy service.** It has projects and repositories, but it is reference
  only ([ADR-1042](1042-assistant-own-modules-and-database.md)), and it would be a second
  program with a second Inbox.
- **cab's own coordinator logic.** Routing rules in cab would fix one method in the
  product, against ADR-1001.
- **Tools designed for one method.** Lead, worker and reviewer roles, a ledger kept in
  cab, or a merge grant tied to a lead would fit one skill and no other.
- **Starting work before filing.** Work on an unthreaded capture would start without
  waiting for the coordinator, but its first run would lack the history of the thread it
  belongs in, and a later move or split risks wasted tokens or duplicated work. Explicit
  threads already give zero-wait starts; unthreaded capture files first.
- **Calling them standing approvals.** The name reads as a guard, and cab enforces none.
- **One coordinator for all projects.** Unfiled messages would have one place to go, but
  it would read every project, and a project's instructions couldn't shape its filing.
- **A coordinator that reads only titles and summaries.** This would keep ADR-1041's
  access rule, but filing would depend on how good the summaries are.
- **One agent per project.** It can't run a review on another runtime.
- **Parent status derived from children.** A method would lose control of when a parent
  is done.
- **Every reply reaches the operator.** A busy coordinator would flood the reading list.
- **Steering a running turn, and messages across projects.** These are deferred until a
  method shows it needs them. They would complicate delivery and widen what a project's
  content can reach.
- **cab enforcing a merge gate.** cab would mediate merges again, which ADR-1039 removed.

## Consequences

- It supersedes in part:
  - [ADR-1039](1039-one-agent-per-task-behind-one-inbox.md): its "no routing" rule, now
    allowed when a coordinator agent files by its instructions; its "no parent or child
    state", where thread lineage returns but derived status doesn't; and permitted-agent
    lists, replaced by a default agent with per-task choice.
  - [ADR-1041](1041-subject-threads-and-decisions.md): its rule that filing grants no
    access, for the coordinator only; its one Inbox row per thread, now one row per
    top-level thread; and every reply reaching the reading list.
  - [ADR-1042](1042-assistant-own-modules-and-database.md): its one configured agent, and
    its exclusion of projects and sandbox levels.
- This also reverses #1918's rule against reintroducing routing, for coordinator agents
  only. Guarded delivery and delegation stay removed.
- Legacy managed repositories, change request reading and sandbox levels are copied into
  `assistant/` and trimmed, as ADR-1042 requires.
- The glossary gains the coordinator, parent thread, standing instruction, project memory
  and requester as they land.
