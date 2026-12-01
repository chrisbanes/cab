# Claude login under the installed service, repeat run

Recorded 2026-12-01 for [#1802](https://github.com/chrisbanes/cab/issues/1802), ADR-1039
"To qualify" item 4: Claude turns under the installed background service authenticate with the
service user's own login across a service restart and a login refresh. This repeats the login
part of [2026-12-01-claude-login-connectors-live.md](2026-12-01-claude-login-connectors-live.md),
whose turns were all held by power supervision
([#1848](https://github.com/chrisbanes/cab/issues/1848), fixed by #1849). The connector part
passed there and was not repeated. Sleep and wake is
[#1829](https://github.com/chrisbanes/cab/issues/1829).

The harness is `test/execution/claude-login-qualification/live-claude-login.mjs`
(`npm run claude-login:live -- --part=login --refresh-wait-minutes=240`), classified by
`outcomes.mjs` beside it and covered offline by
`test/execution/claude-login-qualification-harness.test.ts`. The sanitised output is in
[2026-12-01-claude-login-installed-repeat-live.json](2026-12-01-claude-login-installed-repeat-live.json).
It holds outcomes, job PIDs, task execution states, wait codes and the stored login's Keychain
modification time. It holds no tool output, account identifier, token or Keychain contents; the
harness read only the Keychain item's attributes and changed no credential.

Host: macOS 27.0.1 (Darwin 27.0.0), Apple silicon (arm64), Node v26.13.1. Claude Agent SDK
0.3.319 with installed `claude` 2.1.332 from `/opt/homebrew/bin`, model alias `sonnet`, low
effort. The candidate is `16ee50582` on `7f1aade98`.

## Before the run

An in-process service with production power supervision, no runtime and no turn reported
`admissionHeld: false` with no reason in each of 9 reads over 90 s, so the hold that blocked the
first run is gone on this host.

## Run

The harness built a release from the candidate with `scripts/package-release.mjs` and installed
it with its own `cab service install TARBALL --no-open` as a per-user LaunchAgent. It used a
`local.cab.qual-1802-<hex>` label, a free loopback port and a private root holding the state,
logs, LaunchAgents directory and CLI configuration, and drove the job through its own HTTP API
with the installation's local access. One task per phase asked the agent to call
`cab_report_result` once.

| Phase | Job PID | Stored login rewritten | Execution states | Result |
| --- | --- | --- | --- | --- |
| after install | A | 07:16:33 | queued, running | 1 result in 10 s |
| after `launchctl kickstart -k` | B (new) | 07:16:33 | queued, running | 1 result in 4 s |
| after the refresh | B (same) | **15:12:29** | queued, starting, running | 1 result in 8 s |

- The LaunchAgent's environment was `PATH`, `CAB_OPERATOR_AUTH_FILE` and `CAB_OPERATOR_ORIGIN`
  only; the legacy Claude token route answered 410. No phase had a wait reason.
- cab's "Claude native login" check passed in every phase, in both job processes. It runs
  `claude` from the job under the token-free turn environment and calls the SDK's
  `accountInfo()` and `supportedModels()`. The turns themselves show that model requests
  authenticated.
- The refresh window was 240 minutes, ending early if the stored login was rewritten. It ended
  after 149 minutes, when the Keychain item's modification time moved from 07:16:33 to 15:12:29
  UTC, about eight hours after the previous rewrite. The same job process then ran its third turn
  under the renewed login. The item was not rewritten during that turn.

One earlier start is not an attempt. It ran under a background-command limit of two hours,
shorter than the 240-minute window, and was stopped during its release build, before install.
No label was loaded, and its root was removed.

## Outcomes

| Cell | Outcome |
| --- | --- |
| no subscription token in the job or cab | **proved** |
| the job's `claude` finds the login, across a restart | **proved** |
| a turn after install | **proved** |
| a turn after a restart | **proved** |
| a turn after a login refresh | **proved** |

## Cleanup

`cab service uninstall` ran for the label. `launchctl print` then reported the label unloaded,
both job PIDs had exited, and the plist was gone. The harness removed its private root, with the
data directory, state and logs. A later `launchctl list` showed no `qual-1802` label, no harness
root remained in `~/.cache`, and no harness process was running. No other LaunchAgent, label or
installation was touched.

## Untested surfaces

- **The job renewing the login itself.** Another process renewed the stored login before the
  job's third turn. A `claude` started by the job needing to renew an expired access token and
  write it back to the Keychain was not observed.
- **Sleep and wake**, covered by #1829.
- **A LaunchDaemon** started before anyone logs in, when the login Keychain may be locked.
- **Connector tools under the installed service.** The connector part ran in-process, under the
  same login.

## Accepted limits

- **A refresh is not forced.** Forcing one would change the credential, so the run waits for a
  natural renewal and records the Keychain item's modification time only.
- **One host, one Claude Code version, one account.**

## Subscription token

Keep it retired, including for installations with no connectors. Installed-service turns
authenticated with the native login after install, after a restart and after a renewal, with no
token anywhere in the job. The token would add a second credential and fixes no case seen here.
Reconsider only if a LaunchDaemon before login is needed and fails.

## Result

Passed. With the connector part of the earlier record, ADR-1039 "To qualify" items 2 and 4 are
shown; ADR-1039's decisions stand unchanged.
