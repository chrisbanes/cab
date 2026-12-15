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
  root task) and misfiled tasks can be moved to another thread with links left behind.
- **Today and independent decisions.** Agents ask structured form or plain questions via
  `cab_ask_question` (or native runtime questions) and set or move deadlines with
  `cab_set_deadline`. Each decision is answered, dismissed, or snoozed on its own. In Today
  and the thread view, a decision with one recommended option is answered with it by one
  key (Enter, or its labelled button) after a 5-second Undo; in Today, J and K move
  between decisions.
- **Time-sensitive alerts.** Opt-in RFC 8291/8292 Web Push sends one content-free alert
  per newly at-risk decision, deep-linking straight to that decision. Qualified on the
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
  that asks a decision brings an archived thread back once.
- **Wiki and context links.** Agents read a configured local wiki directory in place
  (never copied, never granted writable) plus explicit per-request or per-thread context
  links. Secret values configured for the agent are redacted on capture and on read.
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
  `/api/assistant/v1/decisions` routes.
- **Guided first run.** [`cab-assistant init`](docs/init.md) detects a signed-in Claude or
  Codex, writes `config.json`, sets the sign-in password with a masked prompt, prints
  Tailscale phone-access steps with a QR code, and can install the macOS service and send
  a sample decision.

### Planned

- **Faster Today and evidence-first decisions
  ([#2000](https://github.com/chrisbanes/cab/issues/2000),
  [#2044](https://github.com/chrisbanes/cab/issues/2044)).** Agents state what they
  checked, word options as actions, and offer one-tap next steps with undo.
- **Watch replay ([#1993](https://github.com/chrisbanes/cab/issues/1993)) and proposed
  standing instructions ([#1991](https://github.com/chrisbanes/cab/issues/1991)).** Test
  watch changes against past runs, and shorten Today over time.
- **First-run setup, starter watches, and npm release
  ([#1981](https://github.com/chrisbanes/cab/issues/1981),
  [#1267](https://github.com/chrisbanes/cab/issues/1267)).** Zero-config login detection,
  file-based starter watches, guided phone Web Push setup, and `npm install -g`.
- **Background coding projects
  ([ADR-1043](docs/adr/1043-projects-coordinators-and-agent-tools.md),
  [#1964](https://github.com/chrisbanes/cab/issues/1964)).** Projects with managed
  worktrees, change-request tracking, thread trees, project memory, and an optional
  per-project coordinator, feeding background coding decisions into Today.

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
every read), an optional `wiki` directory and optional `readOnlyDirectories` agents may
read
([deployment requirements](docs/development.md)). Issue a bearer credential for another
client with:

```sh
npm run assistant -- credential issue --name NAME --scope read-write
```

A script or agent that holds a `read-write` credential can ask you a decision in Today
and wait for your answer with `cab-assistant ask` ([asking from outside cab](docs/ask.md)).

Share or back up a watch as a file with `watch export` and `watch import`
([watch files](docs/watch-files.md)).

To run it at login as a macOS LaunchAgent from an npm install, see
[running cab-assistant as a macOS service](docs/operations/assistant-service-macos.md).

## Legacy reference

The earlier multi-project task service remains in `src/`, `web/`, and `test/` as
reference only ([ADR-1042](docs/adr/1042-assistant-own-modules-and-database.md)); it is
no longer built, tested, or released, and will be removed once
[#1964](https://github.com/chrisbanes/cab/issues/1964) has copied what it needs.

## Read further

- [Assistant API v1](docs/design/assistant-api.md): the versioned HTTP contract,
  decisions, attention rules, context links, and idempotency.
- [Architecture decisions](docs/adr/): the choices behind the design (start with
  [ADR-1041](docs/adr/1041-subject-threads-and-decisions.md),
  [ADR-1042](docs/adr/1042-assistant-own-modules-and-database.md), and proposed
  [ADR-1043](docs/adr/1043-projects-coordinators-and-agent-tools.md)).
- [Glossary](CONTEXT.md): threads, decisions, watches, context links, and attention terms.
- [Development reference](docs/development.md): toolchain, checks, and deployment notes.
- [Agent workflows](docs/agents/): repository contribution conventions.

## License

[Apache-2.0](LICENSE). Taskboard informs the UI design. Dependencies retain their own
licences.
