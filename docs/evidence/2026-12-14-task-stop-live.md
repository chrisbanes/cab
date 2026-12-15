# Stopping a running task, 14 December 2026

A bounded live check of the task Stop and live progress
([#2087](https://github.com/chrisbanes/cab/issues/2087)) on each runtime. The real
`cab-assistant` service (`dist/assistant/server/cli.js serve`) ran on a temporary data
directory with a password set through `cab-assistant password`. A Playwright Chromium page
signed in to the web app. One task per runtime was started through the API from that
session. Its brief told the agent to run `sleep 240 && echo <marker>` and then reply
`finished`. Once a `sleep 240` process appeared, the page opened the thread and pressed the
task's Stop button, which then sent the stop at once. Stop's inline confirmation (Stop task or
Keep running) was added after this run; it changes only the page's steps before the same
command, and the browser tests cover it. The script then read the run, stop and message rows from the service's
SQLite database and checked the processes with `ps`. Both runtimes ran in one service:
`config.json` named Claude for the first task and Codex for the second, since a new task
takes the configured agent.

## Result

| Check | Claude `sonnet` | Codex `gpt-6-luna` |
| --- | --- | --- |
| Agent running the command when Stop was pressed | yes, after 8 s | yes, after 8 s |
| Status before Stop | `Running · 8s` | `Running · 8s` |
| `Stopped.` announced after the click | 49 ms | 66 ms |
| Badge after the stop; Stop button gone | `Stopped`; yes | `Stopped`; yes |
| Run settled `failed` after the stop committed | 2,009 ms | 16 ms (`turn/completed`, interrupted) |
| Read: task / latest run / `stoppedAt` | `cancelled` / `stopped` / present | `cancelled` / `stopped` / present |
| Agent messages for the stopped task | 0 | 0 |
| `sleep 240` 2 s after the stop | gone | **still running** |
| Follow-up accepted, and its reply | `201`, `ok` after 4 s | `201`, `ok` after 3 s |
| The marker in any agent message | no (the marker is in the brief) | no |

## Codex leaves the command running

On Codex the turn ended at once, but the shell command it had started kept running as a
child of the App Server (`/bin/zsh -c sleep 240 && echo …`). It was still alive 29 s after
the stop. Its output reached no reply, because the turn had ended and the stop records none.
Stopping the service with SIGINT ended the App Server, the shell and `sleep` within 8 s. So
`turn/interrupt` on `codex-cli 0.177.4` ends the turn but not commands already running in
it. The API design records this as a limit of the Codex stop. Claude's abort ended the
command with the turn.

## Versions and limits

- Candidate: base `f83d4b7b3` with this branch's changes, built with `npm run build` before
  the runs.
- Node v26.15.0. Agent SDK 0.3.341 with Claude Code 2.1.346 on `PATH`. `codex-cli 0.177.4`
  with a ChatGPT login. `turn/interrupt {threadId, turnId}` matches that version's generated
  `TurnInterruptParams` schema.
- One run per runtime. The 10-second Codex grace period was not exercised live, because Codex
  completed the interrupted turn at once. The runtime tests cover it with a fake App Server.
- The service ran until SIGINT and exited with code 0. Every process it started had exited
  before this record was written.
