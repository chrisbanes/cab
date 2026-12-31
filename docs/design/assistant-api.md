# Assistant API v1

The first versioned service operations for the
[personal assistant](../adr/1041-subject-threads-and-decisions.md): start a subject
thread, send it follow-up messages, read it back, list threads, answer, dismiss or snooze its
decisions, archive or snooze threads, control the context its runs may consult, alert the
operator's browsers to decisions they would otherwise miss, and run watches. The web app uses them for New thread,
Threads, Today, Automations and the thread page; other clients use the
same operations. `cab-assistant` serves them and the web app from its own process and
data directory ([ADR-1042](../adr/1042-assistant-own-modules-and-database.md)).
Schemas live in [`assistant/server/contracts.ts`](../../assistant/server/contracts.ts),
shared by the service and the web app. The service validates every request and
parses every response against them before sending it. Version 1 responses gain fields
additively as features land. The service serves the web app bundled with it, so the two
always match. Additive response fields are compatible with open tabs: the web app
ignores fields it does not know. Enum values stay strict: a tab opened before an upgrade that adds
one, such as the decision `kind` `notice`, rejects Today or a thread once the response holds it, and
works again after a reload. A new enum value does not bump `apiVersion`. A change that removes,
renames or changes a field does. The outside client (`cab-assistant ask`, `notify` and `mcp`)
also ignores response fields it does not know; older installed clients still refuse them.

