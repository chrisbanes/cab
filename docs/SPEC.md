# cab behavioural specification

This is the product behaviour contract for what `cab-assistant` and its Mac app do:
their distribution, the access rules cab's own agent turns run under, and the operator
interface, including the questions and Notices agents raise. Operations and limits are in
the [assistant API](design/assistant-api.md).
[ADR-1045](adr/1045-notification-centre-for-agents.md) changes this scope and is the
target where they differ: cab's own agent execution is frozen pending the pilot and removed
by default after it. Requirements are product obligations, not passing acceptance claims.
See the [README](../README.md) for the current summary,
[epic #1799](https://github.com/chrisbanes/cab/issues/1799) for delivery scope and status,
and the [acceptance plan](acceptance.md) for required evidence.

<!-- Records in docs/evidence/ link to these two anchors, and those records do not change. -->
<a name="local-review"></a><a name="comparisons-and-turn-capture"></a>

## Purpose and scope

Keep TypeScript, Node.js and SQLite. The first deployment runs on Chris's Mac and serves a
web operator interface, using the service user's native harness configuration and
subscription login. Private remote access uses Tailscale plus a separate cab operator
login. The standalone installation starts with a fresh database; historical BB record
import is outside the first release.

Agent instructions determine how to plan, implement, review and revise work.
Those activities are not required stages or assignment types.

Linear, GitHub Enterprise, a plugin marketplace, multiple execution machines, team/RBAC
administration and migration of old live runs are outside the first release. Source
interfaces follow concrete integrations.

## Distribution

The first release uses one npm package, `@chrisbanes/cab`, containing the server, built
web UI and one `cab-assistant` executable for service management and authenticated
operator commands. Users provide a supported Node.js LTS runtime; no checkout or local
build is required. Installing the package does not start a service. The same package
supports connecting to a remote service without a local server installation. macOS Apple
Silicon remains the first qualified service target.

Service upgrades must preserve data and recovery holds, stop the old service
before changing its runtime/files, and take and verify an offline snapshot before
migration. Package replacement must not mutate files used by a running service.
Service uninstall keeps data, auth and snapshots; reinstall finds retained state.
Migrations remain forward-only with the fix-forward recovery boundary in
[ADR-1011](adr/1011-packaging-and-distribution.md).

Service startup takes and verifies the offline snapshot before migrating (see
[ADR-1011](adr/1011-packaging-and-distribution.md)). The npm service lifecycle (staging,
Node.js binding, upgrade, uninstall) is implemented and covered by automated tests; the tag-gated
publish job is implemented and its gating checked structurally, but its publish step has
never run, no version is published and the lifecycle is not
qualified on a published package. The existing bundled-Node tarball is an optional channel. The Mac app is
a client of the installed service ([ADR-1019](adr/1019-mac-app-channel.md)), built from
[`mac/`](../mac/README.md) and not yet released, and does
not gate the npm release. Its [release](../mac/README.md#release) is a separate workflow and tag.
While it runs signed in, it shows as Mac notifications the alerts the service would push to a
browser ([alerts](../mac/README.md#alerts)).

## Execution and recovery

**Native harness setup.** Both harnesses preserve the service user's native homes,
subscription login, instructions, skills, plugins, MCP connections and hooks
([ADR-1021](adr/1021-profile-skill-plugins-and-subagents.md)). cab does not copy
credentials, create a login link or force credential storage. Native extensions are
trusted and may act outside cab tools; shell controls are not universal effect
containment. A Claude turn passes the Agent SDK `settingSources: ["user"]`, so Claude Code
loads only the service user's settings: user settings, plugins, hooks, MCP servers, user
`CLAUDE.md` and skills. Project and local settings, project skills and a workspace
`CLAUDE.md` never load, because the turn can write its workspace and would otherwise plant
what later turns load. `dontAsk` denies a call instead of prompting, but tools
pre-approved by `allowedTools`, `settings.json` allow rules or a hook run as normal
([Agent SDK permissions](https://code.claude.com/docs/en/agent-sdk/permissions)). So
neither `dontAsk` nor `allowedTools` bounds native extensions by itself. cab's own
`PreToolUse` hook refuses every MCP tool but cab's own, and neither an allow rule in the
service user's settings nor another hook can reverse that; a mod can (see the [connector
tool list](#connector-tool-list)). Workspace trust does not decide any of this, since no
workspace setting loads. The [connector tool list](#connector-tool-list) is cab's check on
MCP tools, and cab-assistant's hook enforces it: besides file-tool paths, it refuses every
MCP tool but cab's own. A skill's `SKILL.md` reaches the turn through the Skill tool. The
hook refuses Read, Glob and Grep on the skill's other files outside cab's directories;
Bash can still read them. Codex keeps explicit approval policy `never`, workspace-write,
`tools.update_plan.enabled=true` and disabled subagents. Its configuration follows the App
Server lifecycle, so restart it after configuration changes. Claude loads native
configuration per query. Tools requiring interactive approvals remain unavailable; no
API/provider fallback occurs.

## Workspaces and execution access

New projects default to Codex `workspaceWrite` with explicit task writable roots,
command network access disabled and approval policy `never`. Broader command
sandbox escalation is denied; expanding that policy requires separate operator
approval and fresh admission.

Reads retain Codex full read access subject to host permissions; outside-read denial is
not implied. Runtime temporary write roots and protected paths must be disclosed with the
effective policy. cab enforces project policy on its own tools and integrations. Runtime
and OS/deployment controls govern shell, filesystem, network and ambient credentials;
disclose their actual limits and do not claim an independent sandbox. External content is
data, never authority. Runtime choice must establish caller identity without trusting
agent-supplied project or assignment IDs.

## Operator interface and human requests

Make the next decision obvious, and keep its evidence close.

Distinguish empty, loading, stale, failed, paused, waiting, stopping, disconnected and
uncertain states. Keep known state and uncertainty legible and retain unfinished drafts
across transient failures. The assistant web app keeps a tab's unsent drafts when its
session ends and the operator signs in again; an explicit Sign out removes every draft the
tab stores.

Settings is one page at `/settings` with four sections, Check-ins, Notifications,
Repositories and Connected agents (the Mac app adds This Mac), each a heading and
description beside compact summaries. Check-ins, alerts, a repository's slots and Merge
without asking, and a credential's delivery and sources are edited in place. Adding a
repository, changing its lead, connecting an agent and issuing a credential open a dialog,
a bottom sheet on a phone, which then shows a new token once or what connecting did.

### Connector tool list

Claude turns run under the service user's own Claude Code login, so the claude.ai
connectors that login has connected load in every Claude turn ([live
record](evidence/2026-12-01-claude-login-connectors-live.md)). That login is the only one:
the subscription token is retired, including for installations that use no connectors. A
Claude turn can call only the MCP tools its agent's list names; cab's `PreToolUse` hook
refuses every other MCP tool before it runs, with the reason "`<tool>` is not in this
agent's connector tool list", whether it comes from a claude.ai connector or from the
service user's or a project's own MCP servers. The model still sees unlisted tools; it
can't run them.

cab-assistant has no connector tool lists, so every agent's list is empty. Its Claude
`PreToolUse` hook refuses every MCP tool but cab's own `cab` tools, whether it comes from
a connector, a plugin or a project server and whatever the case of its name, and refuses
the built-in `ListMcpResourcesTool`, `ReadMcpResourceTool` and `ReadMcpResourceDirTool`,
with the reason above. It runs for subagent calls and fails closed: an error in its check
blocks the call. A settings allow rule, another hook, the permission mode and
`allowedTools` cannot reverse its refusal; a mod can. Per Claude Code's
[permissions documentation](https://code.claude.com/docs/en/permissions), section
"Precedence among rules, hooks, and mods", without managed settings, a
`managed-mcp.json` or a Team or Enterprise login as the session credential, a
user-installed mod that handles `tool.check` can approve a call the `PreToolUse` hook
blocked. cab sets none of those, because they change the operator's own Claude Code
beyond cab's turns, so a mod the operator installed can still approve an MCP tool.

The Claude runtime is qualified, with limits, by bounded live journeys
([evidence](evidence/issue-827-claude-journeys-2026-10-12.md)). It runs the `claude` that
resolves on the service's fixed `PATH`. Its execution policy differs from Codex's
([ADR-1008](adr/1008-claude-code-execution-harness.md)):

- `dontAsk` permissions with an explicit tool allowlist and a `PreToolUse` hook.
  cab-assistant's hook checks file-tool paths and refuses every MCP tool but cab's own,
  and gives no decision on other tools. cab-assistant has no sandbox levels
  ([ADR-1042](adr/1042-assistant-own-modules-and-database.md)). The allowlist and
  `dontAsk` do not bound native extensions, and a mod can still approve an MCP tool
  cab-assistant's hook refuses under the [connector tool list](#connector-tool-list): see
  [Native harness setup](#execution-and-recovery).
- Shell commands run in Claude Code's Seatbelt sandbox with no network and no unsandboxed
  retry. cab-assistant sets `failIfUnavailable`, so a turn without a working sandbox fails
  instead of running unsandboxed.
- Each task has its own sandbox temporary directory (`CLAUDE_CODE_TMPDIR`); its shell
  sees `TMPDIR` as the CLI's per-user directory inside it.
- File-editing tools are confined by the hook, not by the OS sandbox.
- Claude loads trusted native configuration alongside cab instructions; the service user's
  MCP servers, plugins and hooks start in every turn.
- Agents ask questions only through `cab_ask_question`.

For Claude, the subprocess environment scrub is qualified for sandboxed Bash only;
inherited hooks may perform external effects beyond cab tools. Surfaces the journeys did
not test remain limits. Native Claude subscription metadata is checked without a model
prompt. cab exports no native credential. Anthropic's terms do not explicitly address a
single-operator service driven by its owner; the [current
terms](https://code.claude.com/docs/en/legal-and-compliance) are rechecked when
self-hosting by others is considered.

Every operator write gives one outcome message, sized to its outcome and in plain
language: a quiet inline line on success, and one alert with a single action when a save
is rejected, conflicts or has an unknown outcome. Identifiers, versions, command names and
error codes stay available under a Details disclosure rather than in the message.

The installation bound is 4096 distinct values and 16 MiB; past it, reads and actions fail
with `503 redaction-limit`.

Phone layouts support checking progress, creating tasks, messaging, answering
questions and reviewing approvals. Complex configuration and recovery are
desktop-first; narrow screens must still explain the current state and next step.

### Human requests and execution controls

Support agent requests for user input as first-class durable questions, including
structured question interactions such as AskUserQuestion or the selected runtime's
equivalent. Adapt supported runtime requests into the same cab question model as
`cab_ask_question`; tool names alone do not establish runtime support. Preserve the
originating task, assignment, conversation and request identity, and surface the question.

Direct agents to structured forms, one question per decision with options and a
recommended option, for decisions with known alternatives; plain questions are for
open-ended input. The `cab_ask_question` description also advises agents to pass what they
checked as `evidence` (facts with a status and check time, sources with a link and quote)
rather than prose only, and to word each option label as the action it takes; this is
guidance only, and no question is refused for lacking either. Evidence is display text: at
most 8 items, links limited to http and https, and cab fetches nothing. It is redacted
like question text; a decision whose evidence holds an excluded value is withheld whole.
Each question and approval leads with a request headline: one plain-language line stating
the decision. `cab_ask_question` refuses a form question label or plain question longer
than 120 characters and an option label longer than 80 characters. It also refuses any of
these that contains a line break, a UUID, a SHA (a hex run of 7–40 characters with a
digit), a `provider-<code>` failure code or a GitHub node ID. Every choice option needs a
description stating what choosing it causes; a recommended option stays optional. A plain
question may carry background as `context`. The refusal names each field and the limit or
pattern so the agent can fix its input, and writes nothing. Questions from the runtime's
own question tool are not validated. Background in a cab form question's description or a
plain question's context sits behind a collapsed Details disclosure; a native question's
text and option descriptions stay visible.

An agent cab does not run asks through `cab-assistant` with a bearer credential
([ADR-1044](adr/1044-outside-decisions.md)). Only a signed-in browser session can answer, dismiss
or snooze a question or Notice, or snooze a thread; a bearer credential is refused. This does not
stop an agent with full access to the same Mac, which can read the browser's session or cab's data
directly. While its decision is open, only that credential
can update it, by the decision's id: the new content replaces the old in place, on the same card
and thread, and an answer to the old content is refused. An update alerts again only for a new
risk and sends no reply. A settled or expired decision cannot be updated; the agent asks a new
one. The question may say that the agent is stopped without the answer, or what the answer holds
up. Today shows this as the agent's own words and lists such questions first, after those at risk;
it never changes whether or when an alert is sent. The rules are in
[assistant API v1](design/assistant-api.md#outside-decisions).

Each section of Today folds to its heading, which still says how many items it holds. Answered starts
folded, and the browser remembers each choice. Keyboard movement and the questions Today opens by
itself skip folded items; opening an item's address unfolds its section.

The operator can add GitHub repositories, each with the T3 thread that leads it, its slots and whether
it merges without asking. Settings lists the open threads of the T3 project holding a folder the
operator names for a repository, to choose its lead from, and takes a pasted thread id or link
instead. Settings › Repositories also takes an optional display name, when a repository is added and
later, and clearing the field removes it. The web app shows that name wherever it shows the
repository, and `owner/repo` without one; agents and the API still know it by `owner/repo`. Outside
agents then keep those repositories' tasks in cab. Today shows the open questions
no snooze hides in one Needs you section, in the order above, and the Tasks page shows every task:
those under way, stopped, up next, held, then finished today. Each task's row says its
stage, repository, pull request and time. The page also shows as a board, with a column for Up next,
Building, In review, Ready and Finished today: a stopped task stays in the column it stopped in, and held
tasks sit at the bottom of Up next. Cards cannot be moved
by hand. With no choice made a desktop or tablet width opens on the board and a phone on the list,
and the browser remembers a choice. The navigation lists the repositories, each
with how many waiting questions are about its tasks; choosing one keeps Today or Tasks to it, at an
address of its own. A question about a task
names it, while it waits and once it is answered. Opening a task shows its progress, details, the
agent's note and history. cab runs none of these tasks. It reads whether a pull request has merged from GitHub and
whether a thread is active from T3 Code, never from an agent, and says when it could not check. Today
says when a lead with tasks under way has gone quiet for 60 minutes; this never sends an alert. With no
repository added, Today is as described without them. The rules are in
[assistant API v1](design/assistant-api.md#repositories).

The same agent can post a Notice, a card that asks nothing, such as a status or a result. It shows
in Today at once, or behind the "N new" button like any question when it arrives while Today's
list is open, and never alerts, whatever the credential's delivery policy. It takes only a
dismissal, with the same Undo window as a decision's: no answer and no snooze. It expires 24 hours
after it is posted unless it names another time, at most 7 days ahead. Dismissing it or letting it
expire sends no reply. Its poster can read, list, update and withdraw it through the
outside-decision routes, as it can a decision; no other credential can through them.
The rules are in [assistant API v1](design/assistant-api.md#notices).

The web app formats inline Markdown in text an agent wrote: `` `code` ``, `**bold**` or `__bold__`,
and `*emphasis*` or `_emphasis_`. This covers question, Notice and task titles, context, option
labels and descriptions, evidence, what a question says it blocks, task notes and history, next
steps and an agent's thread messages, in Today and on a thread's page.

A marker opens before a non-space and closes after one on the same line, never inside a word, and
pairs with the nearest opener of its kind. So `a * b`, `snake_case` and a lone backtick show as
typed. Nothing is formatted inside a code span or a bare web address. A run of stars beside a
slash and no word, as in the path glob `**/*.ts`, is never a marker. Links, images, HTML and block
syntax such as lists, headings and fences stay as typed.

Places that show only plain text, such as the Undo bar and accessible names, drop the recognised
markers. Page titles and push notifications carry no agent text. What the operator typed, in a
message or an answer, shows as typed, as do thread titles and the thread list's search excerpts.
Stored text and what agents read back do not change.

Snoozing a `cab-assistant` decision, or ending its snooze, changes neither its status, answers nor
revision. Its snooze has a revision of its own that moves on every applied change. The web app sends
the revision it showed when the operator chose, on every attempt and replay, so an unconfirmed or
waiting snooze or End snooze never overwrites a newer one set elsewhere: it is refused, the question
says it changed, and the latest is read. A snooze set elsewhere during a waiting snooze's Undo
window cancels that window; a waiting answer or dismissal runs on. A caller that sends no revision applies as sent. The rules are in
[assistant API v1](design/assistant-api.md#attention).

Support a single question or a related set, free-text answers, single-choice and
multiple-choice answers. Preserve question text, option labels and descriptions,
selection constraints, and an explicit recommended option when supplied. Allow
custom text when the request permits it. A recommended or preselected option is
not a submitted answer. Validate each answer against its question and keep
unfinished input on submission failure.

The full cab question model is distinct from the selected runtime's supported
native inputs. The full form model is qualified through deterministic
service/browser tests or cab question tools. Native runtime input is supported
only for the bounded shapes qualified in the
[native input evidence](evidence/ui01-runtime-input.md): the observed
single-choice/custom-text round trip and deterministic grouped-shape coverage.
Native standalone free text, multiple selection and recommendation fields are not
MVP runtime-proof gates, and no broader native availability is claimed.
Unsupported native requests remain visibly unresolved, without fabricated answers
or silent chat conversion.

Persist answers before confirming submission and route them to the requesting
assignment/runtime request, rather than treating them as an unrelated message to the lead.
Replayed submissions must not answer or resume work twice. Restart must preserve
unresolved questions and recorded answers; stale, cancelled or already answered requests
must not accept a new answer as current. Present an unavailable or unsupported runtime
interaction explicitly rather than fabricating an answer or silently treating it as
ordinary chat. Structured runtime bridging requires qualification; the existing plain-text
question tool alone is not evidence of support for these interactions.

Answers are durable decisions; correction requires a new agent request. Transport failures
reconcile the original frozen command and key before editing can resume.

The version-1 cab form retains up to 32 questions, 100 options per question, 512-character
IDs/labels, 16,000-character text fields, and independent 256 KiB UTF-8 form/answer
limits. Unsafe exact forms are withheld in full. Persisted answers retain original
requester/work/version attribution, and fresh responses reject replaced, cancelled,
completed-assignment or ambiguous identity. A successful requesting terminal or ordinary
continuation alone does not supersede an own-tool question. Receipts replay before fresh
eligibility checks. See the [Inbox and questions
evidence](evidence/ui05-inbox-questions.md) for validation and retained limits.

Questions and approvals are durable and scoped. Approval includes the action, target,
requester and reviewed material; changed material invalidates approval. Answers do not
grant unrelated permission. Denial persists. Replayed requests or responses cannot
duplicate effects. Controls acknowledge persisted outcomes.

Live steering is deferred; stop is a separate control. Stop is best effort; the UI must
distinguish stopping from stopped and explain uncertain execution.

Browser notifications are opt-in Web Push, turned on per browser from the alerts bell in
the top bar or in Settings → Notifications; nothing is sent until then. Pushes go over
HTTPS only to browser vendors' push services, encrypted with a key kept in an owner-only
file beside the operator auth file, with bounded concurrency, timeouts and retries; a push
service that reports a subscription gone revokes it. The operator can turn off this
browser, and revoke any other from Settings, and a revoked browser turns on again.
Settings → Notifications lists every browser with alerts on, also in a browser that can't
take alerts itself. A row shows the push service (Apple, Google, Mozilla or Microsoft,
else its host) and when alerts were turned on, and marks this browser, which keeps its own
control; each other row has "Turn off", which stops alerts to that browser, such as a lost
phone's, until they are turned on again there. cab stores no device name, and the list
never carries an endpoint or keys. The push worker is `/service-worker.js` with scope `/`.
On an iPhone or iPad, alerts need cab added to the Home Screen and opened from there;
Settings → Notifications says so in Safari. cab serves a web app manifest and Home Screen
icons for that. Delivery is qualified on the host's browser only; phone and other-device
delivery is not qualified. Credentials must not appear in UI payloads or exposed
transcripts.
