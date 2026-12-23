# Repository tasks: live run, 2026-12-23

A live check of [#2327](https://github.com/chrisbanes/cab/issues/2327) by the agent that built it.

- cab: built from `e9bd6af4`, whose server, web app and skills are the same in `c5409ecf`. Later
  commits were not run live. It was `serve` on a free loopback port with a new, empty data directory and
  `CAB_ASSISTANT_EVIDENCE_ISOLATION=1`. The installed cab was not touched.
- Repositories: two private throwaway ones, `cab-2327-throwaway-a` and `-b`.
- Leads: two real T3 Code threads on `claude-haiku-5-5`, runtime mode auto. Each folder held the
  `cab-lead` and `cab-task` skills and a `.mcp.json` naming `cab-assistant mcp` with a `read-write`
  credential. Both threads were settled afterwards.
- The operator's part (sign-in, Settings, every answer) was driven in Chromium with Playwright.

## What was shown

| Check | Result |
| --- | --- |
| A lead takes a task from start to merge | Lead 1 was asked to do issue #1. It added the task at 19:21:48 as working, moved it to reviewing with PR #2 at 19:22:05, asked to merge, moved it to merging at 19:24:44 and to done at 19:25:00. Each stage came from its own `cab_update_task` |
| The merge waits for the browser's answer | "Merge PR #2" was chosen in the signed-in browser. cab delivered the answer to the thread; the lead read it back with `cab_wait` by the question's id, checked the head commit was the one it asked about, and merged at 19:24:56 |
| The calling thread | `T3CODE_THREAD_ID` reached the MCP server in both threads, so each change is recorded with its thread and `yourThread` was right |
| A fresh lead carries on from cab alone | Lead 1 opened PR #3 and stopped. Settings then named lead 2, a new thread told only which repository it leads and to pick up what was under way. It found the task and PR #3 in cab, reviewed the change, asked, read the answer back and merged at 19:29:25 |
| No ledger or task state file | Afterwards the two threads' folders held only the setup files above and a clone; the repository held only `README.md` |
| A second repository | Its task showed in the same list, and the filter separated the two |
| A question about no task | OpenBot's question showed under Needs you beside the lead's, and its answer was read back with `ask --wait`. With both repositories removed, Today had no filter or task sections and another question went the same way |
| Remove and restore | Both repositories were removed, then added again by name: all three tasks came back |
| An agent changing a repository | `POST /repositories`, `/repositories/{id}` and `/repositories/{id}/remove` with the lead's credential: `403` each. `GET /repositories`: `200` |
| `gh` and `t3` failing | With both commands set to one that fails, Today said it couldn't check the lead, the pull request or the thread |

## Seen in the run

- For up to 30 seconds after a merge, cab may still show the pull request as not merged: it reads
  GitHub again only then. Lead 1 saw this in the reply to its last update.
- Lead 1 added its second task only once the pull request was open, so that task's history starts at
  reviewing.
- Both leads did the work in their own thread, as told. Handing a task to another thread was not run.

## Shown by automated tests, not here

- The quiet warning after 60 minutes, and its absence while any thread is active or can't be read
  (`repositories-api.test.ts`, with a test clock and fake commands).
- The push alert for a question about no task, with and without repositories (the same file): no
  browser in this run had alerts on.

## Screenshots

| | |
| --- | --- |
| [Today, desktop](list-desktop.png) | [Today, phone width](list-phone.png) |
| [A task, desktop](task-desktop.png) | [A task, phone width](task-phone.png) |
| [Finished today](list-finished.png) | [Filtered to the second repository](filter-b.png) |
| [`gh` and `t3` failing](couldnt-check.png) | |
