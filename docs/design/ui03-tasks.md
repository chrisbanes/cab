# UI03 task views and composer

The React operator provides the Inbox home page at `/inbox`, the `/projects/:id`
List/Board views and the `/tasks/new` composer. `/` and `/tasks` open the Inbox. One
complete task list aggregate feeds the Inbox's In progress and Closed tabs, the tab counts
and the project presentations with their shared URL filters. Rows and cards open the task
workspace at `/tasks/:id`. Project controls, local task configuration, Runtime and
Coordination remain reachable at their retained destinations.

## Inbox home page

The Inbox lists every task, called an item in the interface, under Needs you, In progress
or Closed. Each task list summary carries `inboxTab`, which the service computes with
`inboxTab` in `src/operator/attention.ts`: `needs-you` while the task has an actionable Inbox
episode (a question, including an answer cab is still delivering, an approval, a result
review or an intervention), the same requests the Inbox lists; otherwise `in-progress` for an
open task and `closed` for a done or cancelled one. A task list read's first page reconciles
the episodes first, as the Inbox read does. Needs you reuses the request queue and request
pane, grouped by item: one row per item led by its first request in queue order, the item's
other requests listed in the pane, Previous/Next and J/K moving between items, and Dismiss
and Restore sending the existing per-request command for each of the item's requests, each
with its own key for a retry. Deep links still select one request. In progress and Closed
list the task list rows of their tab.
The tab is the `tab` query parameter, and each tab shows its item count from the task list.
The tabs follow the ARIA tabs pattern with a roving tab stop; the chosen tab keeps focus
when its panel replaces the previous one. Runtime and workspace maintenance items are
pinned above the tabs: on Needs you they select their detail in place, elsewhere they link
to it, and they leave the queue and its J/K order. Until a task starts a turn, unless an
item already needs the operator or a request is linked, Needs you shows the
getting-started card instead of the queue; afterwards its rows that need attention sit
above the pinned problems on every tab.

