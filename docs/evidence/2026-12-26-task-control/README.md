# Start, stop, hold and resume from cab: live run, 2026-12-26

Evidence for [#2328](https://github.com/chrisbanes/cab/issues/2328). The built `cab-assistant` on its
own data directory and port 8793 with `CAB_ASSISTANT_EVIDENCE_ISOLATION=1`, real `t3` 0.1.18, and
disposable T3 Code threads on `claude-haiku-5-5` in a throwaway local repository. The threads reached
this instance through a project MCP server named `cabtrial` and read this branch's `cab-lead` and
`cab-task` skills as files. Chromium drove the web app as the operator. Nothing was written to GitHub:
"merge" was a local `git merge`, and the repository had no pull requests or checks.

The run began at commit `b9416be975` and the instance was rebuilt at
`2d28357c09` partway, after Start anyway was seen to send two wakes. The buttons' alignment changed
after the run; the screenshots show it as aligned.

## What it showed

| Acceptance | What happened |
| --- | --- |
| Buttons, list and board, desktop and phone | Start, Start anyway, Hold, Release, Stop, Resume and "Start a task" were each pressed from the desktop board and from the list at 390px. Each changed the record and woke the thread. The board's Start, Hold, Release and Start anyway were pressed last, with the lead set to a thread that does not exist; the task then said cab couldn't reach the agent. |
| Stop before a merge, then Resume | Stop on a task waiting to merge; its question was then answered "Merge it". `cab_may_i` with that approval returned `stopped` and the lead did not merge. After Resume it returned allowed and the lead merged. |
| Refusal reasons in plain words | Full slots, waiting for a task, overlapping files and no files listed showed on the task. |
| Start anyway only for full slots | Offered where full slots stood alone; not on the task that also waited or clashed. Pressing it started the task with the slot full. |
| Dependency merged | After the first task was marked done, cab woke the lead for the task waiting on it, and the lead started it with no operator action. |
| Merge without asking off | `cab_may_i` without an answered question returned `needs-approval`, and the lead asked. |
| cab stopped | Told to start a task and merge another, the lead did neither (`ECONNREFUSED`), refused a claimed approval in the message, and went on with a commit on work already under way. |
| Replacement lead | Saving a new lead thread woke it; it read the tasks and questions from cab and said where each stood. |
| Bearer credential on the buttons' routes | `403 forbidden` on start, hold, release, stop, resume and "Start a task". |

A Stop left the task "Stopping…" with a link to its thread until T3 read the thread idle.

## Wake paths after review, 2026-12-27

The review changed two wake paths, run again the same way on a fresh data directory with two new
disposable threads, on the tree committed as `98e939903c`:

- One change (a task marked done) freed two queued tasks. The lead got one message naming both and
  `cab_may_i` allowed each.
- The operator stopped a `working` task with its own thread, then resumed it, from the list at 390px
  (buttons 44px tall). Both wakes went to the task's thread: it stopped and noted where, and after
  Resume did the next step from that note.

## Interrupting through T3's MCP address

Not tried. The attempt needed a new `orchestration:operate` session on the operator's T3 server,
and the implementing agent's permission mode refused to create one. cab ships the fallback: the link
to the thread beside "Stopping…".

## Limits

- The changes of a repository's lead were saved through the Settings route from the signed-in
  page, not by typing in the Settings form, which is #2327's.
- A lead already running picks up a wake as its next turn. The 10-minute "hasn't reacted" note was
  not waited for here; the API tests cover it.
- A T3 thread uses the operator's user-level `cab` MCP entry over a project one of the same name,
  which is why the trial's server had another name. The first thread tried that entry, at port 8788,
  and was refused the connection.

| Desktop board | Phone list | Phone, Stop |
| --- | --- | --- |
| ![](desktop-board.png) | ![](phone-list.png) | ![](phone-stop-dialog.png) |
