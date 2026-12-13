---
status: accepted
---

# Organise work by subject and ask for decisions independently

A holiday can take months to plan. A hotel price check might take seconds.
Making each check an Inbox item scatters the history. Treating the whole holiday
as one task makes a question about a hotel block unrelated work on flights.

The [personal assistant model](../../CONTEXT.md#personal-assistant) is the target
design. It supersedes the task-per-row Inbox, task-only snooze and message handling
in [ADR-1039](1039-one-agent-per-task-behind-one-inbox.md) for the personal assistant.
The current service starts a thread from one message through the
[assistant API](../design/assistant-api.md) and otherwise still follows the task
model. Project permissions and one
accountable agent per task remain in force.

## Keep the subject across runs

A thread holds the conversation about one subject. Its tasks can progress
independently. The agent working on flights can continue while the hotel task
waits for an answer. A new agent run can use the thread's permitted context
without inheriting a previous agent session. Completing a task leaves the thread
available for another request.

A watch has one home thread. Its schedule determines when to run. Each scheduled
check can still start a fresh task. The home thread keeps the watch's run history,
including quiet checks and recovery attempts. A result worth the operator's
attention becomes a finding linked to the watch and its originating watch run.
For example, Mail review owns the watch and Insurance receives the renewal.
Filing the renewal creates no second watch.

cab can match a finding to a subject by known links or identifiers. With no clear
match it starts a thread. The operator can move a misplaced finding. A repeated
notice about the same unchanged event creates no new decision or interruption.
A separate event on the same subject can require its own decision.

## Separate filing from context

By default a watch can use its home thread and the operator's existing wiki,
within the access available to it. Matching and filing a finding grants no
access to the destination conversation. A link back to a source grants no
access to the rest of the source conversation either.

Adding a thread as context applies to the current request, including work needed
to finish it. The operator can explicitly retain the link for a thread or a
particular watch. Asking once whether a holiday fits the household budget gives
no future price check access to the budget thread.

## Separate attention from filing

Inbox shows selected work and useful updates in one row per thread. Today shows
each decision independently and keeps reading material separate. Answering or
dismissing one decision leaves the others alone. If an offer is withdrawn, its
question leaves Today. If a chosen hotel sells out, retain the answer and ask a
linked question only when another choice is needed.

Archiving removes the thread from Inbox. It leaves open decisions in Today and
keeps watches running. A meaningful update can return the thread to Inbox.
A quiet check or a repeated notice leaves it archived.

Snooze in Today applies to one decision. The operator can also snooze the whole
thread and can end either snooze early. When a snooze ends, outstanding decisions
return unless another snooze still covers them. cab overrides a snooze only if
waiting would risk missing a deadline, and only for the decision at risk.

By default cab alerts the operator outside the app only when waiting until their
next check risks a loss. Account for the time needed to act, including preparation.

## Separate the answer from the outcome

An answer records the operator's choice. An action has its own outcome. For
Gmail, suggestions and edits stay in cab until the operator explicitly chooses
to save a draft or send from the task. Sending requires review and confirmation
of the exact sender, recipients, subject and message. Saving a draft never
authorises sending it.

If a phone disconnects after confirmation, cab retains the recorded approval and
checks whether the message was sent. While the outcome is unknown, show that
uncertainty and withhold retry. Offer a retry only once cab has established that
the send did not take effect. A changed message needs fresh confirmation.

## Keep the model usable by different clients

cab is a personal assistant built from reusable libraries. The common model
expresses threads, work, decisions, actions and their relationships independently
of any provider or interface. The personal assistant supplies policies such as
which updates merit attention. Integrations supply provider-specific operations
and evidence of their outcomes.

The service owns durable state and enforces these rules through a versioned API
shared by the web app and future clients. A phone and a browser must see the
same outstanding decisions and action outcomes after reconnecting. Neither client
needs to reconstruct them from messages. This decision leaves package boundaries,
wire formats and client technology open.