The [operator interface requirements](../SPEC.md#operator-interface-and-human-requests)
call for evidence-backed next actors, separate attention and work state, and
progressive composer disclosure. The composer leads
with project, title and outcome; one Optional settings panel (context, reference
links, assignee and dependencies) shows a chip per supplied value or the error
count when collapsed. Beside the fields, "If you create it now" says Starts now
or Will wait with numbered reasons, above an "Inherited from <project>" panel,
and a sticky bar separates on-device input from Save draft and Create and start.
The board mapping and command/admission contracts are unchanged by the composer.

## Creation and admission

`task.create` accepts optional unique same-project `blockerTaskIds` (maximum 128) and `initialAssignment: {assignmentId, profileId}`. Its one outer transaction reuses private dependency and assignment policy before committing the original receipt and waking admission. Invalid agent/project/edge policy rolls the entire creation back. An explicit permitted active assignee replaces the default agent for the first turn; admission still enforces project configuration, pause, capacity, dependency, Stop and ownership holds. Assignment result accountability remains with the retained task lead.

Omitted optional fields remain omitted in canonical payload hashes. Explicit `[]` is a different command payload. Matching retries replay the original receipt before current version/agent policy, including after restart or a post-commit wakeup failure. Only domain policy failures from a rolled-back command are definite rejections; notification failures after commit, including typed policy errors from coordination wakeup, remain unknown until exact receipt reconciliation. A receipt establishes a saved draft (`ready=false`) or Ready task (`ready=true`), never execution. The receipt view reads actual execution and exposes Refresh execution; an unsuccessful read does not invalidate confirmed creation.

The composer accepts a title, substantial desired outcome, optional context, up to 32 HTTP(S) reference links, a permitted assignee and existing same-project dependencies. Fixed labelled sections append context and passive links to the existing outcome, within its 16,000-character bound; a note states the bound once the combined brief reaches 14,400 characters. References trigger no fetch and confer no repository access. Imported tasks use source-owned read-only title/outcome/readiness in the retained detail; the composer creates local tasks only.

## Curated read contracts

Authenticated `GET /api/operator/task-list?limit=100&cursor=<task UUID>` supplies strict pages of at most 100 curated task summaries. Unknown/duplicate parameters, invalid limits/cursors and unknown cursor identities fail the read. The producer reads at most 10,001 ordered task/project identities and rejects catalogs above 10,000. SHA-256 over ordered identity pairs detects membership changes between pages. This is not an immutable observation snapshot: execution and provider observations can span time.

The client rejects malformed pages, changed fingerprints, duplicate/nonadvancing identity or cursor, overflow and a continued 100th page. Only a complete aggregate replaces prior data; failed refresh retains the previous aggregate with an explicit stale message. Cancellation prevents obsolete reads from publishing. Project, state, source, readiness, search and List/Board mode survive URL navigation, Back/Forward and reload. Navigation issues no domain command.

`GET /api/operator/projects/:id/composer-options` projects the current safe project lead, active permitted agents, existing same-project dependency candidates and capacity observations. Project switching clears selections and aborts obsolete options. The server validates policy again at submission, so a revoked choice fails atomically while input remains editable.

Projections reuse global retained-revision and task-specific private exclusions, bounded installation-wide at 4096 revision lookups, 4096 distinct values and 16 MiB; past that the read fails with `503 redaction-limit` rather than omitting prose. Task prose is withheld when that task's own retained turn requests or recovery identities exceed 128 (each counted separately); other tasks' history never counts, and the 128-assignment and 400-binding bounds are unchanged. Other unavailable privacy context omits prose while retaining safe identities/status. Task lead uses the retained same-task/project binding and its captured agent revision/name; only an absent binding falls back to the current configured project lead. Renaming/reconfiguring a project does not change that task identity or result recipient.

## Attention and Board

Attention derives from open questions/approvals, pending result review requests, unresolved result destinations, current-version rejected completion, actual unresolved execution uncertainty, and current-version lead review without an assignment. Current intervention labels appear on the same shared Inbox and project List/Board rows and cards, including terminal cards; uncertainty is deduplicated when multiple current facts describe it. Historical fallback alone is not urgent. A normal Stop observation belongs in Work; actual underlying uncertainty or a current action request remains attention even when execution displays Stopping. Dependency, capacity and project-pause waits are progress.

Column priority is Stopping, Uncertain, Running/Starting, Done, Cancelled, Paused, Draft, Waiting, Ready. Ready-but-blocked stays Ready and appears in Waiting with its reason. Selected and queued are explicit observations. Source status never determines grouping, with one exception: a task closed on GitHub without its own delivery (`source.closure: held`) is Paused, never Draft, Waiting or Ready, with the reason "Held · closed on GitHub". A task completed by provider closure (`source.closure: completed`) is Done with the fact "Closed on GitHub, not delivered by cab"; List, Board, detail (`Held · closed on GitHub`, `Done · closed on GitHub`), the HTML fallback and the CLI all render that one field. An imported open Draft task whose project's readiness rule it does not meet (`source.readiness.outcome: unmet`) reads ``Not Ready: needs label `ready` `` (any-mode: ``needs any of …``) instead of "Draft: not Ready", and detail reads ``Draft · needs label `ready` ``; the reason implies nothing about admission once met. An open GitHub blocker imported as a task in the same project reads `Waiting on <title> (<owner/repo#n>)` and links to that task; any other blocker, or one whose title the exclusions withhold, reads "Waiting on a GitHub dependency". Terminal cards retain domain/readiness, current intervention and execution facts while omitting inapplicable prospective admission/capacity reasons. Capacity observations use each project’s effective override (above or below the default), shared by catalog cards and composer options. Task-read freshness uses one plain observation range. Named keyboard controls expose every column: on a phone, column tabs with name and count wrap in their own row, and choosing one shows that column; no drag mutation is provided.

## Same-tab recovery

`cab.ui03.composer.v1` stores only versioned unfinished input or unknown input plus the exact frozen creation command/key/task/assignment IDs. Both producer and consumer enforce a 262,144-byte UTF-8 envelope. The actual serialized HTTP command must also fit 65,536 bytes. The validated input bound is below 110 KiB; a command contributes at most 64 KiB and envelope metadata below 2 KiB, within the 256 KiB cap. Unsubmitted invalid input may exceed the cap and remains in memory with a recovery-unavailable notice.

Every first or deliberate reconciliation POST requires successful frozen-record validation, persistence and matching validated readback. Failure sends zero POSTs. Failed writes retain current input in memory and preserve any last successfully saved bytes; the UI never claims newer failed edits will restore. A readback failure also sends nothing and makes no promise about which record will restore.

Pending/unknown input cannot edit, rekey, change project or start another creation. Unknown survives subsequent authentication, permission, availability, validation and conflict failures. Only an exact original receipt matching kind/key/task/project/open/ready/final-version confirms it. No automatic replay occurs. Restoration happens after authentication; expiry/sign-out unmount private UI. This is same-tab on-device recovery, not durable cab work or cross-device storage. No credential, session/CSRF token or fetched API cache is stored.

The existing guarded listener owns Host, exact Origin, sessions, CSRF, strict JSON/byte bounds and same-origin assets/APIs. The task views and composer make no deployment, credential, model-call, native structured-input or release/cutover claim. Qualification is recorded in [UI03 evidence](../evidence/ui03-tasks.md).

## Shared command implementation

The composer and private configuration share immutable submission ownership, send admission and outcome settlement. Task receipt identity and verified same-tab recovery remain composer policy. Unmounting invalidates completion effects while leaving the frozen unknown record available to the next authenticated mount; reconciliation remains deliberate. See [command lifecycle evidence](../evidence/ui-command-lifecycle.md) for executed proofs and limits.
