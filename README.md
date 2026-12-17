![An amber-lit taxi roof sign reading lowercase cab.](docs/assets/brand/hero.png)

# cab

cab is a self-hosted personal assistant for developers running AI agents on their own
machine, built around one promise: **it knows when waiting costs you, and stays quiet
otherwise.**

**Get your work from A to B.**

Give a subject to an agent, let a watch check on it in the background, or let any outside
agent drop a structured decision into **Today**. Quiet runs stay out of your way; a push
alert reaches your phone only when a deadline would pass before you next look.

[Follow the roadmap](https://github.com/chrisbanes/cab/issues/1981) ·
[Current status](#where-it-stands) · [Development](#development)

## How it works

Most agent tools get noisier the more automations you run. cab separates ongoing work
from the decisions that actually need you
([ADR-1041](docs/adr/1041-subject-threads-and-decisions.md)):

- **Today is for decisions, not chat logs.** Each question an agent asks appears as its
  own decision — answered, snoozed, or dismissed independently — alongside a separate
  reading list for finished replies.
- **Time-aware silence.** A watch that finds nothing interrupts nobody. A decision without
  a deadline stays in Today until your next routine check. Only a decision **at risk**
  (its deadline minus preparation time falls before your next check or snooze wake) sends
  a content-free Web Push alert.
- **Subject threads outlast runs.** A holiday, an insurance renewal, or a background
  engineering task keeps one thread across weeks of follow-ups, independent tasks, and
  watches. One blocked question never stalls unrelated tasks in the same thread.
- **Explicit context boundaries.** Every run sees only its own thread, your read-only
  personal wiki (if configured), and threads you explicitly linked for one request or for
  the thread. Nothing quoted in a message grants access.
- **Local and yours.** Runs on your own machine with your existing Claude Code or Codex
  login, backed by one SQLite database and a versioned HTTP API
  ([assistant API v1](docs/design/assistant-api.md)) shared by the web app and external
  clients.

## Where it stands

`cab-assistant`, in [`assistant/`](assistant/), is a **TypeScript, Node.js and SQLite**
service and React web app ([ADR-1042](docs/adr/1042-assistant-own-modules-and-database.md)).
[Epic #1981](https://github.com/chrisbanes/cab/issues/1981) owns the first release for
other developers.

### Implemented

- **Subject threads and independent tasks.** Start a thread from one message and send
  follow-ups that each run as an independent task in the same thread, surviving restarts.
  Agents can start a new top-level thread via `cab_create_task` (capped at 20 under a
  root task) and misfiled tasks can be moved to another thread with links left behind. A
  running task shows how long it has run, and you can stop it from its thread.
- **Today and independent decisions.** Agents ask structured form or plain questions via
  `cab_ask_question` (or native runtime questions) and set or move deadlines with
  `cab_set_deadline`. An agent can attach the evidence it checked, shown with the decision.
  Each decision is answered, dismissed, or snoozed on its own. In Today
  and the thread view, an open decision keeps its actions in a bar pinned while you scroll
  its evidence. A decision with one recommended option is answered with it by one key
  (Enter, or its labelled button), and a single-choice decision by key 1 to 9 for that
  option, each after a 5-second Undo; custom text sits behind "Answer in your own words".
  In Today, decisions from one thread group under its title, threads with a decision at
  risk first; J and K move between decisions and P peeks at a decision's thread. Discuss in
  thread sends a follow-up from a decision's card or peek and leaves the decision open. An
  agent's reply can offer up to three next steps, shown under it
  in the thread and in Today's Reading, each with the prompt the agent wrote; one tap
  sends it after a 5-second Undo. With named check-in times (`attention.checkIns` in
  `config.json`), a decision is measured against your next check-in, and an empty Today
  shows when your next check-in is.
- **Time-sensitive alerts.** Opt-in RFC 8291/8292 Web Push sends one content-free alert
  per newly at-risk decision, deep-linking straight to that decision, once
  `attention.vapidSubject` in `config.json` names a `mailto:` or `https:` contact for push
  services; until then nothing alerts and Settings says what to set. Qualified on the
  host browser; iPhone delivery is pending qualification
  ([#1150](https://github.com/chrisbanes/cab/issues/1150)).
- **Threads workspace.** Pinned threads first, full-text search over shown messages,
  keyboard navigation, preserved drafts and scroll positions, archive/restore, thread
  snooze, and a responsive layout for desktop and narrow screens.
- **Watches and Automations.** Recurring watches run from their home thread on a fixed
  interval (every 5 minutes to once a week) or daily at a local time in a time zone.
  Quiet runs stay out of Inbox and Today;
  repeated failures surface once. Automations lists every watch with its runs, failures,
  and recoveries, and lets you edit, pause, resume, or remove it. A watch's run files each
  finding in the thread its subject is in, or a new thread when there is no clear one; a
  repeated notice files nothing, a changed one replaces the earlier version, and a finding
  that asks a decision brings an archived thread back once. Each watch shows its quiet-run
  streak and, over the last 14 and 30 days, its runs, the decisions it raised and how they
  were settled, run time, and reported token usage and cost. Watches export and import as
  portable files, and four starter watches are included
  ([watch files](docs/watch-files.md)).
- **Standing instructions
  ([#2101](https://github.com/chrisbanes/cab/issues/2101)).** An agent asks you to give a
  standing instruction, such as "Always book aisle seats", as a decision in Today; only
  your answer records it. Agents on Claude and Codex read the active ones before acting,
  and Automations lists them with who gave them, and lets you withdraw one. cab records
  standing instructions but neither interprets nor enforces them.
- **Wiki, read-only directories and context links.** Agents read a configured local wiki
  directory in place (never copied, never granted writable) plus explicit per-request or
  per-thread context links. Further `readOnlyDirectories` you list are readable in place
  the same way. Secret values configured for the agent are redacted on capture and on
  read. Claude runs reach only the hosts listed in `network.allowedDomains`; Codex runs
  have no network access.
- **Claude Code and Codex runtimes.** Runs turns using your local Claude or Codex login.
  `cab-assistant` relies on the runtime's own sandbox settings and adds no independent
  sandbox of its own.
- **Versioned API and bearer credentials.** Clients authenticate with a browser session
  or revocable `read` / `read-write` bearer credentials issued via the CLI, with
  idempotent `commandId` receipts and revision checks.
- **Outside agents asking Today
  ([#1994](https://github.com/chrisbanes/cab/issues/1994)).** A script or agent that cab
  does not run asks you a decision with a `read-write` bearer credential and waits for your
  answer. The decision shows in Today named by its credential. Scripts use
  [`cab-assistant ask`](docs/ask.md); Claude Code, Codex and other MCP clients use the
  [`cab-assistant mcp`](docs/mcp.md) server's `cab_ask` and `cab_wait` tools; both call the
  `/api/assistant/v1/decisions` routes and can attach evidence. MCP clients also read when
  you next check in with `cab_next_check_in`.
- **Guided first run.** [`cab-assistant init`](docs/init.md) detects a signed-in Claude or
  Codex, writes `config.json` with your check-in times, sets the sign-in password with a masked prompt, prints
  Tailscale phone-access steps with a QR code, and can install the background service and
  send a sample decision. The service, a macOS LaunchAgent or a Linux `systemd --user`
  unit, installs and upgrades from staged copies, never runs two versions at once, leaves
  the service stopped rather than half-started if an upgrade fails after stopping the old
  version, and snapshots the database before migrations
  ([macOS](docs/operations/assistant-service-macos.md),
  [Linux](docs/operations/assistant-service-linux.md)).

### Planned

- **npm release
  ([#1267](https://github.com/chrisbanes/cab/issues/1267),
  [#1328](https://github.com/chrisbanes/cab/issues/1328)).** A published
  `npm install -g`, qualified in a VM.
- **iPhone qualification and first-release polish
  ([#1150](https://github.com/chrisbanes/cab/issues/1150),
  [#1981](https://github.com/chrisbanes/cab/issues/1981)).** Private iPhone access, Web
  Push and decision deep links qualified on a phone.
- **Watch replay ([#1993](https://github.com/chrisbanes/cab/issues/1993)), proposed
  standing instructions ([#1991](https://github.com/chrisbanes/cab/issues/1991)), and a
  local precedent engine ([#2110](https://github.com/chrisbanes/cab/issues/2110)).** Test
  watch changes against past runs, suggest standing instructions from repeated answers, and
  shorten Today over time.
- **Frontier
  ([#2109](https://github.com/chrisbanes/cab/issues/2109),
  [#2111](https://github.com/chrisbanes/cab/issues/2111),
  [#2112](https://github.com/chrisbanes/cab/issues/2112),
  [#2164](https://github.com/chrisbanes/cab/issues/2164)).** Optimistic consent with timed
  defaults, a cross-model check before interrupting, a menu-bar Today overlay, and bespoke
  visual decision surfaces.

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
read, and `attention.vapidSubject`, the `mailto:` or `https:` contact alerts need
([deployment requirements](docs/development.md)). Issue a bearer credential for another
client with:

```sh
npm run assistant -- credential issue --name NAME --scope read-write
```

A script or agent that holds a `read-write` credential can ask you a decision in Today
and wait for your answer with `cab-assistant ask` ([asking from outside cab](docs/ask.md)).

Share or back up a watch as a file with `watch export` and `watch import`
([watch files](docs/watch-files.md)).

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
  [ADR-1041](docs/adr/1041-subject-threads-and-decisions.md),
  [ADR-1042](docs/adr/1042-assistant-own-modules-and-database.md)).
- [Glossary](CONTEXT.md): threads, decisions, watches, context links, and attention terms.
- [Development reference](docs/development.md): toolchain, checks, and deployment notes.
- [Agent workflows](docs/agents/): repository contribution conventions.

## License

[Apache-2.0](LICENSE). Taskboard informs the UI design. Dependencies retain their own
licences.
