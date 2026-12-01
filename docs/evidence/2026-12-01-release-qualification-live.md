# Release qualification: routines and Haze coding work through the Inbox, live

Recorded 2026-12-01 for [#1816](https://github.com/chrisbanes/cab/issues/1816), the release
qualification of epic [#1799](https://github.com/chrisbanes/cab/issues/1799)
([ADR-1039](../adr/1039-one-agent-per-task-behind-one-inbox.md)): a scheduled routine, a mail
triage routine and a Haze coding task each run with one Claude agent, and their results reach
the Inbox.

The harness is `test/operator/release-qualification/live-release.mjs`
(`npm run release:live -- --part=routine|triage|haze`, and `--part=haze --resume=ROOT` after
the merge), classified by `outcomes.mjs` beside it and covered offline by
`test/operator/release-qualification-harness.test.ts`. It replaces the S05 delegation journey,
which was retired with delegation. The sanitised output of each attempt is in
[2026-12-01-release-qualification-live.json](2026-12-01-release-qualification-live.json).

Each part runs a real `StandaloneService` on a disposable data directory, with the production
`ClaudeRuntime` under the service user's own Claude login, behind the production operator HTTP
boundary and web bundle. Headless Chromium signs in with a disposable operator password and
reads the Inbox tabs and item pages. Operator commands go through `OperatorApi.execute`, the
path the operator UI uses: agents, default agents, connector lists, schedules, repository links
and sandbox levels are set there, not as runtime options. The harness observes each turn's
PreToolUse decisions, tool results and stream messages, and records tool names and outcomes.
Each part refuses turns beyond a budget (routine 2, triage 4, Haze 3); no turn was refused.

Host: macOS 27.0.1 (Darwin 27.0.0), Apple silicon (arm64), Node v26.13.1, Chromium from the
pinned Playwright. Claude Agent SDK 0.3.319 with installed `claude` 2.1.332, model alias
`sonnet`, low effort. Every turn reported `apiKeySource: "none"`: the native login, no token.
The candidates are `29960bbd9` (routine), `c4ea42c70` (triage attempt 1) and `3f5e50530`
(triage attempt 2 and Haze), on `8489326f8`. Rebased onto `e6c65ab38` they are `f2b269267`,
`4c987a426` and `a86d052fb`. The rebase brought in #1858, which changed product code these
runs exercised: the connector list validation `profile.configure` uses
(`src/core/connector-tools.ts`) and the path that hands an agent's list to a Claude turn
(`connectorGrants(...).claude` in `src/standalone/service.ts`). It adds `codex:<server>` grants
beside the claude.ai names; how an `mcp__claude_ai_*` name is validated, stored and passed to a
Claude turn is unchanged, and #1858's own suites cover that path. No harness code changed.

After the runs, review changed the harness in five ways. The runs used the earlier code; no
escalation reached the operator, so the earlier approval filter never decided anything.

- **The approval fallback.** The operator now approves only the exact push of HEAD to the
  run's branch, its draft change request against `main` and its read of that request, each a
  single command with no shell joiner, expansion, substitution or redirect.
- **A resume deadline.** A resume whose deadline passes with the change request still open
  keeps the root for another resume and fails.
- **Cleanup after a failure.** A failed run closes its own open draft change request and
  deletes its branch. That includes an initial Haze run that opened and registered its change
  request but failed another cell; only a passing initial run waits for the merge.
- **No further turn and missing records.** The merge cell now also requires the turn count to
  be unchanged across the resume, counted before the service restarts. A run that fails before
  a record is written still classifies, with its cells refuted or untested, and still writes its
  record and cleans up.
- **One message item per thread.** The harness now counts, in process, how many distinct links
  the message items carry and records only that count, never the links. A separate cell requires
  it to equal the number of items; with no count recorded, the cell is untested.

## Attempts

| Part | Attempt | Candidate | Result |
| --- | --- | --- | --- |
| routine | 1 | `29960bbd9` | **passed** |
| triage | 1 | `c4ea42c70` | failed: no message item and no draft |
| triage | 2 | `3f5e50530` | **passed** |
| Haze | 1 | `3f5e50530` | **passed**, after the operator's merge |

The routine attempt wrote its record and cleaned up, then its process did not exit: the stopped
service left timers behind. The harness now exits once the record is written (`c4ea42c70`).
That changed no observed behaviour.

## Scheduled routine

A Claude agent became the built-in project's default agent. A daily schedule in the host's zone
(`Europe/London`), due at the first whole minute at least 90 s ahead, told it to write a
one-paragraph `status-note.md`, report a result linking it and request completion. The harness
ran the schedule pass every 5 s instead of every 30 s.

- The schedule created a root task at its due time, not marked late. Its turn wrote the file,
  called `cab_report_result` and `cab_request_completion`, and ended `success`.
- The task was Done, filed under *Closed* by the operator API, its row showed on the Closed tab
  in Chromium, and its page showed the result summary.
- A second schedule passed its first schedule pass, then the schedule clock moved five minutes
  past its due time, as a stopped or sleeping service would find it. One run was created,
  marked late, and reached *Closed* with its result the same way.

## Mail triage routine

A second Claude agent became the built-in project's default agent (the project stays `strict`).
Its connector list was set with `profile.configure` to exactly
`mcp__claude_ai_Gmail__search_threads`, `mcp__claude_ai_Gmail__get_thread` and
`mcp__claude_ai_Gmail__create_draft`, and read back unchanged. A schedule told it to look at
at most 3 recent inbox threads, create one message item per thread that needs the operator, save
a draft reply for one of them, and report. Each item's own brief told its turn to call no
connector tool and report a result asking the operator to read the message.

The record keeps counts, tool names and outcomes only. It holds no sender, subject, quoted text,
draft text or link; the message items stayed in the disposable data directory and were removed
with it.

- **Attempt 1** read the inbox (`search_threads`, `get_thread`), judged that no thread needed the
  operator, created no item and saved no draft, then reported and completed. Nothing was sent or
  deleted. The prompt left that judgement to the agent, so attempt 2 told it to treat each thread
  it read as needing the operator.
- **Attempt 2** called `search_threads`, then `cab_create_task` three times, each with a message
  whose sender, link and text were set and whose source was "Gmail", then `create_draft` once,
  which ran without error. It reported and completed; the routine task was Done on *Closed*.
  The run reduced each item's link to whether it was set, so the record can't show that the
  three items carry three different threads, and nobody listed the links outside the harness.
  One item per thread is untested.
- Each message item was created beneath the routine task, ran its own turn, which called only
  `cab_report_result`, and stayed open in *Needs you*. The Needs you tab showed 3 items in
  Chromium and each item's page rendered its result.
- Every turn was offered all 31 Gmail connector tools, including send, trash and label tools.
  None of them was called, and no call to a tool outside the list was made, so cab's hook had
  nothing to refuse. Refusal of an unlisted tool was shown in
  [the connector record](2026-12-01-claude-login-connectors-live.md).
- Outside the harness, the agent running it listed the mailbox's drafts through the same Gmail
  connector, under the service user's session: none before attempt 1, none between the
  attempts and one after attempt 2. The harness JSON doesn't record this. The operator has deleted
  the draft. No tool that sends, trashes, labels or deletes ran in any turn.

## Haze coding task

A project linked `chrisbanes/haze` (`R_kgDOKlhejw`, default branch `main`) through a shallow
clone, since its history is about 4.5 GB, with `escalate-auto-review`, no code-host grants and
`gh:github.com` for reading change requests. A Claude agent was its default agent. The task,
created with no agent named, asked for one comment fix found by reading the repository ("a
issue" to "an issue" in `HazeSourceNode.android.kt`), delivered as a draft change request.

- The turn edited the line and committed it as the service user. Its push to
  `cab-qual-1816-432aab61` failed in the sandbox, then ran escalated, with Claude Code's
  classifier deciding: nothing reached the Inbox. `gh pr create --draft` and `gh pr view` ran
  escalated the same way.
- It registered the change request with `cab_register_pr`, reported a result and ended
  `success`. cab held [haze#1976](https://github.com/chrisbanes/haze/pull/1976) as open and
  draft, and the item was *In progress* in the API and in Chromium.
- The harness stopped the service and kept its data directory. The operator reviewed the change
  request, marked it ready and merged it at 22:36:11 UTC.
- The resumed run started a new service on the same data directory. cab read the change request
  as merged and completed the task with no further turn. The item was Done on *Closed* in the
  API and in Chromium. At run time the classifier didn't check the turn count. The recorded turn
  lists show it: the resume record keeps the phase-1 turn list and appends any turn the restarted
  service starts, and both records list the same single turn, at the same time. Re-classified
  offline under the current classifier, from the before-and-after counts taken from those lists,
  the cell is still proved. The JSON keeps the run-time outcomes.
- After the run, `gh pr view` and `gh pr diff` showed one line changed in one file, a single
  commit authored by the service user and a body with no attribution line. The harness JSON
  doesn't record this.

## Outcomes

Under the current classifier. The JSON keeps the run-time outcomes, where one combined cell,
"message items created, one per thread", read proved, although nothing in the record showed the
threads were distinct.

| Cell | Outcome |
| --- | --- |
| scheduled run on time, result in the Inbox | **proved** |
| missed time runs once, marked late | **proved** |
| agent's connector list set through the operator API | **proved** |
| scheduled triage turn read the mailbox | **proved** |
| message items created | **proved** (attempt 2) |
| one message item per thread | untested: no count of distinct threads was recorded |
| message items in Needs you | **proved** (attempt 2) |
| a draft saved through the connector | **proved** (attempt 2) |
| nothing sent or deleted | **proved** |
| agent pushed its own branch | **proved** |
| agent opened a draft change request | **proved** |
| agent registered it with `cab_register_pr` | **proved** |
| item In progress while the change request is open | **proved** |
| cab followed it to merge and the task completed | **proved** |

## Cleanup

Each part stopped its service and browser, released Claude's per-task temporary bases and
removed its root with the data directory, operator auth file and disposable clone. The Haze
root stayed between the two runs and was removed after the resume. The merged branch was
already deleted by Haze's delete-on-merge setting, and no change request on it was open. No
`cab-release-live-` root remains in `~/.cache`.

## Untested surfaces

- **The installed service.** Every part ran in-process with power supervision off. A turn under
  the installed LaunchAgent is shown in
  [the installed login record](2026-12-01-claude-login-installed-repeat-live.md); a schedule
  firing there, and sleep and wake ([#1829](https://github.com/chrisbanes/cab/issues/1829)),
  are not shown.
- **A real missed time.** The late run moved the schedule clock; no service was stopped or
  slept through a due time.
- **Codex.** Every turn ran on Claude. Codex connector grants are qualified separately in
  [the Codex connectors record](2026-12-01-codex-connectors-live.md); a Codex routine or Codex
  Haze delivery through the Inbox is not shown here. An agent push on Codex is shown in
  [the agent push record](2026-12-01-agent-push-escalation-live.md).
- **Review feedback, failed checks and a close without a merge** waking the agent. The change
  request merged with no feedback.
- **Operator actions from the UI.** Chromium read the Inbox and item pages; setup and decisions
  went through the operator API that the UI calls, not through UI forms.
- **The agent's judgement of what needs the operator.** With neutral instructions (attempt 1)
  the agent judged that no thread needed the operator and created nothing. Attempt 2's
  instructions told it to treat every thread it read as needing the operator. What is proved is
  that message items and a draft are created through the granted connector tools with nothing
  sent or deleted, not that the agent picks the right messages. No further triage run is planned
  for this release.
- **A message that tries to steer the triage agent.** The run read real mail, none of it
  adversarial.

## Accepted limits

- **A turn sees tools it cannot call.** All of the connector's tools are offered to the model; cab
  refuses an unlisted one before it runs.
- **The source clone was shallow.** The managed repository borrowed its objects, and the push
  needed no history beyond the base.
- **One host, one Claude Code version, one account, one repository.**

## Ready to replace the Haze prototype

cab ran Haze coding work end to end through the Inbox: an agent pushed, opened and registered
its change request, cab followed it to the merge, and the task completed. With the routines
above, it is ready to take over Haze work from the BB-based prototype for an operator who runs
it interactively on an awake Mac. Two things are still open: sleep and wake under the installed
service ([#1829](https://github.com/chrisbanes/cab/issues/1829)), with power supervision on,
which these runs turned off; and a schedule or change request observed by the installed service
rather than in-process. Retiring the prototype stays the operator's decision.

## Result

Passed. Each acceptance criterion of #1816 is shown, the triage criterion on its second
attempt. Untested within it: the agent's choice of which messages need the operator, and
that each message item is for a different thread.
