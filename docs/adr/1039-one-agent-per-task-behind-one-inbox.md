---
status: accepted
partially_superseded_by: [ADR-1040, ADR-1041, ADR-1045]
---

# Run each task with one agent, behind one Inbox

Superseded in part: [ADR-1045](1045-notification-centre-for-agents.md) makes cab a
Notification Centre for agents. The agent execution this ADR describes is frozen and
removed by default after [#1982](https://github.com/chrisbanes/cab/issues/1982).

cab was built for coding work. A project lead owns each task and delegates assignments, and
cab pushes the result through a guarded delivery path. Two things have changed what Chris
wants from it.

- **The lead tree fixes a working method.** Only the lead can add work, and only as a tree,
  although [ADR-1001](1001-agent-coordination-architecture.md) says the method belongs in
  agents' instructions.
- **The work isn't only code.** Chris wants one place for everything his agents need from him:
  routines such as a daily brief or inbox triage beside coding tasks.
  [Dream](https://x.com/savannahfeder/status/2127248015446638967) shows the shape: a single
  inbox where a message from a person and a result from an agent are the same kind of entry,
  and each entry has a place to tell its agent what to do next.

An earlier draft, ADR-1038 in [#1780](https://github.com/chrisbanes/cab/pull/1780), answered
the first point by moving agents out of cab: cab would run no turns, and agents on other hosts
would claim tasks. It was never merged. It doesn't fit the second point. A reply would be
relayed to another application, a decision could only be advisory, and that application's own
prompts would be invisible to cab.

A survey of the code showed that cab already does most of what the inbox needs:

- A task in a project with no repository runs a normal turn, in a workspace that holds only
  its scratch directory.
- A task runs with its lead alone. Routing is off by default and nothing requires a delegate.
- An agent's question carries its own options and can allow a typed answer.
- A task with no change request completes without any delivery step.

What's missing is smaller: agents can't create tasks, nothing starts work on a schedule, and
the task list and the Inbox are separate screens.

## Decision

cab keeps running agent turns itself, on Claude Code and Codex. Each task has one agent, the
Inbox becomes the home page, and tasks can be any kind of work. cab changes in place and keeps
its database.

### One agent per task

- **One agent.** A task has one agent, which holds the task's conversation and is accountable
  for its outcome. Questions, approvals, result review requests, follow-ups and task comments
  work as they do today, with that agent in the lead's place.
- **Default agent.** A project's lead becomes its default agent. Imported issues get it, and
  so does any task created without naming an agent.
- **Name and avatar.** An agent's identity is its name and an avatar: an emoji, or initials
  on a colour. Both show on every item the agent holds. cab stores no picture for it.
- **Permitted agents.** The project's permitted agents are now the agents a task in that
  project may be given. Whoever creates a task can name one of them.
- **No delegation.** Delegation, delegate withdrawal and routing are removed. An agent that
  wants a review or a split creates another task. The harness's in-turn subagents
  ([ADR-1021](1021-profile-skill-plugins-and-subagents.md)) are unaffected.

### Work without a project

- **A built-in project.** cab has one built-in project. A task or schedule created without
  choosing a project belongs to it.
- **It reads as no project.** Its rows carry no project label, and the composer doesn't ask
  for a project.
- **It is a project underneath.** It has a default agent, permitted agents, a sandbox level
  and pause, and the operator configures it like any other. It starts `strict` with no
  repository links.
- **It stays.** Archive and deletion refuse it.

### Tasks that agents create

- **What an agent can do.** An agent can create a task in its own project, and add or remove
  local dependencies between that project's tasks. It can't remove a blocker from its own
  task. Imported issues keep their tracker's native relationships as the authority.
- **New tasks start.** A task an agent creates is Ready and is admitted like any other, under
  pause, capacity, dependencies and the execution allowance.
- **Splitting.** There is no parent or child state. An agent that splits its task makes it
  depend on the new tasks. When the last blocker is done, cab resumes the agent with the
  blockers' results.
- **Root tasks and the cap.** A root task is one the operator created, an imported issue or a
  scheduled run. Every task created beneath it, directly or through the tasks it created,
  counts toward its cap of 20. At the cap cab refuses further creation and raises a request on
  the root task.

### Agents use their own access

- **Agents write to the code host and the issue tracker themselves.** They push branches,
  open, update and merge change requests, and comment on issues with the service user's own
  tools. cab doesn't mediate, approve or record those writes, and holds no merge gate. Whether
  an agent merges its own change request is for its instructions to say.
- **Agents act as the service user.** They use the `gh` and `glab` logins already on the
  machine. cab holds no token for them and creates none per project.
- **A remote to push to.** cab adds an `origin` remote to each managed repository
  ([ADR-1026](1026-cab-owned-task-repositories.md)), so `git push origin` and `gh pr create`
  work from a task worktree.
- **cab's own writes stay.** [Task publication](1018-task-publication-in-place.md) and the
  [status mapping](1024-status-mapping-write-authority.md) are unchanged. On Jira the status
  mapping is the only write: agents leave no comments there unless the service user's own
  setup gives them a tool for it.
- **cab reads change requests.** An agent registers its change request with `cab_register_pr`.
  cab checks that it belongs to one of the project's linked repositories, then keeps reading
  it, on GitHub and on GitLab. A new fact, such as review feedback, a failed check or a close
  without a merge, wakes the agent, as it wakes the lead today.
- **Done rule.** A task with registered change requests is Done when all of them have merged,
  and a request still open on it is withdrawn. A task with none is Done when its agent
  requests completion and no request is open. Closure of an imported issue completes its task
  as today.

### Sandbox

The sandbox level stays a per-project setting with `strict` as its default
([ADR-1034](1034-harness-native-sandbox-escalation.md)). A project whose agents deliver code
uses `escalate-auto-review`, so the harness's reviewer decides each command that leaves the
sandbox, pushes included. A project that reads messages from other people stays `strict`.

### Connectors

- **A tool list per agent.** A turn can call only the connector tools its agent's list names.
  The list is empty by default, and the operator edits it.
- **Nothing that sends or deletes.** The first release grants no tool that sends a message or
  deletes anything. A mail agent reads and saves drafts, and the operator sends them. At
  `escalate-auto-review` the harness reviewer also decides each listed call
  ([ADR-1040](1040-auto-review-by-default.md)), but neither harness's reviewer was shown
  refusing a call a message steered the agent to make, so the rule stays on both
  ([live record](../evidence/2026-12-02-connector-review-live.md)).
- **Claude turns use the service user's own login.** claude.ai connectors load under that
  login and don't load under the separate subscription token. That login is the only one: the
  subscription token is retired, and is reconsidered only if a LaunchDaemon that runs before
  anyone logs in is needed
  ([live record](../evidence/2026-12-01-claude-login-installed-repeat-live.md)).
- **Codex uses its own servers.** A Codex turn can be granted the servers in the service
  user's Codex configuration. A routine that needs a service Codex doesn't have runs on
  Claude.

### Schedules

- A schedule belongs to a project. It names an agent, the instructions for the run and when
  it's due. The operator can pause, resume and delete it.
- Each due time creates a new root task. A routine that needs yesterday's state keeps it in
  its own files, because the new task starts a new conversation.
- A time missed while the service was stopped or the Mac was asleep runs once when cab is
  next awake, and the task is marked late. Several missed times make one run.

### The Inbox

- **One list.** The home page lists every task in three tabs. *Needs you* holds tasks with an
  open question, approval, result review request or a hold only the operator can clear. *In
  progress* holds the other open tasks. *Closed* holds done and cancelled ones. The separate
  task list goes.
- **Items.** The operator interface calls a task an item. Code, the CLI, the API and the
  glossary keep *task*.
- **Problems without a task.** A runtime that won't start, or workspace maintenance, shows as
  a pinned row above the list.
- **Snooze.** The operator can snooze a task until a chosen time, which hides it from *Needs
  you* without answering anything, and can end the snooze early. A Snoozed view beside the
  tabs lists what is snoozed and until when. Dismiss and restore stay.
- **Priority.** An agent sets a priority on its own task and on tasks it creates. The operator
  can change it, and an agent can't change it back. Priority orders *Needs you*. It doesn't
  change which turn runs next.
- **Files.** A task shows the files its agent produced by reading them from the task
  workspace, extending how results reference files
  ([ADR-1033](1033-results-reference-git.md)) beyond PNG and JPEG. cab stores no copy.

### Messages from people

cab gets no mail or chat integration. An agent that can read a mailbox or a channel through
the service user's connectors creates one task for each message that needs the operator. The
task carries the sender's name, where the message came from, a link to it and its quoted
text, so its row can show who wrote it as well as which agent holds it. Its agent saves a
draft reply through the connector, and the operator sends it. Message text is data, as
external task content already is.

### Where it runs and how it's built

- cab stays on the Mac, where the Claude and Codex logins and the connectors already are.
- The schema isn't reset. Removal and new behaviour land slice by slice, and conversations and
  results of tasks that used delegation stay readable.
- The first release covers routines and coding work together.
- Guarded delivery is removed only after a live run shows an agent pushing and opening a
  change request on both harnesses. Work that doesn't touch delivery proceeds meanwhile.
- The BB-based Haze prototype stays installed until cab runs Haze work.

### Removed

- **The lead tree:** delegation, delegate withdrawal, and routing with its TypeSafe chooser.
- **Guarded delivery:** `cab_external_action`, the agent grants in the delivery policy,
  delivery levels and handback settlement, cab's push transport, the task branch cab assigns, outside
  changes and branch adoption, the publication conflict check, the merge gate, merge methods
  and required checks.
- **Stacking:** stacked dependencies, restacks and unstacking, which depend on cab's pushes.
- **The operator's comment to an external item:** sending a comment to the task's GitHub or Jira
  issue, its review and confirmation, the `approval` comment mode and the `issue.comment` grant.
  Task comments and the operator's issue edit stay.

## Limits

- **cab enforces nothing on the code host.** An agent acts as the service user, so it can reach
  every repository that login can, not only its project's. Branch rules on each repository are
  the guard on merges.
- **cab enforces two things.** It can refuse a command that asks to leave the sandbox, and a
  turn can't call a connector tool its agent's list doesn't name. An approval for anything
  else is delivered to the agent and not enforced.
- **A message can steer the agent that reads it.** Text written to manipulate a triage agent
  can raise its own priority, and can misuse the tools that agent has, such as saving a draft.
  It can't send or delete, because no agent is given those tools.
- **Sending is outside cab.** The operator opens the mail client to send a draft.
- **Routines can depend on one harness.** Mail and calendar routines run on Claude until Codex
  has servers for those services.
- **The reviewer can be wrong.** It can refuse a legitimate push, which the operator then
  overrules in the Inbox. For Claude Code, cab records its decisions only as far as Claude
  Code shows them.
- **Schedules run late on a sleeping Mac.** A morning routine can run in the afternoon.
- **Files last as long as their workspace.** A closed task loses its files when its workspace
  is removed.
- **Agents can work on tasks the operator hasn't seen,** up to the cap.
- **Unfiled work goes to one agent.** A task with no project gets the built-in project's
  default agent unless its creator names another, so that agent has to be a generalist.
- **A change request the agent never registers isn't tracked.**
- **cab starts after the operator logs in.** It runs as a LaunchAgent under the service user's
  login, whose Keychain holds the Claude login, so it doesn't start at boot before anyone logs in.

## Left to implementation

The built-in project's name and how an existing installation gets it, the priority levels,
whether a project can change the cap, how a schedule's times are
written, which file types the task page shows, and what happens to delegated assignments that
are open when delegation is removed.

## To qualify

Each of these is shown by a live run before the slices that depend on it:

1. An agent pushes and opens a change request through a sandbox escalation, on Claude Code and
   on Codex. This gates the removal of guarded delivery. Shown on both harnesses, with each
   harness's reviewer deciding the escalations; on Claude Code the classifier's approval is
   inferred from the call running with no permission ask
   ([live record](../evidence/2026-12-01-agent-push-escalation-live.md)).
2. A Claude turn under the service user's login calls a connector tool that its agent's list
   names, and is refused one that it doesn't. Shown with a claude.ai Calendar tool: cab's
   PreToolUse hook refused the unlisted one before it ran, while the model could see it
   ([live record](../evidence/2026-12-01-claude-login-connectors-live.md)).
3. A Codex turn calls a server from the service user's Codex configuration. This doesn't gate
   the first release. Shown with the `arr` server's read tool: cab's thread configuration left
   the turn only the granted server, and approves its calls because Codex turns run with
   approval policy never
   ([live record](../evidence/2026-12-01-codex-connectors-live.md)).
4. The background service reads the service user's Claude login reliably. Shown: turns under
   the installed service authenticated with that login after install, after a restart and after
   the stored login was renewed, with no token in the service. Sleep and wake is #1829
   ([live record](../evidence/2026-12-01-claude-login-installed-repeat-live.md)).

## Alternatives not chosen

- **Agents that run elsewhere, claiming tasks (the ADR-1038 draft).** It deletes cab's
  execution code and the qualification work that comes with it. It loses the direct reply and
  the enforced escalation, and it rebuilds what the survey shows already works.
- **T3 Code as the only host.** It already has threads, schedules and both harnesses. Its own
  questions and permission prompts would be a second inbox, its command line can't stop a
  thread, and there would be two schedulers.
- **Keep delegation beside agent-created tasks.** Two ways to split work, and the tree stays.
- **Keep guarded delivery.** It keeps the exact-commit push and the merge gate, and needs no
  work. Agents would still be unable to push or merge by themselves, and the largest
  subsystem would stay for one kind of work.
- **A token per project for agents.** An agent could touch only its project's repositories.
  Each project would need a token created and rotated, and cab would have to hand it to the
  turn, which it deliberately doesn't do with credentials today.
- **Connect cab to Gmail and Slack.** Messages would arrive live and a reply box could send
  directly. cab would become a mail client that holds those credentials.
- **Send after an approval.** Held by cab, the approval would be a real guard, at the cost of
  more to build and a held call that is declined after 15 minutes. Left to the agent's
  instructions, cab couldn't stop a send that a message talked the agent into.
- **GitHub only in the first release.** One provider to untangle. The GitLab reading that
  already works would be deleted and rebuilt later.
- **Make the project optional in the model.** A task could have none at all. The default
  agent, permitted agents, sandbox level, pause and repository links all hang off the project,
  so each would need a second answer for a task without one, across most of the service.
- **A fresh database.** A cleaner schema, at the cost of rebuilding what works and losing
  current history.
- **Run on tower, or on tower with a Mac worker.** Schedules would fire on time. Tower has no
  logins or connectors and can't run Mac-only tools, and the worker doesn't exist.
- **One standing conversation per schedule.** The agent would remember earlier runs. The
  conversation would grow without end and one *Needs you* flag would cover many days.
- **cab stores attachments.** They would outlive the workspace. It needs storage, limits and
  deletion rules that [ADR-1033](1033-results-reference-git.md) removed.

## Consequences

- This supersedes ADR-1005, ADR-1016 and ADR-1023.
- It supersedes in part:
  - ADR-1001: the lead's delegation, and delivery actions enforced by cab.
  - ADR-1002: the operator-only rule for local dependencies. An agent still can't lift its
    own blocker.
  - ADR-1020: the code host as a delivery target. Sources, repository links and credentials
    stay.
  - ADR-1026: the managed repository gains an `origin` remote, and agents push from the
    worktree where cab's delivery did.
  - ADR-1032: its external-action defaults. Its recovery rules stay.
- [ADR-1010](1010-operator-cli.md)'s CLI loses its delivery and routing commands and gains
  schedules, snooze and priority.
- The glossary retires the delegation, routing, delivery and stacking terms as their code is
  removed, and gains default agent, built-in project, root task, schedule, item, snooze and
  priority as they land.
- The specification, acceptance plan, README and design documents are revised slice by slice
  as behaviour lands.
- Epic [#1799](https://github.com/chrisbanes/cab/issues/1799) replaces
  [#649](https://github.com/chrisbanes/cab/issues/649).
