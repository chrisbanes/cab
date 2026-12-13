# Assistant API v1

The first versioned service operations for the
[personal assistant](../adr/1041-subject-threads-and-decisions.md): start a subject
thread, read it back, list threads, and answer or dismiss its decisions. The web app
uses them for New thread, Threads, Today and the thread page; other clients use the
same operations. Schemas live in
[`src/operator/assistant-contracts.ts`](../../src/operator/assistant-contracts.ts),
shared by the service and the web app. The service validates every request and
parses every response against them before sending it.

**Implemented:** starting a thread with one request, reading a thread, recording each
finished run's reply, one Inbox row per thread, Today, and answering or dismissing
decisions. **Planned:** follow-up messages in a thread
([#1922](https://github.com/chrisbanes/cab/issues/1922)), paged listing and search
([#1923](https://github.com/chrisbanes/cab/issues/1923)), archive and snooze
([#1924](https://github.com/chrisbanes/cab/issues/1924)), approvals as decisions,
and context links ([#1925](https://github.com/chrisbanes/cab/issues/1925)).

## Operations

All paths are under `/api/assistant/v1`, separate from `/api/operator`.

| Operation | Request | Success |
| --- | --- | --- |
| `POST /threads` | `{commandId, text}` | `201` with the new thread; `200` with the same thread on a replay |
| `GET /threads/{threadId}` | no query | `200` with the thread |
| `GET /inbox` | no query | `200` with one row per thread |
| `GET /today` | no query | `200` with the open decisions and the reading list |
| `POST /decisions/{decisionId}/answer` | `{commandId, expectedRevision, answers}` | `200` with the decision |
| `POST /decisions/{decisionId}/dismiss` | `{commandId, expectedRevision}` | `200` with the decision |

`commandId` is a client-chosen UUID. `text` is 1 to 16,000 characters with at least
one non-space character, carried unchanged as the task's outcome. Unknown fields are
refused.

Starting and reading a thread return `{apiVersion: 1, thread}`:

```ts
thread = {
  id, title, createdAt,               // title: the first message's first non-empty line, at most 120 characters
  messages: [{ id, author: "operator" | "agent", text, createdAt, taskId, runId }],
  tasks: [{ id, status, runs: [{ id, status }] }],
  decisions: [decision],              // oldest first, including answered, dismissed and withdrawn ones
}
```

Messages are in thread order. An operator message carries the task it started and a
`null` run; an agent reply carries its task and run. Times are milliseconds since
the epoch.

Each read redacts message text with the task's current exclusions, as task reads
do, so a value made private after a message was stored is redacted from then on.
`text` is `null` when it cannot be shown safely: the exclusions cannot be prepared,
or the redacted text is longer than 65,536 characters. The title comes from the first
message as shown, so it is redacted the same way, and is `Untitled thread` when that
message is withheld. A read that exceeds the installation's redaction limit fails with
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
  revision,                           // opaque; compare for equality. Changes when the decision is answered, dismissed, restored or withdrawn
  status: "open" | "answered" | "dismissed" | "withdrawn",
  kind: "plain" | "form" | "native",
  question,                           // the question as shown
  form,                               // the questions to answer: each description is evidence, each option's description its consequence
  answers,                            // the recorded answer, or null
  createdAt, disposedAt,              // disposedAt: when it was answered, dismissed or withdrawn, when known
}
```

A decision is `open` while its task is open, its question unanswered and undismissed,
and its requesting work can still take the answer. It is `withdrawn` when the task
closes, the question is cancelled or superseded, or its requesting work or native runtime
can no longer take an answer; a withdrawn decision can be neither answered nor
dismissed. Withdrawal because the requesting work or runtime can no longer take an
answer is derived from that work's current state, not recorded: if the work can take
an answer again (a finished run held after a late runtime anomaly, say), the decision
is `open` again at the revision it had before it was withdrawn, and an answer at that
revision is accepted. Restoring a dismissed Inbox item reopens its decision while it is
otherwise open. An answer and a dismissal stay on record after the task closes.
`question`, `form` and `answers` are exactly what the task's question read shows:
`null` when the current exclusions cannot show them whole, or when the question cannot
be shown as a form at all (an agent's question too large for one). Such a decision can
be dismissed but not answered.

`GET /inbox` returns `{apiVersion: 1, rows: [{threadId, title, updatedAt,
openDecisions}]}`: one row per thread, newest activity first, counting its open
decisions. `GET /today` returns `{apiVersion: 1, decisions, reading}`: every open
decision across threads, oldest first, and a separate reading list of each thread's
latest shown agent reply, newest first. Reading creates no decision. Both derive from
the same stored threads, questions and Inbox items as `GET /threads/{threadId}`.

`answers` uses the decision's form: for each question id, `{optionIds, text}`. A plain
question has one free-text question, `answer`. The answer goes through the task's own
answer command for the question's kind, so the agent receives it as it would from the
task page. Dismissal goes through the task Inbox's dismiss command: it records the
disposition only, with no answer, approval or delivery. The task's Inbox item for the
question is the same item, so dismissing it in either place dismisses both.

## Execution

Starting a thread creates one task in the built-in project through the ordinary
`task.create` command, ready, with the message as its outcome. The task's title is the
message when it is already a whole title (one line, no surrounding space, at most 120
characters) and `Thread request` otherwise, so no stored title holds a fragment of a value
that redaction could miss. No project or agent is chosen: the built-in project's default agent takes the
task under the existing runtime, ownership, permission and admission rules. Without
an enabled default agent the task waits, and the thread shows it as `waiting`.

When a run of a thread's task completes, cab records one agent message holding the
run's final captured agent text, as redacted by conversation capture. A run replies
at most once. Each service start records the reply of every finished run that has none,
so a reply a crash kept the completion from recording, or that of a run finished through
recovery, is recorded at the following start; such a reply is appended after the
messages already recorded. Reads never write. A run that captured no text, or whose
final answer was omitted, adds no reply.

## Statuses

A run's status follows its execution intent: `queued` (not yet submitted), `running`,
`waiting` (held for the operator, a limit or recovery), `done` or `failed`.

A task's status is `done` or `cancelled` once closed. While it is open it follows its
latest run, except that an open task whose latest run is `done` is `waiting` for the
operator. With no run it is `queued` when admission allows one and `waiting`
otherwise.

## Storage

Two additive tables, created idempotently at start, hold the threads:
`assistant_threads` and `assistant_messages`. A message's `subjectThreadId` names its
thread; elsewhere in cab `threadId` is a runtime conversation. Existing tables are
unchanged, and a thread's task remains ordinary project work under `/api/operator`.

## Authentication

Every operation uses the operator's existing boundaries:

- **Browser session.** The signed-in session cookie. `POST` also requires the
  service's `Origin` and the session's `x-csrf-token`.
- **Operator credential.** `Authorization: Bearer` with a CLI credential: `GET` needs
  `read` scope and `POST` needs `read-write`. A `POST` checks the credential again
  after reading the body, just before writing anything, and again before responding.

## Idempotency

`commandId` keys each decision command too. Resending the same `commandId` and body
repeats no effect and returns the decision's current state, redacted with the current
exclusions, not the result first returned: a dismissal replayed after its Inbox item was
restored returns the decision `open`. This holds after it was settled and after a
restart: the service records each `commandId` with a digest of its whole request before
the answer or dismissal is written. `409 conflict` has
two causes, and neither records anything: the same `commandId` with a different body,
or one already used by another answer or dismissal; or an `expectedRevision` that is
not the decision's current revision, or a decision no longer open. So of two clients
answering at once only the first is accepted, and no later answer or dismissal
overwrites it. The service checks the caller's session or credential again just before
writing. On a conflict a client rereads the decision: if it is no longer open or
its revision moved, it shows the current disposition and recorded answer; otherwise it
sends again under a new `commandId`. The web app keeps an unconfirmed decision command
in memory and offers Retry with the same `commandId`; leaving the page forgets it.

`commandId` keys the start. Resending the same `commandId` and `text` returns the
recorded thread and creates no thread, message, task or run, including when the
duplicates arrive together. The same `commandId` with different text is refused with
`409 conflict`. The `commandId` is also the key of the task's creation in the
built-in project, so a key already used there by another operator command is refused
the same way; keys used in other projects are separate. The
task and the thread records commit in one transaction, so a crash leaves all of
them or none, and a retry after an unknown outcome is always safe.

The web app stores the message and its `commandId` in the tab's session storage before
sending. After an unknown outcome it keeps them, makes the message read-only and
offers Retry with the same `commandId`, including after a reload or a new sign-in,
and sends nothing it could not store. Only a refusal given before anything is written
(invalid input, a body too large or not JSON, or a conflict) releases the `commandId`
and keeps the text editable under a fresh one. Any other answer keeps the request,
including a sign-in refusal: the session is checked again after the thread is written,
so a `401` can follow a recorded start. A sign-in refusal of a request sent before
signing in again does not end the new session. Discard forgets a kept request and makes
its text editable again, to send under a new `commandId`; it warns that the message may
already have been sent, to check the Inbox first. An answer settles only its own
request. One that arrives after leaving the composer changes nothing and does not
navigate: the request stays kept, so returning offers Retry, which opens its thread.

## Errors

Errors use the operator API's error body, `{error: {code, message, fieldPaths?}}`.

| Status | Code | When |
| --- | --- | --- |
| 400 | `invalid-input` | A request or query fails validation |
| 401 | `unauthenticated` | No signed-in session |
| 401 | `credential-invalid` | A missing, expired or revoked credential |
| 403 | `forbidden` | A wrong `Origin` or CSRF token |
| 403 | `forbidden` | Answering a decision whose question cannot be shown safely |
| 403 | `insufficient-scope` | A `read` credential starting a thread or settling a decision |
| 404 | `not-found` | An unknown thread or decision |
| 405 | `method-not-allowed` | Another method on a known path |
| 409 | `conflict` | A `commandId` reused with a different request; a decision that changed since `expectedRevision` or is no longer open |
| 413 | `body-too-large` | A body over 64 KiB; for `POST /decisions/{decisionId}/answer`, over the structured-answer allowance (256 KiB of answers plus the command fields) |
| 415 | `unsupported-media` | A body that is not JSON |
| 503 | `redaction-limit` | Redaction exclusions past the installation bound |
| 503 | `unavailable` | A read the service could not complete |
| 503 | `command-outcome-unknown` | A command whose outcome is unknown; retry with the same `commandId` |
