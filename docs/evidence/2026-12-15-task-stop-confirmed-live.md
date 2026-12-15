# Confirming that a stopped task's agent stopped, 15 December 2026

A bounded live check of Stop ending the agent's work
([#2118](https://github.com/chrisbanes/cab/issues/2118)) on each runtime, set up like the
[14 December check](2026-12-14-task-stop-live.md). The real `cab-assistant` service
(`dist/assistant/server/cli.js serve`) ran on a temporary data directory with a password set
through `cab-assistant password`. A Playwright Chromium page signed in to the web app. The page
started each task through the API from its session, with `config.json` naming the case's
runtime first. The brief told the agent to run a long command and then reply `finished`. Once
the command's process appeared, the page opened the thread, pressed the task's Stop, then
Stop task. Every 100 ms the script then read the thread through the API, recording `agentStop`
transitions, and recorded the page's status badge and announcement. It also checked with
`kill -0` whether the command's processes and the agent's process were still alive. A
follow-up message then asked for `ok`.

The long command was `perl -e 'sleep 240' <marker> && echo <marker>`, not `sleep 240 && echo
<marker>`: Claude Code 2.1.346's Bash tool now refuses a long foreground `sleep` (a first
attempt ended with the agent replying that it had not run the command). With `perl`, the
sleeping process carries the marker in its own command line, so `pgrep -f <marker>` finds the
process doing the waiting as well as its shell.

## Result

Candidate `54ea976a2ad1f3c893d85dbffbe645fcef6acae9`. Rebased onto `bbd83f1e`, it is
`75998d673`: `git range-diff` shows only one context line of `docs/design/assistant-api.md`.

| Check | Claude `sonnet`, foreground | Claude `sonnet`, `run_in_background` and foreground | Codex `gpt-6-luna` |
| --- | --- | --- | --- |
| Command running when Stop was pressed | yes, after 3 s | yes, both, after 4 s | yes, after 8 s |
| Status before Stop | `Running · 3s` | `Running · 3s` | `Running · 7s` |
| `agentStop` after the stop | `ending` at 17 ms, absent at 2,698 ms | `ending` at 17 ms, absent at 2,697 ms | `ending` at 18 ms, absent at 126 ms |
| The command's processes gone | 2,057 ms | 2,049 ms (both commands) | by 18 ms |
| Agent process gone | Claude Code at 2,698 ms | Claude Code at 2,697 ms | App Server kept (shared by every task) |
| Badge after the stop | `Stopping`, then `Stopped` | `Stopping`, then `Stopped` | `Stopping`, then `Stopped` |
| Announced | `Stopping.`, then `Stopped.` | `Stopping.`, then `Stopped.` | `Stopping.`, then `Stopped.` |
| Read: task / run / `stoppedAt`; Stop button gone | `cancelled` / `failed` / present; yes | `cancelled` / `failed` / present; yes | `cancelled` / `failed` / present; yes |
| Agent messages for the stopped task; marker in any | 0; no | 0; no | 0; no |
| Follow-up accepted, and its reply | `201`, `finished` after 245 s | `201`, `ok` after 5 s | `201`, `ok` after 2 s |

The page's labels follow its 2-second reads, so they change up to 2 s after the API does. The
confirmation the page asked for read "Stop this task? cab ends its agent's turn and any
command it is running, and records no reply." In the Claude foreground case the follow-up
started a new task with a fresh session, whose prompt quotes the thread's earlier messages, and
that agent ran the original command again before replying `finished`. It was a new run the
follow-up started, after the stopped command had ended at 2,057 ms.

## Earlier runs on this branch

A full run at `5e5cfc74b` made two findings that changed the candidate:

- **Claude.** The Agent SDK's stream closed about 0.7 s before the Claude Code process exited
  (`agentStop` absent at 2,054 ms, process gone at 2,727 ms). Confirming on the stream's close
  would have confirmed early, so cab now spawns Claude Code through the SDK's
  `spawnClaudeCodeProcess` option, as the SDK's own spawn does, and confirms on the process's
  exit. In the run above the field cleared exactly when the process was gone.
- **Codex.** That run read `unconfirmed` at 125 ms although the command was gone.
  `thread/backgroundTerminals/clean` answers `{}` at once but ends the terminal afterwards, so
  a `thread/backgroundTerminals/list` sent straight after still lists it. cab now lists until no
  terminal is left, within the 10-second grace period.

What ends a Codex command on a stop is not shown by the Codex column above: there the command's
processes were gone 18 ms after the stop, before cab's `clean` could have mattered. Two other
records show it. In the 14 December check, the command outlived `turn/interrupt` until the
service stopped. In a direct probe against `codex app-server` today, with the 14 December
spike's steps and no cab sandbox policy, the command's processes and its terminal survived
`turn/interrupt` for 3 s, until `clean`. One second after `clean` they were gone and `list`
returned `data: []`.

## Versions and limits

- Node v26.15.0. Agent SDK 0.3.341 with Claude Code 2.1.346 on `PATH`. `codex-cli 0.177.4`
  with a ChatGPT login.
- Built with `npm run build` before the run.
- How Claude Code exits on a stop: a probe through the Agent SDK with Claude Code 2.1.346,
  aborting a query while it ran a 240-second `perl` sleep, saw the stream close 2,005 ms after
  the abort and the process exit with code 143 at 2,565 ms, after the SDK's SIGTERM at 2 s. A
  later commit confirms a Claude stop only on exit code 0 or 143, so this exit is one it
  accepts.
- Whether the App Server takes a running command with it when it exits on SIGTERM, as stopping
  the service relies on: a probe against `codex app-server` (`codex-cli 0.177.4`), with the
  14 December spike's steps, started `perl -e 'sleep 240' <marker>`, then sent the App Server
  SIGTERM with no interrupt and no `clean`. The App Server exited with code 0 38 ms later, and
  the command's processes were gone 131 ms after the SIGTERM. None was left 3 s later.
- One run per case. No `unconfirmed` path was reached live. Runtime tests with a fake App
  Server and fake Claude Code processes cover each cause: Claude Code not exiting in time,
  crashing, killed with SIGKILL or by a SIGTERM it did not handle; Codex not completing the turn, whether it answered or
  rejected the interrupt; cleaning failing or a terminal still listed; an App Server crashing or
  killed with SIGKILL while the stop ends; a `turn/start` reply that never comes, before or
  after the grace period, or comes malformed. An API test covers the runner's fallback for a
  stopped run that reported nothing, and a browser test the `Stop not confirmed` label. A
  command that detaches a process from its runtime (for example with `setsid`) was not
  exercised.
- The service stopped on SIGINT and exited with code 0, 41 ms later. No process with a run's
  marker was left afterwards.
