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

| Check | Claude `sonnet`, foreground | Claude `sonnet`, `run_in_background` and foreground | Codex `gpt-6-luna` |
| --- | --- | --- | --- |
| Command running when Stop was pressed | yes, after 3 s | yes, both, after 4 s | yes, after 4 s |
| Status before Stop | `Running · 3s` | `Running · 4s` | `Running · 4s` |
| `agentStop` after the stop | `ending` at 18 ms, absent at 2,796 ms | `ending` at 18 ms, absent at 2,628 ms | `ending` at 17 ms, absent at 124 ms |
| The command's processes gone | 2,029 ms | 2,069 ms (both commands) | by 17 ms |
| Agent process gone | Claude Code at 2,796 ms | Claude Code at 2,628 ms | App Server kept (shared by every task) |
| Badge after the stop | `Stopping`, then `Stopped` | `Stopping`, then `Stopped` | `Stopping`, then `Stopped` |
| Announced | `Stopping.`, then `Stopped.` | `Stopping.`, then `Stopped.` | `Stopping.`, then `Stopped.` |
| Read: task / run / `stoppedAt`; Stop button gone | `cancelled` / `failed` / present; yes | `cancelled` / `failed` / present; yes | `cancelled` / `failed` / present; yes |
| Agent messages for the stopped task; marker in any | 0; no | 0; no | 0; no |
| Follow-up accepted, and its reply | `201`, `ok` after 4 s | `201`, `ok` after 6 s | `201`, `ok` after 3 s |

The page's labels follow its 2-second reads, so they change up to 2 s after the API does. The
confirmation the page asked for read "Stop this task? cab ends its agent's turn and any
command it is running, and records no reply."

## What the runs before this one showed

The first full run, before two fixes, made both of these findings:

- **Claude.** The Agent SDK's stream closed about 0.7 s before the Claude Code process exited
  (`agentStop` absent at 2,054 ms, process gone at 2,727 ms). Confirming on the stream's close
  would have confirmed early, so cab now spawns Claude Code through the SDK's
  `spawnClaudeCodeProcess` option, as the SDK's own spawn does, and confirms on the process's
  exit. In the run above the field cleared exactly when the process was gone.
- **Codex.** That run read `unconfirmed` at 125 ms although the command was gone. A probe
  against `codex app-server` directly, with the 14 December spike's steps, showed why.
  `thread/backgroundTerminals/clean` answers `{}` at once but ends the terminal afterwards, so
  a `thread/backgroundTerminals/list` sent straight after still lists it. In that probe, which
  used no cab sandbox policy, the command's processes and its terminal survived
  `turn/interrupt` for 3 s, until `clean`; 1 s after `clean` they were gone and `list` returned
  `data: []`. cab now lists until no terminal is left, within the 10-second grace period. In
  the run above, under cab's sandbox policy, the processes were already gone 17 ms after the
  stop, and the stop was confirmed at 124 ms.

## Versions and limits

- Candidate: base `82262ded7` with this branch's changes, built with `npm run build` before
  the run.
- Node v26.15.0. Agent SDK 0.3.341 with Claude Code 2.1.346 on `PATH`. `codex-cli 0.177.4`
  with a ChatGPT login.
- One run per case. The `unconfirmed` paths (Claude Code not exiting within 10 s, Codex not
  ending the turn, a terminal still listed, a lost `turn/start` reply) were not reached live;
  the runtime, API and browser tests cover them with fake runtimes. A command that detaches a
  process from its runtime (for example with `setsid`) was not exercised.
- The service stopped on SIGINT and exited with code 0, 39 ms later. No process with a run's
  marker was left afterwards.
