![An amber-lit taxi roof sign reading lowercase cab.](docs/assets/brand/hero.png)

# cab

cab runs your agents' work, coding and routines alike, behind one Inbox.

**Get your work from A to B.**

Give an item to an agent, or let a schedule start one, and keep track of the
results and decisions that need you. Your instructions shape how the agents
work; cab keeps track of who's responsible and what happens next.

> **First release qualified, not yet packaged.** Each task has one agent, the Inbox is
> the home page for any kind of work, and agents push and open change requests with the
> service user's own access ([ADR-1039](docs/adr/1039-one-agent-per-task-behind-one-inbox.md)).
> A [live run](docs/evidence/2026-12-01-release-qualification-live.md) took a scheduled
> routine, a mail triage routine and a Haze coding task through the Inbox. The npm release
> and the Haze cutover are still to come.

> **The assistant is now its own program.** `cab-assistant`, in [`assistant/`](assistant/),
> is what this repository builds, tests and releases
> ([ADR-1042](docs/adr/1042-assistant-own-modules-and-database.md)). The task service
> described below lives on in `src/`, `web/` and `test/` as reference only; it is no
> longer built, tested or released.

[Follow the roadmap](https://github.com/chrisbanes/cab/issues/1799) ·
[Current status](#where-it-stands) · [Development](#development)

## Give it an outcome

The intended experience starts with a task, such as:

> “Add keyboard navigation to the settings screen. Follow the project's
> accessibility conventions and have the changes reviewed.”

The project's default agent takes the task, does the work, pushes a branch and
opens and registers its change request; cab follows the change request and completes
the task when it merges. A decision needing your input appears in the Inbox's
*Needs you* tab, alongside the work it belongs to.

Routines work the same way. A schedule creates a new task at each due time, and a time
missed while the Mac was off or asleep runs once, marked late. A triage agent given read
and draft connector tools creates an item for each message its instructions select, with
the sender, a link and the quoted text, and saves draft replies you send yourself. How
well an agent judges which messages need you is untested
([release record](docs/evidence/2026-12-01-release-qualification-live.md)). cab refuses to
list a connector tool whose name says it sends or deletes. At `escalate-auto-review` the
harness reviewer also decides each listed connector call; a message an agent reads can
still steer it to use any tool on its list.

The agent stays accountable for the outcome. Planning, implementation and review
come from the agents' instructions, and an agent that wants a review or a split
creates another task.

Both coding harnesses use the service user's native subscription login, instructions,
skills, plugins, MCP connections and hooks. cab keeps explicit execution controls,
coordination and conservative Stop/recovery; trusted native extensions can act
outside cab tools. Legacy skill selections and token references are retained for
history/redaction and do not configure new execution. Native compatibility has been
proved; integrated delivery qualification remains pending.

## A team with a shared memory of the work

cab's design centres on a few things that become important once several
agents are working at once:

- **Projects with their own context.** Keep tasks, repositories, agents,
  instructions and permissions together. Coordinate multiple projects through
  one service.
- **Assignments that outlast a chat.** Retain ownership, follow-ups and results
  when an agent needs a new conversation. Keep the task's working files with
  the task.
- **Room for parallel work.** Run independent tasks concurrently while cab manages
  shared execution capacity and access to task workspaces.
- **A place for your attention.** See questions, approval requests, results and
  recovery state in the operator UI, with the context needed to respond.

## Why I'm building this

cab grew out of my `run-github-project` workflow. I'm building a standalone
service to coordinate work across multiple projects, with project leads
responsible for outcomes and a durable record of the work between agents.

The development method belongs in the instructions I give those agents.
cab's job is to support their coordination and give me somewhere to see
what's happening and step in when needed.

## Where it stands

cab is a **TypeScript, Node.js and SQLite** service with **Codex App Server**
executing agent turns. The first release targets macOS and a private web interface,
using a separate cab login. [Epic #1799](https://github.com/chrisbanes/cab/issues/1799)
owns delivery scope and status.

**Implemented**

- **Coordination.** Durable scheduling with shared writer and capacity limits,
  supervised turns, best-effort Stop and conservative restart recovery. A planned
  restart interrupts running task turns and requeues the ones it sees end; after a
  crash, a held turn keeps its writer and capacity holds until cab sees it end,
  verifies its process exited or 30 quiet minutes pass, and it continues only
  through an explicit Start again. Task coordination covers assignments, results, inboxes,
  questions, approvals and lead-gated completion. Each task has one accountable agent,
  its project's default agent; there is no delegation or routing.
- **Routines and agent work.** A built-in project holds work that belongs to no
  project. Schedules (`HH:MM` on chosen weekdays in an IANA zone) create a root task at
  each due time and run a missed time once, marked late. Agents create tasks and local
  dependencies in their own project (at most 20 beneath a root task), create message
  items that carry a person's message, push and open change requests with the service
  user's `gh` or `glab` login and register them with `cab_register_pr`; cab completes the
  task when they merge. Each agent's connector list grants claude.ai tools to Claude
  turns and servers from the service user's Codex configuration to Codex turns, and
  refuses tools whose names say they send or delete; a tool whose name hides that is
  not caught ([#1860](https://github.com/chrisbanes/cab/issues/1860)). At
  `escalate-auto-review` the harness reviewer decides each listed connector call; its
  refusal of a call a message steered the agent to make is unproven.
- **Operator UI.** An authenticated React interface whose home page is the Inbox: every
  task, shown as an item, under Needs you (ordered by priority), In progress or Closed,
  with a Snoozed view beside them and problems that belong to no task pinned above. Per-project List and Board views, a local task
  composer, retained search and Settings complete it. The operator listener requires
  the built web bundle; legacy HTML pages/forms return not-found, and old `/app/*`
  addresses permanently redirect to the same path at the root.
- **Subject threads.** `cab-assistant` serves its own web app and the
  [assistant API](docs/design/assistant-api.md) from its own data directory and
  database. New thread starts a conversation from one message; the one configured
  Claude or Codex agent takes it as a task, and the thread shows the message, the
  work's status and the agent's reply, and reads the same after a restart. Other
  clients call the API with a bearer credential. Threads lists one row per thread with
  its count of open decisions, pinned threads first, beside the thread being read; it
  searches every thread's shown text and works from the keyboard, and on a narrow screen
  shows the list or one thread. Each thread keeps its draft and reading place while you
  move between them. Today, the home page, shows each question an agent asked
  as its own decision, answered or dismissed on its own, beside the latest replies to
  read. Each run may also read the configured wiki in place, and any thread the
  operator linked for one request or kept for the thread; the thread page shows that
  context and removes a link. Each message you send in a thread starts its own task
  with its own status. A thread can be archived (Today keeps its decisions) and snoozed,
  and each decision snoozed on its own. An agent can give a decision a deadline; cab then
  sends a content-free push alert to the browsers that turned alerts on, only when the
  operator's next routine check would come too late. A watch runs an instruction from
  its home thread on a fixed interval (every 5 minutes to once a week), each run a new
  request in that thread; Automations lists every watch with its runs, failures and
  recoveries, and edits, pauses, resumes or removes it. Quiet runs stay out of the Inbox
  and Today; a watch that keeps failing brings its thread back to the Inbox once. A
  watch's run files each finding as a task in the thread its subject is in, or a new
  thread when there is no clear one; a repeated notice files nothing, a changed one
  replaces the earlier version, and a finding that asks brings an archived thread back
  once. Agent-created watches
  ([#1964](https://github.com/chrisbanes/cab/issues/1964)) are not built yet.
- **Draft with lead.** In the task composer, a rough idea goes to the project lead,
  who reads the project's linked repositories in a throwaway copy with network off
  and proposes a title and outcome. Empty fields are filled; typed text keeps its
  place until Replace or Keep. It counts against capacity, can be stopped, and
  nothing is saved until Save draft or Create and start. It is not a read-only
  sandbox, and the operator CLI does not offer it.
- **Draft turns.** On a task that is not Ready, the operator can start one read-only
  turn of the project lead from the task page or `cab task draft-turn`. The lead
  can read, investigate and ask questions; writes, pull request actions, results and
  completion are refused,
  and the task stays not Ready. Codex runs it with a read-only sandbox policy and
  command network access off; cab claims no independent sandbox.
- **Start again and Reset task.** A request refused before it ran, at admission or because
  its submission failed before any turn was sent, shows as Not started, not Uncertain.
  Start again, from the task page, the Inbox, Home or `cab task start-again`, queues it
  again at the current revisions in the same workspace and keeps the refusal in the history. Reset task, from the task header or
  `cab task reset`, replaces every assignment's conversation and starts the lead
  fresh in the same workspace; it cannot be undone. Neither forces an execution that may
  still be running: those stay with the `recovery` commands.
- **Improve with lead.** On an open imported task, the project lead reads the linked
  repositories in the same throwaway copy and proposes a better title and body for
  the source issue. The operator edits the proposal, reviews the full current and
  proposed text, and sends it as one GitHub issue edit under the repository's
  `issue.edit` grant. The edit is refused before any write if the issue changed on
  GitHub after the draft started. It cannot be undone from cab, and the
  operator CLI does not offer it.
- **Instruction proposals.** In a project's Settings, the operator selects up to 20
  recorded operator corrections, picks the project's instructions or one of its
  agents, and asks the lead for a proposal. The operator sees each item's provenance
  and use, the generalisation, any conflicts, the exact current and proposed text and,
  for an agent, every project that uses it. Nothing changes until Accept, which saves
  the reviewed text as the next revision through the ordinary configure and is
  unavailable if the instructions changed meanwhile. Existing assignments keep their
  revision. The operator CLI does not offer proposals.
- **Status mapping.** A project can map four of cab's work events (first turn
  started, PR handed back, stopped or blocked, Done) to options of its linked GitHub
  Project's Status or to Jira status IDs, both set on the Item source tab. The
  service writes them through the delivery lifecycle under the saved
  mapping's own authority, with no delivery grant, only for tasks already Ready (or
  Done once the issue is closed), and skips a write when the card or issue moved since cab
  last saw it; on Jira it also skips when the issue is already there or not exactly one
  transition reaches the status. The operator CLI cannot edit the mapping; the writes
  show on the task and never hold it ([ADR-1017](docs/adr/1017-non-agent-readiness-writes.md), [ADR-1024](docs/adr/1024-status-mapping-write-authority.md)).
- **Publish to GitHub.** The operator can turn a never-started local task into a GitHub
  issue from task detail or the CLI (`delivery publish-review|publish-confirm|publish-send`),
  choosing a linked repository, or an unfiltered GitHub Project, after seeing the
  destination, the text and that nothing reverses it. The same task becomes the issue's
  imported task, so the next sync does not import a duplicate. An unknown outcome holds the
  task and is never resent; the operator can link the issue or abandon the attempt. It needs
  `issue.create`, and for a Project target `project.item.add` and `project.field`, grants
  ([ADR-1018](docs/adr/1018-task-publication-in-place.md),
  [ADR-1017](docs/adr/1017-non-agent-readiness-writes.md)).
- **Inbox and questions.** The action Inbox lists cross-project questions, approvals
  and recorded interventions by urgency and age. Exact own-tool forms support grouped
  text, single-choice and multiple-choice answers, with preserved drafts and durable
  submission receipts shared with task detail. Qualified native single-choice and
  custom requests use their existing runtime delivery path.
- **Task workspace.** Exact source and result revisions, scoped supplied evidence,
  captured context and separate local and GitHub replies. Search covers permitted
  retained tasks, decisions and results, with historical navigation and preserved
  return state.
- **Assignment conversation.** The task conversation shows captured assistant messages for the
  exact task, assignment and runtime turn. Only completed, sanitized text is
  retained; unfinished messages show progress metadata and omitted text is labelled.
  Known private instructions, credential values and control paths are redacted before
  storage, with current exclusions reapplied when history is read. Eligible retained
  reasoning summaries appear once on their exact turn behind a collapsed plain-text
  disclosure, with a notice for a truncated retained prefix. A successful privacy
  refresh removes erased summaries from older loaded pages too. This is a bounded
  diagnostic view, not a complete transcript or ownership-release proof, and missing
  history does not change admission or completion gates.
- **Browser notifications.** Opt-in Web Push, turned on per browser in Settings →
  Notifications: one minimal encrypted push per new Inbox alert (a question, an
  approval, an intervention or an exhausted runtime) with a link that opens the exact
  request after sign-in, a test notification, and revocation. It is qualified on the
  host's own browser only; phone delivery is not qualified
  ([#1150](https://github.com/chrisbanes/cab/issues/1150)).
- **Settings.** Guided paused-project setup (GitHub discovery of repositories, refs
  and Projects with a typed fallback, a service folder picker and checkout
  verification, one create command) and agent setup, explicit private
  replacements, source observations, installation capacity and curated recovery.
- **GitHub.** Local discovery of selected repository issues, searches and Projects,
  with provider-owned readiness and dependency holds; operators can inspect and
  refresh source state. Agents deliver their changes themselves: the agent pushes
  through the managed repository's `origin` and opens the change request with the
  service user's own `gh` or `glab` login; cab reads each one it registers and
  completes the task once they have merged. cab itself pushes nothing and keeps no
  task branch, branch grant or branch prefix. A PR bound by cab's earlier guarded
  delivery became such a change request at upgrade
  ([agent-owned change requests](docs/SPEC.md#agent-owned-change-requests)).
- **Network configuration.** `cab service configure` shows or changes an optional
  IPv4 LAN listener offline; restarting the service applies it. LAN HTTP carries
  credentials without TLS. See [macOS operations](docs/operations/standalone-macos.md#optional-lan-access).
- **Operations.** `cab service install`, `upgrade` and `uninstall` manage a
  per-user macOS LaunchAgent bound to an unpacked release; upgrade stops the job,
  starts the new release and checks readiness, and a failure leaves the job
  stopped. The service itself takes and verifies a snapshot before it applies
  pending migrations to existing data, and refuses to start without one. The LaunchAgent is the only install, so cab starts
  after the operator logs in. `cab snapshot create|verify|restore` provides offline database
  backup, verification and restore
  ([standalone operations](docs/operations/standalone-macos.md)).
- **Operator CLI (authentication, browsing, configuration, diagnostics, task operation, sources, delivery and recovery).** A packaged `cab`
  executable logs in to the running service with a revocable read-only or read/write
  credential issued from Settings, manages named connections and browses projects,
  agents (through `cab profile`), tasks, assignments, instruction revisions, conversation history, results
  and their recorded workspace state with paged, coverage-reporting reads. It prepares reviewable
  change documents for agent, project, Permitted agents and capacity configuration, applies
  their exact command once with a journalled request key, adopts current instructions
  for an assignment's next turn and reads receipts back. It lists task-bound
  executions, shows their captured supplied inputs, observed settings and bounded,
  redacted runtime, tool and service diagnostics, and follows them with resumable
  cursors. It creates and configures tasks and dependencies, sends addressed messages
  and lead follow-ups, lists the attention inbox, answers questions explicitly,
  decides approvals on exact material and requests receipted task Stop and Resume,
  reporting whether each write saved, queued or requested cancellation. It inspects
  and changes a project's GitHub or Jira sources through the same reviewed change documents,
  activates a selection after a complete provider read, places conflicting imported
  tasks, inspects and refreshes delivery, and publishes a local task as an issue through
  review, confirmation and one receipted send. It shows each held generation's exact identity,
  holds and recovery paths, releases a held generation for which cab saved no thread
  or turn after one confirmation (startup releases them too), and submits the existing
  recovery and conversation-replacement operations from prepared documents whose
  assertions the operator states explicitly. A bounded live Codex
  journey through the packaged CLI on this host is recorded in the
  [CLI8 record](docs/evidence/issue-901-cli8-2026-10-12.md); use from a second
  privately connected machine is unproved because none was available. See
  [development](docs/development.md#operator-cli).
- **Claude runtime.** Agents may select a Claude Code runtime
  ([ADR-1008](docs/adr/1008-claude-code-execution-harness.md)). The operator turns
  each runtime on or off live in Settings → Runtime or with `cab runtime`, and
  no runtime is required ([ADR-1012](docs/adr/1012-operator-controlled-runtime-enablement.md));
  new agents default to the first enabled runtime, Codex first. Bounded live journeys qualified it with limits
  ([evidence](docs/evidence/issue-827-claude-journeys-2026-10-12.md)): a Claude-only
  task, a Codex lead with a Claude worker, Stop and a service crash with explicit
  recovery. Its execution policy and disclosed limits differ from Codex's (see the
  [specification](docs/SPEC.md)), and untested surfaces remain limits. It runs the
  `claude` on the service `PATH` without gating its version. It uses the
  operator's own Claude subscription, and Anthropic's
  [terms](https://code.claude.com/docs/en/legal-and-compliance) do not explicitly
  address a self-hosted single-operator service.
- **Runtime restarts.** An enabled runtime that exits or fails to start is restarted
  automatically after 30 s, 2 min and 10 min, then stops and raises one Inbox item for
  the operator. Held turns stay held; a restart never relaunches or resumes work.

Automated tests with real SQLite and Chromium, plus bounded live Codex and browser
journeys, exercise these surfaces. Dated run records and their limits are in
[`docs/evidence`](docs/evidence/); the
[release-candidate inventory](docs/evidence/release-candidate-inventory.json) maps
each acceptance scenario to its evidence and disposition.

**Not yet qualified**

- **Release and cutover.** Routines and Haze coding work passed through the Inbox in
  [one live qualification](docs/evidence/2026-12-01-release-qualification-live.md), in
  process with power supervision off. Sleep and wake under the installed service
  ([#1829](https://github.com/chrisbanes/cab/issues/1829)) and access from an
  independent device are unproved. cab can take over Haze work for an operator who runs
  it interactively on an awake Mac, with sleep and wake still pending; retiring the installed
  Haze prototype ([#761](https://github.com/chrisbanes/cab/issues/761),
  [proposal](docs/operations/standalone-cutover-proposal.md)) is the operator's
  decision.
- **Packaging.** `scripts/package-release.mjs` builds a self-contained `darwin-arm64`
  release tarball with bundled Node, and a tag-triggered workflow attaches it to a
  GitHub Release ([standalone operations](docs/operations/standalone-macos.md#release-build));
  this channel is not yet release-qualified. The primary first-release target is
  `npm install -g @chrisbanes/cab`: one package containing the server, web UI and
  `cab` commands, with Node installed separately. `cab service install` and
  `cab service upgrade` stage the installed package and bind a Node.js, and a
  tag-gated workflow job publishes the package; the staging is tested locally and the
  job's gating is checked structurally, but its publish step has never run, no version is published and the lifecycle is not qualified on a
  published package ([ADR-1011](docs/adr/1011-packaging-and-distribution.md),
  [#1267](https://github.com/chrisbanes/cab/issues/1267)). The tarball is optional;
  the desktop app and Homebrew channel are deferred under
  [#1265](https://github.com/chrisbanes/cab/issues/1265).
- **Isolation.** cab relies on the execution runtime and host for isolation.
  Broad host-permitted reads remain enabled, command network access (Codex) and local
  listening for test fixtures (Claude Code) are off, and a new project's sandbox level is
  escalate-auto-review (existing projects keep theirs), unless the operator changes them per
  project; the unsandboxed level lets host tools such as
  browsers and emulators run (both harnesses), and the escalate-approval level lets a Codex
  or Claude Code task turn run one command outside the sandbox once the operator approves it
  (Claude's classifier can still refuse an approved call); at the
  escalate-auto-review level the harness's reviewer decides instead: Codex's, with an advisory
  operator overrule of a denial, or Claude Code's auto-mode classifier, with undecided calls
  left to the operator. Stop is best-effort: unresolved work
  can remain held for reconciliation. See the
  [execution policy](docs/design/standalone.md#default-execution-policy) and
  [acceptance plan](docs/acceptance.md) for the boundaries and required evidence.

## Development

Use the Node and npm versions pinned in [`.nvmrc`](.nvmrc) and
`packageManager` in [`package.json`](package.json); see the
[development reference](docs/development.md) for supported runtimes and CI.

```sh
npm ci
npm run check
```

The checks cover types, lint, formatting, compilation and the assistant's tests,
including its Chromium browser tests. `npm run build` compiles `cab-assistant` and its
web app into `dist/assistant`. To run it:

```sh
npm run assistant -- password          # set the sign-in password, read from stdin
npm run assistant -- serve             # http://127.0.0.1:8788
```

The data directory defaults to `~/.cab-assistant`. Its `config.json` names the agent,
for example `{"agent": {"runtime": "claude"}}`, any secrets passed to it, which
every read redacts, and an optional `wiki` directory the agent reads and cab never grants as writable
([its deployment requirements](docs/development.md)). `cab-assistant credential issue --name NAME --scope read-write`
issues a bearer credential for another client.

## Read further

- [Behavioural specification](docs/SPEC.md): the intended product experience.
- [User flows](docs/user-flows/): first-run and daily operator journeys, each with
  the interaction budget the interface must meet.
- [Standalone design](docs/design/standalone.md): how the service fits together.
- [Architecture decisions](docs/adr/): the choices behind the design.
- [Operator integration](docs/design/s04d-operator-integration.md): runtime and
  coordination controls in the operator interface, and how they are tested.
- [Acceptance plan](docs/acceptance.md): the evidence required for release.
- [Glossary](CONTEXT.md): projects, tasks, assignments and conversations.
- [Agent workflows](docs/agents/): repository contribution conventions.

## License

[Apache-2.0](LICENSE). Taskboard informs the UI design. Dependencies retain their
own licences.
