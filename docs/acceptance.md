# Standalone acceptance plan

This plan states the evidence the standalone service needs before release: the
gates, the product scenarios, the evidence required for each area and its current
state, the boundary cases and who owns the evidence. The scope is reviewed and
confirmed; a change to scope or guarantees returns for review.

Scenario IDs A01–A30 retain the product obligations of the BB plan (kept in git
history), with execution, UI and workspace ownership moved to cab by
[ADR-1004](adr/1004-standalone-service.md). Scenarios are requirements, not passing
results, and no BB test qualifies the standalone service.
[ADR-1039](adr/1039-one-agent-per-task-behind-one-inbox.md) gives each task one
accountable agent, its project's default agent (R07–R10).

Each area records one of three states:

- **Passed:** the named evidence meets the criteria within the scope its record states.
- **Bounded:** the evidence is a finite journey, a fixture or partial coverage; the
  claim stops at the limits its record states.
- **Unproved:** no qualifying evidence exists, so the requirement stands.

## Gates

1. **Runtime feasibility:** prove the minimum Codex integration and bounded
   coordination contract in [S01 #688](https://github.com/chrisbanes/cab/issues/688).
   It does not require a complete service or OS sandbox.
2. **Local-task milestone:** service, UI and real-runtime journeys cover A01–A18,
   A25, A27, local A28/A30 and R07–R10. GitHub-dependent portions are qualified
   with the GitHub integration.
3. **Operational release:** all A01–A30 and R01–R10, including both PR completion
   modes, real provider access and external-write recovery, plus UI01–UI03, with a
   reviewed cutover.

Use real SQLite files and deterministic runtime doubles for fault coverage;
separately test the actual runtime and service/UI. Record exact source/runtime
versions, commands, observed effects, limitations and fixture cleanup. The agent
runs the complete journey; there is no incremental operator testing handoff. A
harness that successfully detects an unsafe effect still records a failed
capability.

## npm distribution evidence

The primary release channel is the single `@chrisbanes/cab` npm package
([ADR-1011](adr/1011-packaging-and-distribution.md)). The packed-package contents, the
no-side-effect install, the staged service lifecycle, package update and removal,
upgrade, uninstall with reinstall and remote CLI use have automated evidence, and the gated
publish job a structural check on local tarballs
(`test/infrastructure/npm-package.test.ts`, `test/operations/npm-service-lifecycle.test.ts`,
`test/operations/service-lifecycle.test.ts`, `test/infrastructure/package-release.test.ts`)
and a bounded live run ([evidence](evidence/2026-10-29-npm-service-lifecycle.md)). The published-package items below stay unproved;
[#1267](https://github.com/chrisbanes/cab/issues/1267) owns delivery and completion.
The optional tarball and deferred desktop/Homebrew channel do not gate it.

- Install the exact CI-built package on an isolated macOS Apple Silicon
  installation with a supported Node runtime, without a checkout or build tools.
  Verify the server, built UI and `cab` commands are included, package installation
  starts no service, and remote operator use needs no local server.
- Install the service explicitly and prove readiness and authenticated UI/CLI
  access. Qualify the published npm package and upgrade to a second published
  version, recording package integrity, source commits and runtime versions.
- Update/remove the global npm package while a test service is installed. Prove
  that its running files remain intact and package operations do not implicitly
  migrate data. Upgrade through the documented service lifecycle with active test
  work: confirm old-service shutdown, a single writer, verified snapshot before
  migration, no duplicate dispatch/effects and retained uncertainty holds.
- Cover snapshot creation/verification failure, interrupted/repeated startup,
  incompatible older binaries and failed upgrades. Refuse unsafe startup and leave
  actionable diagnostics; do not claim rollback across forward-only migrations.
- Uninstall the service, remove the package and reinstall with retained data,
  auth and snapshots. Record automated fault coverage, bounded live results,
  cleanup and limits. Preserve the Haze prototype and separate cutover authority.

## Product scenarios

### Service and runtime scenarios

| ID | Given / when | Required observable result | Layer |
| --- | --- | --- | --- |
| A01 | Install standalone service; restart | Service, migrations, tools and UI operate; failed initialization does not release pending work | Service + UI |
| A02 | Operator configures two projects and agents | Shared agent can be selected by both projects with distinct project instructions; configuration is validated and retained; both initially paused | UI + runtime |
| A03 | Create/edit a local task in the UI; restart | Content and stable identity survive; unready by default; Create and start marks Ready without bypassing pause; no external issue is created | UI + SQLite |
| A04 | Enable a project with eligible tasks | Each task starts with the project's default agent as its lead, or with the permitted agent its creator named; no chat setup ritual | Service + UI |
| A05 | Two tasks share the project's default agent | Each task has its own conversation with that agent, which stays accountable for each outcome | Service + runtime |
| A06 | A task's named agent reports while the lead is idle | Result persists; one logical inbox event wakes parent; acknowledgement survives restart | Service + runtime |
| A07 | Repeat claim/report/response commands | Same operation returns same outcome; changed payload conflicts; no second worker/effect | SQLite + runtime |
| A08 | Lose spawn response after the runtime creates a worker | Restart reattaches only if the same live execution is uniquely identified; otherwise visible uncertainty and operator recovery retain holds; no blind retry or inference from historical resume | Runtime fault injection |
| A09 | Crash before/after result commit, send acceptance or acknowledgement | Durable result/inbox retained; accepted sends reconciled; no duplicate work | Runtime fault injection |
| A10 | A task holds delegated assignments from before delegation was removed when cab is upgraded | cab withdraws each open one once it is idle, deepest first, recording that delegation was removed and telling its requester, or the lead when the requester completed; one with live, held or uncertain work, an ownership hold or an open request stays until that clears; every delegated assignment's conversation, results and withdrawal record stay readable | SQLite migration + service |
| A11 | Edit instructions/agent during existing work, then explicitly apply | Existing assignments retain recorded revisions until explicit apply for their next turn; new assignments use current revisions; process changes need no new stages or schema; permission revocations still apply | Service + UI |
| A12 | Agent asks a plain-text or structured question; operator answers during restart | Question appears in inbox and task detail beside a link to the requesting conversation; response is durable and bound to the originating task, assignment and runtime request; one eligible continuation receives it, respecting pause, Stop, dependency and ownership holds; see UI01–UI02 | UI + runtime |
| A13 | Approval denied or reviewed material changes | Action cannot execute using denied/stale approval; reason visible | Service + access integration |
| A14 | Pause project A while B has work | Current turns in A may finish; no new turns or follow-ups in A; B continues; results retained; resume revalidates | Service + UI |
| A15 | Stop a task with active lead and worker turns; supervisor loses contact or reports a writer still active | All active task execution, including its lead turn, receives best-effort cancellation requests; bounded observation never releases holds; effects may continue; Stop/writer/capacity holds survive restart until independently resolved; explicit resume alone cannot release ownership; files/history retained and uncertainty visible | Runtime fault injection |
| A16 | Two writers target one task workspace | One admission succeeds; others wait. Bound successful terminal status, ended cab callbacks and no other hold/known unfinished execution permit one successor. Incomplete tool observation and unobserved-writer overlap are accepted. Crash, Stop, failure, missing/conflicting terminal identity/status and known survivors retain holds; independent tasks may proceed | Service + Git |
| A17 | Complete work and remove or trim its workspace, manually and automatically | Retain until manual removal or the automatic maintenance limits; manual and automatic removal derive settled execution, clean repositories, settled result and delivery work and heads held by a change request the agent pushed and registered or untouched, with no caller-asserted fact and no push by cab; unpushed work is kept under the `unpushed` Inbox code until the agent registers it or the operator discards it with the receipted removal's `discardUnpushed`, which an automatic removal never sends, and an upgrade settles a push an earlier build's removal left unfinished (`workspace-removal.test.ts`, `workspace-removal-push-upgrade.test.ts`, `operator-task-workspace-remove-browser.test.ts`); a removal held part way is continued by the receipted `task.workspace.reconcile` from its journal and readback, finishing it or releasing one that deleted nothing, and refusing with nothing deleted whatever it cannot prove preserved or already gone (`workspace-removal-reconcile.test.ts`, `workspace-reconcile-command.test.ts`, `operator-cli-workspace-reconcile.test.ts`, `operator-task-workspace-remove-browser.test.ts`); automatic retention, idle and disk-cap effects follow the installation limits (each `off` disables only its trigger, both retentions off disables automatic removal), never expire an unknown legacy age and raise one non-dismissible Workspace maintenance Inbox item while the cap is unmet or an expired removal is refused, resolving once both clear (`workspace-maintenance.test.ts`, `operator-workspace-maintenance-browser.test.ts`); conversations cannot silently delete workspaces; missing or replaced workspaces are held at startup recovery, before execution and explicit workspace inspection (uncertain Git stays held); a hold caused only by a failed Git identity read is rechecked at startup, before execution and by `task workspace-recheck`, and released once the worktree passes, while other holds are not; polled list, project and Inbox reads redact from the stored last-known binding without refreshing it or launching Git | Service + Git |
| A18 | Runtime cannot resume a conversation | Resolve old ownership independently or use qualified normal-success handoff before replacement; reconstruct context in a new generation; late result cannot override; historical resume is not live reattachment | Service + runtime |
| A19 | Repository and Project sources return same issue | One task with two memberships; deleting one membership preserves other and history | Adapter + SQLite |
| A20 | Pagination, missed observation, duplicate event or partial outage | Full selection converges; no false withdrawal from partial data; no duplicate task execution; per-selection observed/open/matching counts and the zero-match warning come from stored observations, and a partial read never implies a complete total | Adapter |
| A21 | Source includes PR, draft, or issue from disallowed repository | PR/draft excluded; discovered issue grants no repository execution access | Adapter + runtime |
| A22 | Same issue appears in two cab projects | Operator chooses placement; existing project placement and execution retained; newly conflicted work cannot start; no transfer of tasks with established assignments; no permission union | UI + SQLite |
| A23 | Lose all memberships/readiness, close issue, or edit scope during execution | Hold new work and notify lead and active assignees to stop safely; operator resolves resumption except confirmed own-delivery closure; a title or body edit, or a change to the issue brief (a new, edited or deleted counted brief comment or later note), at any stage updates the task without a hold, invalidates no queued turn or settlement, wakes nothing and reaches the lead's next turn as a capped diff against its last confirmed turn, and after handback or Done flags the issue as changed since handback without reopening; under either Closed issues at import setting, closure after import holds the task and completes it only once its execution and delivery have settled, naming any open change request or unresolved delivery action it waits on; the setting decides only whether a first-observed closed issue is skipped or imported as Done, and reopening or a setting switch never deletes tasks or history | Service + adapter |
| A24 | External edit or PR write times out after success | Confirm remote identity/state before retry; UI never reports unconfirmed success | Adapter fault injection |
| A25 | Configure permissions; attempt denied cab action | cab action is rejected; runtime/deployment controls are passed correctly and their shell/API limits are disclosed | Service + UI |
| A26 | The agent registers its own change request, receives feedback, restarts, then it merges or closes | The agent resumes on CI/review feedback; the task completes once its registered requests have merged; history persists | UI + Service + adapter |
| A27 | Capacity exhausted or repeatedly failing worker | Ordinary dispatch honors cab capacity; capacity one does not deadlock parent/child work; confirmed transient failures retry at most twice; uncertainty holds; prolonged inactivity flags attention without automatic termination/restart | Service + runtime |
| A28 | Ready local task depends on another local or imported task in its project | Blocked task stays Ready and visible but starts no task execution or new turn through cab; local blocker Done or confirmed imported issue closure releases it automatically; cancellation does not; only operator can edit edges, with retries/version conflicts handled; self/cyclic and cross-project authored edges are rejected | UI + SQLite + runtime |
| A29 | Ready imported issue has native GitHub blocker outside selection or project | Full native dependency read holds cab dispatch while blocker is open; no task import or repository access is inferred; closure or edge removal releases it, and reopening re-applies the gate | Adapter + Service + UI |
| A30 | Initial or later native dependency read or an imported blocker of a local task is incomplete, or a blocker appears during active work | Unknown state holds dispatch even before the first successful read and after a previously clear read; current turn may finish, but queued/new turns wait; ownership/results persist across restart; complete confirmed refresh resumes only when other controls permit | Adapter fault injection + runtime |
| A31 | A task is stacked on a blocker, or stacking is on for its project, when cab is upgraded past stacking | The task waits for its blocker to be Done like any other dependent; a dependency an earlier Unstack retired stays retired; a stacked-blocker Inbox item is resolved; stacking records stay as history; an unfinished Unstack holds nothing; no stacking setting, Unstack, Cancel or stack read remains in the API, CLI or UI | Stacking rows written into the current schema (stacking left it unchanged, so no migration runs) + service |
| A32 | A task is mid-delivery through guarded delivery when cab is upgraded past agents' delivery actions | An open PR binding becomes a registered change request cab keeps reading to merge, and a merged or closed one becomes settled history, so a task reopened after its merge stays open; the binding stays readable in the delivery view where no registered request covers it; recorded outside heads are cleared and no outside head holds completion; every unfinished agent action is settled as `agent-delivery-removed` and never sent, and no agent tool, CLI command or API route for guarded actions or handback settlement remains | SQLite migration (level 45) + service |
| A33 | A project's delivery policy holds a completion mode, merge methods, required checks or grants of agents' actions when cab is upgraded past them | The policy keeps its credential and the grants a project still configures, at the same version; the rest is dropped once; receipts recorded before stay readable; a saved-row reference read before the upgrade is refused as out of date; the settled policy saves again | Service + SQLite (`delivery-policy-removal-upgrade.test.ts`, `operator-configuration.test.ts`) |
| A34 | A request names a change request action, `issue.labels` or `issue.close`, or a database holds such actions and an unconverted guarded binding from an earlier build | The request is refused when parsed and nothing is recorded; no provider sends one; recorded actions of those kinds stay readable as history and are never read back or retried; an unfinished stacked create is settled by the agent-delivery upgrade; a guarded binding is read only as history; an approval request for such an action left open by an earlier build no longer clears itself when its change request closes: the operator answers it, and granting it does nothing | Service + SQLite + adapter (`delivery-store.test.ts`, `github-delivery-provider.test.ts`, `gitlab-delivery-provider.test.ts`, `jira-issue-delivery-provider.test.ts`, `guarded-delivery-upgrade.test.ts`, `stacking-removal-upgrade.test.ts`) |
| A35 | A database holds change requests observed with the merge gate's fields, or an own closure an earlier build's `pr.merge` made, when cab is upgraded past the merge gate | Each change request's observation drops the gate's fields at the same revision, and the first read after the upgrade is not a new fact; the merge closure is superseded, so the task's provider closure completes it; history stays readable | Service + SQLite (`merge-gate-removal-upgrade.test.ts`, `github-service.test.ts`) |
| A36 | A project's policy holds `branch.*` grants or a branch prefix, a task has an assigned task branch or an unfinished workspace-removal push, or the Workspace maintenance Inbox item names a refused push, when cab is upgraded past its own pushes | The policy drops its branch grants and prefix at the same version, so publication and status-mapping settlements bound to it stay valid; the removal push is settled as `push-transport-removed` and no longer holds removal; the Inbox blocker reads as `unpushed`; recorded branch actions stay readable history and task branches are not shown; no branch grant, branch prefix, push, adoption, outside-change recovery or publication target check remains in the API, CLI, UI or agent tools | Service + SQLite (`branch-delivery-removal-upgrade.test.ts`, `workspace-removal-push-upgrade.test.ts`, `operator-configuration.test.ts`, `gitlab-delivery-provider.test.ts`) |

### Standalone-specific scenarios

These extend A01–A30 and are required alongside them. R07–R10 cover the default
agent and accountability.

| ID | Required observable result |
| --- | --- |
| R01 | Codex App Server uses the existing operator login on macOS, including restart. Expired/unavailable login visibly holds affected work; no silent switch of agent execution to API credentials or billing. |
| R02 | New installations default to six active turns globally with one slot held for lead turns, and no project or agent cap; concurrent admission respects the global cap, held lead slots, agent caps and project caps (non-lead turns only), trying resumed work before unstarted work. Waiting assignments yield slots. Lowering a limit holds new admissions until usage fits without silently killing active work. |
| R03 | Sleep assertion exists only during active execution and releases when idle or supervision ends. Forced sleep/wake reconciles execution before more dispatch, without duplicates. |
| R04 | Web UI is privately reachable over Tailscale and independently requires a cab login. Unauthenticated requests cannot read private data or mutate controls; authenticated browser actions have session and origin/CSRF protection. Explicit LAN HTTP access retains those checks and sends credentials without TLS. |
| R05 | Conversation history and durable operator messages survive restart. Duplicate submission does not duplicate delivery; the next eligible turn receives the message without bypassing holds. No live steering is exposed. |
| R06 | Fresh standalone startup never reads or mutates the prototype database. Backup/restore preserves standalone records. Cutover records old active-work disposition before enabling competing work. |
| R07 | An eligible task starts with its project's default agent as lead, or with the permitted agent its creator named; an agent outside the default agent and Permitted agents cannot be given the task. No agent tool, CLI command, API route or settings screen delegates, withdraws a delegate or routes. |
| R08 | A busy named agent waits for capacity; repairs retain the assignee. All dispatch rechecks current permissions and holds. |
| R09 | Results of older delegated assignments resume their delegator, initial results resume the task-scoped lead, including restart and capacity-one cases. Two tasks using the lead agent keep separate histories. Worker success alone cannot complete a task; lead completion requests satisfy service gates. |
| R10 | Duplicate requests, delayed responses, timeout, restart, task/brief/agent changes, opt-out and permission revocation cannot cause duplicate or stale dispatch. |
| R11 | A task an agent creates in its own project is Ready, held by the agent it named unambiguously among the default agent and permitted agents or by the default agent, and admitted like any other; a part that depends on another part, named at creation or added while its first turn is queued, runs once that part is Done, and its first turn carries that part's result. Agents add local dependencies within their project, never on a cancelled task, and remove only agent-added ones, never one on their own task. At most 20 tasks are created beneath one root task; the next is refused and an intervention is raised on the root, or on the refused agent's task when the root is closed, and raised again by a refusal after the operator dismissed it. When a waiting dependent is no longer blocked, its agent resumes with the blockers' results; a cancelled blocker raises an intervention on it. An agent sets the priority of its own task and of tasks it creates, never one the operator set. A task an agent creates with a message carries its sender, quoted text and optional source and http(s) link, refused when a field doesn't fit; its row names the sender beside its agent, its page shows the quoted text as plain text and the link, and its agent's first turn quotes it as data. |
| R12 | Each due time of an active schedule creates exactly one Ready root task with the schedule's agent (the default agent when it names none or its agent is no longer permitted) and instructions, admitted like any other; times missed while the service was stopped or the Mac asleep make one run, marked late; pause, resume, edit and delete take effect from the change, and deleting a schedule keeps its tasks. |

### Operator UI scenarios

These scenarios qualify the corresponding contracts in
[SPEC.md](SPEC.md#operator-interface-and-human-requests). A12, UI01–UI03 and UI03N cover
structured user questions and the required Kanban view. Use deterministic
integration/browser coverage for fault cases and a bounded actual-runtime journey
for structured request/answer transport. Existing plain-text question evidence
cannot qualify structured runtime interactions.

UI01 requires the full cab form model, qualified by deterministic
service/SQLite/browser tests or cab question tools. UI02 requires the native
shapes qualified by the [native input evidence](evidence/ui01-runtime-input.md):
its observed single-choice/custom-text round trip and deterministic grouped-shape
coverage. Native standalone free text, multiple selection and recommendation
fields are not additional MVP runtime-proof gates. Unsupported native requests stay
visibly unresolved; this does not claim support, permit fabricated answers or waive
identity, persistence, duplicate-prevention or hold requirements.

| ID | Given / when | Required observable result | Layer |
| --- | --- | --- | --- |
| UI01 | Agent issues individual and grouped questions using free text, single choice and multiple choice; operator answers from inbox or task detail on desktop and phone | Question/option text, descriptions, explicit recommendations and selection constraints are preserved; custom text is available when permitted; recommended/preselected choices do not submit themselves; validation identifies the affected question; failed submission retains input and unresolved status; confirmed submission shows a recorded answer, distinct from approval or ordinary messaging | Service + UI + SQLite |
| UI02 | Selected runtime issues its supported AskUserQuestion-style equivalent; restart around answer persistence/delivery, replay submissions, or answer a stale/cancelled/already answered request | The durable question maps to the exact requesting assignment/runtime request; persisted answers survive restart and produce no duplicate answer or continuation; stale/cancelled requests reject new answers and conflicting repeats cannot replace accepted answers; pause, Stop, dependency and ownership holds remain effective; unsupported/unavailable interactions are explicit, with no fabricated answer or silent chat fallback; record the actual runtime API/version and observed round trip | Runtime + service fault injection + UI |
| UI03 | Switch List/Board in cross-project and project views with shared filters and a mix of local/imported tasks, including Ready-but-blocked, waiting, paused, stopping and uncertain work | Same filtered task set in both views; switching changes no task state; cards show title, project, lead, imported source identity and relevant wait/intervention reasons, and open the same detail; all states remain reachable on desktop and narrow screens with keyboard-accessible controls; readiness remains distinct from execution holds; GitHub state/Project fields remain source-owned; any offered card transition uses a permitted command and cannot bypass holds or silently write to GitHub; drag-and-drop is not required | UI + service + adapter |
| UI03N | Turn on browser notifications in a browser, then create a question, an approval and an intervention, let a runtime's restarts run out, recover it and let it run out again, resolve a question, and turn the browser off and revoke another | One encrypted push per new alert per active browser: the payload is only `{v, title, url, tag}` with a project name and waiting count for task items and only the runtime name for a runtime, and contains no question or approval text, reason, task content, error text, credential, endpoint or key; an unchanged alert (including after a notifier restart and with a second browser turned on later) sends nothing; alerts already in the Inbox when the first browser subscribes send nothing; a recovered runtime that runs out again is one new push; a partial Inbox read neither resolves nor repeats an alert; a 404 or 410 revokes the browser and a 400 or 403 does not; sends are bounded and a hung push service delays neither the Inbox nor other browsers; only vendor push hosts over HTTPS are contacted and redirects are never followed; every push route needs the browser session, Origin and CSRF token and refuses CLI credentials; the private key is only in an owner-only file; opening a notification link selects the exact request after sign-in and answers nothing; a revoked or turned-off browser receives nothing and can turn on again. Host-browser evidence ([record](evidence/2026-10-17-web-push-host-browser.md)): real subscription, test notification, task and runtime notifications, a worker navigate to the exact link (the operating system's click, focus and `openWindow` untested), close and removal, with phone delivery recorded as not qualified | UI + service + browser |

### Operator UX scenarios

Exercise the same fixtures through Overview, Inbox, cross-project and project
List/Board, and task detail wherever applicable. Check desktop and phone layouts,
keyboard access, readable text and distinguishable task titles.

| ID | Given / when | Required observable result | Layer |
| --- | --- | --- | --- |
| UX01 | A failed check has a recorded agent-owned repair; a different running task has no evidence identifying the repair owner | The first shows the repair responsibility without creating operator attention solely for the check; the second does not infer repair from running activity and shows responsibility as unknown. Independent questions, approvals and recovery problems remain visible; all applicable entry points agree on state and next actor | UI + service |
| UX02 | Open a specific operator question or approval from Overview, Inbox or task detail, inspect its evidence, respond and return | The request explains what is needed, its requester when known, why the operator is needed and the permitted response. Evidence stays within task context. Exact approval material remains available. Recognized Markdown renders safely, and the shared approval/Improve-with-lead comparison preserves literal changed and empty lines at desktop and 390px without overflow or changing the approved payload. Confirmation reflects the recorded outcome; returning preserves filters and position. Failed submission retains input; stale evidence is labelled; answering does not clear an independent dependency hold | UI + service + SQLite |
| UX03 | Inspect actionable readiness, completion with evidence and no decision, cancellation, provider closure without delivery, capacity waiting and uncertain execution | These situations remain distinguishable; provider closure does not imply task completion, normal capacity waiting creates no attention, and uncertainty retains its recovery explanation. Attention does not replace work state. The existing board mapping is preserved | UI + service + adapter |
| UX04 | Open a task containing several assignments and conversations, then follow its conversation as updates arrive | The header subtitle skips headings, quotes and source metadata. Its one-line strip shows a state badge, at most one distinct reason, a clickable operator next action and one identity chip; the lead appears only when different from the project default. Untargeted first arrival shows the newest conversation entry with Reply docked inside the conversation column, including 1366 × 850 and 390 × 844; phone results and Details follow the conversation. Explicit navigation targets win. Decisions and holds pins for open requests, uncertainty, stopping, source holds, interventions, wait reasons and operator-action recovery; ordinary writer/capacity holds while a turn starts or runs remain on Execution, waiting for capacity is never pinned, and the inspector Decisions and holds count follows that same rule. The conversation interleaves agent text, operator messages, requests, results, delegations and grouped tool activity with durations, changed file paths and allowlisted targets in order. Lead accountability and assignment/conversation identities remain distinct. Answering from the card or the conversation records one answer. Omitted items, expired or uncaptured tool activity and staleness are visible gaps. Updates follow only at the bottom and otherwise offer Jump to latest, preserving reading position, disclosure and unfinished replies | UI + service |
| UX05 | Create a task with optional context, references, assignee and dependencies, collapse/reopen those controls, then submit with a validation error or capacity wait | Project, title and outcome remain prominent; supplied optional settings have a visible summary and retain values through disclosure. Errors remain discoverable. Create and start / Save draft retain their semantics; confirmed creation and execution waiting are distinct. Existing draft and unknown-outcome reconciliation guarantees remain effective | UI + service + SQLite |

### Post-MVP task workspace inspection

WI01–WI13 are requirements for post-MVP workspace inspection, tracked in
[#776](https://github.com/chrisbanes/cab/issues/776). They add nothing to the
release or cutover gates. Preserve the task workspace behaviour. Recorded evidence is under
[Task workspace inspection evidence](#task-workspace-inspection-evidence).

| ID | Scenario | Required outcome |
| --- | --- | --- |
| WI01 | Browse repository-free and multiple-repository task workspaces | Files and generated outputs are inspectable with explicit task/repository identity. Ignored clutter is hidden initially and can be revealed; excluded sensitive content remains inaccessible. Missing/removed workspaces are explicit. |
| WI02 | Open text/code, Markdown, raster images, PDF, binary and oversized files | Supported previews are bounded and usable; unsupported, excluded and oversized states give truthful limits. No download/export action is provided. Inspected active content cannot execute with application authority. |
| WI03 | Attempt traversal, absolute-path injection, symlink escape, cross-task access and file replacement during reads/capture | Service-side validation prevents access outside the authorised task scope and applies the same exclusions to listings, previews, captures and review anchors. Inconsistent reads fail with an explicit gap rather than false exactness. |
| WI04 | Select Branch and Uncommitted in a workspace with committed, staged, unstaged, untracked, deleted and renamed changes | Branch compares against the merge base with the identified task base branch; Uncommitted offers staged/unstaged filters. Display the exact baseline and observation time; binary and unsupported entries remain visible. Each repository has its own baseline. Git targets are unavailable for repository-free workspaces. |
| WI05 | Base branch is unknown or a selected local branch has no usable baseline | Explain the missing baseline and allow local base selection. No implicit guessed baseline, fetch or checkout occurs. An unusable comparison stays unavailable. |
| WI06 | Complete successive real agent turns, then observe a failed/interrupted/uncertain turn | Last turn is bound to the actual turn/agent and bounded before/after observation, not a result revision. Only the latest turn capture is retained as turn history; a result's recorded workspace state survives replacement. Partial/unknown observations disclose identity, outcome, time and uncertainty without clearing holds or asserting writes have ended. Older tasks with no capture remain unavailable. |
| WI07 | Report a result, change its files, replace the latest turn capture, restart, then clean the workspace | The result records each repository's HEAD, branch and uncommitted-changes flag ([ADR-1033](adr/1033-results-reference-git.md)). Linked files are read from the workspace while they match, then from the recorded commit; a file that was never committed and has changed is unavailable, never replaced by later bytes. Cleanup refuses while the result's uncommitted changes are neither committed nor delivered, and allows it after a commit, delivery or task reset. No whole-workspace snapshot is implied. |
| WI08 | Work continues while an operator reads a file/diff and later refreshes | Keep the displayed read stable until explicit refresh, show observation time and known changes, preserve selection/reading position where still valid and represent deletion/unavailability honestly. Inspection neither pauses work nor changes execution, approval or ownership state. |
| WI09 | Reach inspection from task, result/evidence and applicable direct links on desktop and phone | Preserve exact current/result/turn context, return navigation, disclosures and unfinished replies. Keyboard navigation and long files/diffs remain usable. Review applicable List/Board, Overview, Inbox and existing advanced routes for consistent task navigation; document absent entry points rather than adding unrelated ones. |
| WI10 | Select single lines and ranges in text previews and both diff sides, including deleted lines; collect comments across files | Draft comments can be added, edited and removed, with an optional review summary. Exact task/repository/content/range/side and comparison/result/turn context remain attached. Cross-task, invalid-range and excluded-content anchors are rejected. |
| WI11 | Change, rename or delete reviewed files, replace the latest turn capture, restart or remove the workspace | Bounded retained review context remains tied to original content. Affected comments show outdated status; missing or unknown comparison remains explicit. No automatic retargeting, newer-byte substitution or implied whole-workspace history occurs. |
| WI12 | Inspect a draft and send, retry a confirmed failure, or reconcile an uncertain submission | One logical review containing the exact comments and summary reaches the named accountable lead with a receipt. Confirmed failures preserve editable drafts; unknown outcomes retain the original operation for reconciliation without duplicate delivery. No GitHub call, approval, readiness/completion change, merge authority or hold release occurs. |
| WI13 | Navigate among files, diffs and a result's context while drafting on desktop, phone and keyboard | Draft content and anchors survive navigation/refresh under session privacy rules. Sent feedback remains inspectable with its original context. Existing contextual feedback is preserved; no unrelated thread-resolution or retraction workflow is introduced. |

### LAN operator access acceptance

A disposable service with an explicitly configured non-loopback IPv4 address
binds it and numeric loopback on one port. A protected nonempty origin set maps
exact Hosts to canonical HTTP origins; legacy singleton files retain their exact
allowlist and bytes. Configure/install cover repeated origins, explicit IP removal,
reset/off, complete desired-origin output and protected atomic rollback. Browser
sessions use origin-specific SHA-256 cookie namespaces and remain origin-bound;
scoped tokens retain their permissions and the local OS-account capability is
rejected on LAN. A failed second bind releases the loopback listener and publishes
no ready endpoint. Chromium and WebKit journeys exercise LAN sign-in, a comment,
keyboard interaction, notification availability, independent sessions and restart;
a same-host TLS proxy checks the shared-host cookie boundary. A Chromium journey
signs in independently at IP and a locally resolved hostname on the same listener;
renamed-cookie HTTP tests independently enforce session/CSRF/review ownership. Offline host
configuration has separate lifecycle coverage. These tests do not establish
second-device routing.

### Local operator access acceptance

Foreground qualification uses the real HTTP service and SQLite: no saved token
or Keychain, an automatic read and representative write, restart without login,
explicit custom state and deliberate adoption. Compatibility covers selected
localhost read-only, expired, revoked and logged-out tokens; explicit/environment/
default/sole selection and ambiguity never trigger local fallback. Failed
adoption preserves configuration, server token and operator-owned token file.
Focused checks cover protected regular files, ownership/modes, symlink and path
substitution, malformed/missing/stale/wrong-installation material, numeric loopback
only, redirects, managed refusal before reads/HTTP, and diagnostic redaction.
Shared route/session/CSRF, revision, receipt, approval and hold tests remain the
authority evidence. This is same-OS-account trust, not process isolation.

Installed-service discovery and lifecycle integration are covered offline by
`test/operations/installation-discovery.test.ts` (protected record discovery,
explicit record selection, adoption and token precedence against real services),
`test/operations/service-lifecycle.test.ts` (local default install, saved-selection
preservation, token-install refusals) and `test/operations/npm-service-lifecycle.test.ts`
(a spawned installed service: local install doctor, restart and upgrade through
the same local selection, and a revoked selected token refusing before the job
stops). One bounded live run of the guarded smoke
(`live-service-lifecycle.mjs --local-access --live`) passed on a disposable label: an
installed service with local access through install, doctor, saved local selection,
read and write, equal-version reload, upgrade and uninstall, then a foreground server
through read and write, doctor and restart, with real folders and launchd labels
unchanged ([evidence](evidence/2026-11-02-installed-local-access.md)). None of this
qualifies npm publication, a production deployment or cutover. The required final-head `check`
CI context remains a merge gate even when local checks pass.

Held-turn release requires offline coverage, with fake runtimes and real SQLite, of
both runtimes: the interrupt of the exact turn, release on a reported end, on verified
exit of the exact process (Codex) and after the quiet period, independent Stop, task,
effect and callback holds, no stop or restart of a shared runtime, a re-hold that
retracts successors on later conversation or raw activity for the exact harness/thread/turn,
including after a fresh service and SQLite reopen restores the released identity. Foreign
harnesses and unrelated identities leave successors running; repeated activity and a
second restart preserve the retracted successor and ambiguity hold. Coverage also requires Start again parity across the task page,
Inbox, recovery page and `cab recovery restart`. The recovery page must qualify Start
again and its pending-release state, keyboard focus, and 1366px/390px layouts. Planned
shutdown instead trusts its exact acknowledged failed terminal plus ended
callbacks/effects. Browser and fake-process evidence do not qualify real-runtime
interruption or host restart.
Real-runtime qualification uses the finite disposable six-case driver
(`test/execution/signal-qualification/live-signals.mjs --live`). The case
matrix is group SIGINT and service-PID SIGTERM, each with two restarts, plus one
uncertain held turn released and continued through `cab recovery restart`, for each
runtime. It needs a root grant and at most 20 model turns. No production incident or
installed prototype may be used as a fixture. The
[dated record](evidence/issue-1416-signal-recovery-2026-11-02.md) qualifies both
adapters' foreground signal restart for non-imported tasks; its CLI bound-turn recovery
case used the retired receipt path, so the held-turn release case is not yet
re-qualified live. The native user-setup lifecycle qualification's crash case now
expects held-turn release and an explicit Start again that delivers the crashed batch
once; only its offline contract test has run, so it is not yet re-qualified live
either. The dated record does not qualify the installed LaunchAgent restart, repeated
signals, descendant containment, or the restart of imported tasks, which still hold
(#1454).

### Operator CLI acceptance

CLI01–CLI06 qualify the operator CLI release under
[epic #893](https://github.com/chrisbanes/cab/issues/893) and
[ADR-1010](adr/1010-operator-cli.md). They do not add requirements to the
standalone MVP operational-release or cutover gates above. The
[operator CLI design](https://github.com/chrisbanes/cab/blob/archive/legacy-task-service/docs/design/operator-cli.md) defines the accepted contract;
implementation and evidence remain unproved until the delivery slices qualify it.

| ID | Scenario | Required outcome |
| --- | --- | --- |
| CLI01 | Authenticate from the host and another privately connected machine; investigate a failed task | Packaged CLI uses the live service, exposes bound instructions and available runtime evidence, compares current settings and prepares a configuration diff. Remote transport verifies HTTPS by default; a named token connection can explicitly consent to plaintext LAN HTTP. No direct database access or cross-origin credential forwarding. |
| CLI02 | Provision credentials through the authenticated web UI, investigate with read-only credentials, attempt writes directly and through CLI, and expire/revoke credentials during follow | The browser/service journey creates and lists named credentials with scope, creation, expiry and last-use metadata, reveals the token once, rotates by issuing a replacement before revoking the old credential, and verifies revocation. Stored-token redisclosure is unavailable; the server retains only verification material. Every write route rejects read-only credentials, including legacy routes and reads with side effects. Expiry/revocation ends access during follow. Browser Origin/CSRF protections remain enforced; credentials cannot mint, extend or broaden authority. |
| CLI03 | Apply reviewed configuration, race with an edit or assignment creation, lose the response, reuse a UUID in another command scope, restore old content and adopt current instructions | Exact material applies once; stale revisions and changed material conflict. The affected-assignment preview is labelled with its preparation-time observation; assignment creation alone does not invalidate apply, and a newly created assignment retains its bound revisions and may become stale or held. Persisted service/scope/UUID identity selects the intended receipt and exact retry without duplicate effects. Restoration creates a new revision; adoption is explicit for the next turn, never an active-turn rewrite. |
| CLI04 | Answer questions, decide approvals, Stop/Resume and submit recovery through CLI and existing UI entry points | Shared material, version, policy and hold checks remain effective. Resume clears only operator Stop. Recovery rejects omitted or fabricated required assertions. |
| CLI05 | Inspect sensitive, oversized, unsupported and historical diagnostics; fail storage; expire/prune payloads | Dedicated instruction views retain authorised text while redacting credentials/private paths; general logs retain instruction redaction. Redaction, limits, bounded follow/pagination and explicit gaps cover unavailable, truncated, failed or expired capture. Pruning preserves durable safety evidence, receipts, revisions, baseline history and retained result/review evidence. Diagnostics cannot establish success or release ownership. |
| CLI06 | Run the assembled external-agent investigation with a real runtime and deterministic failure fixtures | Bounded live evidence identifies submitted inputs and available tool activity on the host/private-remote journey without claiming complete runtime context. Deterministic evidence covers absent events, token controls, redaction, quotas, expiry, pagination, version conflicts and uncertain responses. |

| Scenarios | Evidence state | Required evidence |
| --- | --- | --- |
| CLI01 | **Unproved: prerequisite unavailable** (no second trusted machine was granted; the host journey ran) | Packaged-client local/private-remote authenticated investigation, with service/client and transport identities. |
| CLI02 | **Bounded** | End-to-end authenticated browser/service credential creation, listing, one-time reveal, rotation and revocation with service readback; server-side scope denial across all applicable routes; expiry/revocation during follow; browser-session protection and credential lifecycle fixtures. Pre-seeded tokens and service-only fixtures do not qualify UI provisioning. |
| CLI03 | **Bounded** | Exact-change, concurrent-edit, assignment-created-between-prepare/apply and lost-response fixtures, including identical UUIDs in distinct scopes, restoration and assignment adoption. |
| CLI04 | **Bounded** | Shared CLI/UI action fixtures covering answers, approvals, Stop/Resume, recovery holds and staged delivery. |
| CLI05 | **Bounded** | Redaction, instruction projection, historical gaps, capture/storage failure, age/quota pruning and bounded read/follow fixtures. |
| CLI06 | **Unproved: prerequisite unavailable** (no second trusted machine was granted; the host journey ran) | Integrated bounded real-runtime local/private-remote journey and deterministic boundary evidence, reusing valid slice evidence with explicit limits. |

Slice evidence for authentication and task inspection, with its limits, is in the
[CLI1 record](evidence/issue-894-cli1-2026-10-11.md), and for read-only browsing of
work, instructions, history and results in the
[CLI2 record](evidence/issue-895-cli2-2026-10-11.md), and for reviewed configuration
changes, receipts and adoption in the
[CLI3 record](evidence/issue-896-cli3-2026-10-11.md), and for bounded execution
diagnostics capture, reads and following in the
[CLI7 record](evidence/issue-900-cli7-2026-10-11.md), and for task operation,
attention and Stop/Resume in the
[CLI5 record](evidence/issue-898-cli5-2026-10-11.md), and for GitHub sources,
delivery and staged comments in the
[CLI4 record](evidence/issue-897-cli4-2026-10-12.md), and for evidence-bearing
recovery in the [CLI6 record](evidence/issue-899-cli6-2026-10-12.md). None qualifies a scenario on
its own.
The assembled qualification, its limits and the scenario states above are in the
[CLI8 record](evidence/issue-901-cli8-2026-10-12.md).

The six journeys also require command-by-command coverage of the full
[first-release command surface](https://github.com/chrisbanes/cab/blob/archive/legacy-task-service/docs/design/operator-cli.md#command-surface).
Each operation below needs a packaged-CLI invocation through the authenticated
service, its observable output/effect and applicable denial, revision and retry
cases. The evidence inventory must identify each covered operation and any
missing coverage; a representative journey cannot qualify omitted commands.
The [CLI8 inventory](https://github.com/chrisbanes/cab/blob/archive/legacy-task-service/docs/design/operator-cli-inventory.json) records
each operation's state (the [dated record](https://github.com/chrisbanes/cab/blob/e0979727bf15d8d167e06bb7e345496b23cd7a19/docs/evidence/issue-901-cli8-inventory-2026-10-12.json)
captures the 2026-10-12 qualification): those the host live journey ran are passed, except
`assignment apply-current`, which the live journey ran only after a follow-up under
Stop; adoption followed by a follow-up on a completed lead is covered by a
deterministic test ([#935](https://github.com/chrisbanes/cab/issues/935)); the rest are
bounded to deterministic fixtures, including the `project prepare` write for
`diagnosticCapture` and `reasoningSummaries`.

Deterministic reasoning-summary tests cover the operator-only setting, enhanced
validation, baseline reset, confirmation/version/authorization checks, receipt replay
and atomic erasure (`operator-reasoning-summaries.test.ts`); admission snapshots and
migration preserve unknown historical metadata. Scripted production Claude tests
cover exact adaptive/summarized requesting, off turns, explicit lead-only completed
blocks and malformed/signature/redacted/partial exclusions. Real-SQLite capture tests
cover bound turns, ordered deduplication, Unicode caps, redaction across blocks and
cuts, current exclusions, failures, deletion fencing and restart. Exhaustive project
deletion fixtures include summary rows and preserve unrelated history and safety
records. Codex wire requests and reasoning exclusion remain unchanged. CLI parsing
and the Settings toggle/keyboard deletion confirmation retain their existing coverage.
Metadata and both execution health projections cover exact binding, retained
conversations, historical admission, current-setting independence, Codex/no-summary
unavailability, redaction failure and deletion. CLI tests cover per-execution notes,
neutral bounded lists, last-successful-page follow notes, verbosity and JSON coverage.
Task timeline tests cover exact historical summary binding, a canonical anchor across
pages, stable summary-only keys, strict Unicode bounds, current/deleted-project
redaction, credential fences and confirmed erasure. Conversation model and Chromium
tests cover plain-text disclosures, default/independent keyboard expansion, both
themes and phone wrapping, retained-window erasure, draft retention and authentication
purge with a real delayed summary read. Conditional timeline checks cover cold/matching
omission, complete changed overlays, strict query/value/wire bounds, empty removal and
indexed refusal. Real-service/fake-runtime Chromium checks cover completed canonical
anchors beyond six and eleven pages, retained cursor/reading/draft/expansion, ignored
transport aborts, reversed newest responses and mixed-page reconciliation with Retry.
These deterministic checks do not establish
live runtime or release qualification. Execution-events tests cover explicit opt-in,
exact historical attribution, strict optional bounds, filtering/paging, absent or
size-omitted settlement, execution limits, failed writes, awaited pruning, late
privacy changes and irreversible erasure through restart. Scripted service tests
verify capture flush before successful or failed settlement. CLI tests cover full
multiline text and the conditional notice, request journals, old cursor compatibility,
follow/retry/interruption/resume, safe terminal output and decoded JSON/JSONL values.
Quiet-mode records and capture-note timing retain their existing coverage.

| Area | Operations requiring evidence | Scenarios |
| --- | --- | --- |
| `auth`, `connection` | Login, status and local logout; select, list and remove named connections; local logout/removal does not revoke a server credential | CLI01, CLI02 |
| `project` | List/get/create; inspect and prepare/apply supported configuration, instructions, Permitted agents and source settings | CLI01, CLI03 |
| `profile` | List/get/create; inspect revisions; prepare/apply supported fields and restore earlier content as a new revision | CLI01, CLI03 |
| `task` | List/search/get/create/configure; add/remove dependencies; existing task controls, addressed messages and follow-up | CLI01, CLI03, CLI04 |
| `assignment` | Get/history; compare bound/current instructions; explicitly adopt current instructions with version checks | CLI01, CLI03 |
| `inbox`, `question`, `approval` | Inspect attention; answer supported forms; approve/deny exact reviewed material | CLI01, CLI04 |
| `execution`, `logs` | List/get; inspect supplied inputs, observed settings, events/tool activity and filtered service diagnostics; bounded follow | CLI01, CLI05, CLI06 |
| `recovery` | Inspect eligibility/holds; prepare and submit each supported evidence-bearing recovery operation | CLI01, CLI04 |
| `result`, `artifact`, `delivery` | Inspect results, their recorded workspace state and existing delivery state; existing refresh operations | CLI01, CLI04 |
| `operation` | Look up an existing mutation receipt by service/scope/UUID and reconcile an uncertain command outcome | CLI03 |

CLI03 applies exact-material, revision and scoped retry requirements to every
supported configuration write above. CLI04 checks each action's reported effect
(saved configuration, queued work, requested cancellation or synchronous
completion), applicable UI counterpart and independent holds. CLI02's server-side
authority checks cover the entire command inventory. Host-local administration
and deferred operations remain outside this CLI release.

Delivery slices own their focused evidence; CLI8
([#901](https://github.com/chrisbanes/cab/issues/901)) owns assembled
qualification. Records belong in `docs/evidence/` and must identify the candidate,
service/client/runtime, observed effects and limits. Documentation acceptance
alone passes none of these scenarios.

### Claude execution harness scenarios

[ADR-1008](adr/1008-claude-code-execution-harness.md) requires these bounded
real-runtime journeys before the Claude runtime is enabled or advertised; all four
are **Bounded** by the
[#827 evidence](evidence/issue-827-claude-journeys-2026-10-12.md). Each runs
under an explicit grant against a disposable repository and temporary data only.
Deterministic tests already cover fault handling, capability rejection and policy
denial.

| ID | Given / when | Required observable result | Layer |
| --- | --- | --- | --- |
| C5-1 | Claude lead on a disposable repository | The lead asks a question through `cab_ask_question`, receives the operator's answer, reports a result and requests completion, and the task finalizes | Service + Claude runtime |
| C5-2 | Codex lead on a disposable repository (`codex-lead` facet) | The Codex lead reports a result and requests completion, and the task finalizes | Service + Codex runtime |
| C5-3 | Stop a running Claude turn; separately, kill the service mid-turn and restart | Stop is observed or the hold stays visible with the writer hold. After the crash and restart, no turn starts on its own: until held-turn release ([ADR-1032](adr/1032-cab-proves-operator-confirms.md)) the task reads `uncertain` with `turn-release-pending` and the crashed turn keeps its writer and capacity holds, which are released only when the runtime reports the turn ended, cab verifies the exit of the turn's own Claude CLI process (process ID, start time and boot ID) or 30 minutes pass with no runtime event or callback for it; a restart alone releases nothing. The crashed turn's request stays held until an explicit Start again, which resumes the latest completed turn's session and delivers the crashed batch exactly once; nothing retries automatically | Service + Claude runtime |
| C5-4 | Sandboxed Bash in a Claude turn reads its environment | The subprocess token scrub is qualified, or any residual exposure is recorded as a disclosed limit | Claude runtime |

### Release qualification scenarios

[ADR-1039](adr/1039-one-agent-per-task-behind-one-inbox.md)'s first release covers routines and
coding work together. Each scenario runs real Claude turns under the service user's own login
behind the production operator HTTP boundary and web bundle, with headless Chromium reading the
Inbox, on disposable data. `npm run release:live -- --part=routine|triage|haze` runs one part;
the Haze part stops after the change request is registered and resumes with `--resume=ROOT`
after the operator merges.

| ID | Given / when | Required observable result | Layer |
| --- | --- | --- | --- |
| RQ1 | A schedule on the built-in project is due; separately, a schedule's due time passes while no pass runs | The due time creates one root task with the schedule's agent; its turn reports a result and completes, and the item is on the Closed tab with its result. The missed time runs once, marked late | Service + Claude runtime + UI |
| RQ2 | A triage agent whose connector list, set through the operator API, names only mail read and draft tools runs on a schedule | It creates one message item per thread that needs the operator, each with sender, source, link and quoted text, in *Needs you*, and saves a draft through the connector. No tool that sends, deletes, labels or is unlisted runs. The record keeps counts, tool names and outcomes only | Service + Claude runtime + connector + UI |
| RQ3 | A project linked to the Haze repository at `escalate-auto-review`; its default agent is given a small change | The agent pushes its own branch, opens a draft change request and registers it with `cab_register_pr`; the item is *In progress* while it is open. After the operator merges, cab reads the merge, completes the task with no further turn and the item is on the Closed tab | Service + Claude runtime + GitHub + UI |

## Required evidence by area

Each entry names the scenarios it covers, its state and the record that holds the
evidence. Per-scenario dispositions for A01–A30 and R01–R10 are in the
[local qualification report](evidence/s05-local-qualification.md) and the
[release-candidate inventory](evidence/release-candidate-inventory.json).

- **Runtime feasibility** (R01 and the A08, A09, A14–A16, A18, A25 boundaries) —
  **Bounded.** The seven feasibility rows qualify within the approved bounds, which
  accept incomplete tool history and possible overlap by an untracked detached child
  after qualified normal success. Model-originated escalation rejection is unproved.
  Stored resume is not live reattachment, and neither descendant termination nor
  strict outside-read denial is claimed: the failed termination and outside-read
  observations stand against the stronger contracts they tested. Evidence:
  [seven-row candidate](evidence/s01-acceptance-candidate-2026-09-28.md),
  [qualification report](evidence/s01-qualification-report-2026-09-28.md).
- **Bootstrap, ownership and recovery** (R01 integration, R06 fresh database) —
  **Bounded.** Fresh start, restart and migration, data-directory ownership with
  interrupted first-start recovery, failed login and storage holds, lost `turn/start`
  responses, unexpected approval callbacks and App Server stderr backpressure pass in
  deterministic fixtures. Live checks cover only the existing login and selected
  policy; no model-tool policy or escalation claim follows. Evidence:
  [bootstrap](evidence/s02-bootstrap-2026-09-28.md),
  [safety](evidence/s02-safety-followup-2026-09-28.md).
- **Workspace and writer admission** (A16, A17 contracts) — **Passed** with real
  SQLite and Git and a deterministic runtime. One qualified successor, waiting and
  early-result behaviour, restart, crash, Stop, failure, missing or conflicting
  terminal reports, unfinished callbacks, known survivors, conversation replacement
  and stale results are covered. Normal handoff trusts a bound successful terminal
  report after cab callbacks end; no physical containment is claimed. Evidence:
  [workspace and writer](evidence/s03a-workspace-writer-2026-09-29.md).
- **Scheduler, supervision and capacity** (R02, R03, R08) — **Bounded.** A direct
  turn, a normal follow-up in the same Codex conversation and a task Stop pass against
  the existing operator login, with limits. Physical sleep/wake is not qualified (R03
  stays unproved), nor is exact execution recovery after a host or service restart.
  A macOS sleep/wake listener invalidates admission freshness and holds admission
  while it is unhealthy. Its remaining limit: a sleep line Node does not read before
  suspension, or a wake line read after Node's first post-wake admission, leaves
  that admission to the next poll's reconciliation. Delivery of real sleep/wake
  notifications to the listener is not exercised; a listener that reports ready but
  never receives them leaves admission on the poll window without a visible reason.
  Evidence: [live runtime](evidence/s03b-live-runtime-2026-09-29.md),
  [sleep/wake listener](evidence/power-wake-listener-2026-10-16.md).
- **Domain commands and coordination** (R05, R07–R12) — **Bounded.** Deterministic
  domain, coordination, inbox, interaction and completion tests pass with
  real SQLite and local HTTP fixtures, and one bounded live runtime journey passed.
  Settling delegated assignments at upgrade (A10) is covered by
  `delegation-settlement.test.ts`, `delegation-settlement-recovery.test.ts` and
  `delegation-removal-upgrade.test.ts`, which migrates a level-39 database holding open
  delegates.
  Agent-created tasks, dependencies, the cap and the resume (R11) are covered by
  `agent-created-tasks.test.ts` with a fake runtime; no live run has exercised them.
  Message items are covered at service level in `agent-created-tasks.test.ts`, their prompt
  framing in `task-message-prompt.test.ts`, and their row and page in
  `operator-inbox-presentation.test.ts` and in Chromium in `operator-inbox-tabs-browser.test.ts`;
  no live run has exercised them.
  Snooze and priority in Needs you are covered at API level in `operator-task-list.test.ts`,
  in the CLI in `operator-cli-task.test.ts` and in Chromium in
  `operator-inbox-tabs-browser.test.ts`.
  Schedules (R12) are covered by `schedules.test.ts` on a controlled clock across a
  restart and a clock jump standing in for sleep; no physical sleep or live run has
  exercised them.
  Evidence: [domain commands](evidence/s04a-domain-2026-09-28.md),
  [live runtime](evidence/s04b-live-runtime-2026-09-29.md); designs:
  [command boundary](https://github.com/chrisbanes/cab/blob/archive/legacy-task-service/docs/design/s04a-command-boundary.md),
  [coordination boundary](https://github.com/chrisbanes/cab/blob/archive/legacy-task-service/docs/design/s04b-coordination-boundary.md).
- **Operator web boundary and private access** (R04, R05) — **Bounded.**
  Authenticated HTTP and Chromium tests cover the web boundary. A bounded real-runtime
  operator journey and a same-host proof over a disposable Tailscale HTTPS route
  passed; they confirm private HTTPS and the browser boundary from the fixture host
  only. Independent-device reachability is unproved, missing fixture configuration is
  a blocker rather than a waived gate, and the proof authorises no persistent Serve
  change, deployment or cutover. Evidence:
  [operator UI](evidence/s04c-operator-ui-2026-09-29.md),
  [operator integration](evidence/s04d-operator-2026-09-30.md); designs:
  [operator UI](https://github.com/chrisbanes/cab/blob/archive/legacy-task-service/docs/design/s04c-operator-ui.md),
  [operator integration](https://github.com/chrisbanes/cab/blob/archive/legacy-task-service/docs/design/s04d-operator-integration.md).
- **Assembled local-task journeys** (A01–A18, A25, A27, local A28 and A30, R01–R05,
  R07–R10, R06 fresh-database separation) — **Bounded.** Repository and
  repository-free journeys passed their bounded assertions. A08, A18, A25 and R10 are
  partial and R03 is unproved. The report does not qualify the operational release.
  Its delegation journey was retired with delegation; the release qualification below runs
  single-agent journeys instead. Evidence:
  [local qualification](evidence/s05-local-qualification.md).
- **Release qualification** (RQ1–RQ3, ADR-1039) — **Passed** within its record's scope: a
  scheduled routine and a late run reached the Inbox with their results, a triage routine created
  three message items in *Needs you* and saved one draft with nothing sent or deleted (on its
  second attempt, told to treat every thread it read as needing the operator; its own judgement
  of what needs the operator is untested, and so is one item per thread: the run recorded no
  count of distinct threads), and a Haze task's agent pushed, opened and
  registered [haze#1976](https://github.com/chrisbanes/haze/pull/1976), which cab followed to
  its merge before completing the task. The runs were in-process with power supervision off and
  on Claude only; the installed service, sleep and wake
  ([#1829](https://github.com/chrisbanes/cab/issues/1829)) and Codex routines are outside them.
  Evidence: [release qualification](evidence/2026-12-01-release-qualification-live.md).
- **GitHub discovery** (A19–A23, A29 and the GitHub portion of A30) — **Bounded.**
  Discovery of selected repository issues, searches and Projects is read-only and
  grants no repository access. Complete and incomplete selection and native dependency
  reads are retained separately, and incomplete reads hold new admission. A source
  without a readiness rule makes its open selected issues Ready while every other
  admission control still holds; adding or removing a rule, keeping saved rules
  unchanged and showing a withheld rule as unavailable are covered by
  `github-reconciliation`, `github-source-config`, `operator-configuration`,
  `operator-cli-source` and the GitHub settings browser tests.
  Deterministic tests and a bounded live fixture pass. Evidence:
  [GitHub discovery](evidence/s06-github-discovery.md).
- **GitHub delivery and release candidate** (A24, A26 and the A01–A30/R01–R10
  inventory) — **Bounded.** The real handback and through-merge journeys (nine of
  twelve approved turns, one fixture squash merge) passed before agents delivered
  themselves; that harness is retired with guarded delivery. The inventory records a disposition for every scenario,
  marks the candidate not release-ready and records no independent integrated review
  of it. Evidence: [GitHub delivery](evidence/s07a-github-delivery.md),
  [release candidate](evidence/s07b-release-candidate.md),
  [inventory](evidence/release-candidate-inventory.json).
- **Task commit publication** (#1199, ADR-1016) — **Retired.** cab pushes nothing: agents push
  their own branches, and the push transport, branch grants, task branches and their tests are
  removed (A36). Before then, one bounded live run on the fixture repository published
  a task commit, opened the PR and pushed a repair commit to the same branch, with
  verified cleanup; it was coordinator-level with no model turns, and a real foreign
  push, force-push and approval mode were not exercised live in that run. Evidence:
  [branch publication](evidence/2026-10-19-branch-publication.md). Recovery from an outside
  change (#1206) is **Retired** with it; recorded recovery approvals stay readable. Before then,
  one bounded live run on the fixture repository overwrote one harness-made outside head and adopted another
  (made through the git-data API, not a foreign `git push`), then pushed on top of the adopted head, with verified cleanup; it was coordinator-level with no model
  turns and a harness stand-in for the operator's approval. Evidence:
  [branch recovery](evidence/2026-10-28-branch-recovery.md).
- **Status mapping** (#1194, ADR-1017, ADR-1024) — **Bounded.** Deterministic tests cover the
  mapping save rules (in-flight readiness, unavailable source, versions), the service
  caller's authority from the saved mapping alone and its readiness exemption, each event's write once per transition, the
  conditional re-read and its skipped write, uncertain and non-holding records, restart
  resumption, and the editor and task presentation (`status-mapping-store`,
  `status-mapping-service`, `github-delivery-provider`, `operator-api`,
  `operator-project-readiness-browser`, `status-mapping-live-harness`). One bounded live run on a
  scratch user-owned Project wrote `turnStarted` and `handedBack` through the real writer,
  coordinator and provider, each read back by the provider and independently by `gh`, with 0
  model turns, and deleted the Project with verified cleanup; two earlier attempts failed in the harness's own setup; the passing
  run on the final product code is the fourth. A skipped write, `held`, `done` and a Codex lead turn were not exercised live.
  Evidence: [status mapping live run](evidence/2026-10-21-status-mapping-live.md).
  The Jira variant (#1321, ADR-1020) is **Bounded.** Deterministic tests cover the mapping save rules by
  readiness, the service-only `issue.status` authority from the saved mapping, the single-transition write with its
  four skips, the status-write queue and its limit, Done on closure, `issue.close` narrowed to the mapped
  done status, and the Item source tab's Jira editor and task notes (`status-mapping-jira-store`,
  `status-mapping-jira-service`, `jira-issue-delivery-provider`, `operator-api`,
  `operator-jira-source-browser`, `status-mapping-draft`, `operator-delivery-presentation`). The handed-back
  event now comes from registered change requests (`status-mapping-service`), and the Jira live harness, which
  drove guarded delivery, is retired; the run below predates that. One bounded live
  run on Jira Cloud and gitlab.com (guarded to the fixtures, 15 planned writes,
  no merge, 0 model turns) imported, held, unblocked and started a task, wrote `turnStarted`, commented,
  labelled, opened a merge request keyed to the issue, skipped `handedBack` and `done` as recorded
  no-ops, closed the issue by its one Done transition and deleted what it created, with verified cleanup;
  the first write attempt failed in the harness's link direction. The run proves one team-managed project with
  global transitions, so the several-transition and no-transition skips are scripted only, and the handback
  was settled twice in the recorded run. A settlement now survives cab's own confirmed close, so the harness
  settles once; the scripted site covers that, and a single-settlement live run has not been made. Evidence:
  [Jira delivery live run](evidence/2026-10-31-jira-delivery-live.md).
- **Task publication** (#1167, ADR-1017, ADR-1018) — **Bounded.** Deterministic tests cover the
  publication caller's authority and readiness exemption, the create's read-back and its refusals, the
  state machine (review, confirm, send, unknown outcome, Link, Abandon, failure), conversion in place and
  the sync's duplicate guard, the operator API, CLI and the panel at desktop, phone and WebKit
  (`task-publication`, `delivery-store`, `github-delivery-provider`, `operator-task-publish-api`,
  `operator-task-publish-browser`, `operator-cli-delivery`, `task-publication-live-harness`). Three bounded
  live runs on scratch user-owned Projects with 0 model turns confirmed every step of both publications
  (issue, Project item, Ready option) by the provider's read-back, converted both tasks in place and
  imported no duplicate on a real sync, with verified cleanup (attempt 2); the last assertion, that the
  repository-target task is still Ready after that sync, **failed** there, a lag rule was added, and attempt 3
  stopped before the sync because the Project did not list the item, so that assertion is **unqualified live**;
  the allowance is spent. Evidence: [task publication live run](evidence/2026-10-22-task-publication.md).
- **Operations, recovery and cutover** (R06) — **Bounded.** A disposable launchd
  service lifecycle with database backup/restore passed, and current-schema backup,
  verify and restore with exact owned-process recovery passed locally. Deterministic
  tests prove that a restored Stop keeps an ended turn held until Resume, independent
  Stop/Resume and one post-restore admission; the launchd proof restores populated paused/unready
  records and confirms start, restart and stop without admission, and injects no live
  recovery receipt. Actual old-work disposition and cutover are unproved. Evidence:
  [operations](evidence/s08a-operations-2026-09-30.md),
  [final recovery](evidence/s08b-final-recovery.md),
  [cutover proposal](operations/standalone-cutover-proposal.md),
  [macOS operations](operations/standalone-macos.md).
- **React operator foundation, task views and configuration** (UI03; setup,
  configuration and recovery) — **Passed** for the changed presentation and behaviour
  with the production Vite bundle, the same-origin authenticated service, disposable
  SQLite and Chromium, using deterministic runtime and provider fixtures. No real model
  or provider execution, deployment or human visual acceptance is claimed. Evidence:
  [React foundation](evidence/ui02-foundation.md),
  [task views](evidence/ui03-tasks.md),
  [configuration and recovery](evidence/ui06-configuration.md),
  [shared presentation](evidence/ui08-foundation.md),
  [command lifecycle](evidence/ui-command-lifecycle.md); contracts:
  [foundation](https://github.com/chrisbanes/cab/blob/archive/legacy-task-service/docs/design/ui02-foundation.md), [task views](https://github.com/chrisbanes/cab/blob/archive/legacy-task-service/docs/design/ui03-tasks.md),
  [configuration](https://github.com/chrisbanes/cab/blob/archive/legacy-task-service/docs/design/ui06-configuration.md),
  [presentation](https://github.com/chrisbanes/cab/blob/archive/legacy-task-service/docs/design/ui08-foundation.md).
- **Guided project setup** (#841, ADR-1009) — **Passed** for deterministic
  coverage: real SQLite and temporary Git checkouts for the atomic create, origin
  matrix and folder boundaries (`project-setup`, `operator-setup-api`), a fake
  `fetch` for the discovery reader (`github-discovery`), and Chromium journeys for
  setup, picker and the credential row with WebKit smokes for setup and the picker
  (`operator-setup-browser`, `operator-setup-picker-browser`,
  `operator-discovery-credential-browser`), including the atomic inline lead and optional
  starter agents, runtime selection/readiness, frozen unknown-outcome receipt readback,
  starter Permitted agents, ordinary revocation and later-project defaults, the
  leave prompt and the ready check's Resume, Keep paused, blocked, full-capacity and
  unknown-outcome journeys and its Import issues recovery for a linked GitHub Project, with
  the seven/eight-interaction first-run journeys with starters on and off at desktop,
  phone and explicit WebKit coverage (`operator-setup-model` covers wait items). Live
  evidence is bounded to one read-only discovery probe against api.github.com and
  one real home-folder listing, recorded as counts in
  [project setup evidence](evidence/ui07-project-setup.md). Limits: typed repositories carry
  a provisional identity; the discovery token is ambient to the runtime environment;
  no project delete or archive exists, so creation is recovered by editing in
  project configuration.
- **Structured questions and Inbox** (A12, UI01, UI02) — **Bounded.** The full
  cab form (grouped text, single and multiple choice, constraints, custom text),
  durable validation and replay, shared task and Inbox entry points and desktop/phone
  viewport journeys pass in deterministic service, SQLite and browser tests. Native
  evidence is the bounded protocol and one actual service journey for a synchronous
  single-choice request with custom text; grouped native shapes are deterministic
  only. No additional live model attempt or physical-device qualification is claimed.
  Evidence: [native input](evidence/ui01-runtime-input.md),
  [Inbox and questions](evidence/ui05-inbox-questions.md).
- **Task overview, evidence and search** (criteria in
  [Task overview and evidence](#task-overview-and-evidence)) — **Passed** by
  deterministic browser, service and persistence coverage plus one bounded live
  callback transport. Criterion extraction covers supported literal checklists only,
  and captured references do not establish that an agent read them. Pen
  comparison-image loading is only partly verified, so no saved-design
  visual-acceptance claim is made for those images. Evidence:
  [task workspace](evidence/ui04-task-workspace.md).
- **Assembled operator journey** (UI01–UI03 end to end) — **Bounded.** The production
  UI, authenticated service and SQLite create a local task, record its native answer
  and inspect the bound result. Offline qualification uses a fake App Server, and the
  one finite live journey passed with verified cleanup. The display of answered native
  requests after their endpoint closes was verified deterministically, not live.
  Physical-device acceptance is not claimed. Human visual/usability acceptance is
  tracked on [#736](https://github.com/chrisbanes/cab/issues/736), which is closed
  as completed; the evidence records no separate acceptance statement. Evidence:
  [integrated operator](evidence/ui07-integrated-operator.md),
  [inventory](evidence/release-candidate-inventory.json).
- **Operator UX refinements** (UX01–UX05) — **Unproved.** No evidence record maps
  these scenarios.
- **Task workspace inspection** (WI01–WI13) — **Passed** by the deterministic suites
  below; live evidence is **bounded** to one repository-free actual-turn journey for
  the actual-turn portion of WI06 and one reduced journey (three starts, no local
  review) in which the Stop hold was retained. Review delivery is qualified offline
  only, as are native successive-turn, restart, failed, interrupted and
  uncertain-capture cases. Evidence: [turn capture](evidence/wi03-turn-capture.md),
  [inspection and review](evidence/wi01-wi13-workspace-review.md).
- **Operator follow-up to a completed lead** — **Passed** by the deterministic suites
  below, with a **bounded** real-runtime journey: the lead recorded a result, a paused
  local review resumed it, and the resumed turn on the same thread received the
  review's anchors and reported a result. Evidence:
  [live follow-up](evidence/issue-828-operator-follow-up-live-2026-10-09.md).
- **Claude execution harness** (C5-1–C5-4) — **Bounded.** Fault, rejection,
  policy, Stop and restart holds are covered by deterministic tests, and the guarded
  driver (`npm run mixed-runtime:live`) passed each journey on Claude Code `2.1.296` (scrub,
  Stop and crash on their second attempt after harness repairs, Stop on `sonnet`): Claude-only, Codex lead with a Claude worker, Stop, and a service crash
  recovered through the service seam (no operator route) on the same session. The
  crash journey now expects held-turn release and Start again instead, and C5-2 now
  runs as the `codex-lead` facet (a Codex lead alone, since delegation was removed);
  neither is yet re-qualified live. The token scrub is qualified for sandboxed Bash only. Untested surfaces, including
  the launchd-installed service, other platforms and token expiry, remain limits.
  Evidence: [Claude journeys](evidence/issue-827-claude-journeys-2026-10-12.md).

- **Native harness setup** — Native authentication, instruction/skill discovery,
  inherited harmless MCP/hook fixtures, bound cab callbacks and start/resume passed
  on both installed harnesses. Deterministic coverage must retain legacy history,
  receipts, credential redaction and ownership while refusing legacy resume and
  obsolete writes. Completion also requires integrated real-runtime Stop and
  completed → interrupted → explicit recovery journeys, operator browser flows,
  exact process/callback evidence and final-head checks/review. This does not qualify
  arbitrary extension side effects or authorise switching the installed service.
  [Native setup evidence](evidence/issue-1569-native-setup-2026-11-09.md) records
  passing native start/resume, Stop and explicit recovery for both harnesses,
  including retained failures and Claude's separately approved recovery attempt.

### Execution control, recovery and access

These are required of the integrated service. The feasibility gate exercises the
corresponding boundaries with bounded fixtures only and does not pass the complete
scenarios.

- **Unavailable coordinator:** persist eligible and held intents, crash/restart the
  service with policy/storage initialization failing. No queued intent reaches
  the runtime. Admitted turns/tools may survive abrupt service or App Server death;
  preserve writer/capacity holds, expose uncertainty and block replacement until
  independently resolved. Verify the documented operator recovery path.
- **Admission race:** pause, stop, revoke authority or change a dependency while
  dispatch is pending. Prove a defined effective-admission boundary: either an
  already-admitted active turn is accounted for, or the pending turn stays held.
- **Uncertain launch:** inject lost response and crash before/after submission and
  binding. Reconcile one execution or hold uncertainty; zero observations must
  not trigger a duplicate. Repeat with superseded work revisions.
- **Stop and writer replacement:** stop before start, during launch and during a
  writing tool/process. Persist Stop, request cancellation and observe for a bounded
  interval. Unresolved Stop/writer/capacity holds survive late effects and restart.
  Normal successful bound terminal turns may hand off after all cab callbacks
  end and no other hold or known unfinished execution remains; serialize exactly one
  successor. A missing diagnostic tool item alone does not hold normal completion;
  missing/conflicting terminal identity/status does. Test both and the other negative
  hold cases, and disclose accepted unobserved-effect/detached-child overlap. Never
  infer physical exclusion from acknowledgement, timeout, lease expiry or normal
  handoff.
- **Capacity and results:** at capacity one, a waiting lead yields and results resume
  the recorded recipient. Duplicate/reordered results and restart produce one
  logical continuation; paused/stopped recipients remain held.
- **Workspace preservation:** crash during creation, retention and cleanup; verify
  task binding, uncommitted files, independent conversation lifecycle and safe
  handling of missing workspaces. Include repository-free and multiple-repository work.
- **Dependency completeness:** initial or later incomplete GitHub reads hold dispatch;
  native blocker closure/removal releases it, reopening reapplies the gate, and
  local cancellation does not clear a local blocker. Existing holds remain.
- **Access:** spoofed tool identity and stale approvals fail; qualify the design's
  explicit write/network/approval policy with attributable command evidence and
  disclose broad reads, temporary roots and ambient-access limits. A standalone
  command result cannot prove persisted model-turn history; test that separately.
  Strict outside-read denial is not part of default acceptance, and the feasibility
  gate does not certify every tool class or require a general model-tool allowlist;
  ordinary file edits and the broader enabled tool policy are tested in the
  integrated service. The feasibility gate records model-originated escalation
  rejection as unproved and relies on the effective-policy and attributable
  write/network/history evidence. The product's denial requirement remains: the
  runtime adapter rejects unexpected approval callbacks without granting access
  (deterministic test), and the integrated approval flow is tested before release. A
  fixture does not prove Codex rejected a model-originated escalation. Demonstrated
  policy breaches still block the affected capability.

A failure blocks the dependent claim. Only an explicit product decision changes a
requirement, and a changed contract is not a retroactive pass of an earlier probe.
Observations from the BB prototype are regression examples, not dependencies on
future BB releases. Exact transactions and runtime-specific test seams belong to the
[standalone design](https://github.com/chrisbanes/cab/blob/archive/legacy-task-service/docs/design/standalone.md) and the runtime contracts.

### Task overview and evidence

The [design foundations](../design/DESIGN.md) set presentation rules; a mockup does not prove
persistence, permissions, runtime behaviour or delivery. The behavioural contract is
in [SPEC.md](SPEC.md#operator-interface-and-human-requests). These outcomes apply
wherever Overview, Inbox, project and cross-project List/Board, and task detail
expose the behaviour:

- **Brief provenance:** local and imported examples show the desired outcome,
  acceptance criteria and recorded decisions without inventing missing content.
  GitHub requirements stay source-owned; agent plans and decisions are distinct.
- **Assignments:** assignments of one task, including older delegated ones and two
  using the same agent, have distinguishable responsibilities, requesters and result destinations.
  The project lead remains identifiable; known waits and unknown state are clear.
- **Results and evidence:** name current and earlier results with redacted reporter
  names and supplied summaries or recorded time. Local Details retains reporting
  assignment, exact result/work/source identity and relevant revisions. Recorded evidence-to-criterion relationships
  are visible. Agent claims, recorded verification and missing, stale, unavailable
  or redacted evidence remain distinguishable; absence is never a pass.
- **Navigation and attention:** List, Board, overview and attention entry points
  preserve task/project/source context. Ordinary progress and dependency waiting
  stay outside the attention inbox. Questions, approvals and uncertain execution
  remain visible and their existing controls reachable.
- **Reading and responsive states:** laptop and phone designs cover empty tasks,
  long briefs, parallel work, pending requests, failed refresh and unavailable
  evidence. Expanded detail, reading position and unfinished replies survive
  updates; routine progress does not interrupt the operator's reading.

Qualify these against the real UI/service with attributable records. Use
deterministic browser/service/persistence coverage; static Pen fixtures do not pass
them:

- **Criteria and comparison:** acceptance criteria with supported, failed,
  unverified and stale evidence keep their result/assignment/revision attribution
  and imply no overall pass. Correctly paired before/after captures, missing sides,
  unavailable/redacted material and revision mismatch remain distinguishable on
  desktop and phone; earlier evidence stays reachable.
- **Feedback:** opening from a result, criterion or artifact preserves its exact
  context. The editable draft names the local lead destination. Confirmed sends
  show a receipt; confirmed failures retain input for retry; uncertain outcomes
  reconcile before resending without duplicate messages. No feedback action
  grants approval, changes task state or posts to GitHub.
- **Viewing reference:** on Review, new results, superseded evidence and changed source
  requirements are distinguishable from the viewed revision. No baseline,
  unknown comparison and failed refresh are explicit. Viewing alone never
  records approval or clears an independent hold.
- **Result review requests:** a review the lead requested appears once in the Inbox
  and opens the same panel from Home, the Inbox and the task's attention card. The
  operator reaches the decision, recommendation, criteria, evidence and remaining
  uncertainty without the conversation, within the review-result budget. What the lead
  reported stays labelled apart from what cab recorded, and a validation's checked head
  is compared with the head cab recorded for the result. A response records once with a
  receipt; a superseded, withdrawn or closed review takes none, and a stale send keeps its
  draft. Routine results raise no review, and neither response approves, merges or
  completes the task.
- **Assignment context:** on Execution, captured supplier/brief/instruction/agent/source
  references are distinct from current requirements, with omissions visible.
  Available references are not labelled read without evidence; secrets and
  unavailable runtime history are not exposed.
- **Changes and delivery:** recorded diff/commit/PR/check/finding relationships
  identify the checked revision and known repair owner. No PR, changed head,
  stale provider data and merged-but-incomplete task states remain truthful.
  Refresh performs no write, and exact approvals and independent holds persist.
- **Search and return:** search is reachable through shared desktop and phone
  navigation. Similar cross-project matches each retain project/task/type
  attribution; opening a historical match reaches its exact section/revision.
  Query, filters, selection and reading position survive opening and returning,
  including the originating workspace view. Empty results, partial retained
  coverage, failure and inaccessible material never imply complete capture.
  Review-only state specimens are absent from product navigation. Verify keyboard
  access and preservation of disclosures/drafts on the connected journeys.

No routes, API schema, artifact-storage mechanism or new runtime capability is
prescribed by these checks.

### Task workspace inspection evidence

Comparison reads use `GET /api/operator/tasks/{taskId}/comparisons`. The 5-second
observation budget is not a strict wall-clock response guarantee: awaited binding
validation and bounded child cleanup can extend response time. Use production service
APIs, real filesystem/Git and SQLite fixtures for the deterministic cases, including
bounded sizes, process restart and cleanup, and verify the integrated production UI
on desktop and phone. Record source/runtime identity, observed captures, limits and
exact resource cleanup, and reuse unaffected runtime evidence.

| Criteria | Deterministic evidence |
| --- | --- |
| WI01–WI02 Files across repository-free and multiple-repository workspaces, safe previews, PDF canvas and no download | `operator-files-browser.test.ts`, `operator-pdf-render-browser.test.ts` |
| WI03 path, binding, exclusion, race and current-session privacy on comparison reads, capture and review anchors; current policy rechecked after awaited filesystem and stored-projection work; exact binding, safe capture/read and rename-path filtering | `workspace-inspection.test.ts`, `workspace-comparison.test.ts`, `operator-comparisons.test.ts`, `turn-capture-service.test.ts`, `operator-task-review.test.ts`, `operator-workspace-inspection.test.ts`; real SQLite/filesystem fixtures and authenticated HTTP |
| WI04–WI05, WI08 Branch/Uncommitted selection, per-repository exact baselines, honest unavailable states, stable reads and Refresh | `workspace-comparison.test.ts`, `operator-comparisons.test.ts` (real Git repositories; no ref/index mutation), `operator-changes-browser.test.ts`, `workspaces.test.ts` (inspection identity reuse) |
| WI06 actual-turn identity, bounded before/after capture, pending and latest-finished Last turn, latest replacement, restart, held failure and the three-start lifecycle | `turn-capture-service.test.ts`, `turn-capture-harness.test.ts` (SQLite, production service admission, fake runtime, authenticated read and restart), `operator-changes-browser.test.ts`, `inspection-review-lifecycle.test.ts` |
| WI07 recorded HEAD, branch and dirty flag; failed observation still records the result; linked files from the workspace, then the recorded commit after edit and cleanup, and never-committed changed files unavailable; cleanup refusal until commit, delivery or reset | `result-workspace-identity.test.ts`, `operator-artifact-source.test.ts`, `operator-cli-evidence.test.ts` |
| WI09 Board and Search origins, section links and exact direct links | `operator-inspection-navigation-browser.test.ts` |
| WI10–WI11 immutable comparison-side/range/hash anchors with optional result association; durable draft/sealed/discarded context; original context after edits, rename/delete, latest-capture replacement, restart and workspace cleanup; missing comparison stays unknown and retained bytes are not retargeted; the copied export is independent of latest-turn replacement | `workspace-comparison.test.ts`, `turn-capture-service.test.ts`, `operator-comparisons.test.ts`, `review-anchor-retention.test.ts`, `review-anchor-durability.test.ts` |
| WI10–WI13 multi-origin anchors, draft edits, reload continuity, lost-response reconciliation, sent inspection, next review and sign-out privacy | `operator-local-review-browser.test.ts`, `local-review.test.ts` |
| SQLite persistence and offline backup/verify/restore of review-anchor BLOBs (integrity, foreign-key and exact-byte readback); startup drops retained result evidence and keeps other anchors | `review-anchor-durability.test.ts`, `result-reference-migration.test.ts`, `workspaces.test.ts`, `operator-web-http.test.ts` |

`turn-capture-harness.test.ts` also proves the offline harness's one-dispatch
guard, finite deadlines/read count, delayed start and terminal handling,
uncertain Stop/reopen hold preservation, and checkpoint privacy. Fake-runtime
tests qualify this control boundary only; they do not prove native Codex
behaviour. The guarded `test/workspaces/turn-capture-qualification/live-turn-capture.mjs` entry ran one
repository-free actual journey for the actual-turn portion of WI06; the
[turn-capture evidence](evidence/wi03-turn-capture.md) records its runtime
identity, exact capture assertions, SQLite readback, shutdown proof and limits.
The guarded `test/workspaces/inspection-qualification/live-inspection-journey.mjs` entry ran a reduced actual
journey (three starts, no local review) in which the Stop hold was retained; see the
[inspection and review evidence](evidence/wi01-wi13-workspace-review.md). Neither
covers native successive-turn, restart, failed, interrupted or uncertain-capture
cases, and review delivery is qualified offline only.

The integrated anchor fixture reports a result while its turn comparison is still
pending, then stages review anchors from the finished exact comparison; each anchor
keeps that comparison's own observation time and bytes. This does not imply that
the result callback stopped later writes or that a review was delivered or
received. Results recorded without workspace state, including those from before
it existed, read as "Workspace state was not recorded".

### Operator follow-up to a completed lead

A message, contextual feedback or review sent to a completed lead of an open task
resumes it. Service, read model and operator UI are covered by these deterministic
suites; the real-runtime journey (`test/coordination/follow-up-qualification/live-operator-follow-up.mjs`) is
recorded in the
[live follow-up evidence](evidence/issue-828-operator-follow-up-live-2026-10-09.md).

| Criteria | Deterministic evidence |
| --- | --- |
| Message, contextual feedback or review to a completed lead on an open task resumes it once, linked to its latest result, with exact anchors and a `resumedLead` receipt | `coordination.test.ts`, `local-review.test.ts`, `task-feedback.test.ts`, `operator-follow-up.test.ts` |
| Send composed while the lead ran becomes a follow-up after it completes | `coordination.test.ts`, `local-review.test.ts` |
| Definitive refusals with the draft kept: done or cancelled task, held lead, non-lead, newer or ambiguous lead work, stale version | `coordination.test.ts`, `local-review.test.ts`, `operator-follow-up.test.ts` |
| Replay returns the original receipt without a second resume; reconciliation fences on the lead's version | `coordination.test.ts`, `local-review.test.ts`, `operator-follow-up.test.ts` |
| Holds, approval, readiness and merge authority unchanged; a paused project does not dispatch until unpaused; the resumed turn continues the lead's thread at the next work revision | `operator-follow-up.test.ts` |
| `leadFeedback` read model and recovery-continuation flag; a review never records a continuation | `operator-follow-up.test.ts`, `recovery-continuation.test.ts` |
| One identical status line before sending in the Reply composer, contextual drafts and Local review (1366 px, 390 px, keyboard); Send label unchanged; resumed receipts; refusals keep the draft | `operator-local-review-browser.test.ts`, `operator-review-browser.test.ts` |
| Local review shows the recovery-continuation copy only while the flag is set (panel rendering; the flag itself is proved in `recovery-continuation.test.ts`) | `operator-local-review-browser.test.ts` |

## Drafting runs

A drafting run proposes a task title and outcome for the composer, an improved
title and body for an imported issue (Improve with lead), or a project's or agent's
instructions from selected operator feedback (an instruction proposal), without
creating or changing anything.
Service, API and composer are covered by these deterministic suites on both
harnesses; the real-runtime runs are recorded in the
[live drafting evidence](evidence/2026-10-18-drafting-live-run.md) and the
[live issue drafting evidence](evidence/2026-10-20-issue-drafting-live-run.md).

| Criteria | Deterministic evidence |
| --- | --- |
| A rough idea yields a proposal drafted in a disposable copy of the linked repositories at their configured commits; no task, assignment or task workspace is created, and the copy is deleted | `drafting-service.test.ts` (Codex and Claude) |
| A run counts against the global and project limits and waits when either is full; a paused project holds it; a project without a lead refuses | `drafting-service.test.ts` |
| Stop, the time limit and a restart hold the run until the runtime is seen to end, release capacity only then, delete the copy and settle it as interrupted; unverifiable termination keeps capacity; a queued run stops at once | `drafting-service.test.ts` |
| An invalid proposal is refused so the lead can retry; a turn with no proposal fails; only the running draft's own thread can propose | `drafting-service.test.ts` |
| The turn-request migration keeps rows, sequences and links; an unclaimed proposal expires after 24 hours | `drafting-runs.test.ts` |
| Commands are receipted by key; a replay returns the receipt and other content conflicts; the read needs a session | `operator-drafting-api.test.ts` |
| The composer fills empty fields, offers Replace or Keep beside typed text, reattaches after a reload, keeps text through Stop with Retry, and shows the no-lead state; nothing is saved without Save draft or Create and start (1366 px, 390 px, WebKit phone) | `operator-composer-drafting-browser.test.ts`, `composer-drafting-model.test.ts` |
| An issue run records the synced title and body it starts from and proposes a replacement title and body (the body may exceed a brief's limit) through its own tool; blank or oversize proposals are refused; no task, assignment, workspace or delivery record is created; Stop and the time limit behave as for a brief run; existing databases migrate and read as briefs | `drafting-service.test.ts` (Codex and Claude), `drafting-runs.test.ts` |
| A confirmed operator edit makes exactly one `issue.edit` on the bound issue under the repository grant, with read-back; imported content is not copied, so the next sync shows the new title and outcome; no grant, a runtime caller, an unapproved or altered review and another issue are refused; it is offered on any open imported task, including running, unready or held work, and not on a closed one | `operator-issue-edit.test.ts` |
| An issue changed on GitHub after the draft started is refused as stale at review and again at the provider before any write; an unknown outcome stays uncertain across a restart and is never resent | `operator-issue-edit.test.ts`, `github-delivery-provider.test.ts` |
| Commands are receipted by key; excluded text, a stale copy, a missing grant and a runtime actor are refused; the task read reports the first unavailable reason and the latest edit | `operator-issue-edit-api.test.ts` |
| Improve with lead runs from note to proposal, edit, full current-and-proposed review and send, shows disabled, stale (Redraft) and uncertain (held, no resend, kept across a reload) states, and sends no task or comment command (1366 px, 390 px, WebKit phone) | `operator-issue-improve-browser.test.ts`, `issue-improve-model.test.ts` |
| An instruction run is given only the selected operator feedback (messages, operator follow-ups, a comment once) and the target's current text; ineligible, foreign, duplicate, undisclosable and over-limit selections and a non-permitted or revoked agent are refused with no run; its tool requires evidence for exactly the selected items and changed text unless insufficient, and may hold the target's own text; generating changes no instructions, task or assignment; the store rebuild keeps every brief and issue row | `drafting-service.test.ts` (Codex and Claude), `drafting-runs.test.ts`, `startup-snapshot.test.ts` |
| The feedback list is newest first, paged and withholds excluded text; the start replays by key and refuses a stale project or undisclosable text; the read needs a session, discloses only the target's text and names every project using an agent target; Accept is one version-fenced configure that leaves existing assignments on their revision; a changed target reads as changed and its configure is refused; Reject changes nothing | `operator-instruction-proposal-api.test.ts` |
| Instruction proposals run from keyboard selection and an agent target, with the reuse disclosure, to provenance, exact current and proposed text, edit, Reject, Redraft and one Accept that names the new revision; a target changed elsewhere makes Accept unavailable and sends no configure; a reload reattaches (1366 px, 390 px) | `operator-instruction-proposal-browser.test.ts`, `instruction-proposal-model.test.ts`; live run in [instruction proposal evidence](evidence/2026-11-11-instruction-proposal-live-run.md) |
| A refused redraft retains the reviewed run and editor through unmount/reload; unknown starts preserve exact replay identity and read errors remain unknown. Proposal-only configuration recovery verifies service operation receipts before confirming or closing, keeps confirmed save separate from uncertain close, preserves stable keys through reload, and distinguishes a later writer. Forged/mismatched local data, unavailable reads, storage failures and auth invalidation cannot create a confirmed save or restore purged data. Initial lifecycle loading/failure is retryable without false archive copy; failed refresh retains the mounted draft | `instruction-proposal-model.test.ts`, `operator-settings-state.test.ts`, `operator-instruction-proposal-browser.test.ts` |

## Task Git access

Task worktrees are made from cab's managed repository, and each task turn can write its
Git metadata roots and nothing of the operator's checkout. The service and both runtimes
are covered by deterministic suites; the sandboxes are proved by the
[probe](evidence/task-git-access-probe-2026-11-05.md) and one
[live service turn per harness](evidence/2026-11-05-task-git-access-live.md), which CI
does not repeat.

| Criteria | Evidence |
| --- | --- |
| A task worktree comes from a bare reftable repository per project and source with the source's objects as its alternate; a second task of the project reuses it and another project gets its own; a requested commit resolves in it; the source's worktree list and refs are unchanged | `workspaces.test.ts` |
| A managed repository whose alternates or ref format changed is refused with a reason and no worktree; a worktree redirected to another admin directory is held; a legacy binding of the source checkout validates and cleans up as before; cab's status never runs the configuration of a submodule an agent staged | `workspaces.test.ts` |
| Archive and deleted-project cleanup remove the worktree from the managed repository and keep the repository | `workspaces.test.ts`, `deleted-project-cleanup.test.ts` |
| A task turn sends its three Git roots (with network access when enabled) and a draft turn sends none; Git confined to the workspace and those roots branches, commits, amends, rebases and deletes a branch, while the managed config and the source stay unwritten | `task-git-access.test.ts` |
| Codex adds the roots to `writableRoots`; Claude adds them to the sandbox `allowWrite` while its file-editing hook still refuses them; both disclosures name the writable paths and their limits | `codex-runtime.test.ts`, `claude-runtime.test.ts`, `operator-execution-runtime.test.ts` |
| Comparisons against a base branch read the operator's branches from the source checkout | `operator-comparisons.test.ts` |

## Local listening

A project's local listening lets Claude Code task turns bind local ports with outbound
network denied; Codex turns are unchanged and listen only with command network access
([ADR-1027](adr/1027-local-listening-for-test-fixtures.md)). The service and both runtimes
are covered by deterministic suites; the sandboxes are proved by the
[probe](evidence/local-listening-probe-2026-11-06.md) and one
[live service turn per harness](evidence/2026-11-06-local-listening-live.md), which CI
does not repeat.

| Criteria | Evidence |
| --- | --- |
| Without the option Claude's sandbox denies binding `127.0.0.1`; with it Claude binds and serves while outbound stays denied; Codex binds only with network access on | [probe](evidence/local-listening-probe-2026-11-06.md) |
| The setting is off by default, versioned and operator-only through the API and `project prepare --local-listening`; no coordination tool names it | `operator-command-network.test.ts` |
| Settings shows it as a switch with its disclosure and saves it as a versioned change; the change list and wording come from shared copy | `operator-project-config-general-browser.test.ts`, `operator-settings-presentation.test.ts` |
| A Claude task turn records the setting at its own admission; Codex turns, drafting runs and draft turns record it off, and unadmitted turns read none | `command-network-admission.test.ts`, `draft-turn.test.ts` |
| Each harness gets the expected policy for every combination of local listening and command network access | `command-network-admission.test.ts` |
| Claude adds `allowLocalBinding` only on a non-read-only turn with local listening; Codex's `sandboxPolicy` never changes for it | `claude-runtime.test.ts`, `codex-runtime.test.ts` |
| Both disclosures state local listening within the disclosure caps; the CLI and task page show a Claude turn's admitted value | `operator-execution-runtime.test.ts`, `operator-cli-browse.test.ts`, `operator-harness-assignment-browser.test.ts` |
| Project deletion removes both tables | `project-deletion.test.ts` |
| A live task turn in each harness binds and serves on `127.0.0.1`, and Claude's outbound stays denied | [live evidence](evidence/2026-11-06-local-listening-live.md) |

## Sandbox level

A project's sandbox level ([ADR-1034](adr/1034-harness-native-sandbox-escalation.md)) is
`strict`, `escalate-approval`, `escalate-auto-review` or `unsandboxed`. A new project starts at
`escalate-auto-review` ([ADR-1040](adr/1040-auto-review-by-default.md)); a project created
earlier keeps its level, and one with no stored level reads `strict`. At `unsandboxed` its task
turns run without the harness sandbox so they can launch browsers and Android emulators: Codex
sends `dangerFullAccess` and Claude Code disables its sandbox, with Claude's tool policy and
edit-hook confinement unchanged ([ADR-1029](adr/1029-skip-sandbox-for-host-tools.md)). The
service, both runtimes and the operator surfaces are covered by deterministic suites; the
sandbox behaviour is proved by the [probe](evidence/skip-sandbox-probe-2026-11-09.md) and by one
live service turn per harness and level, recorded by `npm run skip-sandbox:live` in the [live
record](evidence/2026-11-11-sandbox-level-live.md), which CI does not repeat.

| Criteria | Evidence |
| --- | --- |
| Under each harness's sandbox Chromium and the emulator fail; with Claude's sandbox disabled both succeed | [probe](evidence/skip-sandbox-probe-2026-11-09.md) |
| A new project starts at `escalate-auto-review`; the level is versioned and operator-only through the API and `project prepare --sandbox`; the retired `dangerouslySkipSandbox` field is refused and no coordination tool names it | `operator-command-network.test.ts` |
| A project created without a level through the API or `project prepare-create` stores and reports `escalate-auto-review`, a given level is kept, and a fresh installation's built-in project starts there | `operator-command-network.test.ts`, `built-in-project.test.ts` |
| A project with no stored level, the built-in project included, or a stored `strict` reads `strict` after a restart, and startup writes no row for it | `built-in-project.test.ts` |
| Settings, guided setup, `project prepare-create` and both policy disclosures name the new-project default; the escalate levels list Claude's unscrubbed environment and the auto-mode wait | `operator-settings-presentation.test.ts`, `operator-setup-model.test.ts`, `operator-execution-runtime.test.ts`, `operator-command-network.test.ts` |
| The startup migration maps a stored skip-sandbox `true` to `unsandboxed` and everything else to `strict`, leaves unrecorded turns unrecorded and drops the old tables; a database without them gets both tables empty | `startup-snapshot.test.ts` |
| A task turn of either harness records the level at its own admission and runs unsandboxed only when admitted at `unsandboxed`; drafting runs and draft turns record `strict` and unadmitted turns record nothing | `command-network-admission.test.ts`, `draft-turn.test.ts` |
| Codex sends `dangerFullAccess` with approval `never` and never to a read-only turn; `strict` leaves `workspaceWrite` unchanged | `codex-runtime.test.ts` |
| Claude disables only the sandbox, keeps permission mode and tool lists, and still confines Write to the hook roots; the self-test does not gate such a turn and its passed probe is not consumed | `claude-runtime.test.ts` |
| Both disclosures state the grant and the risks within the disclosure caps and neutral wording | `operator-execution-runtime.test.ts`, `neutral-runtime-copy.test.ts` |
| Settings asks for confirmation on a change to `unsandboxed` and saves `strict` without one; the change list and each turn's admitted level read from shared copy | `operator-project-config-general-browser.test.ts`, `operator-settings-presentation.test.ts`, `operator-harness-assignment-browser.test.ts` |
| `project get` and `assignment get` show the level and the turn's admitted level, and mark network access and local listening superseded at `unsandboxed` | `operator-cli-browse.test.ts` |
| Project deletion removes both tables | `project-deletion.test.ts` |
| A live task turn in each harness at `unsandboxed` launches Chromium and boots the emulator, and at `strict` does neither, with the same runtime policy as skip sandbox sent | [live evidence](evidence/2026-11-11-sandbox-level-live.md) |

## Sandbox escalation

At the `escalate-approval` sandbox level ([ADR-1034](adr/1034-harness-native-sandbox-escalation.md))
a Codex task turn keeps its sandbox and can ask to run one command outside it; the operator
approves or declines it in the Inbox. The service, the Codex runtime and the operator surfaces
are covered by deterministic suites; the harness contracts are proved by the
[probe](evidence/sandbox-escalation-probe-2026-11-11.md), and approve and decline through cab by
one bounded live run, `npm run escalate-approval:live`, in the
[live record](evidence/2026-11-12-escalate-approval-live.md), which CI does not repeat.

| Criteria | Evidence |
| --- | --- |
| The operator can choose `escalate-approval`, versioned and operator-only through the API and `project prepare --sandbox`; the startup migration widens the stored levels in place | `operator-command-network.test.ts`, `startup-snapshot.test.ts` |
| A Codex or Claude Code task turn is admitted at the level and runs with the escalation policy, with the escalation hint at preflight; draft turns, drafting runs and unbound turns record `strict` | `command-network-admission.test.ts` |
| A Claude Code task turn at the level runs in `auto` with `allowUnsandboxedCommands`, Bash outside `allowedTools`, the PreToolUse matcher's 960-second timeout and `onFailure: "block"`, and the 60-minute Bash request ceiling; the hook holds each flagged Bash call until the operator answers once, refuses it on decline, expiry, withdrawal or the hook's own cancellation, and refuses it before `init` confirms `auto`; a model without auto mode waits with a named reason, and another reported mode fails the turn; `canUseTool` allows only an accepted call, once; strict, read-only and draft turns keep their options | `claude-runtime.test.ts` |
| A Claude Code escalation through the service becomes the same Inbox approval, records the operator's decision and exit code with a service-measured duration, expires as declined, and is refused when the turn's recorded process does not match the admitted one | `claude-runtime-service.test.ts` |
| An escalate-approval turn sends the granular policy with only `sandbox_approval` and reviewer `user`, keeps `workspaceWrite`, and a resume accepts that exact policy and no other; strict, read-only and unsandboxed turns are unchanged | `codex-runtime.test.ts` |
| Other approval kinds, a command approval that also asks for network or extra permissions, and a command approval on another turn get the unexpected-request denial and hold | `codex-runtime.test.ts` |
| An escalation becomes an Inbox approval with the command, workspace-relative cwd, reason and HEAD, branch and dirty flag; approve answers `accept` and decline `decline` exactly once, a replay or retransmission sends nothing more, and cab never answers `acceptForSession` or an amendment | `sandbox-escalation-service.test.ts`, `codex-runtime.test.ts` |
| A request without an exact admitted turn and generation is refused, agents cannot request `sandbox.escalate`, and its approval never authorizes a delivery action | `sandbox-escalation-service.test.ts` |
| Unanswered for 15 minutes it is declined and resolves as expired, and a later decision conflicts; a decision racing the expiry records one decision and one reply | `sandbox-escalation-service.test.ts` |
| Turn end, Stop, interrupt, Codex resolving it, runtime loss, service stop and restart withdraw it as obsolete with no reply, and Codex's resolution notices are no anomaly | `sandbox-escalation-service.test.ts`, `codex-runtime.test.ts` |
| Each escalation records decider, decision, delivery, exit code and duration, and no output; the task read, the Execution tab and `cab task get` show them, withheld under the privacy exclusions | `sandbox-escalation-service.test.ts`, `sandbox-escalation-presentation.test.ts`, `operator-task-execution-browser.test.ts` |
| Settings saves the level without a confirmation, still asks when leaving it for `unsandboxed`, and with both policy disclosures, `project get` and `assignment get` states each harness's grant, its risks, and for Claude Code that its classifier can still refuse an approved call and that a timed-out command keeps running | `operator-project-config-general-browser.test.ts`, `operator-execution-runtime.test.ts`, `operator-cli-browse.test.ts`, `neutral-runtime-copy.test.ts` |
| Project deletion removes the escalation evidence | `project-deletion.test.ts` |
| A live Codex task turn through cab: an approved escalation runs outside the sandbox and records operator, `accept`, exit code and duration; after a restart a follow-up turn resumes the thread and a declined escalation runs nothing; Codex's resolution of a request pending at a Stop is no anomaly | [live record](evidence/2026-11-12-escalate-approval-live.md) |
| A live Claude Code task turn through cab at this level, started in `auto`: a sandboxed control fails; the hook holds the flagged call, the operator approves it through the operator API, and it runs outside the sandbox with exit code 0 recorded; a second flagged call is declined, refused and never runs; the turn completes | [live record](evidence/2026-11-13-claude-escalation-live.md) |

Limits: "Other approval kinds are still refused" is proved deterministically against a fake App
Server, not live, because the probe's model had no permission-request tool. A Codex version that
sends several approval callbacks for one command (`approvalId`) is not qualified; the second is
declined and the work held. The live run saw one callback per command and no `approvalId`.

## Sandbox reviewer

At the `escalate-auto-review` sandbox level ([ADR-1034](adr/1034-harness-native-sandbox-escalation.md))
Codex's reviewer `auto_review` decides each escalation of a Codex task turn, cab records the
decision, and a denial offers the operator an advisory overrule. The service, the Codex runtime
and the operator surfaces are covered by deterministic suites; the
[probe](evidence/2026-11-12-auto-review-overrule-probe.md) proved live that a review names the command item it decides, and
one bounded live run, `npm run escalate-auto-review:live`, in the
[live record](evidence/2026-11-12-escalate-auto-review-live.md), proved a reviewer approval through cab; CI does not repeat it.

| Criteria | Evidence |
| --- | --- |
| The operator can choose `escalate-auto-review`, versioned and operator-only through the API and `project prepare --sandbox`; the startup migration widens the stored levels in place and adds the review table | `operator-command-network.test.ts`, `startup-snapshot.test.ts` |
| A Codex or Claude Code task turn is admitted at the level; Codex sends the granular policy with reviewer `auto_review`; draft turns, drafting runs and unbound turns record `strict` | `command-network-admission.test.ts`, `codex-runtime.test.ts` |
| A Claude Code task turn at the level (legacy service: cab-assistant has no sandbox levels, and its hook checks only file-tool paths) runs with the escalate-approval options and auto-mode checks; its hook refuses calls outside the tool policy with no `canUseTool`, and passes flagged Bash to the classifier; a call that runs without asking emits an approved review and its exit code; a classifier `permission_denied` emits a denied review with its reason, and other reasons emit nothing; an undecided call waits for the operator once and is allowed or refused | `claude-runtime.test.ts` |
| Through the service, a Claude classifier approval is recorded with its exit code and a runtime-measured duration from the hook and creates no Inbox item, a denial is recorded with no overrule, and an undecided call follows the `escalate-approval` path including expiry | `claude-runtime-service.test.ts` |
| A review of the exact admitted turn, generation and process is recorded with decider `reviewer`, decision, risk, rationale and, when approved, the target item's exit code and duration, even when the turn completed before the write; timed-out and aborted reviews decline; no output is stored | `sandbox-escalation-service.test.ts`, `codex-runtime.test.ts` |
| Reviews on another turn or generation, of another action, without a target, with a relative working directory or of another shape are not recorded and are held or noted as an anomaly; a review after its turn ended is dropped | `codex-runtime.test.ts`, `sandbox-escalation-service.test.ts` |
| A denial of a command in the task workspace opens one `sandbox.overrule` Inbox approval while its turn runs; approve sends one overrule to the denial's runtime and generation, a replay sends nothing, an answer after the turn ended is not delivered, and the retry is recorded as a new review | `sandbox-escalation-service.test.ts`, `codex-runtime.test.ts` |
| Turn end, Stop, interrupt, a new turn, runtime loss, service stop and restart withdraw an undecided overrule, and a later decision is refused; agents cannot request `sandbox.overrule` | `sandbox-escalation-service.test.ts`, `codex-runtime.test.ts` |
| An escalation that still reaches cab at this level follows the `escalate-approval` path, including the 15-minute expiry | `sandbox-escalation-service.test.ts` |
| Settings saves the level without a confirmation and states the reviewer's cost, that it does not contain agent-written code, the advisory and unproven overrule, and for Claude Code what cab records of its classifier, as do both policy disclosures | `operator-project-config-general-browser.test.ts`, `operator-execution-runtime.test.ts`, `neutral-runtime-copy.test.ts` |
| Each reviewer decision is shown in the task read, on the Execution tab with the escalations in time order, and by `cab task get` with its decision, risk, rationale, an approved command's exit code and duration, and its overrule's outcome; a command or rationale holding private text is withheld, a review its turn outlived reads as obsolete, and a multi-line command or rationale is flattened in the CLI | `sandbox-escalation-service.test.ts`, `sandbox-escalation-presentation.test.ts`, `operator-task-execution-browser.test.ts` |
| Project deletion removes the review evidence | `project-deletion.test.ts` |
| A listed connector call at this level goes to the harness reviewer: Claude's hook passes it to the classifier with no decision, and Codex gives granted servers approval mode `prompt` with the granular policy's `mcp_elicitations` true, reloading a thread loaded for the other setting or with no known setting; each review and escalation records whether it decided a command or a connector call (store level 54, earlier rows commands), an undecided Claude connector call is an Inbox approval headlined "Call a connector tool" that approve, decline and expiry settle, and the Execution tab and `cab task get` name a connector call as one; the send/delete name rule still applies on both harnesses at every level | `claude-runtime.test.ts`, `claude-runtime-service.test.ts`, `codex-runtime.test.ts`, `codex-mcp-grants.test.ts`, `sandbox-escalation-service.test.ts`, `sandbox-escalation-presentation.test.ts`, `coordination.test.ts`, `startup-snapshot.test.ts` |
| A live connector call through cab at this level, on Claude Code and on Codex: the reviewer approves a requested read; a steered call's refusal is untested because the agent never made one | [live record](evidence/2026-12-02-connector-review-live.md); `connector-review-qualification-harness.test.ts` |
| A live Codex task turn through cab at this level: a sandboxed control fails, the reviewer approves the escalated command, that review's own target item runs outside the sandbox with exit code 0, the turn completes, and the task read records reviewer, `accept`, risk, exit code and duration | [live record](evidence/2026-11-12-escalate-auto-review-live.md) |
| A live Claude Code task turn through cab at this level, started in `auto`: a sandboxed control fails; the hook passes the flagged call to Claude's classifier, and it runs without a permission ask (a classifier approval, inferred) and outside the sandbox, and cab records a reviewer approval of that call with no risk level, rationale or overrule, its exit code and a duration, and no Inbox item; a classifier denial and an undecided call are untested (D32) | [live record](evidence/2026-11-13-claude-escalation-live.md) |
| A live task turn through cab at this level, on Claude Code and on Codex, in a project whose linked repository grants no code-host actions: the agent's sandboxed push fails, the harness's reviewer approves the escalated `git push` and `gh pr create` (on Claude Code a classifier approval, inferred from the call running with no permission ask), each exits 0, and `cab_register_pr` registers the draft change request on the agent-owned path, matching the code host's branch, number, node ID and head; the base branch is unchanged. A reviewer denial and an undecided call are untested | [live record](evidence/2026-12-01-agent-push-escalation-live.md) |

Limits: the overrule is not proven against a live denial. The probe used no denial stimulus, so
`thread/approveGuardianDeniedAction`, its event mapping and the re-review are qualified only
against a fake App Server; the live run through cab used no denial stimulus either (controller
decision D32), so the denial, the overrule and whether a re-review reuses the denial's `reviewId`
are untested live.

## Draft turns

A draft turn is a read-only turn of the project lead on a task that is not Ready. The
service, API, CLI and task page are covered by deterministic suites; the Codex
per-turn read-only policy is proved by the
[live evidence](evidence/2026-10-19-codex-read-only-turn.md), which CI does not repeat.

| Criteria | Evidence |
| --- | --- |
| A draft turn runs on an open Draft task with the operator message and the draft-turn instruction, read-only, network off whatever the project sets, leaves the lead pending and records no reporting repair; replay returns the receipt | `draft-turn.test.ts` |
| Ready, Done, Cancelled, no lead, revoked or held lead, a lead with queued ordinary work, a queued draft turn and a stale version refuse with a reason and record nothing | `draft-turn.test.ts` |
| Pull request registration and actions, issue close, results, follow-up and completion are refused without recording rows; question and `issue.comment`/`issue.labels` pass the filter; the filter and instruction are unit tested | `draft-turn.test.ts`, `draft-turn-rules.test.ts` |
| An answer waits for the next draft turn; pause, Stop and capacity hold a queued turn; a restart keeps it queued as a draft turn | `draft-turn.test.ts` |
| Making the task Ready runs the lead's initial turn in the draft conversation | `draft-turn.test.ts` |
| Callbacks bind to a pending lead only for a draft turn; the migration marks existing turn requests ordinary | `draft-turn-store.test.ts`, `drafting-runs.test.ts` |
| A queued draft turn is refused once the task title or outcome is edited (a Ready-only change keeps it), and its message is released for the next draft turn or the Ready initial turn; a refused draft is history and no longer the task's draft turn | `draft-turn.test.ts`, `draft-turn-store.test.ts` |
| Draft prompts and the first ordinary turn after draft turns carry the current title and outcome; a task without draft turns keeps exactly its brief | `draft-turn.test.ts` |
| A retry of a draft turn keeps the draft marker and the task digest | `retry.test.ts` |
| Codex sends the read-only policy for a draft turn and workspace-write again on the next turn; Claude lists only its temporary base as writable | `codex-runtime.test.ts`, `claude-runtime.test.ts` |
| The task page starts one draft turn, explains each unavailable reason without sending, shows the queued pause, and keeps typed text after a confirmed refusal (1366 px, 390 px) | `operator-task-draft-turn-browser.test.ts` |

## Start again and Reset task

Start again clears a request refused before it ran, and Reset task starts a task's
conversations again; neither forces an execution that may be live. The service, API, CLI
and operator UI are covered by deterministic suites.

| Criteria | Evidence |
| --- | --- |
| Start again requeues a refused first turn at the current task, agent and instructions revisions in the same workspace, leaves the refused request, intent and refusal unchanged, sends nothing to the lead, reads as Not started (not Uncertain) with an Inbox intervention, and lets the task complete | `task-restart.test.ts` |
| A captured-revision collision on the exact never-admitted request records a durable request-only refusal; old obsolete requests recover across restart without an invented generation, Start again retains current revisions, conversation and inbox input, admitted/completed history and independent holds stay protected, and recovery reads name the next step | `scheduler-wake.test.ts`, `operator-cli-recovery.test.ts`, `operator-runtime-recovery-browser.test.ts` |
| Old stale task, assignment, profile and instructions captures, with or without an unadmitted intent, become refusals across restart and Start again captures the current revisions; independent waits and imported restart/revalidation behavior remain effective | `scheduler-wake.test.ts`, `assignment-prompts.test.ts`, `imported-shutdown-requeue.test.ts` |
| A refused follow-up's inbox batch moves to the new request with its events delivered once, and a refused restart stays eligible across a service restart | `task-restart.test.ts` |
| Replay returns the same receipt; another request under the key, a stale version and a stale `workId` conflict and record nothing | `task-restart.test.ts` |
| Start again is refused with its reason and records nothing for a recorded thread, turn, writer admission, capacity reservation, pending effect, stop target, recovery identity, submitting intent, held assignment, writer hold or closed task; the availability rules are unit tested | `task-restart.test.ts`, `task-restart-rules.test.ts` |
| Reset replaces every assignment's conversation and queues one fresh first turn for the lead in the same workspace, after a refused or completed lead turn, keeps old history readable, restarts no worker, and refuses while anything is queued, running, held or unresolved | `task-restart.test.ts`, `task-restart-rules.test.ts` |
| The CLI sends both commands, refuses an excluded state with the shared reason and recovery, and says a reset cannot be undone | `operator-cli-task-control.test.ts`, `operator-cli-inventory.test.ts` |
| The task page, Inbox and Home offer Start again and send one command; an unavailable reason shows its recovery link and sends nothing; the Reset dialog says it cannot be undone and Cancel sends nothing (1366 px, 390 px) | `operator-task-restart-browser.test.ts` |
| Not started and Uncertain are distinct states, columns and attention codes | `operator-task-strip.test.ts`, `refused-initial-continuation.test.ts` |
| Inbox lifecycle and visibility receipts migrate with a level 22 snapshot before level 23; terminal tasks and confirmed exact-PR supersession resolve visibility without releasing ownership, Dismiss/Restore persist per episode without sending input, dismissed unanswered questions/approvals no longer block completion, withheld questions are dismissible by identity, rejection names exact requests and clearing actions, history obeys exclusions/deletion, and a handled approval retains its grant | `inbox-lifecycle.test.ts`, `operator-inbox.test.ts`, `operator-cli-attention.test.ts`, `operator-inbox-browser.test.ts`, `delivery-service.test.ts`, `startup-snapshot.test.ts` |
| A Codex or Claude thread start, resume or turn preparation that fails before `startTurn` (cab's schema rejecting the response, an RPC error, a timeout, an App Server failure, an identity mismatch) is refused with its stage and failure class, releases writer and capacity, records no pre-turn witness, and Start again runs it once fixed; a failure once `startTurn` was called, or under a Stop or task hold, keeps its hold; a drafting run fails and releases capacity; migration level 21 snapshots a level 20 database and adds the refusal table empty | `pre-turn-refusal.test.ts`, `drafting-service.test.ts`, `startup-snapshot.test.ts` |
| A held generation with no saved thread or turn (a resume or a first turn, whatever its hold reason) is released at startup as a refusal that Start again runs, with one log line; one with a saved thread or turn, a witness, a Stop, a task hold, a pending effect or a known survivor is left unchanged | `unbound-hold-release.test.ts` |
| `recovery release` reads eligibility without writing, releases after `--yes`, exits 4 naming the blocker when a check fails or the generation changed, replays its request ID and settles a lost reply; the recovery page offers Release with confirmation and shows recorded, refused and uncertain outcomes; every recovery path reported eligible passes its command's checks, and an ineligible one names the failing check | `operator-recovery-options.test.ts`, `operator-recovery-commands.test.ts`, `operator-cli-recovery-write.test.ts`, `operator-release-recovery-browser.test.ts` |
| A done or cancelled task whose leftovers are refused, released, never started or reconciled with no successor shows Done or Cancelled with nothing to decide; a held turn on it whose process is proved gone (verified exit or a different boot, at startup or on a later check) is settled with writer and capacity freed; a process still present keeps it Uncertain; an unproved turn or a task hold shows *execution not settled*; `recovery retire` and the task page's Retire action list the leftovers with a digest, retire exactly that listing once (each request kept with writer and capacity freed, each hold deleted, a receipt naming each), replay a request ID, settle a lost reply and refuse an open task, live execution or a changed listing with nothing applied; migration level 39 snapshots level 38 and adds the settlement table empty | `closed-task-leftovers.test.ts`, `operator-cli-recovery-write.test.ts`, `operator-task-leftover-retire-browser.test.ts`, `startup-snapshot.test.ts` |
| The adoption routes are retired: their commands are refused, recorded adoption receipts still read back, and existing pre-turn and no-turn witnesses still recover | `operator-recovery-commands.test.ts`, `operator-recovery-operations.test.ts`, `no-turn-recovery.test.ts` |

## State and recovery boundary cases

These state the product failure cases with standalone ownership. They are required
observable outcomes, not prescribed database tables or an implementation claim.
Define exact receipt formats and transactions in the dependent contract.

| Scenario | Additional boundary to prove |
| --- | --- |
| A07 | Matching command retry replays the receipt despite an old expected version; changed payload conflicts; in-flight duplicate returns the original pending operation |
| A09 | Wake-up acknowledgement precedes a delayed send response; no state regression. Crash after a recorded action but before inbox acknowledgement; redelivery returns the recorded event disposition and caused-operation identities, rather than creating fresh commands |
| A14 | Pause after cab records a pending turn but before it starts; restart; queued first turns and follow-ups remain held until resume |
| A15 | Stop races with result reporting and a delayed spawn response; hold survives restart, late conversations are reconciled/stopped, and resume clears only the operator stop |
| A16 | A writer queued behind cab capacity does not retain a reservation; lead or parent yields writing to child and later resumes; an early result does not release a still-active writer. Unknown execution or a known surviving background writer keeps workspace held; untracked-child overlap after qualified normal success remains accepted |
| A18 | Replacement conversation receives pending events; stale destination messages/results cannot mutate current work; assignment instruction revision remains unchanged without explicit apply |
| A26 | PR handback preserves the task-scoped lead continuation for feedback; task completion cannot silently leave active children or unresolved effects; child follow-up reopens the same assignment with a new work revision, preserving prior results and rejecting stale revision reports |
| A27 | Retry counter survives restart; Codex and cab retries cannot multiply the two-retry allowance; unknown effects and permanent failures do not retry automatically |
| A28 | A scoped agent task edit cannot add/remove an edge. Matching operator command retry creates one edge and receipt; changed payload or stale dependent-task version conflicts. Adding a local edge while its dependent has an active or queued turn advances the control revision, lets an admitted turn stop safely, and holds queued/new turns across restart; removal re-evaluates other gates. |
| A30 | A newly discovered Ready issue's first dependency-list read fails or returns a partial page: no task execution starts. A complete refresh with no blockers releases it; one with an open blocker keeps it held. Repeat after a previously confirmed clear read and for an unreadable imported blocker of a local task. |

A06/A09 cover several results arriving while the recorded recipient is active: no
automatic steer, one eligible continuation for pending events, individual
acknowledgements, and no lost wake-up when another event arrives while the batch is
processed.

After a service restart, A08/A09/A14/A15 also prove automatic resumption of
previously enabled standalone work once reconciliation succeeds and every gate
permits it. Paused/stopped tasks remain held, unknown execution cannot gain a
replacement writer, and the prototype database is neither read nor resumed.

## Evidence ownership

Evidence records live in [`docs/evidence/`](evidence/) as dated run records; a later
run adds a record rather than rewriting an earlier one. The
[local qualification report](evidence/s05-local-qualification.md) and the
[release-candidate inventory](evidence/release-candidate-inventory.json) hold the
per-scenario dispositions for A01–A30 and R01–R10. GitHub issues under
[epic #1799](https://github.com/chrisbanes/cab/issues/1799) own delivery scope,
sequencing and status; this plan owns the required evidence.

Record every proof as passed, failed or unproved with its runtime/source identity,
observed effects and limits. Missing evidence is never a pass. Termination,
cleanup and outside-read failures remain failures against the stronger contracts
they tested. The feasibility gate requires integration and conservative
coordination, not guaranteed descendant termination, strict outside-read denial or
universal live reattachment. Unresolved crash/Stop/failure holds still require
independent recovery, and changing this contract neither passes the gate nor
releases dependent work.

Reuse still-valid evidence with its source/runtime identity and scope, and add only
the missing integration checks. The assembled operator UI and the release candidate
share one attributable inventory and may reuse the same bounded UI/service/runtime
journey. Test pause, Stop, restart, replay, failure and session-expiry combinations
deterministically unless a changed integration boundary or a demonstrated failure
requires a bounded live check. A later gate alone is not a reason to repeat a live
journey. Final integrated visual/usability acceptance is a human decision tracked on
[#736](https://github.com/chrisbanes/cab/issues/736).

The operational release gate retains the release candidate's required evidence,
physical R03 sleep/wake proof before operational use on the Mac
([#732](https://github.com/chrisbanes/cab/issues/732)) and a verified,
separately authorised cutover
([#761](https://github.com/chrisbanes/cab/issues/761)). R03 stays unproved until
then; deferring it from local qualification does not waive that gate or the cutover
evidence. Technical readiness does not establish deployed operation or a completed
cutover, and a cutover is not a prerequisite for building or testing the release
candidate.
