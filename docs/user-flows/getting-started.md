# Getting started

**Status:** implemented.

## Goal

After the first sign-in, the operator always knows the next step to a running task,
and each step opens the screen that completes it.

## Entry points

- The Inbox's Needs you tab, the home page, until a task starts a turn; the card then
  stands in place of the request queue, below the pinned problems and the tabs.
- Account menu → Getting started (`/getting-started`), until it is dismissed.

## Checklist

Each row is derived from current service state on every read; there is no stored
wizard progress. A row shows Done, Next or Needs attention, with one action.

| Row               | Done when                                                                          | Action                                                                                                        |
| ----------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Runtime           | The Codex login is readable by the service ([readiness check](readiness-check.md)) | Open readiness check                                                                                          |
| GitHub            | A discovery credential is configured and readable                                  | Set discovery credential, or Discovery settings when done                                                     |
| Project           | An enabled project has a lead agent that is not revoked                          | Create project; **Choose a lead** for an enabled project without one; **Resume** when every project is paused |
| First task        | A task has started a turn                                                          | Create item ([first task](first-task.md)); unavailable until a project exists                                 |
| Claude (optional) | Native Claude subscription login is available and `claude` is on the service `PATH`         | [Add Claude](claude-runtime.md); Open readiness check when `claude` is not runnable                           |

- Only the first incomplete required row is primary; the rest are secondary.
- GitHub is optional for a repository-free project: the row says so and never blocks
  the Project row. It is informational and links to Settings → GitHub discovery. The one-click
  **Use GitHub CLI login (@account)** is offered in [project setup](project-setup.md)
  step 3 (the first-run path) and, separately, on the Settings GitHub discovery
  credential row and the Settings → Readiness GitHub discovery row
  ([readiness check](readiness-check.md)).
- Settings actions open their own section page, so no two rows open the same place:
  `/settings/readiness`, `/settings/github-discovery`,
  `/settings/readiness#readiness-claude-executable` and `/settings/runtime#add-claude`.
- Create item is shown but unavailable while no project exists: it stays focusable
  and its reason ("Needs a project first.") is announced.
- A required row (Runtime, Project, First task) that is not done
  shows Needs attention when a later required row is done or a turn has started;
  otherwise the first shows Next and the rest Not started.
- The summary counts the three required rows ("1 of 3 required steps done").
- The checklist leaves the Inbox after the first task starts a turn, including on
  return to the Inbox, reload or another session; Needs you then shows the request
  queue, with only the rows that need attention above the pinned problems on every tab.
  The account-menu entry remains until the operator dismisses it from the
  checklist page.

## Recovery

- A row that regresses (native login expired) returns to Needs attention
  on the Inbox even after dismissal, because it reflects current state.
- Dismissal is per installation and can be undone from the account menu (Show
  getting started) or the checklist page.

## Out of scope

Install and service start; see [readiness check](readiness-check.md).
