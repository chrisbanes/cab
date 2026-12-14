# Orchestrate

This file binds the `orchestrate` skill's repository bot to cab. Anything not set
here uses the skill defaults: task source is user messages in the lead thread plus
the board intake below, 3 slots, default review checks, done is a verified merged PR.
Verify the Project metadata and merge requirements against live GitHub before use.

## Tracker

- Provider: `github`

## Code host

- Provider: `github`

## Repository

- Host: `github.com`
- Repository: `chrisbanes/cab`
- Default branch: `main`
- Base branch: `main`

## Scope

- Type: `project`
- URL: `https://github.com/users/chrisbanes/projects/6`

## Project

- Owner: `chrisbanes`
- Number: `6`
- URL: `https://github.com/users/chrisbanes/projects/6`
- Node ID: `PVT_kwHOAAN4ns4BatgH`
- Filter: `none`

## People

- Chris's GitHub login: `chrisbanes`
- Bot GitHub login: `chrisbanes` (the bot acts through Chris's own account)

## Status

- Field name: `Status`
- Field ID: `PVTSSF_lAHOAAN4ns4BatgHzhVjFtY`
- Todo role: `Todo` (`cc2b7773`)
- In Progress role: `In progress` (`47fc9ee4`)
- Done role: `Done` (`98236657`)
- Extra option: `In review` (`df73e18b`), outside the skill's roles. The bot never
  sets it. An item in `In review` is not eligible for board intake; only `Todo` is.
  For a row the bot has claimed, treat `In review` as the In Progress role (the
  claim stands; Project automation may move linked items there) and sync to `Done`
  or `Todo` by the normal rules.

These four options are this board's supported schema. It is not the legacy
five-column schema (no `Backlog` or `Ready to implement`), and `In progress` here is
the mapped In Progress role, not a legacy signal.

## Priority

- Field name: `Priority`
- Field ID: `PVTSSF_lAHOAAN4ns4BatgHzhVjFxQ`
- Options in descending order:
  1. `P0`: `79628723`
  2. `P1`: `0a877460`
  3. `P2`: `da944a9c`
  4. `P3`: `23871b8a`

## Labels

- Readiness label: `ready-for-agent` (`LA_kwDORzdwYM8AAAACuAxOjw`)
- Human-work label: `ready-for-human` (`LA_kwDORzdwYM8AAAACuAxOsQ`)
- Epic label: `epic` (`LA_kwDORzdwYM8AAAACuWX7NA`)
- Needs-triage label: `needs-triage`

## Label authority

The bot's GitHub identity is `chrisbanes`, so a `ready-for-agent` label the bot
applied is indistinguishable from one Chris applied. Therefore:

- The bot never applies, re-applies or removes `ready-for-agent`. When Chris asks in
  the lead thread to start an issue, the chat message is the authority and the
  label stays off.
- Workers and task leads never touch labels.
- Login alone cannot distinguish the bot from Chris, and GitHub apps acting for
  Chris also appear as actor `chrisbanes` (a `ready-for-agent` label event can have
  actor `chrisbanes` with `performed_via_github_app` set to another app). The
  skill's label-authority checks still apply in full: actor login, null
  `performed_via_github_app` on the REST timeline, and no matching bot label write
  in the ledger.
- Label authority is an intent signal, not a security boundary: any agent or tool
  using Chris's token could forge it.
- A `ready-for-agent` label on a historical T01–T12 ticket does not authorize
  implementing the retired BB path. Before admitting one, reconcile its live scope
  and capability dependencies with the [delivery issues](https://github.com/chrisbanes/cab/issues/1799),
  which own scope, sequencing and completion criteria.

## Merge Policy

- Method: `squash`
- Issue closure: `closing-keyword`
- Required reviews: `none`
- Required checks: Resolve from the target branch's live protection rules and
  rulesets; do not assume. The ruleset on `main` currently requires `check`.
- Done automation: `set-status`
- Automation description: Project workflows `Item closed` and `Pull request merged`
  are enabled; a merged-and-closed issue moves from `In progress` to `Done`
  through `github-project-automation`. The `Auto-archive items` workflow is also
  enabled and may archive Done items later; the controller relies only on the
  immediate move to `Done`.

## Escalation

This overrides the skill's per-merge ask; every other escalation default stays, except
as [Review rounds](#review-rounds) sets out. The
bot does not ask Chris before each merge of a PR it orchestrated. Chris's standing
merge grant, given in the current lead thread and verified there as Chris's own
original message, authorizes the bot to merge an orchestrated task PR at its verified
reviewed head once every gate passes: the independent reviewer's `ship` at that
exact head, required checks green, the Codex review gate below, and no open hold.
The grant belongs to the lead thread it was given in: a replacement lead thread
needs a new grant from Chris. PRs the bot did not orchestrate, such as Renovate
updates, still need Chris's explicit ask for each merge.

## Merge gate

In addition to the skill's merge gates (the standing grant in Escalation, required
checks, independent `ship`), merge a cab PR only after the Codex connector review
has landed for the PR's current head SHA. It has landed only when either:

- a submitted PR review by `chatgpt-codex-connector[bot]` has `commit_id` equal to
  the current head SHA; or
- that bot's summary comment (beginning `<!-- codex-pull-request-review-summary -->`)
  carries a `codex-review-state` whose `code_review.commit_sha` equals the current
  head SHA and whose `code_review.status` is `completed`.

The summary comment exists while a review is still running and is reused across
heads, so its presence alone does not count. Unresolved findings are review feedback
the worker fixes, or the bot or Chris decides, before the head counts as ready.

Fallback: the 30-minute clock starts once independent `ship` and green required
checks are both verified for that head SHA; a new head restarts the clock. After 30
minutes without a landed Codex review, the bot may merge without it. The fallback
waives only the Codex review, never the other merge gates.

## Review rounds

These extend the skill's review and tie-break rules, including Chris's rule that a
tie-breaker decides after three counted rounds without `ship`.

- If the fresh round that follows a tie-break decision is still `fix-first`, the bot
  may allow one more bounded round rather than releasing with deferrals, rethinking or
  asking Chris. It names the fixes, an exit rule and a fallback, and records the
  decision in the ledger. It asks Chris only if that round fails, or if a fix would
  change scope or a guarantee.
- A finding that predates the PR and isn't a regression the PR introduced doesn't
  block the merge. The reviewer defers it as non-blocking, so the head can still get
  `ship`. The task lead proposes a follow-up only for a real user-visible bug, data loss,
  or a security/privacy leak; drop test-coverage nits, CSS-ordering nits, and hypothetical
  micro-races on pre-release code. The bot files qualifying proposals as `needs-triage`
  issues under the skill's follow-ups workflow, through the follow-up grant Chris gave in
  the lead thread and verified there as his own message. A replacement lead thread needs a
  new grant. An unresolved Codex connector finding at the final head still needs a fix, or
  a decision from the bot or Chris.
- **Intake priority and idle slots:** Focus slots on prioritized feature work (`P0`/`P1`,
  and `P2` features/blockers). Do not backfill empty slots with `P3` defensive cleanup or
  test-hardening tasks—idle slots are fine—and never let a `P2`/`P3` defensive fix hold a
  `P1` feature's `go`.

## Shared files

- Tasks run at the same time only when their refined paths are disjoint. When paths
  overlap, the bot holds the later task's `go` until the earlier one merges or is abandoned,
  then sends a fresh base.
- Edits to different sections of shared documentation (`docs/design/assistant-api.md`,
  `README.md`, `CONTEXT.md`) don't count as overlap. Whichever PR merges second rebases
  the doc.
- A worker creates no shipped file before its path is approved. If one appears
  early, the bot approves it after the fact only when no other active task's
  refined paths include it. Otherwise the worker reverts it and the task lead
  requests the path.
