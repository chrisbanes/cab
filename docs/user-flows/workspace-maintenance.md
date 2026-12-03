# Workspace maintenance

**Status:** built. The task page's Remove workspace… action and
`cab task workspace-remove` remove a done or cancelled task's workspace, and the task
page and `cab task show` show the latest removal and trim records. The automatic
maintenance pass trims and removes under the installation limits and raises one Inbox
item when it cannot meet them. Manual removal is covered by
`test/operator/operator-task-workspace-remove-browser.test.ts` at 1366 × 900 and
390 × 844, and the Inbox item by
`test/operator/operator-workspace-maintenance-browser.test.ts` at 1366 × 900.

## Goal

The operator frees a finished task's disk space without losing its delivered work,
and can later see when and why a workspace was removed or trimmed.

## Entry points

- Task header: Remove workspace… beside Edit item… from 760px; in Item actions on a
  phone. Offered while a done or cancelled task has a workspace that is not removed.
- Operator CLI: `cab task workspace-remove TASK_ID [--discard-unpushed REPOSITORY=HEAD ...] [--request-id UUID]`.
- Records: Item details on Overview (Workspace), `cab task show TASK_ID` or
  `cab task get TASK_ID`.
- Automatic: the Inbox's Workspace maintenance item, pinned above the Inbox tabs, a
  browser notification once per
  active episode, and `cab inbox list`.

## Steps

1. Remove workspace… opens one confirmation on Cancel. It lists what goes (each
   repository's worktree with its ignored files, scratch, other workspace-root files and
   the Claude temporary directory) and what stays (the branches the agent pushed, its
   change requests, results and conversations), and says removal cannot be undone.
   Escape or Cancel returns to the action.
2. Remove workspace sends the command for the workspace the dialog was opened for. cab
   pushes nothing: it checks again that each repository's work is held by a change
   request the agent pushed and registered, or is still at its base, and only then
   deletes.
3. If committed work no registered change request holds remains, the dialog lists each
   such repository with its full HEAD and offers Discard unpushed work and remove, which
   deletes exactly the listed work; Cancel keeps the workspace. A repository with no
   recorded base commit is never offered a discard. The CLI refusal prints the exact
   `--discard-unpushed` command.
4. On success the dialog says the workspace was removed and Close returns focus to the
   header. Item details shows "Workspace removed TIME (manual)" with each repository's
   pushed branch and commit, "no task commits beyond" its base, or the discarded HEAD. Files and Changes say
   the workspace was removed; results and the conversation stay readable.
5. A later turn, or a reopened task, gets a new workspace at each repository's recorded
   commit. The removal record stays.

## Budget

| Entry point | Interactions to removal | First screen must show |
| --- | --- | --- |
| Task header (desktop) | 2 (Remove workspace…, Remove workspace) | what goes, what stays and that it cannot be undone |
| Item actions (phone) | 3 (Item actions, Remove workspace…, Remove workspace) | the same confirmation |

The operator CLI is outside the budget: it has no screens.

## Recovery

- A refusal keeps the dialog open with cab's reason, such as uncommitted work, unsettled
  execution or unpushed work; nothing is deleted. Review current state closes it.
  Unpushed work is discarded only with the listed discard; there is no other force.
- A lost reply keeps the exact request: Check whether it saved sends the same key, and
  the service returns the original receipt without deleting anything again. The CLI
  reads a reused key back with `operation get` before sending.
- A confirmation left open while the task got a new workspace names the old one, and the
  service refuses it; the new workspace is untouched.
- A trim that stopped part way (a crash, a cancelled shutdown or an unreadable file)
  blocks nothing: the next turn is told some ignored or scratch files may be gone, and a
  later trim or removal runs normally.
- A removal that stopped part way stays held with its operation ID and is not retried.
  The task shows "Workspace maintenance in progress" and cannot run, the workspace shows
  as held, Remove workspace refuses because the workspace is held (a retry of the same
  request names the operation), and the Inbox item lists it once its retention has
  passed. cab has no command that reconciles it;
  this is a known limit, and the workspace and its journal need inspecting by hand.

## Automatic maintenance

The service applies the four installation limits
([configuration](../operations/standalone-macos.md#workspace-maintenance-configuration))
without an operator step: it trims a workspace after the idle limit, removes a done or
cancelled task's workspace after its delivered or merged retention, and over the disk
cap trims and then removes eligible workspaces oldest idle first. Records show the
trigger: "Trimmed TIME (idle limit)" or "Workspace removed TIME (delivered retention)".

When usage stays over the cap after a pass, a workspace past its retention was
refused, or a done or cancelled workspace's retention time predates cab's records and its
project is writable, the Inbox has one Workspace maintenance item:

1. The queue lists it under Intervention with what is unresolved, such as "Task
   workspaces use 12.3 GB, over the 10.0 GB disk limit". A project filter hides it.
2. Selecting it lists the blocking workspaces in up to three groups, Over the disk
   limit, Past retention, not removed, and Retention time unknown, kept, each by task and
   project with cab's reason, such as uncommitted work or unsettled execution. Retention
   never removes a workspace of unknown retention time; the group says to remove each
   with Remove workspace… on its task page, and `cab inbox list` names
   `cab task workspace-remove TASK_ID`.
3. A task link opens that task's page only; Back returns to the item with the Inbox
   filter and other drafts as they were. After a refusal, cab waits before trying the
   same workspace again: from 5 minutes, doubling to an hour, unless the task, its
   delivery policy, a turn or a push changes first. Each such workspace shows "Next
   automatic retry TIME" and **Retry now**, which asks the next pass to try it again
   at once, ignoring the wait; the pass still checks everything from current facts, and
   a new refusal waits 5 minutes again. `cab inbox list` shows the same time, and
   `cab task workspace-maintenance-retry TASK_ID` does the same. Removing the workspace
   by hand acts at once.
4. The next pass refreshes the same item. Once usage is within the limit, no expired
   workspace is refused and every workspace of unknown retention time is removed, it
   resolves; it cannot be dismissed. A recurrence
   brings the same item back, with one new notification.

## Disk use

To see where the space goes, the operator selects Measure disk use under Workspace disk
use in Settings › Runtime & recovery, or runs `cab workspace list`. cab measures each
item's workspace then, with or without a disk cap, and never when the page loads. Each
workspace shows its item (linked), size and how long ago its last turn ended, then the
total of the measured sizes. A workspace still being measured after 2 seconds shows
Measuring…, and Measure again (or rerunning the command) shows its size once the
measurement finishes; one that could not be measured shows Unknown. The total leaves
both out and says how many. Measuring never trims or removes anything. Covered by
`test/operator/operator-workspace-disk-use-browser.test.ts` at 1366 × 900 and
`test/operator/operator-cli-workspace-disk-use.test.ts`.
