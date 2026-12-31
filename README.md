![An amber-lit taxi roof sign reading lowercase cab.](docs/assets/brand/hero.png)

# cab

cab is a self-hosted Notification Centre for AI agents, built around one promise: **it
knows when waiting costs you, and stays quiet otherwise.**

**Get your work from A to B.**

Your agents run where they already run: an agent host, a coding tool, a script. When one
needs you, it asks cab, and cab decides when you hear about it. Routine asks wait for your
next check-in; a push reaches your phone only when a deadline would pass before you next
look ([ADR-1045](docs/adr/1045-notification-centre-for-agents.md)).

[Follow the roadmap](https://github.com/chrisbanes/cab/issues/1981) ·
[Current status](#where-it-stands) · [Development](#development)

## How it works

- **Bring your own agent.** Any agent or script asks through the `cab_ask` MCP tool, the
  `cab-assistant ask` CLI or the HTTP API, with a revocable bearer credential.
- **Check-in windows.** A routine ask waits in **Today** for the next time you said you
  would check in.
- **Time-sensitive background push.** An ask whose deadline, less the time you need to
  prepare, falls before you would next see it (your next check-in, or the end of a snooze
  if later) sends one content-free alert.
- **Quick actions.** Answer, snooze or dismiss each ask on its own; a one-tap answer gives
  you a few seconds to undo.
- **Notices.** An agent can also tell you something without asking: a card that never alerts
  and expires on its own.
- **Auto-clear.** An ask handled elsewhere leaves Today: the agent withdraws it, or it
  expires.
- **Back to the source.** Conversation, review and rich artifacts stay in the tool that
  asked, and a card links back to it; cab sends your answer there.
- **Local and yours.** One SQLite database on your own machine, and a versioned HTTP API
  ([assistant API v1](docs/design/assistant-api.md)) shared by the web app and outside
  clients.

## Where it stands

`cab-assistant`, in [`assistant/`](assistant/), is a **TypeScript, Node.js and SQLite**
service and React web app ([ADR-1042](docs/adr/1042-assistant-own-modules-and-database.md)).
A second program, a Mac app in [`mac/`](mac/), is being built around that web app.
[Epic #1981](https://github.com/chrisbanes/cab/issues/1981) owns the first release for
other developers, after a two-week own-use pilot
([#1982](https://github.com/chrisbanes/cab/issues/1982)).

### Implemented

- **Outside agents asking Today
  ([#1994](https://github.com/chrisbanes/cab/issues/1994)).** A script or agent asks you a
  decision with a `read-write` bearer credential. The decision shows in Today named by its
  credential. Scripts use [`cab-assistant ask`](docs/ask.md); Claude Code, Codex and other
  MCP clients use the [`cab-assistant mcp`](docs/mcp.md) server's `cab_ask`, `cab_notify`, `cab_wait`,
  `cab_update`, `cab_withdraw`, `cab_list_open` and `cab_next_check_in` tools; both call the
  `/api/assistant/v1/decisions` routes and can attach evidence. A question can also say what it
  blocks, `stopped` or `holdsUp`
  ([what it blocks](docs/design/assistant-api.md#what-a-question-blocks)); this orders Today and
  never changes an alert.
- **Repository tasks
  ([#2327](https://github.com/chrisbanes/cab/issues/2327)).** Add a GitHub repository in Settings,
  or with `cab-assistant repository add` on the cab machine,
  with the T3 Code thread that leads it, its slots and whether it merges without asking. Agents then
  keep its tasks in cab with the `cab_add_task`, `cab_update_task`, `cab_may_i` and `cab_list_tasks`
  [tools](docs/mcp.md#repository-tasks), following the `cab-lead` and `cab-task`
  [skills](docs/mcp.md#repository-skills), and the web app's Tasks page (`/tasks`) lists them by stage,
  as a list or as a board with a column for each stage. The sidebar lists each repository with its
  waiting questions, and choosing one keeps Today or Tasks to it. cab runs none of
  these tasks. It reads for itself whether a pull request
  has merged and whether a thread is running, says when it couldn't check, and shows a lead that has
  gone quiet for 60 minutes with tasks under way.
- **Start and stop from cab
  ([#2328](https://github.com/chrisbanes/cab/issues/2328), prototype).** Start, Hold, Release, Stop
  and Resume on each task, and "Start a task" with an issue number or a description. cab records the
  press and wakes the lead or the task's agent in T3 Code, and the agent asks `cab_may_i` before
  each start and merge ([task control](docs/design/assistant-api.md#task-control)). It relies on
  agents asking: cab enforces nothing on GitHub and does not interrupt a running agent.
- **End the turn after asking
  ([#2229](https://github.com/chrisbanes/cab/issues/2229)).** `cab_ask` and the
  [waiting guidance](docs/mcp.md#waiting) tell an agent to end its turn after asking and,
  when it is resumed, to call `cab_wait` once to read the answer. `cab_wait` and
  `cab-assistant ask --wait` are for scripts and answers expected within the call.
- **Connect a coding agent
  ([#2250](https://github.com/chrisbanes/cab/issues/2250)).**
  [`cab-assistant connect claude|codex|antigravity`](docs/mcp.md#connecting-a-coding-agent)
  gives the agent a credential, runs its own `mcp add` for `cab` (cab's guidance is the server's
  instructions) and, for Antigravity, installs the cab skill at user level; `disconnect` removes them. Settings › Connected agents does the same
  on cab's machine after a confirmation, or shows a token and a
  `cab-assistant connect --token-stdin` command for another machine, and shows each
  credential as Connected, Never used, Expired or Revoked, warning in its last 14 days that it
  expires ([#2251](https://github.com/chrisbanes/cab/issues/2251),
  [from the web app](docs/mcp.md#from-the-web-app)).
- **Typed sources and tap-out links
  ([#2226](https://github.com/chrisbanes/cab/issues/2226)).** Each ask can name the app it
  came from: a T3 thread, a GitHub URL or a web URL. Each credential lists the apps its asks
  may name, set at issue and changed in Settings. The card opens the source: the T3 app
  link in the Mac browser, and on an iPhone T3's https address when `sources.t3.webUrl` is
  set, or the GitHub or web URL.
- **Reply delivery ([#2227](https://github.com/chrisbanes/cab/issues/2227)).** When you
  answer or dismiss an ask from a T3 thread or a web source with a webhook, or it expires,
  cab sends the outcome back from a durable queue that survives a restart: to the T3 thread
  on this machine with `t3 thread send`, or as a signed webhook POST. The reply is cab's
  fixed frame quoting the headline, your choice and your text. A reply still failing after a
  day of retries, or refused outright, returns to Today with *Copy reply*
  ([replies](docs/ask.md#replies)).
- **Cards that update in place
  ([#2230](https://github.com/chrisbanes/cab/issues/2230)).** The asking credential can
  replace what an open decision asks: its card shows the new content and "Updated" with the
  time, and an open card stays open. It alerts again only for a new risk
  ([updating](docs/ask.md#updating)).
- **Notices ([#2231](https://github.com/chrisbanes/cab/issues/2231)).** An agent posts a
  status or result that asks nothing, with `cab_notify`, `cab-assistant notify` or the API. It
  shows in Today at once, or waits behind the "N new" button while the list is open, with when
  it expires (24 hours by default, 7 days at most) and Dismiss alone. It never
  alerts, whatever the credential's delivery policy, and sends no reply
  ([notices](docs/ask.md#notices)).
- **Auto-clear.** The asking credential can withdraw an open decision, and a decision
  with `expiresAt` is withdrawn unanswered at that time. Either way it leaves Today, and
  open pages update from the service's change stream.
- **Today and quick actions.** Today is a list of rows with one question open, each at its
  own address (`/today/‹id›`): beside the list on desktop and tablet widths, in place of it on
  a phone, where Back returns to the list where you left it. Rows sit in sections: At risk,
  Stopped on you, Holding up work, Waiting on you, Not delivered, Notices, Snoozed, Answered and
  Reading. Answered keeps each answer from the last day (at most 20), ticked with its
  time, or saying that its reply is still queued or that the question was "Already answered
  elsewhere", and opens it read-only.
  A question or Notice that arrives while the list is open waits behind an "N new" button,
  so rows don't move as you read. Every page follows the system's light or dark theme.
  Each decision is answered, dismissed, or snoozed on its own; the open question shows who asked, its deadline, what the
  agent says it blocks, up to four facts with the rest of the evidence behind a disclosure, and its options, with its
  actions kept in reach while you scroll. A single-choice question is answered by tapping an
  option, a free-text one (or your own words) from a message bar at its foot; Snooze,
  Dismiss and Open in the source sit in a toolbar, or a phone's header. J and K move between
  rows from page load; Enter answers with a decision's one recommended option, and keys 1
  to 9 with an option on screen. Every answer, snooze and dismissal waits out a 5-second
  Undo while you carry on: the next question opens at once, and an Undo bar follows you to
  other pages. Leaving doesn't drop it: hiding or closing the page sends what is waiting,
  a reload replays it from the tab's storage, and Sign out sends it first; an outcome cab
  can't confirm comes back as Not confirmed for Retry or Discard. Only after a failed send
  and a closed tab does the question come back unanswered, without its typed text. A
  question says what you last answered in its thread.
- **Check-in windows.** With named check-in times (`attention.checkIns` in
  `config.json`), a decision is measured against your next check-in, and an empty Today
  says nothing needs you until your next check-in. The roof sign in the navigation is lit
  while a question waits on you and goes grey when none does, beside a count of how many
  wait.
- **Time-sensitive alerts.** Opt-in RFC 8291/8292 Web Push sends one content-free alert
  per newly at-risk decision, deep-linking straight to that decision, once
  `attention.vapidSubject` in `config.json` names a `mailto:` or `https:` contact for push
  services; until then no browser alerts and Settings says what to set. Qualified on the
  host browser and, in a live check on 2026-12-22 of `638885b`, on an iPhone over a
  private Tailscale HTTPS route
  ([#1150](https://github.com/chrisbanes/cab/issues/1150)). The
  [Mac app](mac/README.md#alerts) shows the same alerts as Mac notifications while it runs
  signed in, without that setting; not yet qualified on a real Mac.
- **Delivery policy per credential.** Each credential is Time-Sensitive allowed (the
  default), Scheduled Summary (its asks wait in Today for the check-in and never alert) or
  Muted, changed in Settings without a new token. Settings counts each credential's
  interruptions, with how many were answered, dismissed or snoozed and a signal-to-noise
  figure ([docs/ask.md](docs/ask.md)).
- **Threads workspace.** Pinned threads first, full-text search over shown messages,
  keyboard navigation, preserved scroll positions, archive/restore, thread snooze, and a
  responsive layout for desktop and narrow screens.
- **Versioned API and bearer credentials.** Clients authenticate with a browser session
  or revocable `read` / `read-write` bearer credentials issued via the CLI, with
  idempotent `commandId` receipts and revision checks. Only a browser session can answer,
  dismiss or snooze a question, or snooze a thread. This does not stop an agent with full
  access to the same Mac, which can read the browser's session or cab's data directly.
- **Guided first run.** [`cab-assistant init`](docs/init.md) detects a signed-in Claude or
  Codex, writes `config.json` with your check-in times, sets the sign-in password with a masked prompt, prints
  Tailscale phone-access steps with a QR code, and can install the background service and
  send a sample decision. The service, a macOS LaunchAgent or a Linux `systemd --user`
  unit, installs and upgrades from staged copies, never runs two versions at once, leaves
  the service stopped rather than half-started if an upgrade fails after stopping the old
  version, and snapshots the database before migrations
  ([macOS](docs/operations/assistant-service-macos.md),
  [Linux](docs/operations/assistant-service-linux.md)).

### Frozen

cab can also run agents itself. This execution takes only fixes that block the pilot, no
new watches are added, and it is removed by default after the pilot
([#2232](https://github.com/chrisbanes/cab/issues/2232)). Keeping any part needs pilot
evidence of something only a cab-run agent can do.

- **Subject threads and independent tasks.** Start a thread from one message and send
  follow-ups that each run as an independent task in the same thread, surviving restarts.
  Agents can start a new top-level thread via `cab_create_task` (capped at 20 under a
  root task) and misfiled tasks can be moved to another thread with links left behind. A
  running task shows how long it has run, and you can stop it from its thread. Agents ask
  through `cab_ask_question` (or native runtime questions) and set or move deadlines with
  `cab_set_deadline`. The thread composer, with its preserved drafts, sends follow-ups.
  An agent's reply can offer up to three next steps, each with the prompt the agent wrote;
  one tap sends it after a 5-second Undo.
- **Watches and Automations.** Recurring watches run from their home thread on a fixed
  interval (every 5 minutes to once a week) or daily at a local time in a time zone.
  Quiet runs stay out of Inbox and Today; repeated failures surface once. Automations
  lists every watch with its runs, failures, and recoveries, and lets you edit, pause,
  resume, or remove it. A watch's run files each finding in the thread its subject is in,
  or a new thread when there is no clear one. Each watch shows its quiet-run streak and
  recent runs, decisions, run time, and token usage and cost. Watches export and import as
  portable files ([watch files](docs/watch-files.md)).
- **Standing instructions
  ([#2101](https://github.com/chrisbanes/cab/issues/2101)).** An agent cab runs asks you to
  give a standing instruction as a decision in Today; only your answer records it. Agents
  on Claude and Codex read the active ones before acting, and Automations lets you
  withdraw one. cab records standing instructions but neither interprets nor enforces
  them.
- **Wiki, read-only directories and context links.** Agents read a configured local wiki
  directory in place plus explicit per-request or per-thread context links, and further
  `readOnlyDirectories` you list. Secret values configured for the agent are redacted on
  capture and on read. Claude runs reach only the hosts listed in
  `network.allowedDomains`; Codex runs have no network access.
- **Claude Code and Codex runtimes.** Runs turns using your local Claude or Codex login.
  `cab-assistant` relies on the runtime's own sandbox settings and adds no independent
  sandbox of its own.

### Planned

- **First-release polish ([#1981](https://github.com/chrisbanes/cab/issues/1981)).**
- **npm release
  ([#1267](https://github.com/chrisbanes/cab/issues/1267),
  [#1328](https://github.com/chrisbanes/cab/issues/1328)).** A published
  `npm install -g`, qualified in a VM.
- **Mac app ([#2112](https://github.com/chrisbanes/cab/issues/2112)).** A window and a
  menu bar popover, with alerts as Mac notifications, in Swift around the web app
  ([ADR-1019](docs/adr/1019-mac-app-channel.md)). It [builds and
  runs](mac/README.md) from this repository; a signed release does not exist yet.
- **After the pilot.** Removing the frozen execution with Today as home
  ([#2232](https://github.com/chrisbanes/cab/issues/2232)), card-sized visual decision
  surfaces ([#2164](https://github.com/chrisbanes/cab/issues/2164)), optimistic consent
  with timed defaults ([#2109](https://github.com/chrisbanes/cab/issues/2109)), and a
  local precedent engine for outside agents
  ([#2110](https://github.com/chrisbanes/cab/issues/2110)).

## Supported setup

macOS is the first qualified platform. The background service is the macOS LaunchAgent
([running as a macOS service](docs/operations/assistant-service-macos.md)); it works best
on a Mac that stays awake, though a laptop works too. After a sleep or downtime, a watch
skips its missed slots and runs once at the latest one; Automations shows "N missed runs
skipped".

`assistant/` is portable Node and SQLite: a spare Mac mini or a Linux host reached over
Tailscale can run `cab-assistant serve` in the foreground or under your own process
supervisor, or as a `systemd --user` service
([running as a Linux service](docs/operations/assistant-service-linux.md)), which CI
checks against a real `systemd --user` manager on Ubuntu.
Windows is not supported. [First run](docs/init.md) covers setup.

## Development

Use the Node and npm versions pinned in [`.nvmrc`](.nvmrc) and `packageManager` in
[`package.json`](package.json); see [development](docs/development.md) for supported
runtimes and CI.

```sh
npm ci
npm run check
```

`npm run check` runs type-checking, linting, formatting, build, and the assistant's test
suite (including Chromium browser tests). `npm run build` compiles `cab-assistant` and
its web app into `dist/assistant`. To run it locally:

```sh
npm run assistant -- init              # guided setup: runtime, password, phone access
npm run assistant -- password          # set the sign-in password (masked prompt, or stdin)
npm run assistant -- serve             # http://127.0.0.1:8788
```

The data directory defaults to `~/.cab-assistant`. Its `config.json` names the agent, for
example `{"agent": {"runtime": "claude"}}`, optional `secrets` passed to it (redacted on
every read), an optional `wiki` directory, optional `readOnlyDirectories` agents may
read, and `attention.vapidSubject`, the `mailto:` or `https:` contact browser alerts need
([deployment requirements](docs/development.md)). Issue a bearer credential for another
client with:

```sh
npm run assistant -- credential issue --name NAME --scope read-write
```

A script or agent that holds a `read-write` credential can ask you a decision in Today
and wait for your answer with `cab-assistant ask` ([asking from outside cab](docs/ask.md)).

Add a repository from the cab machine, as Settings does (`--slots` and
`--merge-without-asking` are optional):

```sh
npm run assistant -- repository add OWNER/REPO --lead THREAD
```

Share or back up a watch, part of the frozen execution, as a file with `watch export` and
`watch import` ([watch files](docs/watch-files.md)).

To run it at login as a macOS LaunchAgent or a Linux `systemd --user` unit from an npm
install, see [running cab-assistant as a macOS service](docs/operations/assistant-service-macos.md)
or [as a Linux service](docs/operations/assistant-service-linux.md).

## Legacy reference

The earlier multi-project task service is preserved at the
[`archive/legacy-task-service`](https://github.com/chrisbanes/cab/tree/archive/legacy-task-service)
tag; it is no longer built, tested, or released.

## Read further

- [Assistant API v1](docs/design/assistant-api.md): the versioned HTTP contract,
  decisions, attention rules, context links, and idempotency.
- [Architecture decisions](docs/adr/): the choices behind the design (start with
  [ADR-1045](docs/adr/1045-notification-centre-for-agents.md),
  [ADR-1041](docs/adr/1041-subject-threads-and-decisions.md),
  [ADR-1042](docs/adr/1042-assistant-own-modules-and-database.md)).
- [Glossary](CONTEXT.md): decisions, sources, attention terms, and the frozen execution terms.
- [Development reference](docs/development.md): toolchain, checks, and deployment notes.
- [Agent workflows](docs/agents/): repository contribution conventions.

## License

[Apache-2.0](LICENSE). Taskboard informs the UI design. Dependencies retain their own
licences.
