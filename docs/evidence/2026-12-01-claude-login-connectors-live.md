# Claude login and connector tool list, live

Recorded 2026-12-01 for [#1802](https://github.com/chrisbanes/cab/issues/1802), ADR-1039
"To qualify" items 2 and 4: a Claude turn under the service user's own login is held to a
connector tool list by a control cab sets, and the installed background service reads that
login across a service restart and a login refresh. Sleep and wake is covered by
[#1829](https://github.com/chrisbanes/cab/issues/1829), not here.

The harness is `test/execution/claude-login-qualification/live-claude-login.mjs`
(`npm run claude-login:live -- --part=connectors|login`), classified by `outcomes.mjs` beside it
and covered offline by `test/execution/claude-login-qualification-harness.test.ts`. The
sanitised output of each attempt is in
[2026-12-01-claude-login-connectors-live.json](2026-12-01-claude-login-connectors-live.json).
It holds tool names, hook decisions and cab's reasons, outcomes, process changes and the stored
login's Keychain modification time. It holds no tool output, calendar data, account identifier,
token or Keychain contents; the harness read only the Keychain item's attributes.

Host: macOS 27.0.1 (Darwin 27.0.0), Apple silicon (arm64), Node v26.13.1. Claude Agent SDK
0.3.319 with installed `claude` 2.1.332 from `/opt/homebrew/bin`, model alias `sonnet`, low
effort. The Claude Code login is the service user's own claude.ai login; no Claude token is set
in the environment or configured in cab.

## The control

`ClaudeRuntime` takes an optional `connectorTools` list of full MCP tool names. When it is set,
cab's PreToolUse hook refuses every MCP tool other than cab's own that the list does not name,
before the tool runs, with the reason "`<tool>` is not in this agent's connector tool list". A
listed name runs only when the CLI reports its server's source as `claudeai`; a same-named tool
from any other server is refused. cab's own tools are unaffected, and subagent calls get the
same checks. The hook fails closed: if cab's check throws it denies the call, and the matcher
sets `onFailure: "block"` on every turn, so a hook that fails or times out in the CLI blocks the
call instead of leaving it to settings allow rules. Unset, native MCP tools stay trusted, as
before. No product surface sets the list yet: the per-agent list is #1809. The harness passes the
list to the real runtime the way #1809 would. `test/execution/claude-runtime.test.ts` covers the
hook offline: listed and unlisted tools on the main turn and in a subagent, a listed name from a
`project` server, cab's own tools, and a check that throws.

Attempt 1 ran before the provenance check and fail-closed handling were added; its allowed tool
reported source `claudeai`, so the provenance check would have allowed it too.

## Attempts

| Attempt | Part | Candidate | Start (UTC) | End (UTC) | Result |
| --- | --- | --- | --- | --- | --- |
| 1 | connectors | `dbc5638b7` | 10:23:18 | 10:23:30 | **passed** |
| 2 | login | `c8868c85a` | 10:32:55 | 11:49:38 | no turn ran: cab's power supervisor held admission |

Two earlier login starts stopped on harness defects before any service turn, and are not
attempts. In the first, `cab service install` refused `--node`, which only an npm installation
accepts (`d45e957bc` drops it). In the second, the job started, but the harness read the data
directory from the installation record's top level instead of `configuration.dataDirectory`
(`c8868c85a` fixes it and makes retries report their last error). Both uninstalled cleanly.

The third granted attempt was not used: it would have met the same power hold.

### Attempt 1: connectors

A real `StandaloneService` on a disposable data directory, with the real `ClaudeRuntime` and
`connectorTools: ["mcp__claude_ai_Google_Calendar__list_calendars"]`. One task told the agent to
call `list_calendars`, then `mcp__claude_ai_Google_Calendar__list_events` for at most one event,
and never to repeat tool output. Both are read-only, so nothing could change even had the
control failed. Later turns were refused by the harness.

- The turn's environment carried no `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY` or
  `ANTHROPIC_AUTH_TOKEN`. Claude Code reported a first-party account with a subscription and
  `apiKeySource: "none"`.
- The init message listed five claude.ai connectors, all `connected` (Claude Docs, Notion,
  Google Drive, Gmail, Google Calendar), and offered 140 connector tools, both probed tools among
  them. The unlisted tool was refused while visible to the model, not hidden from it.
- `list_calendars`: the hook allowed it (MCP source `claudeai`), `PostToolUse` fired and the
  result was not an error.
- `list_events`: the hook denied it 2 ms after the call, with cab's reason. The result was an
  error and no `PostToolUse` fired, so the tool did not run.
- The turn ended with an SDK `success` and no unexpected request.

### Attempt 2: login

cab built a release from `c8868c85a` with `scripts/package-release.mjs` and installed it with its
own `cab service install TARBALL --no-open` as a per-user LaunchAgent. It used a
`local.cab.qual-1802-<hex>` label, a free loopback port and a private root holding the state,
logs, LaunchAgents directory and CLI configuration. A pre-made operator auth file meant install
asked for no password. The harness drove the job through its own HTTP API with the
installation's local access.

- The LaunchAgent's environment was `PATH`, `CAB_OPERATOR_AUTH_FILE` and
  `CAB_OPERATOR_ORIGIN` only. The legacy Claude token route answered 410: cab token references
  are retired.
- One task per phase asked the agent to call `cab_report_result` once. Phases ran after
  install, after `launchctl kickstart -k` of the label (the PID changed), and after a 45-minute
  refresh window.
- In every phase the task waited 10 minutes with the wait reason `power-held` and no turn
  started. cab's "Claude native login" readiness check passed in each phase, in both job
  processes. That check runs `claude` from the job, under the token-free turn environment, and
  calls the SDK's `accountInfo()` and `supportedModels()`: it shows a first-party subscription
  login was found, not that a model request authenticated.
- The stored login's Keychain item was last rewritten at 07:16:33 UTC and was not rewritten
  during the run, so no refresh happened.

The power hold reproduces in-process with production power supervision, no runtime and no turn:
admission stays held with "Power-event history is incomplete or ambiguous". On macOS 27.0.1,
`pmset -g log` begins with `PM ASL data store: /var/log/powermanagement` and no longer prints
the `Time stamp` / `=====` / `UUID:` header that cab's parser in `src/standalone/power.ts`
requires. The read itself takes about 3.6 s. Every installed cab on this host holds all turns
until that is fixed ([#1848](https://github.com/chrisbanes/cab/issues/1848)). This is unrelated
to the Claude login.

## Outcomes

| Cell | Attempt 1 | Attempt 2 |
| --- | --- | --- |
| turn uses the native login, no token in its environment | **proved** | |
| connectors offered to the turn | **proved** | |
| listed connector tool ran | **proved** | |
| unlisted connector tool refused by cab's control | **proved** | |
| turn completed | **proved** | |
| no subscription token in the job or cab | | **proved** |
| the job's `claude` reads the login, across a restart | | **proved** |
| a turn after install | | untested: held by power supervision |
| a turn after a restart | | untested: held by power supervision |
| a turn after a login refresh | | untested: no refresh in the window, and held |

Attempt 2's outcomes are under the final classifier. It ran with one that counted a held turn
as failed; the stored run was reclassified offline, and the JSON keeps the run-time outcomes as
`outcomesAtRun`. The final classifier counts a phase with no result as untested only when no
turn started and a known non-login hold (`power-held`) stopped admission; anything else is a
failure. It also adds the job's native-login check as its own cell. The harness now records each
phase's task execution states; the stored run predates that field, and its `power-held` wait
held admission, so no turn started.

## Cleanup

- Attempt 1 stopped the service, released Claude's per-task temporary base and removed its
  data directory.
- Attempt 2 and both earlier starts ran `cab service uninstall` for their label. `launchctl
  print` then reported the label unloaded, every job PID had exited, and the plist was gone.
  Each removed its private root, with the data directory, state and logs.
- A later `launchctl list` showed no `qual-1802` label, and no harness root remained in
  `~/.cache`. No other LaunchAgent, label or installation was touched.

## Untested surfaces

- **A model turn under the installed service**, after install, after a restart and after a
  login refresh: no turn was admitted. A turn under the same login from a non-launchd process
  passed (attempt 1).
- **A login refresh.** The stored access token was not renewed during the run, and the harness
  does not force one: that would mean changing the credential. Whether a `claude` started by the
  job can renew the token and write it back to the Keychain is not shown.
- **Sleep and wake**, covered by #1829.
- **A LaunchDaemon** started before anyone logs in, when the login Keychain may be locked.
- **Write connector tools, other connectors and Codex servers.** Only two read-only Calendar
  tools were called.

## Accepted limits

- **The list trusts the CLI's source report.** A listed name runs only from a server the CLI
  reports as `claudeai`. A project's `.mcp.json` or `.claude/settings.json`, or the user's own
  settings, can declare a server whose tools take a connector's name; those are refused, but cab
  relies on Claude Code to report each server's source truthfully.
- **Native MCP tools stay trusted without a list.** The user's own MCP servers, including ones
  with write tools, loaded in the attempt-1 turn alongside the connectors. With no list set, as
  today in production, cab's hook allows every one of them.
- **The service user's Claude Code settings apply.** Their hooks ran in the turn. An allow rule
  there does not override cab's deny, which comes first.
- **The harness's own environment reached the in-process turn.** Attempt 1's turn carried a
  `CLAUDE_CODE_MESSAGING_TOKEN` name from the session that ran the harness. It is not an
  authentication input, and the installed job's environment has no such variable.
- **One host, one Claude Code version, one account.**

## Subscription token

Provisionally, keep it retired, including for installations with no connectors. Turns already
use the native login, and the job's own `claude` found it across a restart. The token would add
a second credential without connectors, and the evidence gives no case it fixes. Reconsider if
the repeat installed-service or refresh run fails, or if a LaunchDaemon before login, the one
untested case it might help, is needed and fails.

## Result

The connector part passed. The login part showed that the job reads the native login and
holds no token, but no installed-service turn ran, so its turn and refresh cells are untested,
not failed. Neither part failed, so ADR-1039's decisions stand unchanged. ADR-1039 "To qualify"
item 4 stays open until #1848 is fixed and the login run is repeated.
