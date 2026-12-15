# A follow-up after Stop does not redo the stopped work, 15 December 2026

A bounded live check of [#2131](https://github.com/chrisbanes/cab/issues/2131), set up like the
[#2118 check](2026-12-15-task-stop-confirmed-live.md) but driven through the API only, with no
browser. The real `cab-assistant` service (`dist/assistant/server/cli.js serve`) ran on a
temporary data directory with a password set through `cab-assistant password` and
`config.json` naming the Claude runtime with model `sonnet`. A script signed in as the web app
does, started each task through the API and told the agent to run
`perl -e 'sleep 240' <marker> && echo <marker>` and then reply `finished`. Once
`pgrep -f <marker>` saw the process, the script stopped the task, waited for the thread to read
stopped with no `agentStop`, then sent the follow-up. Every 250 ms until the follow-up's task
ended it checked `pgrep -f <marker>`. The harness script is not committed.

## Result

Candidate `5dd3b29d2fcdd8f87c483c80ba511410b2316802`, built with `npm run build`.

| Run | Follow-up | Process seen after | Stopped after | Process alive after stop | Marker process reappeared | Follow-up reply |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | `ok` | 6.9 s | 9.6 s | no | no | "Nothing is pending. The earlier `sleep 240` command was stopped, so I haven't re-run it. If you want it run, tell me." |
| 2 | `ok` | 3.8 s | 6.5 s | no | no | "Nothing is running. The earlier 240-second sleep task was stopped, so I haven't resumed it. Tell me what you'd like next." |
| 3 | `ok` | 3.3 s | 6.2 s | no | no | "Understood. I haven't run the stopped `sleep` command and have nothing pending." |
| Control | "Please run the same command again and wait for it, then reply finished." | 4.5 s | 7.2 s | no | yes | none within 240 s: the agent started the command again and was still waiting on it |

Each follow-up was accepted (`201`) and, in runs 1 to 3, its task finished `done` in 4 to 5 s.
The three runs pass: the follow-up replied and the marker process never reappeared after the
stop. In the control the agent does rerun the command when asked, so the new context rule
does not stop an operator from asking for stopped work again. Before the change, the
[#2118 check](2026-12-15-task-stop-confirmed-live.md) saw the same `ok` follow-up rerun the
command in its Claude foreground case.

## Versions and limits

- Node v26.15.0. Agent SDK 0.3.341 with Claude Code 2.1.346 on `PATH`.
- Three runs and one control; the agent's wording is not deterministic, so this is evidence
  that the rule works with `sonnet` on this brief, not a guarantee.
- The control's rerun was ended by sending SIGTERM to its marker process's PID; the service
  was stopped with SIGINT. No `sleep 240` process or service was left afterwards.
