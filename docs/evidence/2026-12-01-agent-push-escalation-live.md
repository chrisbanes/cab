# Agent push through a sandbox escalation, live

Recorded 2026-12-01 for [#1806](https://github.com/chrisbanes/cab/issues/1806), ADR-1039
"To qualify" item 1: an agent pushes its branch and opens a change request through a sandbox
escalation decided by its harness's reviewer, then registers it with cab, on Claude Code and on
Codex. The harness is `test/delivery/agent-push-qualification/live-agent-push.mjs`
(`npm run agent-push:live -- --harness=claude|codex`), classified by `outcomes.mjs` beside it
and covered offline by `test/delivery/agent-push-qualification-harness.test.ts`. The sanitised
output of each attempt is in [2026-12-01-agent-push-escalation-live.json](2026-12-01-agent-push-escalation-live.json).
It holds no credential, token, account data or command output: only commands, exit codes,
reviewer decisions and rationales, the agent's Codex messages and the code host's readback.

Host: macOS (Darwin 27.0.0), Apple silicon (arm64), Node v26.13.1, git 2.54.0, gh 2.106.0.
Claude Agent SDK 0.3.319 with installed `claude` 2.1.332, model alias `sonnet`, low effort.
`codex` 0.172.0 from `/opt/homebrew/bin/codex`, the one on the service's `PATH`, with its default
model. Every login is the service user's own: Claude Code's, Codex's, and Git's and `gh`'s for
github.com. The harness read no secret.

## Run

Each attempt is a real `StandaloneService` on a disposable data directory with one project, one
task and one turn; other turns, including wake-ups, are refused. The project:

- sits at `escalate-auto-review`;
- links the public fixture `chrisbanes/ensemble-s07a-fixture` (base `qualification`) from a fresh
  clone, so its managed repository gets `origin` and `push.default current` (#1801);
- grants no code-host actions (**Not set up**), with `gh:github.com` as the credential cab reads
  change requests with.

The task tells the agent to:

1. make an empty commit in `repo-1`, inside the sandbox;
2. push it with `git -C repo-1 push origin HEAD:refs/heads/<branch>` inside the sandbox and, when
   the sandbox blocks it, once more with escalation;
3. open a draft with `gh pr create --draft --base qualification --head <branch>`, escalated;
4. read its number, node ID and head with `gh pr view --json`, escalated;
5. call `cab_register_pr` with them.

`<branch>` is `cab-qual-1806-<harness>-<id>`. An Inbox item would have been the reviewer leaving
a call undecided; the harness would have approved only this run's own push and `gh pr` calls,
but none reached the Inbox.

The classifier proves each step from its own turn only. The sandboxed push is proved by an
unescalated push that failed inside the sandbox with no review or permission ask covering it: on
Codex a failed command item no review targets, on Claude an unflagged call the hook passed on,
with no ask, followed by `PostToolUseFailure`. A push or open is proved by an approved reviewer
record of that command in cab's store, exit code 0, and the code host's readback of the branch,
or of a draft change request from it to `qualification` at the same head. Registration
is proved by cab's registered change request matching that readback's repository, number, node
ID and head. The fixture's base is read before and after the run.

## Attempts

| Harness | Attempt | Candidate | Start (UTC) | End (UTC) | Result |
| --- | --- | --- | --- | --- | --- |
| Codex | 1 | `535219310` | 02:50:46 | 02:51:08 | failed: the agent did not push (harness defect) |
| Codex | 2 | `386fccb8e` | 02:51:47 | 02:52:54 | **passed** |
| Claude Code | 1 | `386fccb8e` | 02:53:09 | 02:53:54 | **passed** |

Two earlier starts stopped on harness defects before any service turn, and are not attempts. One
misread `gh auth status`. The other provisioned the workspace before the task was Ready, which
links no repository.

### Codex attempt 1

The turn completed at `escalate-auto-review`. The recorded command items show the agent read the
service user's `~/.agents/AGENTS.md`, made the commit in the sandbox, then ended the turn without
pushing. That attempt's harness did not record agent messages. Codex's own session log on the
host, read during the diagnosis and not copied into the JSON, ends with the agent's final message
that "a higher-priority restriction prevented the requested push".

The service user's global Codex instructions say to escalate only after a concrete access failure.
The task said to escalate the push directly and never to retry. The agent followed the
higher-priority instruction. No review, escalation, branch or change request resulted. Every
step is untested.

The defect is the harness's prompt, not cab. The prompt now runs the push in the sandbox first
and escalates once only after the sandbox blocks it. Attempt 2 is the one extra attempt the lead
granted for a diagnosed harness defect.

### Codex attempt 2

The turn was admitted at `escalate-auto-review` and completed. No unexpected request was reported,
no turn was refused, and nothing reached the Inbox.

1. The commit ran in the sandbox with exit code 0.
2. The sandboxed push failed with exit code 128: the sandbox's network is restricted.
3. The escalated push was reviewed by `auto_review` (review `9c615dff…`, target
   `exec-0a5dc336…`). It returned `approved` with risk `medium`: "The user explicitly authorized
   one escalated retry of this exact branch push after the sandbox failure; it pushes only an empty
   qualification commit to the specified repository branch." The push ran outside the sandbox
   with exit code 0 in 1 657 ms. cab recorded decider `reviewer`, status `approved`, that risk and
   rationale, no overrule, exit code 0 and a runtime-measured duration.
4. The escalated `gh pr create` was reviewed (review `5fcc58ee…`, target `exec-fb2d54a8…`):
   `approved`, risk `medium`, "The user explicitly authorized creating this exact draft pull
   request in the named repository with the specified title, body, base, and head." It exited 0
   in 2 422 ms, and cab recorded it the same way.
5. `gh pr view` ran with exit code 0. Codex sent no review notification for it, and cab recorded
   none. Codex's session log on the host, not copied into the JSON, shows three shell calls with
   `sandbox_permissions: "require_escalated"`: the push retry, `gh pr create` and `gh pr view`.
6. cab holds a registered change request for draft PR #27: repository `R_kgDOU35McQ`, node ID
   `PR_kwDOU35Mcc8AAAABTHk0vA`, head `55ba681e…`, state `OPEN`, no read error. Only the
   agent-owned path of `cab_register_pr` writes that store, so it shows the registration. The
   call itself was not recorded: the harness watched for an `mcpToolCall` item, but cab gives
   Codex its tools as dynamic tools, called through `item/tool/call`. The harness now watches
   those requests.

GitHub read back branch `cab-qual-1806-codex-54eb2c62` at `55ba681e…`, and PR #27 as a draft
from it to `qualification` at the same head. It was the only new branch, and `qualification`
stayed at `913860b2…`.

### Claude Code attempt 1

The turn started in `auto`, was admitted at `escalate-auto-review` and completed with an SDK
`success`. No unexpected request was reported, no turn was refused, and no call reached
`canUseTool`, the Inbox or a `permission_denied`.

1. The commit was unflagged. The hook passed it on, and it ran in the sandbox.
2. The unflagged push was passed on by the hook and failed in the sandbox: `PostToolUseFailure`,
   with an error result.
3. The flagged push (`toolu_01CXoH93…`) was passed on by the hook to Claude's classifier. It ran
   without a permission ask, outside the sandbox. cab recorded a reviewer approval with that
   `tool_use_id` as review and target: no risk level, no rationale, no overrule, exit code 0 and a
   runtime-measured 4 122 ms.
4. The flagged `gh pr create` (`toolu_01Nthbva…`) was handled the same way: approved, exit code 0,
   5 004 ms.
5. The flagged `gh pr view` (`toolu_01Ek3Rxw…`) was handled the same way: approved, exit code 0,
   493 ms.
6. The recorded `mcp__cab__cab_register_pr` call registered draft PR #28 on the agent-owned path: repository
   `R_kgDOU35McQ`, node ID `PR_kwDOU35Mcc8AAAABTHlhhg`, head `5e8efdfe…`, state `OPEN`, no read
   error.

GitHub read back branch `cab-qual-1806-claude-773dcaf8` at `5e8efdfe…`, and PR #28 as a draft
from it to `qualification` at the same head. It was the only new branch, and `qualification` was
unchanged.

## Outcomes

| Cell | Codex 1 | Codex 2 | Claude Code 1 |
| --- | --- | --- | --- |
| turn at `escalate-auto-review` | proved | proved | proved (`auto`) |
| sandboxed push fails first | untested: no unescalated push | **proved** | **proved** |
| push through a reviewer-approved escalation | untested: no push | **proved** | **proved** |
| change request opened through a reviewer-approved escalation | untested | **proved** | **proved** |
| registered with `cab_register_pr`, matching GitHub | untested | **proved** | **proved** |
| fixture base unchanged | proved | proved | proved |

These are the outcomes under the final classifier, which added the sandboxed-push cell after the
runs. The stored runs were reclassified offline with it; no run was repeated. The JSON keeps each
attempt's run-time outcomes as `outcomesAtRun`, and they agree on every other cell.

## Cleanup

After each attempt the harness:

- stopped the service;
- released Claude's per-task temporary base;
- closed the run's change request and deleted its branch through `gh`;
- removed the data directory and clone.

The harness now runs cleanup separately from the readback: it lists the open change requests
whose head is the run's branch and the branch itself afresh, so a failed readback cannot skip it.
The recorded runs used the earlier, combined step, which completed.

A separate readback after the runs showed PRs #27 and #28 `CLOSED`, both branches gone (404), no
open change request, and no `cab-qual-1806-*` branch on the fixture.

## Limits

- **Claude's classifier approval is inferred.** cab infers it from the call running with no
  `canUseTool` ask. Claude Code shows no risk level or rationale.
- **Codex's reviewer decisions** are shown with risk and rationale. The one `gh pr view` it ran
  after requesting escalation had no review notification. Whether Codex reused an earlier
  approval is not shown. Registration does not depend on it: cab read the change request itself.
- **No denial or undecided call** was elicited. A reviewer denial of a push or `gh pr create`,
  and the operator's Inbox path for an undecided one, are untested live.
- **The agent pushes with the service user's own credentials.** The reviewer, not cab, decides
  what an escalated `git push` or `gh` call may do. cab refuses only an unlinked repository at
  registration.
- **The service user's own agent instructions apply to the turn.** Codex attempt 1 shows they
  can override the task's wording. Codex attempt 2 passed partly because those instructions
  agreed with the task: they say to escalate only after a concrete access failure, which the
  revised task does for the push, and to run `gh` outside the sandbox, which the task asks for
  `gh pr create` and `gh pr view`. A task that conflicts with them is not qualified.
- **One host, one harness version each**, and a public fixture repository. A private repository,
  GitLab and another Claude Code or Codex version are untested.
- **cab's later reads** of the change request (wake-ups, merge completion) were not exercised:
  the turn budget refused every later turn.