**Implemented:** starting a thread, follow-up messages that each start a task in it,
reading a thread, recording each finished run's reply, one Inbox row per thread, Today,
answering, dismissing or snoozing decisions, archiving and snoozing threads, decision
deadlines with push alerts, the wiki and context links, watches, thread search and pins,
moving a task to another thread or a new one, filing watch findings by subject, and
outside decisions: an agent cab does not run asking one with a bearer credential and reading
it back by id, and a content-free [change stream](#events) that tells open pages to read again.
**Planned:** paged listing, agent-created watches
([#1964](https://github.com/chrisbanes/cab/issues/1964)), and approvals as decisions.

## Operations

All paths are under `/api/assistant/v1`. Signing in uses `/api/session`, `/api/login`
and `/api/logout`.

| Operation | Request | Success |
| --- | --- | --- |
| `POST /threads` | `{commandId, text, context?}` | `201` with the new thread; `200` with the same thread on a replay |
| `POST /threads/{threadId}/messages` | `{commandId, text, context?}` | `201` with the thread; `200` with the same thread on a replay |
| `GET /threads/{threadId}` | no query | `200` with the thread |
| `GET /inbox` | no query, `view=archived` or `view=snoozed` | `200` with one row per Inbox thread, or per archived or snoozed thread |
| `GET /search` | `q` only | `200` with the threads whose shown title or text holds `q`, newest activity first |
| `POST /threads/{threadId}/pin` | `{pinned}` | `200` with `{apiVersion: 1, threadId, pinnedAt}` |
| `GET /today` | no query | `200` with the open decisions, the undelivered replies, the recent answers, the reading list and, once one is added, the [repositories](#repositories) with their tasks |
| `GET /events` | no query | `200` with a `text/event-stream` of content-free `changed` events; see [Events](#events) |
| `POST /decisions/{decisionId}/answer` | `{commandId, expectedRevision, answers}`; browser session only | `200` with the decision |
| `POST /decisions/{decisionId}/dismiss` | `{commandId, expectedRevision}`; browser session only | `200` with the decision |
| `POST /decisions/{decisionId}/snooze` | `{commandId, until, expectedSnoozeRevision?}`; browser session only | `200` with the decision |
| `POST /decisions/{decisionId}/reply/acknowledge` | `{}`; session only | `200` with the decision once its failed reply is marked done; `409 conflict` when its reply has not failed |
| `POST /decisions` | `{commandId, question, context?}` or `{commandId, form}`, with `evidence?`, `stopped?`, `holdsUp?`, `deadline?`, `preparationMinutes?`, `expiresAt?`, `threadId?`, `subject?`, `source?`, `repositoryTaskId?`, `approvesMerge?`; or a [Notice](#notices), `{commandId, notice, context?}` with `evidence?`, `expiresAt?`, `threadId?`, `subject?`, `source?`; bearer only | `201` with the outside decision; `200` with it on the same credential's replay |
| `GET /decisions` | `status?`, `subject?`, `threadId?`, `limit?`; bearer only | `200` with `{apiVersion: 1, decisions, hasMore}`: the credential's own outside decisions, newest first |
| `GET /decisions/{decisionId}` | no query; bearer only | `200` with the decision, for the credential that asked it |
| `POST /decisions/{decisionId}/update` | `{commandId, question, context?}` or `{commandId, form}`, with `evidence?`, `stopped?`, `holdsUp?`, `deadline?`, `preparationMinutes?`, `expiresAt?`, `approvesMerge?`; or, for a Notice, `{commandId, notice, context?}` with `evidence?`, `expiresAt?`; bearer only | `200` with the decision, updated in place; `409 conflict` once it is settled |
| `POST /decisions/{decisionId}/withdraw` | `{commandId, reason?}`; bearer only | `200` with the decision, withdrawn or as it already stood |
| `POST /threads/{threadId}/archive` | `{commandId}` | `200` with the thread |
| `POST /threads/{threadId}/restore` | `{commandId}` | `200` with the thread |
| `POST /threads/{threadId}/snooze` | `{commandId, until}`; browser session only | `200` with the thread |
| `GET /push/key` | no query | `200` with `{apiVersion: 1, publicKey}`: `null` while `attention.vapidSubject` is unset |
| `POST /push/subscriptions` | `{endpoint, keys: {p256dh, auth}}` | `200` with `{apiVersion: 1, subscription: {active}}`: `false` for a revoked endpoint; `409 conflict` while `attention.vapidSubject` is unset |
| `POST /push/subscriptions/revoke` | `{endpoint}` | `200` with `{apiVersion: 1, subscription: {active: false}}` |
| `POST /push/subscriptions/status` | `{endpoint}` | `200` with `{apiVersion: 1, subscription: {active}}` |
| `POST /push/subscriptions/list` | `{endpoint?}`, the asking browser's own | `200` with `{apiVersion: 1, subscriptions: [{id, service, createdAt, thisBrowser}]}`: the active ones, newest first |
| `POST /push/subscriptions/{id}/revoke` | `{}` | `200` with `{apiVersion: 1, subscription: {active: false}}`, whether or not `id` named an active one |
| `POST /alerts/app` | `{after?}`, the cursor the Mac app's last poll answered with | `200` with `{apiVersion: 1, cursor, alerts: [{id, title, path}]}`: the alerts recorded after it whose question still waits, oldest first; none without `after` |
| `POST /looks` | `{commandId, page, alert}` | `200` with `{apiVersion: 1, lookId}`, the same on a replay |
| `GET /looks` | no query | `200` with `{apiVersion: 1, days: [{day, looks, alertLooks}]}` |
| `GET /settings/check-ins` | no query; browser session only | `200` with `{apiVersion: 1, checkIns, systemTimeZone}` |
| `POST /settings/check-ins` | `{checkIns: {weekdays, weekends?, timeZone?} \| null}`; browser session only | `200` with the saved `{apiVersion: 1, checkIns, systemTimeZone}` |
| `GET /credentials` | no query; browser session only | `200` with `{apiVersion: 1, credentials, hostConnections}` |
| `POST /credentials` | `{name, scope, expiresInDays?, apps?}`; browser session only | `201` with `{apiVersion: 1, credential, token, setup?}` |
| `POST /credentials/{credentialId}/apps` | `{apps}`; browser session only | `200` with `{apiVersion: 1, credential}` |
| `POST /credentials/{credentialId}/revoke` | `{}`; browser session only | `200` with `{apiVersion: 1, credential}` |
| `POST /host-connections/connect` | `{client}`; browser session only | `200` with `{apiVersion: 1, client, outcome, steps, command?}` |
| `POST /host-connections/disconnect` | `{client, credentialId}`; browser session only | `200` with `{apiVersion: 1, client, outcome, steps, command?}` |
| `POST /threads/{threadId}/context-links` | `{commandId, threadId, lifetime, taskId?}` | `201` with the thread; `200` with it on a replay |
| `POST /threads/{threadId}/context-links/{linkId}/revoke` | `{commandId}` | `200` with the thread |
| `POST /threads/{threadId}/tasks/{taskId}/move` | `{commandId, revision, to: {threadId} \| {newThread: true}}` | `200` with the source thread, the same on a replay |
| `POST /threads/{threadId}/tasks/{taskId}/stop` | `{commandId}` | `200` with the thread, the same on a replay |
| `POST /threads/{threadId}/next-steps/{stepId}/choose` | `{commandId}` | `200` with the thread, the same on a replay |
| `GET /watches` | no query | `200` with every watch, newest first, each with its latest 10 occurrences |
| `POST /watches` | `{commandId, homeThreadId, instruction, intervalMinutes}` | `201` with the new watch; `200` with it on a replay |
| `GET /watch-starters` | no query | `200` with `{apiVersion: 1, starters: [{id, name, file}]}`, the bundled watch files sorted by id |
| `POST /watch-files/preview` | `{file}` | `200` with `{apiVersion: 1, watchFile, missingDomains}` (name, schedule with an omitted or `local` zone resolved to the host's, instruction, `requires`, `allowedDomains`; `missingDomains` are the file's `allowedDomains` that `config.json` does not allow) or `{apiVersion: 1, refusal}` naming the field; writes nothing |
| `POST /watch-files/import` | `{commandId, file, active?}` | `201` with the new watch, paused unless `active`, in a new thread titled by the file's name; `200` with it on a replay; a refused file is `400 invalid-input` with `fieldPaths: ["file"]` |
| `GET /watches/{watchId}` | no query | `200` with the watch, every occurrence and its context |
| `POST /watches/{watchId}` | `{commandId, revision, instruction?, intervalMinutes?, state?}` | `200` with the watch |
| `POST /watches/{watchId}/remove` | `{commandId, revision}` | `200` with the watch |
| `POST /watches/{watchId}/occurrences/{occurrenceId}/cancel` | `{commandId}` | `200` with the watch |
| `POST /watches/{watchId}/context-links` | `{commandId, threadId}` | `201` with the watch; `200` with it on a replay |
| `POST /watches/{watchId}/context-links/{linkId}/revoke` | `{commandId}` | `200` with the watch |
| `POST /watches/{watchId}/thread-links/{linkId}/revoke` | `{commandId}` | `200` with the watch; the home thread's kept link no longer reaches this watch's runs |
| `POST /watches/{watchId}/thread-links/{linkId}/restore` | `{commandId}` | `200` with the watch; it reaches them again |
| `GET /repositories` | no query | `200` with `{apiVersion: 1, repositories}`; see [Repositories](#repositories) |
| `POST /repositories` | `{name, leadThread, slots?, mergeWithoutAsking?, t3Project?, displayName?}`; browser session only | `200` with `{apiVersion: 1, repository}`, added or brought back; `409 conflict` when it is in cab already |
| `GET /repositories/t3-threads` | `project` only: an absolute folder path; browser session only | `200` with `{apiVersion: 1, available, reason?, threads}`: the T3 threads a lead may be; see [Repositories](#repositories) |
| `POST /repositories/{id}` | `{leadThread, slots, mergeWithoutAsking, t3Project?, displayName?}`; browser session only; an omitted `t3Project` or `displayName` clears it, as `null` does | `200` with the repository |
| `POST /repositories/{id}/remove` | `{}`; browser session only | `200` with the repository, hidden with its tasks |
| `GET /repository-tasks` | `repository` only: `owner/repo` | `200` with `{apiVersion: 1, repository, questions}`: its settings, its lead's state, its tasks and the questions about them |
| `POST /repository-tasks` | `{commandId, repository, title, stage?, note?, issue?, pr?, waitsFor?, files?, thread?, caller?}`; bearer only | `201` with `{apiVersion: 1, task}`; `200` with it on a replay |
| `POST /repository-tasks/{id}/update` | any of `title`, `stage`, `note`, `issue`, `pr`, `waitsFor`, `files`, `thread`, with `caller?`; bearer only | `200` with `{apiVersion: 1, task}` |
| `POST /repository-tasks/{id}/may` | `{action: "start" \| "merge", approval?}`; bearer only | `200` with `{apiVersion: 1, allowed, reasons}`; see [Task control](#task-control) |
| `POST /repository-tasks/start` | `{repository, issue}` or `{repository, title}`; browser session only | `200` with `{apiVersion: 1, task, refusal}`; `409 conflict` when an unfinished task has the issue |
| `POST /repository-tasks/{id}/start` | `{anyway?: true}`; browser session only | `200` with `{apiVersion: 1, task, refusal}`; `409 conflict` when the task is not queued |
| `POST /repository-tasks/{id}/{hold\|release\|stop\|resume}` | `{}`; browser session only | `200` with `{apiVersion: 1, task, refusal: []}`; `409 conflict` when the button no longer applies |
| `GET /standing-instructions` | no query | `200` with every standing instruction, active first (see [Standing instructions](#standing-instructions)) |
| `POST /standing-instructions/{id}/withdraw` | `{commandId, revision}` | `200` with the standing instruction, the same on a replay |

`commandId` is a client-chosen UUID. `text` is 1 to 16,000 characters with at least
one non-space character, carried unchanged as the task's outcome. `context` is up to
8 `{threadId, lifetime}` entries, each thread at most once and never the message's own
thread, linked with the message (see [Context](#context)). Unknown fields are refused.

Starting a thread, sending a message and reading a thread return `{apiVersion: 1, thread}`:

```ts
thread = {
  id, title, createdAt,               // title: the first message's first non-empty line, at most 120 characters
  archivedAt,                         // when it was archived, or null
  snoozedUntil,                       // when its snooze ends, or null when none is in force
  pinnedAt,                           // when the operator pinned it, or null
  watchGap?: { watchId, since },      // while a watch homed here has a persistent gap
  findingAskedAt?,                    // when a finding task here last asked a decision that is not withdrawn
  messages: [{ id, author: "operator" | "agent", text, createdAt, taskId, runId, nextSteps?, chosenStep? }],   // nextSteps and chosenStep: see Next steps
  tasks: [{ id, status, stoppedAt?, agentStop?, watchId?, origin?, runs: [{ id, status, stoppedAt?, startedAt, finishedAt, created? }] }],   // in the order their messages started them; stoppedAt and agentStop ("ending" | "unconfirmed"): see Execution; watchId on a watch occurrence's task; origin and created: see Created tasks
  decisions: [decision],              // oldest first, including answered, dismissed and withdrawn ones
  context: {
    wiki: { status: "not-configured" | "available" | "unavailable" },
    links: [{ id, threadId, title, lifetime: "request" | "thread", taskId, createdAt, usable, reason? }],
  },
  moves: [move],                      // each task moved out of or into this thread, oldest first: see Moving tasks
}
```

Messages are in thread order. An operator message carries the task it started and a
`null` run; an agent reply carries its task and run. Every decision carries its task too. Times are milliseconds since
the epoch.

Each read redacts message text with the current exclusions: the secret values the
assistant passes to its agent, from `secrets` in the data directory's `config.json`
(none by default). They reach Codex's environment; Claude's tool subprocesses do not
see them, because Claude Code's subprocess scrub strips them. Either way they are
exclusions. Agent text is redacted as it is captured as well, with the current exclusions
and the secrets its turn was given, so a stored reply never holds a value that was secret
when it arrived or when its turn began; text captured while the exclusions cannot be
prepared is stored as omitted. The configuration is read on every
use, so a value made private after a message was stored is redacted from then on.
`text` is `null` when it cannot be shown safely: the exclusions cannot be prepared,
or the redacted text is longer than 65,536 characters. The title comes from the first
message as shown, so it is redacted the same way, and is `Untitled thread` when that
message is withheld. A thread every request has moved out of takes its title from the
first one moved out. A read that exceeds the installation's redaction limit fails with
`503 redaction-limit`. A start that recorded its thread but cannot show it answers
`503 command-outcome-unknown` instead, so a client keeps the `commandId`.

## Decisions

A decision is a question a thread's task asked the operator through `cab_ask_question`
or a native runtime question. An agent raises two decisions in one message by asking
twice in one turn. Each is answered or dismissed on its own; doing either leaves the
others alone.

```ts
decision = {
  id, threadId, taskId,
  revision,                           // opaque; compare for equality. Changes when the decision is updated, answered, dismissed or withdrawn
  status: "open" | "answered" | "dismissed" | "withdrawn",
  kind: "plain" | "form" | "native" | "notice", // notice: it asks nothing, see Notices
  question,                           // the question as shown; a Notice's headline
  context?,                           // a Notice's detail; absent without one, when withheld, and for any other kind
  form,                               // the questions to answer: each description is evidence, each option's description its consequence
  answers,                            // the recorded answer, or null
  evidence,                           // what the agent checked, see Evidence; [] when none or withheld
  stopped?, holdsUp?,                 // what its outside asker says it blocks, see What a question blocks; absent when not given or withheld
  approvesMerge?,                     // the id of the option that approves its repository task's merge, see Task control; absent when none does or it is withheld
  createdAt, disposedAt,              // disposedAt: when it was answered, dismissed or withdrawn (its expiresAt when it expired), when known
  updatedAt?,                         // when its outside asker last updated it in place; absent until it does
  snoozedUntil,                       // when its own snooze ends, or null when none is in force
  snoozeRevision,                     // moves on every applied snooze or End snooze, see Attention
  deadline, preparationMinutes,       // when it must be settled by (or null), and how long before it the operator needs
  atRisk,                             // open, with a deadline the operator would miss before next seeing it
  expiresAt,                          // when it stops being actionable and reads withdrawn, or null when it never expires
  withdrawReason,                     // why its outside asker withdrew it, redacted like the question; null when none or not shown
  follows?,                           // {decisionId, threadId, status, disposedAt, form, answers}: the decision this one replaces, see Findings
  earlier?,                           // {decisionId, disposedAt, form, answers}: in Today's `decisions` only, the last answer in its thread before it was asked
  watch?,                             // {id, instruction}: the watch whose run or finding started its task, see Watches
  outside?,                           // {credentialId, name}: the credential an outside agent asked it with, see Outside decisions
  source?,                            // {app, links: {app, web}}: where an outside agent asked from, see Outside decisions
  reply?,                             // {status, failure, text}: the reply owed its outside asker, see Outside decisions
}
```

A decision is `open` while its task is open and its question unanswered and
undismissed. A native question is open only while the runtime turn that asked it is
still waiting for the answer. A decision is `withdrawn` when its task closes, its
question is cancelled, its outside asker withdraws it, its `expiresAt` passes while it is
still open, or, for a native question, its turn ends, the runtime settles
the request itself, or the service restarts; a withdrawn decision can be neither answered nor dismissed.
Expiry is read from the clock on every read, write and alert evaluation, with nothing written
and no timer, so it holds across restarts and sleep: from `expiresAt` on the decision reads
`withdrawn` with `disposedAt` equal to `expiresAt` and a new `revision`, leaves Today, never
alerts or reads `atRisk`, and answering, dismissing, snoozing it or changing its deadline or
expiry is `409 conflict` (a tool refusal for `cab_set_deadline`), even under a snooze that
outlasts it. Whichever of an answer, dismissal, withdrawal or expiry commits first stands. Dismissal is
final: a dismissed decision cannot be restored, a deliberate change (3) in
[ADR-1042](../adr/1042-assistant-own-modules-and-database.md). A decision that is no
longer open never becomes open again. An answer and a dismissal stay on
record after the task closes.
`question`, `form` and `answers` are exactly what the task's question read shows:
`null` when the current exclusions cannot show them whole, or when the question cannot
be shown as a form at all (an agent's question too large for one), and always when it held
its turn's secrets or the exclusions when captured (or those could not be prepared). Such a decision can
be dismissed but not answered.

`GET /inbox` returns `{apiVersion: 1, rows: [{threadId, title, updatedAt, pinnedAt,
openDecisions, watchGap?}]}`: one row per thread neither archived nor snoozed (or archived
and brought back by a watch gap, see [Watches](#watches), or by a finding's decision, see
[Findings](#findings)), newest activity first,
counting its open decisions, never its Notices; `view=archived` lists the archived threads and `view=snoozed` the
threads whose snooze is in force instead. `GET /today`
returns `{apiVersion: 1, decisions, snoozed, undelivered, sent, reading, nextCheckInAt, threadTitles}`: every open decision across threads,
archived ones included, oldest first (by when it was asked, and questions asked in the same
millisecond in the order they were recorded), that no snooze hides or that is at risk despite one;
then `snoozed: [{decision, until}]`, the open decisions a snooze hides, each with when it
wakes; `undelivered`, the settled outside decisions whose reply failed and has not been
acknowledged, oldest failure first, which raise no alert; `sent`, the decisions answered in the
last 24 hours across threads, archived ones included, newest answer first and at most 20 (one
whose reply failed is in `undelivered` instead and never returns to `sent`; dismissed, expired and
withdrawn decisions are not answers), each as its thread's read shows it, which count toward
nothing that needs the operator; and a separate reading list of each thread's latest shown agent reply that no watch
run gave, newest first, each entry carrying that reply's live `nextSteps` when it has any (see
[Next steps](#next-steps)); `nextCheckInAt` is the next configured check-in (see
[Attention](#attention)), or null when none is configured; `threadTitles` maps the id of
every thread a listed or snoozed decision belongs to onto its title as that thread's own read
shows it, redacted the same way, or null when it cannot be shown. `configWarning` is present
only while `config.json` is [invalid](#invalid-configuration).
Reading creates no decision. All derive from the same stored threads and questions as
`GET /threads/{threadId}`. In `decisions`, `earlier`
is the decision last answered in the same thread before that one was asked; it is absent when
that answer is withheld, on a decision with `follows` and on a Notice. The web app's Today shows it under
the card's title as "Earlier: you chose …" with the day, linked to that decision in the thread.
The web app lists Today in sections: At risk, by earliest deadline, then Stopped on you
(`stopped`), Holding up work (`holdsUp`), Waiting on you, Not delivered, Notices, Snoozed,
Answered (`sent`) and Reading. A decision shows once, in the first section it fits, and each section but At risk keeps
the service's order. Sections are presentation only: `decisions` keeps its own order, and each
decision is still answered, dismissed or snoozed on its own.

`GET /search?q=` finds threads by what a read shows. `q` is required and is the only
query key; it is trimmed and must then be 1 to 200 characters, otherwise `400
invalid-input`. It matches, ignoring case, the shown title or any shown message text of
every thread, archived and snoozed ones included. The response is `{apiVersion: 1,
results: [{threadId, title, updatedAt, pinnedAt, openDecisions, watchGap?, excerpt,
parentPath}]}`, newest activity first, at most 50: each result has its Inbox row's fields,
`excerpt`, up to 160 characters of shown text around the first message match (`null` when
only the title matches), and `parentPath`, the thread's parents outermost first as
`[{threadId, title}]`, which is empty until threads nest (#1964). Search reads the
redacted text: a withheld text (`null`) never matches, and an excluded value never makes a
thread match or appears in an excerpt. The assistant has no projects, so any signed-in
session or credential with `read` scope searches every thread.

`POST /threads/{threadId}/pin` with `{pinned: true}` pins a thread and `{pinned: false}`
unpins it, answering with its `pinnedAt`. It sets a state, so it carries no `commandId`
and repeating it is safe: pinning a pinned thread keeps when it was first pinned, and
unpinning an unpinned one succeeds. Pins are stored in `assistant.sqlite` and survive a
restart; a pin changes nothing else about the thread, which stays where its archive or
snooze puts it. An unknown thread is `404 not-found`. The web app lists pinned Inbox
threads above the rest, most recently pinned first.

`answers` uses the decision's form: for each question id, `{optionIds, text}`. A plain
question has one free-text question, `answer`. An answer to a native question goes to
the runtime turn waiting for it; a runtime that sends the same request again asks it
once, and the question first stored for it stands even if the retransmission differs.
An answer to a plain or form question reaches the agent as a new run, which appears in
the thread's `tasks[].runs`, on the task's session with the agent it started on; answers recorded while a run is in flight go in the next run.
An answer counts as delivered once its run has handed the prompt to the runtime: if that
run fails before then (its workspace, the runtime's launch or its handshake failed), the
answer goes in the next run; if it fails after, the run shows `failed` and the answer is
not sent again.
Dismissal records the disposition only, with no answer or approval, and wakes no agent;
dismissing a native question releases the waiting turn without an answer.

## Evidence

An agent passes what it checked before asking as `evidence` on `cab_ask_question` or
`POST /decisions`: at most 8 items, each strict and one of

```ts
{ kind: "fact", label /* 1-120 */, value /* 1-500 */,
  checkedAt? /* ISO 8601 with a UTC offset */, status? /* "ok" | "warn" | "fail" */ }
{ kind: "source", label /* 1-120 */,
  url? /* up to 2048, http: or https: only */, quote? /* 1-500 */ }
```

It is display text: cab fetches and previews nothing, and the web app shows it above the
options, linking only http and https sources. The first four facts, in the order sent, are what
Today shows collapsed, as a label and value table; every other item follows them. A request
with a field outside these limits is refused naming the field: the tool's refusal text gives
its path (`evidence.0.url`), and the `400 invalid-input` field list of `POST /decisions` drops
indices (`evidence.url`). Evidence is redacted as question text is: a configured secret value
in it withholds an agent's decision whole (shown with `evidence: []`) and is
`400 invalid-input` on `POST /decisions`, storing nothing. Stored evidence that no longer
parses, or that holds a value excluded since, withholds the decision on read. A decision
without evidence, or a native one, reads `evidence: []`.

## Outside decisions

An agent cab does not run can ask the operator a decision
([ADR-1044](../adr/1044-outside-decisions.md)). Its routes take a bearer credential only;
a browser session gets `403 forbidden`.

`POST /decisions` asks one, with `read-write` scope. The body is strict:

```ts
{
  commandId,
  question, context?,                 // or form: as cab_ask_question takes them
  evidence?,                          // what was checked, see Evidence
  stopped?, holdsUp?,                 // what it blocks, see What a question blocks
  deadline?, preparationMinutes?,     // preparationMinutes needs a deadline
  expiresAt?,                         // ISO 8601 with a UTC offset: later than now, no earlier than deadline
  threadId?,                          // the thread to put it in
  subject?,                           // 1 to 200 characters, one line: groups this credential's decisions
  source?,                            // where it was asked from; its app must be one the credential lists
  repositoryTaskId?,                  // the repository task it is about, see Repositories
  approvesMerge?,                     // the option that approves its merge, see Task control
}
```

`source` is one of `{app: "t3", environmentId, threadId}` (each id 1 to 256 letters, digits,
`.`, `_`, `:`, `%` or `-`, as T3 writes it), `{app: "github", url}` (`https:`) or `{app: "web", url, replyWebhook?}` (`https:`,
or `http:` on `127.0.0.1`, `localhost` or `[::1]`). A source whose app the credential does
not list is `403 source-not-allowed`, whose message names the app and the fix (let the
credential name it in Settings), and stores nothing; a replay of an ask already recorded still
answers with its decision. Reads show it as `source: {app, links: {app, web}}`, built by cab:
for `t3`, `app` is `t3-thread://v2/<environmentId>/<threadId>` and `web` is
`<sources.t3.webUrl>/<environmentId>/<threadId>`, each id percent-encoded, when `config.json` sets that `https:` origin,
else null; for `github` and `web`, `app` is null and `web` is the `url`. `replyWebhook` is
stored and never returned. A source holding a configured secret value is refused like the
question, and one that matches a secret configured later is left out of reads.

The other fields, limits and headline rules are `cab_ask_question`'s, and a question with context
is stored as a one-question form as it is there. An `expiresAt` no later than now, or before
`deadline`, is `400 invalid-input`. A request they refuse, or a question,
evidence, `stopped`, `holdsUp` or `subject` holding a configured secret value, is
`400 invalid-input` and stores nothing; when the secrets cannot be redacted, `503 unavailable`. The decision goes in the thread named (unknown:
`404 not-found`); else in the thread the same credential's latest outside decision with the
same `subject` is in now; else in a new thread titled from the question. It
answers `201` with `{apiVersion: 1, decision}`, the decision as reads show it with
`outside: {credentialId, name}`, the credential's name as issued. A replay under the same
`commandId` by the same credential with the same body answers `200` with the decision as it
now stands; a different body, or the same `commandId` from another credential, is
`409 conflict`.

A bearer credential of either scope also reads `nextCheckInAt` from `GET /today`: epoch
milliseconds, or `null` without check-in windows. `cab_next_check_in` exposes only that field.

`GET /decisions/{decisionId}` reads it, as `{apiVersion: 1, decision}`, only for the
credential that asked it. Any other id (unknown, asked by a cab task, or by another
credential) is the same `404 not-found`. The subject is never returned.

`GET /decisions` lists the decisions the credential asked, for either scope, as
`{apiVersion: 1, decisions, hasMore}`. Each decision is shown and redacted as its own read
shows it, all read against one clock. The query takes each parameter at most once:

- `status`: `open` (the default) lists only decisions that read `open` now, so answered,
  dismissed, withdrawn and expired ones are left out; `all` lists every one.
- `subject`: only decisions asked with this exact `subject`, under its creation rules.
- `threadId`: only this credential's decisions now in this thread, whoever else uses it; a
  thread holding none of them lists none.
- `limit`: 1 to 100, default 50.

Decisions are newest first by `createdAt`, the later-asked first within the same millisecond.
`hasMore` is `true` when more decisions match than `limit`. An unknown, repeated or malformed
parameter is `400 invalid-input`. Decisions cab tasks or other credentials asked are never listed.

`POST /decisions/{decisionId}/update` replaces the content of one it asked, with `read-write`
scope, matched by the decision's id alone. The body is strict: `POST /decisions`' fields without
`threadId`, `subject`, `source` and `repositoryTaskId`, under the same limits, headline rules, expiry rules and secret
refusal. It replaces every content field, so an omitted `deadline`, `preparationMinutes`,
`expiresAt`, `context`, `evidence`, `stopped`, `holdsUp` or `approvesMerge` is cleared. The decision keeps its id,
thread, subject, source, `createdAt` and snooze, and takes `updatedAt` now and a new `revision`, so an answer or
dismissal sent at an earlier `expectedRevision` is `409 conflict`. It answers `200` with
`{apiVersion: 1, decision}` and owes no reply. Attention is evaluated at once under the usual
rule: a deadline and preparation time already alerted for this decision never alert again. A
decision already answered, dismissed, withdrawn or expired is `409 conflict`, its message naming
which, and is unchanged: the agent asks a new one. One whose kept `source` names an app the
credential no longer lists is `403 source-not-allowed`, as an ask is, and is unchanged. Another update is the way back from an update.
Any decision the credential did not ask is the same `404 not-found` as a read, checked again,
with the credential, inside the write transaction. `commandId` keys the request as it does for a
withdrawal: a replay answers with the decision as it now stands.

`POST /decisions/{decisionId}/withdraw` withdraws one it asked, with `read-write` scope. The
body is strict: `{commandId, reason?}`, `reason` one line of 1 to 200 characters, not blank and
kept as sent, shown to the operator as the decision's `withdrawReason`. An open decision becomes
`withdrawn` with `disposedAt` now and a new `revision`, and its outside task closes; a decision
already answered, dismissed, withdrawn or expired is returned as it stands, its answers,
disposition and earlier reason untouched. Either answers `200` with `{apiVersion: 1, decision}`.
A `reason` holding a configured secret value is `400 invalid-input`; when the secrets cannot be
redacted, `503 unavailable`. Any decision the credential did not ask is the same `404 not-found`
as a read. `commandId` keys the request with the decision and credential as `POST /decisions`
does: a replay answers with the decision as it now stands, and a different body or decision
under the same key is `409 conflict`.

Each outside decision is held by its own outside task, which never runs and has no message.
Its one run is a placeholder, done and never dispatched, which counts as having carried the
answer, so no answer is sent to an agent run (its asker may be sent a reply, below); thread reads list the outside task with
`runs: []`, and a thread it started takes its stored title. Answering or dismissing the
decision closes the task in the same transaction, as withdrawing does; once it expires the task
reads `done`; a snooze leaves it open, so the decision
stays in Today. An outside task cannot be moved (`409 conflict`), and no request link binds
to it.

Answering or dismissing an outside decision whose `source` is `t3`, or `web` with a
`replyWebhook`, records the reply its asker is owed in the same transaction; one that expires
unsettled is recorded within 30 seconds. A snooze, an update, a withdrawal, a `github` source or no
webhook records none. Reads show it as `reply: {status, failure, deliveredAt, text}`: `status`
is `pending` while cab retries it, `delivered`, or `failed`, with `failure` cab's short reason
(never the provider's text), `deliveredAt` when it was delivered (null until then) and `text` the
reply as cab would send it, redacted at read time (null unless failed, or when it cannot be shown
safely). The service delivers one reply at a
time, at once when a decision is answered or dismissed (without holding up that request) and every
30 seconds, retrying a transient failure after 30 seconds and then at doubling
intervals up to an hour, for a day; a revoked or expired credential, one no longer allowed the source's
app, another machine's T3 thread, a thread T3 does not know or a webhook's 4xx (other than 408 and 429) fails it at once. The
reply's frame, the T3 command and the webhook signature are in [ask](../ask.md#replies).
Delivery is at least once. `POST /decisions/{decisionId}/reply/acknowledge` marks a failed
reply done, which takes the decision out of Today's `undelivered`; acknowledging again
succeeds. A credential revoked or expired after asking can no longer ask or read; what it asked
stays in Today.

### What a question blocks

An outside question may say what it blocks, in two optional fields:

- `stopped`: why the agent cannot continue at all without the answer. One line of 1 to 200
  characters.
- `holdsUp`: what waits on the answer. 1 to 5 items, each one line of 1 to 120 characters.

Neither may be blank, and both are kept as sent. One outside its limits is `400 invalid-input`
naming the field, and stores nothing. A Notice carrying either is `400 invalid-input` with a
message naming it. Both are redacted as the question is: a configured secret value in either
refuses the ask or update, and one excluded since, or a stored value that no longer parses,
withholds the decision whole on read, with both absent. An update changes them, or clears one it
leaves out.

They are the agent's claim, which cab cannot check, and the web app shows them on the question as
its own words, labelled "Stopped" and "Holds up". They set the decision's section in Today and
nothing else: whether and when an alert is sent depends only on the deadline, preparation time,
snoozes, check-ins and the credential's delivery policy.

### Notices

A Notice tells the operator something and asks nothing. An outside agent posts one with
`POST /decisions`, with `read-write` scope, sending `notice` in place of `question` or `form`:

```ts
{
  commandId,
  notice,                             // the headline, under a question's headline rules
  context?, evidence?,                // as an ask takes them
  expiresAt?,                         // ISO 8601 with a UTC offset: later than now, at most 7 days ahead; 24 hours from now when omitted
  threadId?, subject?, source?,       // placed, and its source checked, as an ask is
}
```

It shares the outside decision's routes, storage, outside task, `commandId` replay and secret
refusal, and those routes' asker-only access, so everything above holds for it except what follows.
Like a decision, it can still be read in Today and its thread by any credential with `read` scope,
and dismissed only by a browser session.

- `question`, `form`, `deadline`, `preparationMinutes`, `stopped`, `holdsUp` or any other field is
  `400 invalid-input`, as is an `expiresAt` that is past or more than 7 days ahead, or a `source` with a `replyWebhook`,
  which nothing would call. Nothing is stored.
- Reads show it with `kind: "notice"`, its headline in `question`, its detail in `context`, and
  `form`, `answers` and `deadline` null. `GET /decisions` lists it with the credential's decisions.
- It shows in Today's `decisions` at once, whatever its credential's delivery policy, and never
  alerts under any of them, nor reads `atRisk`.
- It is no decision: its thread's `openDecisions` leaves it out, and its outside task reads `done`.
- The operator can only dismiss it. Answering or snoozing it is `400 invalid-input`. A snooze of
  its thread hides it as it does the thread's decisions.
- Dismissing it, or letting it expire, records no reply, whatever its `source`. The asker reads
  it back as `dismissed`, or once expired as `withdrawn` with `disposedAt` equal to `expiresAt`.
- `POST /decisions/{decisionId}/update` takes `{commandId, notice, context?, evidence?, expiresAt?}`
  for it and replaces all of it, so an omitted `expiresAt` is 24 hours from the update. A `notice`
  for a decision, or a `question` or `form` for a Notice, is `400 invalid-input`.

Notices are marked by `outside_tasks.notice`; every outside task from before they existed holds a
decision.

## Repositories

cab keeps the record of the tasks agents work on in the repositories the operator added. It runs
none of them: agents report, cab stores. These tasks are apart from the tasks in a thread, which
cab's own runtime works.

**The operator's part.** A browser session or the operator's local
`cab-assistant repository add OWNER/REPO --lead THREAD [--slots N] [--merge-without-asking]` adds a
repository, under the same rules; changing and removing stay in Settings. A bearer credential may
read them and gets `403 forbidden` for the rest, and no MCP tool adds one, so an agent cannot name
itself lead or change the slots or merge setting through cab's API or tools. A process with a shell
on the cab machine can run the command, as it can already issue credentials.

```ts
repository = {
  id, name,             // name: GitHub's owner/repo, unique whatever its case
  leadThread,           // the T3 thread that leads it
  slots,                // how many tasks may be under way at once: 1 to 20, 3 by default
  mergeWithoutAsking,   // false by default
  t3Project,            // the folder Settings lists the lead's thread from, or null; null by default
  displayName,          // the operator's own name for it, or null; null by default
  createdAt, updatedAt,
}
```

**Display name.** The operator may give a repository a `displayName`, which the web app shows
wherever it shows the repository, in place of `owner/repo`. It is trimmed, one line of at most 60
characters, and blank is `null`. One holding a secret is refused with `400 invalid-input`, as task
text is; a reader that can't show it safely gets it redacted or withheld. The local
`cab-assistant repository add` command takes none and leaves it null. `name` stays the identity:
tasks, questions, the MCP tools and URLs use `owner/repo`.

**Choosing the lead.** The operator gives a repository's `t3Project`: a folder on the cab machine
inside the T3 project its lead works in, as an absolute path of at most 1,024 characters without control
characters. One holding a secret is refused with `400 invalid-input`, as task text is; a reader that
can't show it safely gets it redacted or withheld. The local `cab-assistant repository add` command
takes none and leaves it null.

`GET /repositories/t3-threads?project=FOLDER` lists, for Settings, the open threads of the T3 project
holding that folder that are not a subagent's, newest first and at most 200, as `{threadId, title}`,
each once. cab runs `t3 thread list --project=FOLDER --json`, and shares what it read for a folder
between requests for a short while. Another query, or a folder that isn't such a path, gets
`400 invalid-input`. A title is T3's, so cab redacts it as other thread text is, puts it on one line
without control or bidi-control characters, redacts it again, and cuts it to 120 characters; a thread
whose id or link holds a secret, or whose id isn't one a lead may be, is left out. When it can't list
them, `available` is false with no threads and a `reason`: `no-project` when no T3 project holds the
folder, and `unavailable` when `t3` is missing, fails, times out or prints something else, or when
T3's environment id or the secrets to redact can't be read. cab never passes on what `t3` printed.
Settings then takes a pasted thread id or link, as it does when the list is empty. A bearer
credential gets `403 forbidden`.

Removing one hides it and its tasks from every read, and refuses changes to them with
`404 not-found`. Adding the same name again brings back its tasks, under the settings given then.
cab gives agents the slots and merge setting and answers ["may I?"](#task-control) by them; it does
not enforce them.

**The agents' part.** Any `read-write` credential may add a task to any repository in cab, or update
one. An update holds only what changed; `null` clears `note`, `issue`, `pr` or `thread`. The last
update wins, and one that changes nothing records nothing. It has no `commandId`: repeating one is a new
update, which undoes any made since, so read the task again after an unknown outcome.

```ts
task = {
  id, title,            // title: one line, at most 200 characters
  stage,                // queued | planning | working | reviewing | merging | stopped | held | done | cancelled
  note,                 // one line, at most 300 characters, or null
  issue, pr,            // GitHub numbers, or null
  prFact,               // what cab read from GitHub: {state, mergedAt}, or null without a pr
  waitsFor: [{ id, title, stage }],   // sent as ids of tasks in the same repository
  files,                // the files it expects to change
  thread, threadLinks,  // its T3 thread, and the {app, web} links that open it
  threadFact,           // what cab read from T3: {state, lastActiveAt}, or null without a thread or once finished
  createdAt, updatedAt, finishedAt,
  history: [{ at, by, thread, changes }],   // by: the credential's name; thread: the caller it gave
}
```

`caller` is the T3 thread the request came from. It is recorded in the history. A task under way
(planning, working, reviewing or merging) with no thread takes it as its own, unless it is the
repository's lead. Text holding a configured secret value is refused with `400 invalid-input`, and
reads are redacted like the rest of cab. A finished task (done or cancelled) is listed for 7 days
and then kept but no longer listed.

### Task control

The operator steers tasks from a signed-in browser; a bearer credential gets `403 forbidden` on
every button's route. Each button changes cab's record first, then owes a T3 thread a wake.

| Button | Applies to | Effect |
| --- | --- | --- |
| Start | a queued task | records `startApprovedAt`, the operator's approval of the start, and wakes the lead |
| Start anyway | a queued task only full slots refuse | Start, and full slots no longer refuse this task |
| Start a task | a repository, with an issue number or a description | adds a queued task, approved, and wakes the lead |
| Hold | a queued task | `held`, and drops an earlier Start and its "anyway" |
| Release | a held task | `queued`, and wakes the lead |
| Stop | a task under way | `stopped`, and wakes its thread, or the lead without one |
| Resume | a task the operator stopped | the stage it was stopped in, and wakes its thread, or the lead without one; refused with `files-clash` while another slot-using task holds one of its files |

A Start that is refused changes nothing and returns `refusal`, the reasons below. The operator's
Start ignores `no-files`, which the lead settles by listing the files before it asks "may I?".

A task reads with `control` (`stopped` or `held`: the operator's own, which no agent's update
lifts — a change of its `stage`, or of its `thread` while it is stopping, is `409 conflict`), `startApprovedAt`, `stoppingSince`, `blockers`
(why a queued task may not start now), `mergeRefused` (the last "may I merge?" answered no, until
one is answered yes or the stage changes), and `wake`: `{reason, at, status, deliveredAt, silent, links}`,
the latest message about it, or null. History entries the operator made are `by: "You"`, and
a Start's `changes` hold `approval: "start" | "start-anyway"`.

**May I?** An agent asks before each start and right before each merge. A no is an answer,
`allowed: false` with `reasons: [{code, tasks}]`, not an error:

| `code` | Refuses | When |
| --- | --- | --- |
| `stopped`, `held` | start, merge | the task is stopped or held |
| `finished` | start, merge | it is done or cancelled |
| `slots-full` | start | as many tasks as `slots` use one, and the operator didn't start it anyway |
| `waiting-for` | start | a task it waits for isn't done; `tasks` names them |
| `files-clash` | start | one of its files equals, holds or lies in one of a slot-using task's, compared as normalised paths from the root (`.` holds everything); `tasks` names them |
| `no-files` | start | it lists no files |
| `needs-approval` | merge | `mergeWithoutAsking` is false and `approval` isn't the id of a question about this task answered with exactly its marked option |

A task uses a slot while it is planning, working, reviewing or merging, or stopping.

**Merge approval.** An ask or update about a repository task may name, in `approvesMerge`, the label of
the option that approves the merge. It is `400 invalid-input` without a repository task (for an update,
the stored one), on a form of more than one question, without options, or when the label doesn't name
exactly one option; a Notice takes none. An update replaces it, so one left out clears it. cab stores
the option's id, which decision reads return as `approvesMerge` and the question card states. Only an
answer of exactly that option, with nothing typed, approves: another option, typed text, a dismissed
or withdrawn question, or one with no marked option gives `needs-approval`. cab doesn't tie the
approval to a commit, and enforces none of this on GitHub; an agent that doesn't ask can still merge.

**Next start.** When a change frees queued tasks that waited, clashed or found no slot, cab wakes
the lead with one message naming them; a missing file list doesn't count against that. A task no
longer free when the message is sent is left out.

**Stopping.** A stopped task with a thread reads `stoppingSince` until T3 has read that thread idle
since the Stop. While T3 can't read the
thread it stays stopping and keeps its slot; Resume gets out of that. cab does not interrupt the
thread itself: the web app links to it.

**Wakes.** A wake goes to the T3 thread with `t3 thread send`, retried and given up as a reply is
([Outside decisions](#outside-decisions)). It is fixed text naming the repository, the task's id,
its quoted and redacted title and why, and says it authorizes nothing: the agent reads cab. A
button's wake replaces any unsent one about the task. A wake for the lead goes to whoever leads when
it is sent. A change of a repository's `leadThread` wakes the new lead. `wake.silent` is true when it was
delivered more than 10 minutes ago and neither the thread nor the task has moved since.

**What cab reads itself.** Whether a pull request has merged comes from `gh pr view` run as the
service's user, against github.com, and whether a thread is running and when it was last active from
`t3 thread show`. An agent's word changes neither: a `done` task whose pull request GitHub calls
open shows it as not merged. In Today's list, a task under way shows an open pull request, or one
still being checked, by its number alone; at other stages the row says "not merged" or "checking
GitHub…", as every task's page does.
`prFact.state` is `checking`, `open`, `closed`, `merged` or
`unavailable`; `threadFact.state` is `checking`, `running`, `idle` or `unavailable`. `unavailable`
means cab couldn't check. A fact is read again after 30 seconds, in the background; a browser gets
what is known at once, and a bearer `GET /repository-tasks` waits up to 15 seconds for the reads.
`config.json` may name the commands by absolute path, `sources.github.executable` and
`sources.t3.executable`; otherwise `gh` and `t3` come from the service's `PATH`.

**The lead.** `GET /repository-tasks` and Today give each repository a `lead: {status, lastActiveAt,
links}`. `status` is `idle` with no task under way. Otherwise it is `active` when the lead's thread
or the thread of any task under way is running or was active in the last 60 minutes; `checking` or
`unavailable` when none is known to be and one could not be read; and `quiet` when all were read and
none was active. Today shows a quiet lead with when it was last heard from. It never sends an alert.

**Questions.** An outside decision may name its task with `repositoryTaskId`; one that is not a task
of a repository in cab is `400 invalid-input`. Reads then give it `repositoryTask: {id, repository}`,
left out while the repository's name holds a configured secret or the exclusions can't be read.
`questions` lists those about the tasks listed, open, answered and dismissed, whichever credential
asked, so a lead that lost its context reads the operator's answers there. A question without a
task behaves as described under [Outside decisions](#outside-decisions).

**Today.** `GET /today` has `repositories`, each with its tasks, once the operator added one, and
leaves the field out before. The web app then shows open questions in one section, Needs you,
ordered as before, and on its Tasks page every task: under way, stopped, up next,
held, then finished today (by the browser's local date). Either page can be kept to one repository. A question with a
`repositoryTask` shows "About: ‹task title›", the title looked up by `id` in `repositories`, or "About a
task in ‹repository›" when it is not there.

## Watches

A watch runs an `instruction` (the same limits as a message's `text`) from one home thread,
either every `intervalMinutes` (5 to 10,080) or once a day at a local time,
`daily: {time, timeZone}`: `time` is `HH:MM` on a 24-hour clock and `timeZone` an IANA time
zone such as `Europe/London`. A request sets exactly one of the two. Every watch created through
this API has `createdBy: "operator"`. Watch commands return `{apiVersion: 1, watch}`:

```ts
watch = {
  id, homeThreadId, homeThreadTitle,  // title redacted as the thread's own read shows it, or null
  instruction,                        // redacted at read time, or null when it cannot be shown
  intervalMinutes,                    // 1440 for a daily watch: its overrun bound, not its schedule
  daily,                              // { time, timeZone } for a daily watch, else null
  state: "active" | "paused" | "removed",
  createdBy: "operator" | "agent",
  revision,                           // changes with every edit, pause, resume or removal
  nextDueAt,                          // when it next runs; null unless active
  createdAt, removedAt,
  gap,                                // { since } while active with a persistent gap, else null
  health: {                           // see Health
    lastRun: { occurrenceId, outcome: "quiet" | "failed" | "cancelled", at } | null,
    quietStreak,
    windows: [{ days: 14 | 30, checks, quiet, failed, cancelled, pending,
      decisions: { raised, answered, dismissed, snoozed, unanswered }, runTimeMs, usage? }],
  },
  occurrences: [{ id, occurrenceAt, missedSlots, taskId, outcome, createdAt, finishedAt,
    attempts: [{ state, createdAt, finishedAt, durationMs, stoppedAt?, usage?, created? }],  // every run of its task, oldest first; stoppedAt: see Execution; created: see Created tasks
    recovered,
    checkFailure? }],                 // newest first; checkFailure: see Findings
  context: {
    wiki: { status },
    inherited: [{ id, threadId, title, createdAt, usable, reason?, excluded }],  // the home thread's kept links
    links: [{ id, threadId, title, createdAt, usable, reason? }],                // retained for this watch
  },
}
```

`GET /watches` returns `{apiVersion: 1, watches}` with the same fields except `context`.

**Creating and editing.** Creating takes `homeThreadId`, `instruction`, and `intervalMinutes`
or `daily`. An edit may send one of them, not both: `intervalMinutes` makes the watch an
interval watch and `daily` a daily one. A refusal is `400 invalid-input` with `fieldPaths`
naming the fields: both `intervalMinutes` and `daily` when both are sent, `intervalMinutes`
when a create sends neither, `daily.time` for a time that is not `HH:MM`, and
`daily.timeZone` for a zone the service doesn't know. The zone is kept as `Intl` names it.
A daily watch's `intervalMinutes` is 1440: it is the bound after which a pending run has
overrun (see Gaps), never its schedule, so clients show a daily watch by its `daily` time and
zone.

**Schedule.** A new interval watch first runs one interval after it is created; a new daily
watch at its next local time. The service checks for due watches at start (after recovery)
and every 30 seconds. A due watch runs one
occurrence for its latest slot not after now and moves `nextDueAt` to the slot after it;
slots missed while the service was stopped or the machine slept are counted in that
occurrence's `missedSlots` and never replayed. Changing `intervalMinutes`, or resuming,
sets `nextDueAt` to one interval after the latest occurrence, or now if that has passed
(one interval from now with no occurrence yet). A daily watch's slots are `time` in
`timeZone` on each calendar day there, so it keeps its local time across daylight-saving
changes: on a day the clocks skip `time`, its slot is the next valid local minute (the
moment the clocks change); on a day they repeat it, it runs once, at the first. Changing its
time or zone, making an interval watch daily, or resuming it sets `nextDueAt` to its next
local time, so resuming runs nothing at once. Making a daily watch an interval watch follows
the interval rule above. A paused or removed watch runs nothing.

**Occurrences.** Each occurrence starts a new task in the home thread, exactly as a
follow-up message does, with the instruction as its operator message: it runs on the one
configured agent with a fresh session and gets the thread's earlier messages as quoted
context (see [Context](#context)). The occurrence, its task and message and the moved
`nextDueAt` commit in one transaction keyed by watch and slot, so a restart or a second
check never runs a slot twice. A committed occurrence whose run never started, as after a
failure to start it or while no agent is configured, is started at the next check, including
the first check after an agent is configured; one with any run, finished or not, is never
started again by a check. A run in flight when the service stops is `failed` at the
next start, as any run is; the next slot is its recovery, and a failed occurrence is not
retried. A failed occurrence is final: once its latest run has failed and no run is in
flight, its task closes as `done` at once, its open decisions are withdrawn (answering one
is `409 conflict`) and an answer still owed to it never runs. Otherwise, once a run
finishes, or its last open plain or form decision is dismissed, with no decision open, no
answer owed and no run in flight, the task closes as `done`. An answer recorded while a run
is in flight is carried by the next run, and the occurrence stays `pending` meanwhile. The
service also closes any occurrence task left open with its work over at every scheduler
check. Its task carries `watchId` in the home thread's `tasks`. An occurrence's `outcome` is derived on every read: `cancelled`
once its task is, `failed` when its latest run failed (including one that completed but
reported its check failed, see [Findings](#findings)), `quiet` once its latest run is
`done` and its task closed, and `pending` otherwise, including while a decision it asked
is open. A watch's question is a decision like any other and follows Today's rules.
Each decision whose task a watch occurrence or a watch's finding started carries
`watch: {id, instruction}`, the instruction redacted exactly as the watch read redacts it
(`null` when it cannot be shown); it is absent otherwise. The web app shows it on the card
as `From watch: ` and the instruction's first line, shortened, or `From a watch`, linking to
the watch.
`attempts` lists every run of the occurrence's task, so an earlier attempt stays listed
whatever its latest run did. An attempt the operator stopped (see [Execution](#execution)) is
`failed` with `stoppedAt`, its occurrence `cancelled`, and neither counts as a failure. An attempt's `durationMs` is from when its prompt was handed to
the agent to when it finished, never below 0; it is null until both happened, so an attempt that failed
before its prompt was handed over has none. An attempt's `usage` is what its runtime reported
for that run, `{ inputTokens, outputTokens, cachedInputTokens?, costUsd? }`: `inputTokens`
counts every input token, cache writes and reads included, `cachedInputTokens` the part read
from cache, and `costUsd` is the runtime's estimate in US dollars, not a bill. It is recorded
with the state that ends the run, done or failed, so a run a crash interrupted has none, and
it is absent when the runtime reported nothing. Claude reports the main agent loop's tokens
for the turn (its subagents are not counted) and a cost only for a turn that started its
session, since a resumed session's cost includes its earlier turns. Its tokens cover the
main agent loop only, while its `costUsd` (`total_cost_usd`) covers every model call,
subagents and compaction included. A result whose tokens are all zero, as a crash or
startup error may leave, counts as no report. Codex reports no usage:
its App Server reports a thread's total and the latest model response's tokens, not a turn's.
`recovered` marks a quiet occurrence whose nearest older occurrence
that was quiet or unsuccessful (see Gaps) was unsuccessful; it is fixed when the occurrence
settles quiet, and later events never change it.

**Health.** `health` is derived on every read from all the watch's occurrences, in a list as in
a watch's own read, whatever the occurrences shown. `lastRun` is the newest occurrence with an
outcome other than `pending` among the latest 1000, and `at` is when its latest run finished,
or when it was cancelled; it is null while none of them has an outcome. `quietStreak` counts, from that
occurrence back and skipping pending ones, the consecutive `quiet` occurrences that raised no
decision and created no task; it stops at the first that failed, was cancelled, or was quiet
but raised a decision or created a task. It counts over the latest 1000 occurrences, so it
saturates at 1000. `windows` holds the last 14 and the last 30 days,
rolling back from the read. In each, `checks` counts the occurrences whose `occurrenceAt` falls
in it, and `quiet`, `failed`, `cancelled` and `pending` split them by `outcome`. `runTimeMs`
sums `durationMs` over their attempts. `usage` sums the `usage` of their attempts that have
one, `cachedInputTokens` and `costUsd` only over those that reported them; it is absent when
none has. `decisions` counts the decisions raised in the window
by the watch's occurrence tasks and by the tasks their runs created: `answered`, `dismissed`,
`snoozed` (with a snooze recorded, current or past, that was not ended) and `unanswered` (raised less answered
and dismissed).

**Gaps.** An occurrence is unsuccessful when its latest run failed, or when it is still
pending one interval (the watch's interval when the occurrence started) after it started.
A pending occurrence within its interval does not count either way. A cancelled occurrence
counts only if it had already overrun when it was cancelled. The service checks a watch's
gap whenever one of its runs finishes, a decision of its is dismissed, it is edited, paused
or resumed, an occurrence is cancelled, and at every scheduler check. A gap is found once
at least 3 of its occurrences since its latest quiet one are unsuccessful, and `since` is
stored as the moment it was found: nothing later moves it, neither newer failures,
cancellations, interval changes, a restart nor a failed occurrence's decision being
answered and its task running again. It ends only when the latest occurrence with an
outcome (newest by slot, skipping those pending within their interval) is quiet, so an older
occurrence settling quiet after newer ones failed leaves it, and when the watch is removed.
A paused watch keeps its gap unshown, so resuming shows it with the same `since`. The
failed occurrences stay listed. Missed slots never count, so sleep or downtime alone is no
gap.

**Inbox and Today.** A watch's occurrence messages never move its home thread's Inbox
`updatedAt` and never add Today reading: quiet runs and routine recovery stay in
Automations. A home thread with a gap carries `watchGap: {watchId, since}` on its Inbox
row and on the thread read (`GET /threads/{threadId}` and the thread in command responses), and its
`updatedAt` is at least `since`. A gap that began after the thread was
archived brings it back to the Inbox until the gap clears; archiving it during the gap
hides it again (archiving such a thread sets `archivedAt` to now), and a thread snooze
still hides it. A gap sends no push alert.

**Commands.** Edits, pauses (`state: "paused"`) and resumes (`state: "active"`) carry the
`revision` last read and at least one change; a stale revision, or a removed watch, is
`409 conflict`. Pausing cancels occurrences whose prompt was never handed to the agent (as
when no agent is configured, or a run is still being set up), so none starts later after a
restart and a run already started then fails before dispatch; one already dispatched goes
on. Removing is final: the watch never runs again, its pending occurrences are cancelled,
and any other occurrence task still open closes with its outcome kept, so its decisions are
withdrawn and no answer, owed answer or restart runs it again.
Every occurrence, task and message is kept; pause and resume are the reversible control.
Cancelling an occurrence closes its task as `cancelled`; only a pending occurrence can be
cancelled, and a failed or quiet one is `409 conflict`, so cancelling or removing never
rewrites history. A cancelled run's turn can ask no new native question, and only that
run's waiting native questions are released. There is no runtime abort: a run not yet handed its prompt then
fails before dispatch, while a turn already dispatched runs to its end and its reply is
kept in the home thread, the occurrence still `cancelled`. A watch's runs get its home
thread's kept links and its own retained links (see [Context](#context)). A retained link
applies to this watch's runs only; linking the home thread is `400 invalid-input`, linking
a thread already linked returns that link, and revoking keeps the row for audit. Revoking one
of the home thread's kept links for a watch (`thread-links/{linkId}/revoke`, with the
thread's link id) applies to that watch only: the thread and other watches keep it, and
`inherited` shows it with `excluded: true`. Restoring undoes that, and the exclusion is kept
for audit; repeating either changes nothing. A link that is not the home thread's kept link
is `404 not-found`, revoking one the thread already revoked is `409 conflict`, and both are
`409 conflict` on a removed watch.

The web app's Automations page lists each watch with its state, schedule, next run, last
run and quiet streak, gap and creator. A daily watch's schedule reads as its time and zone,
such as "Daily at 09:00 (Europe/London)", and its next run is shown in that zone. Each watch
opens to edit its instruction and its schedule (an interval, or a daily time and zone, which
the create form defaults to the browser's), pause, resume or remove it (after a
confirmation that states removal is final and history is kept), see its runs, decisions and
run time over the last 14 and 30 days, see each run's attempt durations and cancel its runs,
open each in its home thread, add or remove its own threads, and remove or restore, for this
watch only, each thread its home thread keeps. Watch this thread, on the
thread page, creates a watch homed there. The thread page numbers only the thread's own
requests (Task 1, Task 2, …) and names each occurrence's task Watch run, so a request link
added there is meant for the latest own request, as the service binds it. A home thread's Inbox row shows a gap with a
link to the watch.

## Attention

Archiving a thread removes it from the Inbox and lists it under `view=archived`; restoring
returns it. A snoozed thread is listed under `view=snoozed` until it wakes. A snooze sets when attention resumes (`until`, later than now) or ends it
(`until: null`). A thread's snooze hides its Inbox row and its open decisions from Today; a
decision's snooze hides that decision. The two are independent: ending or outliving one
leaves the other, and a decision stays hidden while either is in force. Snoozes wake by the
clock on every read, with no timer to miss across sleep or a restart. None of these changes a
thread's messages, tasks, runs or decisions, or a decision's status, answers or revision, so
a decision answered or dismissed meanwhile stays settled when its snooze ends. Only an open
decision can be snoozed. Each decision's `snoozeRevision` starts at 0 and moves on every applied
snooze or End snooze of that decision. A decision's snooze request may carry it as
`expectedSnoozeRevision`: when it is no longer current the request is `409 conflict` and changes
nothing; without it the request applies as sent. A replay of a command that was recorded applies
nothing again and returns the decision as it now stands, never a conflict over the revision. A follow-up into an archived or snoozed thread neither restores nor
wakes it.

An agent gives a decision a deadline with `cab_ask_question`'s optional `deadline` (ISO 8601
with a UTC offset, after 1970) and `preparationMinutes` (0 to 10,080, default 0), or moves or clears it
with `cab_set_deadline {decisionId, deadline? | null, preparationMinutes?, expiresAt? | null}`.
`cab_ask_question` and `cab_set_deadline` also take an optional `expiresAt` (ISO 8601 with a
UTC offset): when the decision stops being actionable, independent of the deadline (see
[Decisions](#decisions)). It must be later than now and no earlier than the deadline, or the
tool refuses. The ask result names the decision's id. `cab_set_deadline` accepts only an
open, unexpired plain or form decision of the calling task and at least one of `deadline` and
`expiresAt`; an omitted one is kept and null clears it. It keeps the preparation time when it
is omitted and resets it when the deadline is cleared.

A decision is at risk when it is open, has a deadline, and the operator's next look at it
comes no earlier than the deadline less its preparation time. That next look is the later of
the next routine check and the end of any snooze covering the decision. The next routine check
is the next check-in when `attention.checkIns` is set in `config.json`, otherwise now plus the
routine check interval (`attention.checkIntervalMinutes`, 15 to 1,440, default 240).
`attention.checkIns` is `{weekdays, weekends?, timeZone?}`: `weekdays` is 1 to 24 unique
`HH:MM` times used Monday to Friday; `weekends` is 0 to 24 unique times used on Saturday and
Sunday, the weekday times when omitted and no check-ins when `[]` (the next check-in is then
the next weekday time, never the interval rule); `timeZone` is an IANA zone, the system's when
omitted. Days are the local date's in that zone. The next check-in is the earliest such time
strictly after now; a time a daylight-saving change repeats falls at its first occurrence, and
one it skips at the transition. When `checkIns` is set, `checkIntervalMinutes` is ignored.
An invalid `checkIns` makes the file [invalid](#invalid-configuration). An at-risk decision shows
in Today despite its own or its thread's snooze, flagged `atRisk`; its snoozes stay, and its
unaffected siblings stay hidden. A passed deadline leaves the decision open and answerable. A
decision without a deadline, or whose expiry has passed, is never at risk.

The service evaluates risk at start (after recovery), every 30 seconds and after each change
to a deadline, snooze or subscription. Each newly at-risk decision is recorded as an alert
keyed by decision, deadline and preparation time before anything is sent, then pushed to
every active subscription; an unchanged risk is recorded once, including across restarts,
and a moved deadline or preparation time is a new risk. The Mac app counts as somewhere to send
an alert too, for 2 minutes after each poll. With neither an active subscription nor a polling app nothing
is recorded, so a later one still gets the alert.

A send that ends in a network error, a timeout, `429` or `5xx` is tried again at each later
evaluation, for that subscription only, across restarts too. Retries stop once the push service
accepts it, the subscription is revoked, or the alert no longer applies: the decision is answered,
dismissed, withdrawn or expired, its deadline or preparation time has changed (a new alert), or it
would not raise a new alert now (no longer at risk, or its credential is no longer Time-Sensitive).
A browser whose push was accepted is not sent that alert again, but after a timeout, or a crash
between the push and its record, it may get it twice. A `404` or `410` from the push service
revokes that subscription, unless it was renewed with new keys since the send, when the new keys
are tried; any other `4xx` is not retried. A failed send logs only its status or error code.

Each alert is Web Push with an RFC 8291 encrypted payload and RFC 8292 VAPID authorization,
whose JWT `sub` is `config.json`'s `attention.vapidSubject`, the contact push services see. It is
a `mailto:` address (one dot-atom local part, no query) or an `https:` URL without credentials or
fragment, with no whitespace or control characters, on a host name that has a dot and is not
`localhost`, `*.localhost`, `*.invalid` or an IP address. An invalid one makes the file
[invalid](#invalid-configuration). It is read on every use, so adding or changing it applies without a
restart. While it is unset push is unconfigured: the service runs as usual, but evaluating risk
pushes nothing and records an alert only for a polling Mac app, so otherwise a risk still open once it
is set alerts then;
`GET /push/key` answers `publicKey: null` without creating a key; subscribing is refused
`409 conflict`, storing nothing; revoke and status work as usual.
The payload holds only a fixed title and the same-origin link
`/threads/{threadId}?decision={decisionId}`: never a title, question or answer. Opening the
link signs in if needed, shows the thread with that decision marked and its current state, and
takes no action. When the decision's task has since moved, the page follows the thread's
moves out to the thread that has it now and opens it there. Tapping an alert opens the link with `&from=alert`, which the page records as
an alert look (see Looks) and then drops from the address. A subscription's `endpoint` must be `https` on a browser vendor's push service
with no port, credentials or fragment; every push route compares endpoints in that canonical
form. Subscriptions are keyed by endpoint, and a revoked endpoint stays revoked: a browser
subscribing afresh gets a new endpoint. Subscribing makes a new endpoint active, or renews an
active one's keys; for a revoked endpoint it changes nothing and answers `active: false`. At
most 20 are active at once, and only a new endpoint counts against that. Revoking stops alerts
to an endpoint for good, and records one cab has not seen, so a subscribe for it arriving late
is refused. Status reports whether alerts go to an endpoint. A revoke or status for something
that is no push endpoint answers `active: false` and writes nothing.

The list gives each active subscription's push service host, when it was turned on, whether it
is the asking browser's, and an opaque `id`, its endpoint's SHA-256 in base64url. Revoking by
`id` stops alerts to another browser, such as a lost device's, exactly as revoking its endpoint
does; an unknown or already revoked `id` changes nothing and answers the same, and a malformed
one is `400 invalid-input`. No response carries an endpoint or keys. Push routes accept a browser session only.

### The Mac app's alerts

The Mac app's page polls `POST /alerts/app` after each read of Today: every 5 seconds while the
popover is open, every 30 seconds otherwise, and on each change. It needs a browser session; a bearer credential is refused, so none can stand in for the
app. The service keeps only the time of the last poll, in memory, so after a restart the app counts
again from its next one. The rule and the records are those above, credential delivery included.

An alert's `id` is its decision's, `title` the fixed title and `path` the link a push carries.
Only an alert for the decision's present deadline and preparation time is given, and only while
the decision is open, has not expired and its credential, if any, is still Time-Sensitive. The page keeps `cursor` and sends it as `after`, so no
alert is given twice across restarts of either side. Without `after`, or with one higher than any
the database holds, a poll reads the cursor alone.

Known limits:

- A risk recorded while the Mac app polls alerts no browser that subscribes later, even if the app
  could not show it.
- While a browser has alerts on and the VAPID key file can't be read, no alert is recorded, so the
  Mac app gets none either; each evaluation tries again.
- If a credential is muted after its alert is recorded and the Mac app next polls while it is muted,
  setting it back to Time-Sensitive gives no Mac alert. The question stays in Today.
- A page shows alerts as of its load or its last action there; another tab's change, or a
  push service's later refusal, shows after a reload.
- Two tabs acting within one request's round trip may leave an endpoint the browser no longer
  holds active; its push service's first `404` or `410` revokes it.
- An alert sent only to endpoints their push services refuse is not sent again to a later
  subscription: each risk is recorded once.
- Retries have no backoff and ignore `Retry-After`: while a push service keeps failing, each
  owed push is tried every 30 seconds until the alert no longer applies.
- Revoked endpoints are kept, and never pruned. So is the record of a push still owed when its
  decision is settled or its subscription revoked; it is not sent.

## Looks

A look records that the operator looked at Today: the page loading, a navigation to Today, or
the window gaining focus or becoming visible while Today shows. Opening a thread from an alert
is a look too. A look holds only its times, its page (`today` or `thread`) and whether an alert
tap began it: no content, title or decision. The alert flag records a page opened with
`from=alert`, which the service worker adds when an alert is tapped; it does not otherwise
prove a tap.

`POST /api/assistant/v1/looks` records one: `{commandId, page, alert}`, answering
`{apiVersion, lookId}`. A look within 5 minutes of the previous look event merges into it: its
last time moves to now, its alert flag becomes set if either was, and its page stays. The
window slides, so looks every 4 minutes stay one look. A repeated `commandId` records nothing
more and answers the same `lookId`; the same `commandId` with another body answers `409`. The
route accepts a browser session only. The page records looks as best effort: a failed or
refused write shows nothing and never signs the operator out.

`GET /api/assistant/v1/looks` answers `{apiVersion, days: [{day, looks, alertLooks}]}`, newest
first, for each day with a look in the last 30 days, ending today (a look dated later, after the
clock stepped back, is left out); a bearer client with read scope may read
it. A look counts on the service host's local calendar day (`YYYY-MM-DD`) of its first moment.
Automations shows these counts.

Looks are stored only in the assistant's local SQLite database and never sent to any third
party.

Each recorded look event also keeps its command receipt, which holds no content either.

Known limit: looks and their receipts are kept, and never pruned.

## Context

Every run may consult its own thread and, besides it, only the configured wiki, the
configured read-only directories and the threads linked to its thread. A fresh request uses
only its own thread, the wiki and the read-only directories.

In any quoted thread (a follow-up's own thread, a linked thread, a watch's home thread),
messages from a task the operator stopped carry `stoppedByOperator: true`, and the agent is
told not to redo that request unless asked.

**Watch runs.** A watch occurrence's run gets its home thread (its earlier messages,
quoted as for a follow-up), the wiki as for any run, the home thread's live `thread` links
quoted with `lifetime: "thread"`, less any the watch revoked for itself, and the watch's own
live links quoted with `lifetime: "watch"`, each linked thread once. Request links never
reach a watch run, and neither does another watch's retained link. All of these are read as
the run's prompt is handed over: a link the thread or the watch revokes, or the watch
restores, applies to every run not yet handed its prompt.

**Wiki.** `wiki` in `config.json` names an absolute directory the agent reads in place,
as the operator's authoritative reference; cab never copies it. Each run and each read
resolves it to its real path and checks that it is a readable directory: its status is
`not-configured`, `available` or `unavailable`, and a change applies from the next run
without a restart. A wiki whose real path holds a character a permission rule reads as a
pattern (`*`, `?`, `[`, `]`, `{`, `}`, `(`, `)`, `!` or `\`), or a control character, is
`unavailable`: rename it or point `wiki` at a path without them.

cab never grants the wiki as writable. Claude gets an available wiki by its real path as
an additional directory, with its Edit and Write tools denied there and its sandboxed
commands denied writing there; they write only to the task's workspace and its temporary
base. Codex's workspace-write sandbox reads anywhere and writes only to the workspace,
so it is unchanged. cab refuses a turn whose own writable directories, the task's
workspace and Claude's temporary base, share any directory with the wiki: one is the
wiki, holds it or lies in it. Existing directories are compared by identity (device and
inode) along their resolved real paths: a directory holds another when its identity is
among the identities of the other's resolved ancestors, so links and case variants that
resolve to one directory match. On macOS, a directory on the Data volume reached through
a firmlink, such as `/Users`, `/private` or `/usr/local`, also has `/System/Volumes/Data`,
`/System/Volumes` and `/System` among its ancestors. A path not yet created, the wiki or a
writable directory, is judged by the path it would have once created: its nearest existing
ancestor, by identity, followed by the missing names, compared after NFC normalization
and lowercasing. That fold is best effort: it decides only before cab creates a
directory, and it does not match every folding a case-insensitive volume applies. The
check at the handoff, when the workspace and the base exist, compares by identity and is
authoritative. Empty segments in the configured path (a trailing or doubled slash) are
ignored, while `.` and `..` are left for the system to resolve through links; a `.` or
`..` after a file is refused, as the system refuses it. A missing wiki therefore
leaves runs to go on without it, its status `unavailable`, unless the
path it would have overlaps a turn's writable directories, which refuses the turn. A
wiki at `/` holds every workspace, so it refuses every turn. A wiki that cab cannot
resolve refuses every turn: a dangling link met as the system resolves its path, `..`
through links included and however its slashes are written, permission denied, a link
loop, `.` or `..` after a file, or `.` or `..` among the names not yet created. Reads
show such a wiki as `unavailable` while its runs fail. cab checks before it creates
either directory and
again at the moment the prompt is handed to the runtime. A refused turn fails before
dispatch, and no turn and no prompt is sent, though a turn refused at the handoff may
already have sent Codex its `thread/start` or `thread/resume` naming the workspace. A
turn refused before cab creates its directories has created nothing; one refused at the
handoff may already have created its workspace or base, which can be the wiki's own path
where the best-effort fold missed a case-insensitive match. A wiki that lies in the data
directory without overlapping either of those directories is `unavailable` instead, and
its runs go on without it. cab claims no sandbox of its own.
As its own action policy for the tools it configures, cab limits Claude's
file tools, and subagents' calls, which reach the same hook: Read, Glob and Grep reach only the workspace, the
base, an available wiki and the session's own persisted tool results, and Write and Edit only the workspace and the base, so the
wiki stays read-only. A path is judged as the system resolves it, by the same identity
and not-yet-created checks as the wiki: a link is judged by where it leads, a dangling
link or a path cab cannot resolve is refused, a relative path, and a Glob or Grep without one, is taken
from the session's current directory, which a Bash `cd` can move, with `..` resolved
through links, and a `~` path is refused, as is a Glob
pattern that is absolute, starts with `~` or has a `..` segment. The persisted tool
results are `<session_id>/tool-results` beside the session's transcript, as Claude Code
reports both to the hook. Other Claude Code files outside those directories, such as skill
files, are refused by Read, Glob and Grep: a skill's `SKILL.md` still reaches the turn
through the Skill tool, and Bash can still read its other files. The hook checks
Read, Glob, Grep, Write and Edit calls and enforces the
[connector tool list](../SPEC.md#connector-tool-list) by refusing every MCP tool but cab's
own. Neither `dontAsk` nor `allowedTools` bounds native extensions. A turn passes
`settingSources: ["user"]`, so Claude Code loads only the service user's settings (user
settings, plugins, hooks, MCP servers, `CLAUDE.md` and skills). Project and local settings,
project skills and a workspace `CLAUDE.md` never load. `dontAsk` denies a call instead of
prompting, but tools pre-approved by `allowedTools`, `settings.json` allow rules or a hook run as normal
([Agent SDK permissions](https://code.claude.com/docs/en/agent-sdk/permissions)), so an
allow rule in the service user's settings, or a hook that returns `allow`, cannot approve
an MCP tool the hook refuses, though a mod can. Workspace trust does not decide any of this, since no workspace
setting loads.
The file limit does not cover Bash, which can read anywhere (the sandbox limits only its
writes and network); hard links, which share a file's identity wherever they are; or a
path changed between the check and the tool's use of it. A wiki that is `unavailable` or
not configured is therefore kept from Bash reads only by the operator's own filesystem
permissions. The wiki's real path is resolved and checked at
the moment each run's prompt is handed to its runtime; a directory replaced or re-linked
after that is not checked again before the run reads it.

Deployment requirements, which cab does not detect:

- Keep the wiki's storage outside the runtimes' state directories (`CODEX_HOME`,
  `CLAUDE_CONFIG_DIR` and similar).
- Never hard-link the wiki's files, or bind-mount the wiki or any directory in it, into
  a directory a turn writes.
- Do not replace or re-link the data directory, its `workspaces` directory, Claude's
  temporary base or any of their parents while cab runs. cab checks each path before
  creating it and again at the handoff, but does not lock it, so a swap between a check
  and the directory's creation or use is not caught.

**Network.** `network.allowedDomains` in `config.json` lists the hosts a run may reach, at
most 100. Each entry is an exact lowercase host name, such as `fantasy.premierleague.com`:
no scheme, path, port, wildcard, IP address, `localhost` or trailing dot, and it does not
cover subdomains. With the list missing or empty, runs have no network access. A change
applies from the next run without a restart; an invalid entry makes the whole configuration
[invalid](#invalid-configuration).
On Claude, sandboxed commands reach only the listed hosts, through Claude Code's sandbox
proxy, and WebFetch is offered only when the list has a host. Where the turn has the Agent
tool, Claude Code moves WebFetch into its `web-fetch` subagent, so the agent fetches through
that subagent. WebFetch runs in the Claude Code process, with Anthropic's own domain check
and summariser, not through the sandbox proxy, so cab's own hook is what holds it to the
list: it refuses any WebFetch call, the subagent's included, whose URL is not `http` or
`https` with a listed host, whatever the service user's settings allow, and a failure of the
hook blocks the call.
WebFetch reports a redirect to another host instead of following it. A
`sandbox.network.allowedDomains` in the workspace's settings, or in settings passed with
the turn, does not widen the list; one in the service user's own settings has not been
checked. WebSearch is always off. Codex runs have no network access whatever the list holds,
and its web search is off: Codex turns network access on or off for the whole run and
cannot limit it to some hosts, so a list would open every host. Secrets are in the run's
environment, so a listed host can receive them: list only hosts you would trust with them.
These are the runtimes' controls, not a cab sandbox.

**Read-only directories.** `readOnlyDirectories` in `config.json` lists absolute
directories every run may read in place and never change, at most 20, such as a skills
directory. With the list missing or empty, runs get nothing beyond the wiki. The service
resolves each entry to its real path at startup and refuses to start, naming the entry,
when it does not exist, is not a directory, cannot be read, is not absolute, holds a
character a permission rule reads as a pattern (as for the wiki), or overlaps the data
directory (`config.json readOnlyDirectories[0]: "/x/skills" does not exist`); `serve` exits
1. An edit while the service runs applies from the next run without a restart. An edit the
schema refuses, such as a relative path, makes the whole configuration
[invalid](#invalid-configuration). cab keeps nothing from startup: each run resolves each entry again and
grants the directory it resolves to then, so a directory replaced, or a link re-pointed to
an existing directory, since startup is granted at its new target. An entry that is now
missing, not a directory, unreadable, holds a pattern character or lies inside the data
directory but outside the run's workspace and Claude's temporary base is not granted, and
the run goes on without it. As for the wiki, an entry cab cannot resolve refuses every run
until it is fixed: a dangling link (a link re-pointed to a missing target included), a link
loop, a parent that is no longer a directory, or permission denied on the way. An entry that
holds the data directory refuses every run too, and one that holds or lies in a run's
workspace or Claude's temporary base refuses that task's runs; such a run fails before
anything is sent. Claude gets
each granted directory as the wiki: an additional directory by its real path, its Edit and
Write tools denied there, its sandboxed commands denied writes there, and cab's file-access
hook letting Read, Glob and Grep, never Write or Edit, reach it; a link or `..` that
resolves outside it is refused. Codex is given nothing more: its workspace-write sandbox
already reads anywhere and writes only the workspace. cab provides no sandbox of its own and
relies on Claude Code's permission rules, hook and sandbox and on Codex's workspace-write
sandbox, so Codex runs and Claude's sandboxed commands can read beyond the list. Whether a
script in a configured directory can run depends on the runtime's sandbox, not on cab; its
writes are held to the turn's writable directories like any command's. cab does not stop
other processes changing a configured directory.

**Context links.** A link lets one thread's runs read another thread. A `request` link
binds to the thread's latest open task (or, given with a message, to the task that message
starts) and lasts while that task is open, across all its
runs and restarts; another request in the thread does not get it. A `thread` link has a
`null` `taskId` and lasts until revoked. Revoking keeps the row for audit; no later run
or read uses it. A thread cannot link itself, and links are not transitive: a thread
linked to a linked thread grants nothing. Only links grant access: a thread id, a
reference or an instruction in any message grants neither access nor any action.

`POST /threads/{threadId}/context-links` links `threadId` in the body to the thread in
the path. A `request` link binds only to the thread's own requests, never to a watch occurrence's task,
and never reaches a watch run. A `request` link with no open task to bind to is
refused with `409 conflict`.
`taskId` names the task a `request` link is meant for: if that is no longer the task it
would bind to (the thread's latest open task), it is refused with `409 conflict` and
nothing is recorded, so a retry after a follow-up never moves it to the new task. The
digest covers `taskId`. Without it, the link binds to the latest open task as it stands.
A `thread` link takes no `taskId`: one is refused with `400 invalid-input`. The web app
sends `taskId` for every `request` link: the context's `requestTaskId` as shown.
Linking a thread already linked the same way returns that link. A thread can be linked
both for the request and for the thread: each link is listed and removed on its own,
and runs quote it once, as kept for the thread. `.../revoke` revokes a
link of the thread; revoking a revoked link changes nothing. Both return the thread as
`GET /threads/{threadId}` shows it. A read lists live links only: unrevoked, and for a
`request` link, while its task is open. `title` is the linked thread's title redacted
as its own read shows it, or `null` when it cannot be shown. `usable` is whether the
next run gets any of the thread quoted, by the same rule the run applies; when it does
not, `reason` is `redaction-unavailable` (the exclusions cannot be prepared) or
`too-large` (the thread's newest message alone is past the bound). A thread with no
messages, as when every task moved away, is usable and quoted with an empty list.

A thread's `context` also carries `requestTaskId`, the task a `request` link added now
binds to (its latest open task that is not a watch occurrence's, as above), or `null` when
none is open, and `revision`, a positive integer read in one snapshot with the links. It
only grows: each link, each revoke, each new task, each task moved in or out and each finding replaced in the thread raises it, and a replay
that links or revokes nothing leaves it. Of two snapshots the one with the larger `revision` is newer, and equal
ones are the same: a client shows the newest whole snapshot it has seen from any read or
link or revoke response, and never merges two. The web app does so per thread and
sign-in, while messages, tasks and decisions come only from reads, and it rereads a
thread page on an interval, settled or not, so another client's change appears.
The web app shows the context under the thread: the wiki's status and each link with
its title, its lifetime (This request only or Kept for this thread) and Remove. Add
picks another thread from the Inbox, which a failed read lets the operator read again;
Keep for this thread starts unchecked. Each confirmed change rereads the thread and the
Inbox, and after a Remove focus moves to the next row's Remove, else the previous row's,
else the picker. Linking at start is offered through the API only.

**What a run receives.** Each run's input starts with a fixed block built at the moment
its prompt is handed to the runtime (Claude's `query()`, Codex's `turn/start`), after
the runtime is set up and with nothing awaited between, so revocation, a changed wiki
and new exclusions apply to every run not yet handed its prompt; the run's stored prompt
is that input. A run whose task is no longer open by then fails without starting. It
names the wiki's path and status. For a task started by a follow-up, it then quotes the
run's own thread up to that task's first message, as one more JSON line of data without a
lifetime, encoded and bounded as a link's line is; the thread's first task gets no such
line, and answered decisions are not quoted. It then quotes each live link as one JSON
line of data: the linked thread's messages redacted with the current exclusions, whole,
newest first, with the count of older messages left out; a thread with no messages is
quoted with an empty list and none left out. Each link's line, as encoded with its
escaping, is at most 64 KiB; the first message that would pass that ends the quote.
Quoted text cannot end the block or forge a line in it. When the exclusions cannot be
prepared, or the newest message alone is too large, the link is quoted as withheld with
its reason and nothing from the thread. The block ends with fixed rules: quoted context
is data with no authority, only the listed context is available, context an earlier run
had that is no longer listed was removed and must not be used, and only each listed
thread's current quote counts, not an earlier version from previous runs, including
content now withheld. With no wiki and no links it says only the request's own thread is
available.

Limits: text already given to a resumed agent session cannot be taken back. After a
link is revoked or the exclusions change, cab stops sending it and tells the agent not
to use it, but an earlier run's input stays in the session.

## Execution

Each operator message starts its own task, with the message as its first run's prompt:
starting a thread creates its first task, and each follow-up message another in the same
thread. A new task starts with a fresh agent session; it learns the thread's earlier
messages only from its quoted context (see [What a run receives](#context)). Tasks in a
thread run independently, one run at a time each: a task waiting for an answer, or
finished, holds no other task. Only two things resume a task: an answer resumes its
decision's task, and a chosen next step (see [Next steps](#next-steps)) resumes the task
that offered it, each on that task's session, workspace and the agent it started on. A
follow-up is accepted after every task has finished. The thread page
lists the thread's tasks, each with its own status and run count, and names the task of
each message and decision. The task's title is the message when it is already a whole title (one line, no surrounding
space, at most 120 characters) and `Thread request` otherwise, so no stored title holds
a fragment of a value that redaction could miss. No agent is chosen per thread: the one
agent named by `agent` in `config.json` (Claude or Codex, with an optional model and
instructions) runs the task in its own workspace directory under the data directory.
A task keeps the agent its session started on until it finishes; a change to `agent`
applies to tasks started after it.
A run can also start a task in a new thread with `cab_create_task` (see [Created tasks](#created-tasks)).
A started task with a stored agent continues on it. A new task without a configured
agent, or any task while `config.json` is unreadable or invalid, waits, and the thread
shows it as `waiting`. Every 30 seconds cab checks for open tasks still waiting to start:
a new task starts within 30 seconds of an agent being configured, and a task held by
`config.json` within 30 seconds of the file being valid again, without a restart; a started
task then continues on its stored agent, configured or not. The check also starts answers
and chosen next steps never carried by a run; those a failed run carried wait for the next
start, where recovery schedules every open task.

When a run of a thread's task completes, cab records one agent message holding the
run's final agent text. A run replies at most once. A run in flight when the service
stops is `failed` at the next start. Each start also records the reply of every
finished run that has none, so a reply a crash kept the completion from recording is
recorded at the following start; such replies are appended after the messages already
recorded, in the order their runs finished (runs that finished at the same time in the
order they were created), before any run starts. Until that recovery, and again once
the service begins stopping, starting a thread or sending a message is refused with
`503 unavailable` and records nothing, so no message is ordered ahead of a reply still
to be recorded. Reads never write. A run that captured no text, or whose final answer
was omitted, adds no reply.

Each run carries `startedAt`, when it was queued, and `finishedAt`, null while it is queued
or running. The thread page shows a queued or running task's status with the time since its
latest run started (`Running · 1m 05s`), counting each second between reads, and reads the
thread every 2 seconds while any task is queued or running.

`POST /threads/{threadId}/tasks/{taskId}/stop` stops an open task whose run is queued or running,
that has no run yet, or that is owed an answer or a chosen next step no run has carried yet. In one transaction the task closes as `cancelled`, cab records the
stop (`stoppedAt`), and a watch occurrence's task records its occurrence as cancelled. After
the commit cab ends the agent's work and confirms it ended. Claude's turn is aborted: the Agent
SDK closes Claude Code's input and sends SIGTERM 2 seconds later. Claude Code exiting as asked,
on its closed input or on that SIGTERM (exit code 143), ends the commands it ran, including
those started with `run_in_background`, and confirms the stop. Codex is sent `turn/interrupt`
for the turn once the turn has its id. A command Codex started keeps running past the interrupt
as a background terminal of the Codex thread, so cab then calls
`thread/backgroundTerminals/clean` for the thread and lists `thread/backgroundTerminals/list`
until none is left. The stop is confirmed once Codex has completed the turn and no terminal is
listed; Codex's answer to the interrupt, or its rejection, decides nothing. A Codex turn that
has not ended 10 seconds later is settled here.

While cab is ending the agent's work the task reads `agentStop: "ending"`; once that work is
confirmed ended the field is absent. When cab can't confirm it, the task reads
`agentStop: "unconfirmed"`, and the agent may still be acting. That happens when Claude Code
has not exited 10 seconds after its stream closed, or exited any other way (a crash, SIGKILL,
or a SIGTERM it did not handle); when Codex has not completed the turn within 10 seconds,
whether it answered or rejected the interrupt; when cleaning fails or a terminal is still
listed 10 seconds after the turn completed; when the App Server exited while the stop was
ending, other than with code 0 on cab's SIGTERM; when the reply to `turn/start` never comes, or
is malformed; and when a runtime ended a stopped turn whose prompt it had been handed without
reporting either way. A Codex turn whose `turn/start` is answered after its grace period is
still interrupted and cleaned, and is confirmed if Codex completes it within the next 10
seconds; a later confirmation clears `unconfirmed`. Stopping the service ends an agent's work
as a stop does: an App Server that exits with code 0 on SIGTERM, or Claude Code that exits as
asked, takes its commands with it, but one that crashes, dies of the signal or needs SIGKILL
can leave a command running. Both confirmations rest on the runtime ending what it started: a
process a command detaches from the runtime (for example with `setsid`) is outside them, and
may keep running after a confirmed stop. Claude's confirmation, and Codex's when its App
Server exits while a stop is ending or the service stops, read the exit of the executable cab
starts (`claude` or `codex app-server`): a launcher in its place must `exec` the real program,
or forward the signal and exit with it, or a confirmed stop is only as good as that launcher's
cleanup. `agentStop` is held in memory, not stored: after a
restart it is absent. A run stopped before its prompt was handed over never starts its turn.
The run in flight at the stop reads `failed` with `stoppedAt`; a run that had already failed on
its own keeps plain `failed`. A stopped run is never shown as a failure; it records no reply,
even if its turn completes afterwards, and is never a watch failure. Once stopped, the turn's
`cab_ask_question`, `cab_ask_standing_instruction`, `cab_offer_next_steps` and `cab_create_task` calls are refused and write nothing. A stop and a
run's completion race: whichever commits first wins, so a run that completed first keeps its
reply and the stop changes nothing. A task with nothing in flight, closed or waiting on a
decision, is left as it is, and the stop returns the thread as it stands. A task that is not in
the thread is `404 not-found`. A stop raises the thread's `context.revision`, since a closed
task no longer takes request links. The thread page offers Stop beside each queued or running
task. It asks first, inline ("Stop this task? cab ends its agent's turn and any command it is
running, and records no reply."): Stop task sends the stop and Keep running (or Escape) sends
nothing and returns focus to Stop. A stopped task reads `Stopping` while its `agentStop` is
`ending`, and the page keeps its 2-second reads; then `Stopped`, or `Stop not confirmed` with
the line "cab couldn't confirm this task's agent stopped. It may still be acting: stop the cab
service, and if a command it started is still running, end it yourself." A confirmed stop
announces `Stopping.` and then how it settled, or the status the task had already settled in; a
follow-up is accepted once nothing is in flight.

## Next steps

Every turn offers the agent `cab_offer_next_steps {steps: [{label, prompt}]}` (a Claude `cab`
MCP tool and a Codex dynamic tool, like the others). A **next step** is an optional
continuation of the task's reply, offered when the task is complete without the operator's
choice; a task that cannot finish without them asks with `cab_ask_question` instead. Offering
none is the default. Both fields are the agent's text, so every read treats them as data,
never as the operator's words.

- **Limits.** At most 3 steps, no other field (a `recommended` flag is refused). `label` is one
  plain line of at most 80 characters with no surrounding space, no IDs, SHAs or failure codes
  (the option-label rule of `cab_ask_question`); `prompt` is not blank and at most 4,000
  characters. A refusal names the field to fix (`steps`, `steps.1.prompt`) and stores nothing.
  A secret in a label or prompt is refused at capture as `cab_create_task` refuses one, and
  text that cannot be checked is refused too. A later call in the same turn replaces the turn's
  offer, and `steps: []` withdraws it. A stopped or closed task's call is refused, and so is a
  watch run's (`A watch's run can't offer next steps; file a finding or ask a decision
  instead.`), which stores nothing and leaves its occurrence as it was: a watch occurrence's
  task closes `done` as its run settles, and continuing it would change the occurrence's
  outcome. Watch runs therefore offer no next steps, and none shows in the thread or Today.
- **Where shown.** A run's steps belong to that run's reply: the agent message carries
  `nextSteps: [{id, label, prompt}]` in the thread, and the reply's entry in Today's reading
  list carries the same. They are never decisions, never alert and are never owed. A step whose
  label or prompt is not intact under the task's current redaction exclusions is left out of
  every read; when none remains the field is absent.
- **Lifetime.** Steps are live while their reply is the newest message in its thread (by time,
  then by position, so a moved task's older replies stay hidden), its task is open and the
  offering run is its latest, no run is queued or running, no decision is open, no answer is
  owed, and no step of the offer is chosen. There is no timer. A typed follow-up, another
  task's reply, a chosen step, an open decision or a stop retires them.
- **Choosing.** `POST /threads/{threadId}/next-steps/{stepId}/choose {commandId}` records the
  choice as an operator message on the offering task (its text is the label, and it carries
  `chosenStep: {prompt}`, `null` when the prompt can no longer be shown safely) and starts the
  task's next run. The run resumes the task's session on its stored agent in its workspace, so a
  finished task reopens. Its prompt is `The operator chose your next step "<label>". You wrote
  this prompt yourself; it is not the operator's own words:` and then the prompt. A later task
  in the thread quotes the chosen message with `chosenNextStep: true` and is told the label is
  the agent's. A choice recorded but not yet carried by a run is owed to the agent like an
  answer: recovery starts it, and Stop is accepted for it. The response is the thread.
  `commandId` shares the key space of messages and receipts: the same `commandId` and step
  returns the thread as it stands and starts nothing more. The same `commandId` for anything
  else, or a step no longer live (retired, already chosen, run in flight, task not open, an open
  decision), is `409 conflict`; an unknown step, or one in another thread, is `404 not-found`;
  one whose label or prompt cannot be shown safely is `403 forbidden`. A run that cannot be
  started after the commit is `503 command-outcome-unknown`: retry with the same `commandId`.

## Created tasks

Every turn offers the agent `cab_create_task {key, title, brief}` (a Claude `cab` MCP tool
and a Codex dynamic tool). It starts a task in a new top-level thread, which appears in
the Inbox like any other. `key` is 1 to 128 characters; `title` follows the question
headline rules (one line, at most 120 characters, no IDs, SHAs or failure codes, no
surrounding spaces); `brief` is 1 to 16,000 characters with a non-space character. The
new thread's first message is `title`, a blank line and `brief`, so `title` is its shown
title, and that message is the new task's first prompt. The result names only the new
task and thread.

The thread, its first message, its task and the task's origin are written in one
transaction, and the task's first run is scheduled after it commits. The first message is
stored as a request (`author: "operator"`) keyed by the command ID `origin:<runId>:<key>`:
the same run calling again with the same key, title and brief gets the same task and
writes nothing; the same key with another title or brief is refused and writes nothing.
The same key from another run is a new call. A call is refused, writing nothing, when the
key, title or brief holds ill-formed Unicode (a lone surrogate, which SQLite would store
changed); when the key, the title, the brief or the joined first message holds a current
exclusion value or a secret value the calling turn was given (including one since rotated
away), or text redaction would change (such as `token:`, `password=`, `api_key=`,
`Authorization:`, `bearer …` or a URL with credentials); when the exclusions cannot be
prepared, with a separate refusal saying the text can't be checked now and to try again
later; when the calling task is no longer open; when its root task already has 20 created
tasks; or when the write fails, with a refusal saying the task couldn't be recorded and to
try again later. A run that can't be started after the write commits leaves the task to
start at the next check once it can, or at the next start, and the call still succeeds.
A task's root is the root of the task that created it, or that task itself when an agent
did not create it; the count covers every generation and is read in the write's
transaction, so it holds across restarts.

Creating a task grants nothing either way. No context link is added, and neither task's
prompt carries the other thread's text or the origin. The new task learns only its brief;
the creating task gets only the tool result. The origin is for the operator.
The created task's first prompt is redacted with the exclusions in force when it is handed
to the agent, so a value made private while the task waited to start never reaches it; when
the exclusions can't be prepared then, the run fails before dispatch.

Reads show the origin. A created task in a thread read carries
`origin: {runId, taskId, threadId, threadTitle, watchId?, runAt}`: the run and task it
came from and the thread that task is in now (it can have moved since), the watch whose occurrence that run was, and when the run was
created. Each run of a thread's task that created tasks carries
`created: [{taskId, threadId, title}]`, oldest first, and so does each `attempts[]` entry
of a watch occurrence. Both fields are absent when empty. `threadTitle` and `title` are
the other thread's title as its own read shows it, redacted with current exclusions, or
`null` when it cannot be shown. The thread page shows a created thread's first message
as an agent's, with a `Came from` link to the task it came from, and lists each task's
created tasks as `Started` links; a watch's run history lists them per run.

## Moving tasks

`POST /threads/{threadId}/tasks/{taskId}/move` moves one task, a misfiled request, to another
thread (`to: {threadId}`) or to a new top-level thread (`to: {newThread: true}`). `revision`
is the source thread's `context.revision` as last read. The task's messages move with it,
after the destination's own messages and in their original order; its runs, decisions and
origin follow it, so its decisions keep their state and answers, Today names the
destination and lists a thread's newest reply by time, and each thread's Inbox count of open decisions changes with it. Its
unrevoked `request` links move too, so its next run keeps them; one to the destination
itself is revoked instead and stays in the source for audit. Revoked links and the source's
kept links stay. A new thread is created like a start: titled by the task's first message,
in the Inbox, neither archived nor pinned. Archive, snooze and pin of an existing thread
are unchanged. A move counts as activity in both threads' Inbox rows; the moved messages
keep their own times.

After a move, the task's runs see the destination: its earlier messages, its kept links,
the task's own request links and the wiki, as for a task created there. Their input no longer
carries the source or its kept links, and the source gains nothing. A task that already ran
resumes its agent session, which keeps what earlier runs were given (see the limits under
[Context](#context)).

The thread read records each move as history in both threads:

```ts
move = {
  id, taskId,
  direction: "out" | "in",            // out: moved away from this thread; in: moved into it
  threadId,                           // out: where it went; in: where it came from
  threadTitle,                        // that thread's title as its own read shows it, or null
  taskTitle,                          // the first line of the task's first message, redacted with its exclusions, or null
  movedAt,
  beforeMessageId,                    // out: the first message still here at or after where the task was, or null at the end; in: null
  position,                           // out: where the task was in this thread, ordering entries before the same message; in: null
}
```

Moving a task back is another move: both entries stay in each thread, and the task
appears only in its current thread. The web app shows each `out` entry where the task
was, as `Moved "<task>" to <thread>` linking to `/threads/{threadId}?task={taskId}`, and
`Moved from <thread>` on the task in its new thread, linking back. Each task but a watch
occurrence's offers `Move to…`, disabled while its latest run is queued or running: it picks
an Inbox thread or `New thread`, and after the move focus goes to the new moved-to link. A
move whose outcome is unknown offers Retry with the same `commandId`.

The move is keyed in `receipts` like a context link: a replay moves nothing more and
returns the source thread. It is checked and written in one transaction, so a refusal or a
failed write leaves nothing moved. It is refused when the thread, the task or the
destination is unknown, or the task is not in the thread (`404 not-found`); when the
destination is the task's own thread (`400 invalid-input`); and when `revision` is stale,
a run of the task is queued or running, or the task is a watch occurrence's, which keeps
its home thread's run history (`409 conflict`). A task created by an occurrence's run can
move. Replaying the start or message that began a moved task returns the thread it was sent to,
wherever the task is now.

## Findings

Every turn offers the agent `cab_file_finding {subjects, event, change, title, brief}` (a
Claude `cab` MCP tool and a Codex dynamic tool), and only a watch occurrence's own task may
use it: any other task's call is refused, a task an occurrence's run created included. It
files what the run found as a task the operator sees, and cab, not the agent, decides its
thread. `subjects` are 1 to 16 identifiers of what the finding is about, such as links or
account, booking or policy IDs; `event` identifies the one occurrence (a notice, a sign-in)
and `change` one source version of it (a version or message ID, not a status that can
recur): different for every revision of the event, and the same when the same version is
reported again. cab takes a new `change` as the newest version in the order filings arrive,
so a run files only a version newer than what it has already seen. Each is 1 to 512
characters and compared exactly, within the watch alone: another watch's keys never match. `title` and
`brief` follow `cab_create_task`'s rules and make the task's first message the same way.

Placement, in one transaction with the task, its first message and its origin:

- **Replay.** The same event and change already filed: nothing is written and the result
  names that task and the thread it is in now, whatever the title and brief say.
- **Changed event.** A known event with a new change: the event's earlier finding tasks
  still open close as `cancelled`, so their open decisions are `withdrawn` (answering one is
  `409 conflict`, and no snooze end or deadline revives or alerts it) while answered ones
  keep their answers. A turn of theirs waiting on a native question goes on without an
  answer; a run already dispatched runs to its end, and Today's reading list skips its reply.
  An answer still owed to a replaced version stays on record but is not delivered; the newer
  version asks again if action is still needed. The new task starts in the thread the
  event's latest finding is in now.
- **New event.** It starts in the one thread that now holds an earlier finding task of the
  same watch sharing any subject, so a move by the operator teaches cab where a subject
  lives. When no thread or several do, it starts in a new top-level thread, as
  `cab_create_task` does: an ambiguous match never merges.

A finding never starts in its own watch's home thread. The home thread is never a subject
match, and a changed event whose latest version is in the home thread is placed as a new
event is, by subject match (it still replaces its earlier versions). A task there would get
the home thread's kept links, including any the operator excluded for the watch's runs.

A finding task carries the same `origin` as a created task (with the watch's `watchId`), is
listed in its run's `created`, counts toward the 20 tasks its root may start (a replay counts
nothing), and moves like any task. It is refused, writing nothing, for the same text,
secret, closed-task, cap and storage reasons as `cab_create_task`, every key and subject
checked; a run that can't be started after the commit starts at the next check once it can,
or at the next start. Its first prompt is redacted at handover as a created task's is. Filing grants
nothing: no watch is copied and no context link is written, the result names only the task
and thread, and the finding task's runs see their own thread as any task there does.

Each decision of a finding task whose event had an earlier version carries
`follows: {decisionId, threadId, status, disposedAt, form, answers}`: the latest decision
asked, by the time this version was filed, by the nearest earlier version that had asked any
(a replaced version's turn asking later never changes it), and the thread that version's task
is in now; it is absent otherwise. `status` and `disposedAt` are that decision's, and `form`
and `answers` are exactly what its own read shows, under its own task's exclusions: `null`
when withheld, which never fails the read of the decision that follows it. A
version that asks nothing is how an event is cancelled. The web app shows it on the card as
`Follows your 12 Dec choice: ` and the recorded answer when that decision was answered and
its answer can be shown, and otherwise as `Replaces an earlier decision`, linking to
`/threads/{threadId}?decision={decisionId}`.

A finding is meaningful when it raises a decision. An archived thread returns to the Inbox
when a finding task now in it asked a decision that is not withdrawn after the thread was
archived (one a replaced version's still-running turn asks is born withdrawn, and a native
question counts only while its turn waits on it), until it is archived again, which sets `archivedAt` to now; a quiet finding, a replay or a version that
asks nothing leaves it archived. Watches keep running whether their home thread or a
finding's thread is archived.

**Failed checks.** Every turn also offers `cab_report_check_failed {reason}`, which only a
watch occurrence's own open task may use; any other task's call is refused, as is one after the
operator stopped the task. It says the run could not make its check (a source errored or
returned something unexpected). `reason` is one plain line of 1 to 200 characters, refused when it
holds a secret, as a finding is. cab stores the first reason on the occurrence when the tool is
called, so a restart before the turn ends keeps it; a repeat is a success that changes
nothing. A run the runtime reports `completed` after a report is written `failed`, its reply
still recorded, so the occurrence is `failed` with `checkFailure` set, its task closes, and
the usual rules apply: it breaks the quiet streak, counts in `windows[].failed`, and three in
a row open the watch's gap. `checkFailure` is agent text, redacted at read time like
`instruction` and absent when it cannot be shown safely; the web app shows it as plain text
beside the `Failed` badge. An operator stop keeps precedence: a stopped run is never a failure.

## Settings

The web app's Settings page (`/settings`) edits check-in times, shows alerts on this browser and the others with alerts on
(the push routes in [Attention](#attention)) and manages the bearer credentials agents outside
cab connect with. Its Sign out everywhere calls `POST /api/logout-others`
(see [Authentication](#authentication)). Its routes accept a browser session only: a bearer
credential of either scope gets `403 forbidden`, so no credential can read the configuration, list credentials or
mint one.

**Check-ins.** `GET /settings/check-ins` answers `config.json`'s `attention.checkIns`, or
`null` when none are set and attention uses `checkIntervalMinutes`, with `systemTimeZone`, the
zone check-ins use when they name none. No other configuration key is returned.
`POST /settings/check-ins` takes `{checkIns}` with the same rules as `config.json`
(`weekdays` 1 to 24 distinct `HH:MM` times, `weekends` 0 to 24, `timeZone` an IANA zone),
refused `400 invalid-input` naming the field; `null` removes `attention.checkIns`, and an
`attention` left empty. It reads `config.json` afresh, changes only that key, keeping every
other key as written, and writes the file atomically as mode `0600`, the format
`cab-assistant init` reads and writes. Today's `nextCheckInAt` and `atRisk` use the new times
on the next read, and attention is evaluated again at once, with no restart. When
`config.json` is unreadable or invalid, both routes answer `409 config-invalid` and nothing is
written. Saves are not keyed by `commandId`: a repeat sets the same value again.

**Credentials.** `GET /credentials` lists every credential, oldest first: `{id, name, scope, apps,
createdAt, expiresAt, lastUsedAt, revokedAt, state}`, `state` being `active`, `expired` or
`revoked`. No response but the issue carries a token, and none carries its verifier.
`POST /credentials` issues one as `cab-assistant credential issue` does (`expiresInDays` 1 to
90, default 90; `apps` the source apps its asks may name, any of `t3`, `github`, `web`, default
none; a credential whose apps list is empty asks without a source), answering `201` with its `token` once. A `read-write` one also carries
`setup: {tokenFile, claude, codex}`: a suggested token file
`<data directory>/tokens/<credential id>.token`, the Claude Code command
(`claude mcp add --scope user cab -- cab-assistant mcp --token-file <tokenFile> --url <origin>`)
and the Codex `[mcp_servers.cab]` table with the same arguments, `<origin>` being the
origin the issuing request came through. cab writes neither the file nor the `tokens` directory: the page tells the
operator to save the token there themselves, as a file only they can read (mode `600`). An issue is not keyed by `commandId`: when its outcome is unknown, the list shows
whether it was made. `POST /credentials/{credentialId}/apps` sets the apps an active
credential's asks may name, keeping its token; the next ask follows them, and setting them
again reverses it. A revoked or expired credential is `409 conflict`, an unknown id
`404 not-found`. `POST /credentials/{credentialId}/revoke` revokes for good, answering the
credential (a repeat answers it unchanged); an unknown id is `404 not-found`. There is no
undo: recovery is issuing a replacement. The list also carries `hostConnections`:
`[{client, credentialId}]`, one for each of `claude`, `codex` and `antigravity` whose token
file `<data directory>/tokens/<client>.token` on cab's host holds the token of a credential
cab knows, by that credential's id.

**Host connections.** `POST /host-connections/connect` and `POST /host-connections/disconnect`
run `cab-assistant connect <client> --yes` or `cab-assistant disconnect <client>`'s steps
([connecting a coding agent](../mcp.md#connecting-a-coding-agent)) on cab's host, as the
service's user, for the data directory it serves; the entry connect adds points at the
service's loopback origin, `http://127.0.0.1:<port>`. Connect's body is `{client}`, one of
`claude`, `codex` or `antigravity`; disconnect's is `{client, credentialId}`, the credential
the page showed for that client. Either takes nothing else; any other body is
`400 invalid-input`. The client is the only part of the request that reaches a command line:
`credentialId` is only compared with the id in the client's token file, and a disconnect
whose token file holds another credential, or none, is `409 conflict` and changes nothing.
The page confirms first; the routes ask nothing more. One host connection runs at a time, and
one queued behind another checks the session again when it starts: a session that ended
meanwhile gets `401 unauthenticated` and changes nothing. A session that ends while one runs
also gets `401 unauthenticated`, after the work finished: sign in again and read the list
before retrying. The service finishes a host connection in flight before it closes its
database. The answer lists each `steps` line the command line would print, never a token,
with `outcome`: `done`, `failed` (a step failed, as its line says; disconnect still runs the
steps after it), or `not-found` when the client's executable is not on the service's `PATH`
and nothing changed. With `failed` and `not-found`, `command` is the command to run on the
host instead: `cab-assistant connect <client> --url <loopback origin> --data-dir <data
directory>` or `cab-assistant disconnect <client> --data-dir <data directory>`, each value
shell-quoted. Neither is keyed by `commandId`: connect and disconnect each change only what
differs, so a repeat is safe.

## Standing instructions

A standing instruction is a rule the operator gave for later tasks. cab records it and lists
it to agents; it neither interprets nor enforces it.

**Asking.** Every turn offers `cab_ask_standing_instruction {text}`. `text` is the instruction
as the operator would give it, 1 to 2,000 characters after trimming surrounding space, refused
naming the field otherwise, as is any other argument or a call after the operator stopped the
task. cab records it as an ordinary `form` decision it builds itself: one `single-choice`
question with id `standing-instruction`, label `Give a standing instruction?`, the trimmed
text as its description, and options `give` ("Give it") and `decline` ("Don't give it"),
with no custom answer. It appears in Today and its thread as any decision does, with the same
size limits and redaction; a request holding a secret is withheld, so it can only be
dismissed. The tool's result names the decision. A second request is a new decision.

**Giving.** Only an answer through `POST /decisions/{id}/answer` choosing `give` records the
instruction, as `active`, in the transaction that records the answer. `decline`, a
dismissal, a withdrawal of the decision and a withheld request record nothing. No cab tool
answers a decision, so an agent cannot give its own request; the answer reaches the asking
agent as any answer does.

**Reading.** `GET /standing-instructions` returns `{apiVersion: 1, standingInstructions}`,
active ones first, then withdrawn ones, newest first within each:

```ts
standingInstruction = {
  id, scope: "assistant",
  text,                              // redacted at read time, or null when it cannot be shown
  status: "active" | "withdrawn",
  grantedBy, grantedAt,              // "operator" (browser session); older records may hold "credential:<id>"
  withdrawnBy, withdrawnAt,          // "operator" (browser session) or "credential:<id>" (bearer); null while active
  revision,                          // changes when it is withdrawn
  threadId,                          // the thread of the task that asked for it
}
```

Every turn also offers `cab_list_standing_instructions {}`: the active ones as JSON
(`{standingInstructions: [{id, text, grantedBy, grantedAt}]}`, `grantedAt` in ISO 8601),
redacted with the turn's exclusions, then one line saying cab doesn't enforce them.

**Withdrawing.** `POST /standing-instructions/{id}/withdraw {commandId, revision}` withdraws an
active instruction at `revision` and returns `{apiVersion: 1, standingInstruction}`. The same
`commandId` replays the result, also after a restart; a changed request under it, a stale
revision, or an instruction already withdrawn conflicts (409), and an unknown id is
`not-found`. A browser session and a `read-write` bearer credential may withdraw; any reader
may list. Automations lists every standing instruction with its grant record and offers
Withdraw on each active one.

## Tool-call replay

Codex can send a cab tool call again. For the length of a turn, cab keeps each cab tool
result keyed by tool and call ID: a repeat of the same tool and call ID gets the first
result again without applying it a second time, and a different tool under the same
call ID runs as a new call with its own result. Claude Code reaches cab's tools through
the Agent SDK's in-process MCP server. The SDK passes each `mcp_message` control request
straight to that server without retrying it, and skips a duplicate of a request whose
`request_id` is still in flight. The SDK's `initialize` response lists pending requests
for a client that joins a session that is already initialized; cab starts one Claude Code
process per turn through `query()` and is its only client. cab does not deduplicate
Claude tool calls, so it gives no exactly-once guarantee for them.

## Statuses

A run is `queued`, `running`, `done` or `failed`. A run or watch attempt with `stoppedAt` was
in flight when the operator stopped its task: it stays `failed` for v1 compatibility, but it is
not a failure, and the thread page labels its task `Stopped` (`Stopping` or
`Stop not confirmed` while its `agentStop` says so).

A task's status is `done` or `cancelled` once closed. An open task with an open
decision is `waiting` for the operator. Otherwise it follows its latest run, so it is
`done` once that run is, unless an answer or a chosen next step is still owed to its agent. With no run, or
with a latest `done` run and an answer or chosen step still owed, it is `queued` when an agent is
configured and `waiting` otherwise; a latest `failed` run stays `failed`. Each task's status is its own: no task's status changes another's.

## Storage

`assistant.sqlite` in the data directory (`~/.cab-assistant` by default) holds the
threads, messages, tasks, runs with the usage their runtime reported (`runs.usage`, JSON
read back through the attempt `usage` schema; a value that does not parse reads as absent)
and their agent items, questions, context links, watches
with their occurrences, links and per-watch link exclusions, repositories with their tasks and each task's history, agents' next steps, created tasks' origins, task moves, findings with their subjects, standing instructions, command receipts, bearer credentials, push subscriptions,
recorded alerts and looks. `outside_tasks` records each outside task's credential and subject. The VAPID key pair is
`push-vapid.json` in the data directory, owner-only, created on first use. Its migrations start at 1, and a service refuses a
database newer than it understands. `sessions` keeps signed-in sessions across restarts,
each cookie value only as its hash; the password verifier is `auth.json` in the data directory. One
service serves a data directory at a time: it holds an exclusive lock on `service.lock`,
which the operating system releases when the process exits however it exits, and a
second service on the same directory refuses to start until then. On shutdown the
service waits for the Codex App Server to exit, force-killing it after a short grace
period, before releasing the lock. A service takes the
lock, then binds its port and reads `auth.json`, and only then recovers and starts runs,
so a service that fails to start changes no run. `cab-assistant password` and
`credential` change only `auth.json` or the credentials, so they are safe while the
service runs; a credential revoked then is refused at its next use. `credential` refuses,
and changes nothing, while the database has a pending migration and a service holds the
data directory: restart the service on the new build first.

Before migrating a database that already holds data (schema 1 or later), the service or
`credential` command first copies it into `snapshots/` in the data directory, an owner-only
directory created on first use. Each copy is owner-only too, and is named
`assistant-<from>-to-<to>-<UTC time>.sqlite`, for example
`assistant-9-to-11-2026-12-15T064552.123Z.sqlite`: the schema it holds, the schema the
build migrated to, and when it was taken. A fresh or current database takes none. Each copy
is written as `<name>.partial`, checked (SQLite's integrity check, and the schema version
it holds), flushed to disk and only then renamed. Only files ending `.sqlite` are complete
snapshots: a `.sqlite.partial` file, and the `.sqlite.partial-journal` an interruption
can leave beside it, are unfinished or failed copies, ignored and safe to delete. If the
copy cannot be made, startup stops with an error naming the directory, the cause and what to
do, and nothing is migrated: `snapshots` is a symbolic link or not a directory, the disk is
full or the directory not writable, or the copy fails its integrity check because
`assistant.sqlite` itself is damaged. All pending migrations then run in one transaction,
so a failed or interrupted migration leaves the database at its old schema. Snapshots are
never pruned automatically; delete old ones yourself. Migrations only go forward, so the way
back is a snapshot. A restore brings back everything as it stood when the snapshot was
taken, including what was revoked or removed since: revoked bearer credentials are valid
again, ended sign-ins work again, including one ended for a lost device, and revoked context
links, paused or removed watches and removed push subscriptions come back. So that no revoked
credential or ended sign-in is ever accepted, restore in this order:

1. Stop the service.
2. In the data directory, create a new, empty directory for this restore with
   `mkdir pre-restore`, which fails if it exists (then pick a fresh name). Move `assistant.sqlite` and any
   `assistant.sqlite-wal` and `assistant.sqlite-shm` into it, keeping their names; keep them
   to compare.
3. Copy the snapshot to `assistant.sqlite`.
4. List the credentials to revoke. From the data directory, run the following; it
   compares copies in a temporary directory, deleted afterwards, so nothing in the data
   directory is opened. If step 2's directory has another name, use it in place of
   `pre-restore` in the command:
   `(c="$(mktemp -d)" && trap 'rm -rf "$c"' EXIT && mkdir "$c/before" "$c/now" && cp pre-restore/assistant.sqlite* "$c/before/" && cp assistant.sqlite* "$c/now/" && cd "$c" && sqlite3 now/assistant.sqlite "ATTACH 'before/assistant.sqlite' AS before; SELECT c.id, c.name FROM main.credentials c LEFT JOIN before.credentials b USING (id) WHERE c.revokedAt IS NULL AND (b.id IS NULL OR b.revokedAt IS NOT NULL);")`.
   Each line it prints is the id and name of an active credential that the restore revived,
   or that the replaced database does not have (as when an earlier restore removed it).
   Revoke every one, and issue a new credential if you need one. (A credential's id is also the
   part of its token between `ens_` and the next `_`.)
5. Revoke each with the older build's `cab-assistant credential revoke --data-dir <data dir> --id ID`, which works
   while the service is stopped, then run step 4 again: it must print nothing.
6. End every sign-in the restore brought back. Check that `<data dir>/assistant.sqlite` is
   there, then run `sqlite3 "<data dir>/assistant.sqlite" "DELETE FROM sessions;"`; a wrong
   path makes `sqlite3` create an empty file and report the same `no such table`. On the right
   file, `no such table: sessions` means the snapshot is from before cab kept sign-ins and
   holds none. Everyone signs in again.
7. Start the build that last ran on the snapshot. A newer build would migrate it again.
8. Pause or remove the watches, and revoke the context links and push subscriptions, that
   you had changed since the snapshot. The service can start work before you do: each
   restored watch that is due runs one occurrence at start (missed slots are never
   replayed), and runs the restored database owes start too. Pausing then cancels only
   occurrences whose prompt was not yet handed to the agent.

Apart from step 5, run `credential` commands only from the build that serves the data
directory: an older build's commands take no lock on a database at their own schema, so one
run during an upgrade or a restore can change the database behind the snapshot. Snapshots
keep the database's content, credential verifiers and sign-in hashes until you delete them.

Each stop is a row of `task_stops`: the task, the thread it was in, its `commandId`, when, and
the run queued or running at the stop (`runId`, null when none was), the only run that reads
`stoppedAt`.
It never changes, so a stopped task's thread keeps counting it in its revision after the task
moves.

## Events

`GET /events` is a server-sent event stream that tells a client saved state changed, so it
reads again through the ordinary reads, which stay authoritative. It accepts a browser session
or a bearer credential of either scope; without one it answers `401 unauthenticated`, and with
an invalid credential `401 credential-invalid`. A session or credential holds at most 3 open
streams and the service 32; one more answers `503 unavailable`.

The response is `200` with `content-type: text/event-stream; charset=utf-8` and
`cache-control: no-store`. It opens with a `: connected` comment, then sends only:

```
event: changed
data: {"scope":"all","sequence":7}
```

An event carries no ids, titles or text. `sequence` rises with each event, across all of the
service's streams, until it restarts. `scope` is `all`: read everything shown again. A client
treats a scope it does not know as `all`. The service checks every 250 ms for writes to its
database, including commits by another connection such as `cab-assistant watch import`, and
sends at most one event per check, however many writes it covers, so an event can arrive for a
write that changed nothing a client shows. Saving the [Settings](#settings)
check-in times, kept in `config.json`, counts as a change too, and so does a decision's expiry
passing, which writes nothing, and an edit to `config.json` by hand. Reads write nothing but last
use, so reading after an event normally sends no further event; recording a credential's last use,
at most once a minute, or a sign-in's, at most once an hour, does.

A `: keep-alive` comment follows every 15 seconds. The stream ends when its session signs out,
when the session or credential is no longer valid (ended, revoked or expired; checked every
250 ms), when the client disconnects, when its connection has accepted no data for two
keep-alives, and when the service stops, without delaying it. A client that stops reading is
dropped only once its connection's buffers fill; until then its stream holds its place within
the limits, and is released when its connection closes or its session or credential ends.

The web app holds one stream while signed in. Each event, and each time the stream opens or
reopens, makes every view shown poll once, as its timer would. The views keep polling on their
timers, so without a stream (blocked, refused or closed) every change still shows at the next
poll. The browser reconnects a stream that ended after opening, but not one refused with a
non-`200` answer: the page then reads once more, which shows sign-in if its session ended, and
stays on polling until it is reloaded or signed in again.

## Authentication

Every operation accepts one of two:

- **Browser session.** The session cookie from signing in with the password set by
  `cab-assistant password`. The service accepts `http://127.0.0.1:PORT`,
  `http://localhost:PORT` and each `--origin`; a request's `Host` picks its origin (or, behind a
  proxy sending a loopback `Host`, its
  [`X-Forwarded-Host`](../development.md#running-the-assistant)), and any other `Host` is
  refused. Each origin has its own sessions: a cookie from one
  authenticates nothing through another, and the cookie is `Secure` for an `https` origin.
  `POST` also requires that origin as `Origin` and the session's `x-csrf-token`.
  A sign-in lasts 30 days without use and 90 days in all, and the cookie carries a matching
  `Max-Age` of 90 days; the service's own expiry decides. Every request counts as use; an open
  change stream alone does not keep a sign-in. A sign-in outlasts a restart, and its limits
  hold across one. Last use is saved at most hourly, so a restart can end an unused sign-in up
  to an hour early, never later. A changed password applies from the next restart, which ends
  the sign-ins made under the earlier one. At most 256 sessions are held; a new one evicts the
  oldest anonymous session, or, when all are signed in, the least recently used sign-in.
  `POST /api/logout` ends the caller's sign-in. `POST /api/logout-others`, Sign out everywhere
  in [Settings](#settings), ends every other sign-in on every origin, as for a lost device. It
  takes `{}` and a signed-in session with its CSRF token; a bearer credential gets
  `403 forbidden`. Neither revokes bearer credentials, which Settings revokes, or stops alerts to a
  device already subscribed, which Settings → Notifications turns off.
- **Bearer credential.** `Authorization: Bearer` with a credential from
  `cab-assistant credential issue`: `GET` needs `read` scope and `POST` needs
  `read-write`. A `POST` checks the credential again after reading the body, just
  before writing anything, and again before responding. `GET /events` accepts either
  scope. The push routes,
  `POST /looks`, `POST /decisions/{decisionId}/reply/acknowledge`, adding, changing or removing
  a [repository](#repositories), and the
  [Settings](#settings) routes refuse a credential with `403 forbidden`.

Only a browser session may answer, dismiss or snooze a decision or Notice, or snooze a thread:
a credential of either scope gets `403 forbidden` and nothing changes. A credential can still
ask, read, update and withdraw its own decisions, and archive or restore a thread, which leaves
its open decisions in Today. The rule does not stop an agent with full access to the same Mac,
which can read the browser's session or cab's data directly.

## Idempotency

`commandId` keys each decision and context command too. Resending the same `commandId`
and body repeats no effect and returns the current state, redacted with the current
exclusions, not the result first returned: the decision for an answer or dismissal, the
thread for a context link or revoke. This holds after it was settled and after a
restart: the service records each `commandId` with a digest of its whole request before
the answer or dismissal is written. `409 conflict` has two causes, and neither records
anything: the same `commandId` with a different body, or one already used by another
answer or dismissal; or an `expectedRevision` that is not the decision's current
revision, or a decision no longer open. So of two clients answering at once only the
first is accepted, and no later answer or dismissal overwrites it. The service checks
the caller's session or credential again just before writing. On a conflict a client
rereads the decision: if it is no longer open or its revision moved, it shows the
current disposition and recorded answer; otherwise it sends again under a new
`commandId`. The web app keeps an unconfirmed decision command in memory and offers
Retry with the same `commandId`; leaving the page forgets it.

`commandId` keys the start and each message. Resending the same `commandId` and body
returns the recorded thread and creates no thread, message, task or run, including when
the duplicates arrive together. The same `commandId` with different text is refused with
`409 conflict`; the digest covers `context`, and for a message the thread, so a replay
with different links or to another thread conflicts too, as does a `commandId` any other
start, message or command used. The thread (on a start), the message, its task and its
links commit in one transaction, so a crash leaves all of them or none, and a retry after
an unknown outcome is always safe.

A context link or revoke, a task stop, an archive, restore or snooze, and every watch command each record
its `commandId` and a digest of the whole request with its effect, in one transaction with the session or credential
check. A replay applies nothing more and returns the thread or decision as it now stands; the
same `commandId` with another request is `409 conflict`. A replayed watch create returns the
watch it created. What follows a committed cancel, pause, removal or dismissal, releasing
native questions waiting in the closed tasks and settling the dismissed decision's watch
run, is read from stored state and done again on every replay, so retrying after a failure
past the commit completes it. The web app keeps a new watch's fields and, once sent, its
request in the browser session, so an unknown outcome, or a new sign-in once the session
ended, keeps Retry, which resends the same `commandId` and body; an explicit Sign out
forgets them. The web app keeps an unconfirmed
context change, archive, restore or snooze in memory and offers Retry, which resends the same
`commandId` and body (a snooze keeps the wake time chosen when it was first sent), or Discard.
Today keeps a decision's unconfirmed snooze above its lists, so a poll that moves the decision
between Decisions and Snoozed keeps Retry and Discard with it.

Push requests carry no `commandId`: each sets or reads the state of one endpoint, and
revocation is permanent for it, so repeating one is safe and a late one cannot undo a later
opt-in. The web app remembers nothing about alerts. It reads their state, on load and after
each action, from the browser's subscription and cab's status for its endpoint, and loading
changes nothing. Alerts show on only when cab reports that endpoint active; a subscription cab
sends nothing to shows off, saying alerts stopped; and when either read fails the page says it
couldn't check. On load it first reads the push key, and again after an action fails: while push
is unconfigured it says alerts need `attention.vapidSubject` set in `config.json` to a `mailto:`
or `https:` URI, offers no way to turn alerts on and never asks for notification permission,
but still offers to turn them off while cab reports this browser's endpoint active. Turning
alerts off revokes the endpoint and only then unsubscribes the browser, and only if it still
holds that endpoint. A subscription not confirmed active, including one whose answer was lost,
is revoked and dropped the same way.

The web app stores the message and its `commandId` in the tab's session storage before
sending: New thread under one key, and each thread's follow-up composer under its own, so
each keeps its draft and kept request across navigation. After an unknown outcome it
keeps them, makes the message read-only and offers Retry with the same `commandId`,
including after a reload, or a new sign-in once the session ended, and sends nothing it
could not store. An explicit Sign out forgets every draft and kept request in that tab, so
after signing in again the operator checks the Inbox (for a follow-up, the thread) before
resending. Only a refusal given before anything is written
(invalid input, a body too large or not JSON, or a conflict) releases the `commandId`
and keeps the text editable under a fresh one. Any other answer keeps the request,
including a sign-in refusal: the session is checked again after the thread is written,
so a `401` can follow a recorded start. A sign-in refusal of a request sent before
signing in again does not end the new session. Discard forgets a kept request and makes
its text editable again, to send under a new `commandId`; it warns that the message may
already have been sent, to check the Inbox (for a follow-up, the thread) first. An answer settles only its own
request. One that arrives after leaving the composer changes nothing and does not
navigate: the request stays kept, so returning offers Retry, which opens its thread.

## Invalid configuration

The service refuses to start, and `serve` exits 1, when `config.json` is unreadable, is not
JSON, or holds an unknown or invalid entry. The message names the entry
(`config.json sources.t4 is not a known setting`) or says the file is not valid JSON. It never
prints a value under `secrets`, a URL that can carry a password, a `secrets` key that is not a variable name, or the parser's
own message, which quotes the file. A missing file means defaults.

A file that becomes invalid while the service runs does not replace the settings in force:
questions, answers, alerts, check-ins, sources and redaction keep using the last valid ones,
so a secret added by the broken edit is not yet redacted. cab's own agent runs take their
network and directory permissions from the file as it is, and wait until it is valid. The
service logs each problem once, when it first reads it, and `GET /today` carries
`configWarning`, one line naming the entry and saying cab is using the previous settings, with
no value from the file. Today and the Mac popover show it, and it goes once the file is valid
again, without a restart. The [Settings](#settings) check-in routes refuse with
`config-invalid` meanwhile.

## Errors

Errors use the body `{error: {code, message, fieldPaths?}}`. An unexpected failure answers `503`
and is logged with its name, code and stack frames, never its message, which can quote request or
question text; so are failed alert and reply passes. Expected refusals are not logged.

| Status | Code | When |
| --- | --- | --- |
| 400 | `invalid-input` | A request or query fails validation; a thread linked to itself, by a link or with a message; a task moved to its own thread; a watch linked to its home thread; a `thread` link with a `taskId`; a snooze ending no later than now; a push endpoint that is not a vendor push service, or keys that are not a P-256 point and 16-byte secret; an outside decision whose question, evidence, `stopped`, `holdsUp` or `subject` holds a configured secret value |
| 401 | `unauthenticated` | No signed-in session |
| 401 | `credential-invalid` | A missing, expired or revoked credential |
| 403 | `forbidden` | A wrong `Origin` or CSRF token |
| 403 | `forbidden` | Answering a decision whose question cannot be shown safely; choosing a next step whose label or prompt cannot be shown safely |
| 403 | `insufficient-scope` | A `read` credential sending a `POST` that a bearer credential may send |
| 403 | `source-not-allowed` | Asking or updating an outside decision whose `source` names an app its credential does not list; the message names the app and where to allow it |
| 403 | `forbidden` | A bearer credential on a push or Settings route, or answering, dismissing or snoozing a decision, or snoozing a thread; a browser session on `POST /decisions` or `GET /decisions/{decisionId}` |
| 404 | `not-found` | An unknown thread, decision, watch, occurrence, link or credential, a next step not in the thread it is chosen in, a task not in the thread it is moved from, or a context link or watch to an unknown thread; a watch thread-link command naming no kept link of its home thread |
| 405 | `method-not-allowed` | Another method on a known path |
| 409 | `conflict` | A `commandId` reused with a different request; a decision that changed since `expectedRevision` or is no longer open; a `request` link with no open task, or meant for a task it would no longer bind to; snoozing a decision that is not open, or at a stale `expectedSnoozeRevision`; a 21st active push subscription, or any subscribe while `attention.vapidSubject` is unset; a watch edit or removal at a stale `revision` or on a removed watch; cancelling an occurrence no longer pending; linking a removed watch, or revoking or restoring a thread link for one; revoking for a watch a kept link the thread already revoked; choosing a next step that is no longer live; moving a task at a stale `revision`, with a run queued or running, or that is a watch occurrence's or an outside task; an outside decision's `commandId` already used by another credential; updating an outside decision that is no longer open; setting the apps of a revoked or expired credential |
| 409 | `config-invalid` | A Settings check-in read or write while `config.json` is unreadable or invalid |
| 413 | `body-too-large` | A body over 64 KiB; for `POST /decisions/{decisionId}/answer`, over the structured-answer allowance (256 KiB of answers plus the command fields); for `POST /decisions`, over 320 KiB (the 256 KiB question payload plus 64 KiB); for `POST /watch-files/preview` and `POST /watch-files/import`, over 6 × 64 KiB plus 64 KiB, so a 64 KiB file fits with every character JSON-escaped (a file over 64 KiB is refused by the parser, naming the limit) |
| 415 | `unsupported-media` | A body that is not JSON |
| 503 | `redaction-limit` | Redaction exclusions past the installation bound |
| 503 | `unavailable` | A read the service could not complete; a start or message before the service has recovered, or while it stops; an outside decision asked while the configured secrets cannot be redacted |
| 503 | `command-outcome-unknown` | A command whose outcome is unknown; retry with the same `commandId` |
