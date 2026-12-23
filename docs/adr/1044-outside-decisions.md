---
status: accepted
partially_superseded_by: [ADR-1045]
---

# Take decisions from agents cab does not run

Superseded in part: [ADR-1045](1045-notification-centre-for-agents.md) has cab deliver the
answer back through the asker's reply route (planned,
[#2227](https://github.com/chrisbanes/cab/issues/2227)); until then the agent polls.

[ADR-1039](1039-one-agent-per-task-behind-one-inbox.md) makes Today the one place for
everything Chris's agents need from him, and has cab run every agent itself. Some agents
run elsewhere: a build bot, a script on another machine, a session in another tool. Their
questions reach him through other channels, or not at all.

## Decision

This narrows ADR-1039: a **Decision** can also come from an agent cab does not run.

- **Asking.** An agent holding a `read-write` bearer credential asks with
  `POST /api/assistant/v1/decisions`. A browser session cannot: there is no credential to
  record. The request takes the fields and limits of cab's own ask tool, and its headline
  rules. A question or subject holding a configured secret is refused, not stored withheld: the asker
  can rephrase, and the operator should never get a decision they cannot read.
- **Polling.** The agent reads the decision by id until it is answered or dismissed. Only the credential that asked it can read it; any other id reads as not
  found, so a credential learns nothing about other decisions. cab never pushes the answer
  to the agent.
- **Where it goes.** The thread named, else the thread the same credential's latest
  decision with the same `subject` is in now, else a new thread titled from the question. Subjects are compared per
  credential and never shown.
- **Idempotence.** `commandId` keys the request and the credential: only that credential's
  replay returns the decision.
- **Storage.** Each outside decision has its own **Outside task**, which records the
  credential and never runs. Questions need a run, so the outside task gets one placeholder
  run, done and never dispatched, which counts as having carried the answer; reads hide it.
  Making a question's task and run optional would rebuild `questions` under foreign keys
  for one case.
- **Settling.** Answering or dismissing the decision closes its outside task. A snooze
  does not: closing would withdraw the decision and take it out of Today.
- **Revocation.** A revoked or expired credential can neither ask nor read. What it asked
  stays in Today, still showing the credential's name.

## Consequences

- Today and the thread show who asked: "Asked from outside cab by" the credential's name.
- A deadline makes an outside decision eligible for an **At risk** alert like any other.
- Every query over runs must leave the placeholder alone: it is never dispatched,
  recovered or shown.
- A `read-write` credential can put a decision in any thread, as it can already post a
  message there.
- The asker-only rule scopes the polling route (`GET /decisions/{id}`), so an outside agent
  cannot probe other decisions by id. Every read credential still reads Today, threads and
  search as before; partitioning reads per credential is out of scope.
- Only a signed-in browser session can answer, dismiss or snooze a decision or Notice, or
  snooze a thread; a bearer credential of any scope is refused, so an agent cannot settle or
  hide a question with its credential. This does not stop an agent with full access to the
  same Mac, which can read the browser's session or cab's data directly. The asker sees the
  outcome, not who settled it.
