# Assistant API v1

The first versioned service operations for the
[personal assistant](../adr/1041-subject-threads-and-decisions.md): start a subject
thread and read it back. The web app uses them for New thread and the thread page;
other clients use the same operations. Schemas live in
[`src/operator/assistant-contracts.ts`](../../src/operator/assistant-contracts.ts),
shared by the service and the web app. The service validates every request and
parses every response against them before sending it.

**Implemented:** starting a thread with one request, reading a thread, and recording
each finished run's reply. **Planned:** follow-up messages in a thread
([#1922](https://github.com/chrisbanes/cab/issues/1922)), Inbox rows and decisions
([#1921](https://github.com/chrisbanes/cab/issues/1921)), listing and search
([#1923](https://github.com/chrisbanes/cab/issues/1923)) and context links
([#1925](https://github.com/chrisbanes/cab/issues/1925)).

## Operations

All paths are under `/api/assistant/v1`, separate from `/api/operator`.

| Operation | Request | Success |
| --- | --- | --- |
| `POST /threads` | `{commandId, text}` | `201` with the new thread; `200` with the same thread on a replay |
| `GET /threads/{threadId}` | no query | `200` with the thread |

`commandId` is a client-chosen UUID. `text` is 1 to 16,000 characters with at least
one non-space character, carried unchanged as the task's outcome. Unknown fields are
refused.

Both return `{apiVersion: 1, thread}`:

```ts
thread = {
  id, title, createdAt,               // title: the first message's first non-empty line, at most 120 characters
  messages: [{ id, author: "operator" | "agent", text, createdAt, taskId, runId }],
  tasks: [{ id, status, runs: [{ id, status }] }],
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

Both operations use the operator's existing boundaries:

- **Browser session.** The signed-in session cookie. `POST` also requires the
  service's `Origin` and the session's `x-csrf-token`.
- **Operator credential.** `Authorization: Bearer` with a CLI credential: `GET` needs
  `read` scope and `POST` needs `read-write`. A `POST` checks the credential again
  after reading the body, just before starting anything.

## Idempotency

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
| 403 | `insufficient-scope` | A `read` credential starting a thread |
| 404 | `not-found` | An unknown thread |
| 405 | `method-not-allowed` | Another method on a known path |
| 409 | `conflict` | A `commandId` reused with a different request |
| 413 | `body-too-large` | A body over 64 KiB |
| 415 | `unsupported-media` | A body that is not JSON |
| 503 | `redaction-limit` | Redaction exclusions past the installation bound |
| 503 | `unavailable` | A read the service could not complete |
| 503 | `command-outcome-unknown` | A start whose outcome is unknown; retry with the same `commandId` |
