---
status: accepted
---

# Make cab a Notification Centre for agents

[ADR-1039](1039-one-agent-per-task-behind-one-inbox.md) made cab the one place for
everything Chris's agents need from him by having cab run every agent itself: tasks,
watches, findings, created tasks, next steps and context links.
[ADR-1044](1044-outside-decisions.md) then let agents cab does not run ask a decision too.

In daily use the agents live elsewhere. OpenBot hosts the routines, T3 Code hosts the
coding sessions, and Plannotator and GitHub hold the reviews. Each of those tools already
holds the conversation, the review and the rich artifacts better than cab can. What none of
them does is reach Chris at the right moment: Plannotator has no background push, and a
browser tab cannot interrupt him when a deadline is close. Running agents in cab duplicates
the hosts; telling him when an agent needs him is the part only cab provides.

## Decision

cab is a **Notification Centre for agents**. It is not an agent runtime, a full decision
broker or a rich inbox. This supersedes ADR-1039's decision that cab runs agent turns
itself.

- **What cab holds.** Check-in windows, when routine asks wait to be seen; time-sensitive
  background push, driven by an ask's deadline and preparation time; quick actions with
  snooze and undo; auto-clear when an ask is handled elsewhere (the asker withdraws it, or it
  expires); a tap-out link back to the source; and a delivery policy per credential.
  Conversation, review and rich artifacts stay in the source tool.
- **Broker first.** Agents reach cab through `cab_ask`, `cab-assistant ask` or the API.
  Developers bring their own agents; cab's runtime is not the headline.
- **One typed source per ask.** An ask names the app it came from, such as a T3 thread, a
  GitHub URL or a web URL with an optional reply webhook. cab owns a small adapter per app
  that opens it and replies to it; each credential lists the apps it may name.
  ([#2226](https://github.com/chrisbanes/cab/issues/2226))
- **cab delivers the answer.** This reverses ADR-1044's rule that cab never pushes the
  answer to the agent. A durable reply queue sends the outcome (answered, dismissed or
  expired) back through the source's reply route, retries for up to a day, and shows a
  failed reply on the card. Each reply has a fixed format; nothing the asker supplied is
  passed through as instructions. Polling stays for scripts and quick answers, and agents
  end their turn after asking. ([#2227](https://github.com/chrisbanes/cab/issues/2227),
  [#2229](https://github.com/chrisbanes/cab/issues/2229))
- **Delivery policy per credential.** Each credential is Scheduled Summary, Time-Sensitive
  allowed or Muted, so coding asks with no real deadline wait for a check-in.
  ([#2228](https://github.com/chrisbanes/cab/issues/2228))
- **Execution is frozen.** The runtime, watches, findings, created tasks, next steps,
  context links, standing instructions and the thread composer take only fixes that block the pilot
  ([#1982](https://github.com/chrisbanes/cab/issues/1982)). No new cab watches are added,
  test ones included: every routine stays on OpenBot. Work that assumes cab runs agents
  waits.
- **Removal is the default.** After #1982, that execution code is removed
  ([#2232](https://github.com/chrisbanes/cab/issues/2232)), with Today as home and the
  Inbox as history. Keeping any part needs pilot evidence of something only a cab-run agent
  can do. A later ADR records the outcome.
- **The pilot tests the product.** #1982 runs OpenBot's deadline brief and T3 coding asks
  through cab for two weeks once iPhone push
  ([#1150](https://github.com/chrisbanes/cab/issues/1150)) passes. If phone push cannot be
  made reliable, this positioning fails.

## Consequences

- Typed sources, the reply queue and per-credential delivery policy are pilot blockers; until
  they land, an outside agent reads its answer back by polling, as ADR-1044 describes.
- ADR-1044's other rules stand: asking with a bearer credential, the asker-only read,
  subject threads, idempotence, the outside task and revocation.
- The documents that describe execution (the specification, API design and glossary
  entries for tasks, watches and findings) still describe current code. They change when
  the removal ADR is accepted.
- cab depends on the source tools for everything past the card. A source with no reply
  route, such as GitHub, can only be opened.
- Removing execution drops about 5,600 server lines and their web screens, along with the
  sandbox, wiki and context-link rules that exist only because cab runs agents.
