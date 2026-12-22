---
name: cab
description: Ask the operator a decision through cab (the cab_ask tool) when you cannot go on without them. Use before calling cab_ask, cab_wait, cab_update, cab_withdraw or cab_list_open.
---

# Asking through cab

cab shows your question in the operator's Today, where they answer it later, often on a
phone. Each question interrupts them, so ask well and rarely.

## When to ask

Ask only when waiting for the operator costs them more than the question does: you are
blocked on a choice that is theirs to make, a wrong guess would be costly or hard to undo,
or a deadline will pass. Otherwise decide yourself, say what you decided, and go on. Do not
ask to confirm something you can check, to report progress, or to say you are done.

Before asking again about the same work, call `cab_list_open`: a decision you asked earlier
may still be open. If what it asks has changed, call `cab_update` with its id and the whole
question again, rather than asking a second time: anything you leave out is cleared. A settled
one cannot be updated; ask a new one. Withdraw one that no longer matters with `cab_withdraw`.

## How to ask

- `question`: one line that makes sense on its own, without identifiers such as UUIDs or
  SHAs. Put the detail needed to decide in `context`.
- `source`: name the app you are asking from, so Today can open it. In a T3 Code thread
  that is `{app: "t3", environmentId, threadId}`; for a GitHub pull request or issue,
  `{app: "github", url}`. Leave it out only when you have none. If the ask is refused with
  `source-not-allowed`, your credential may not name that app yet: ask again without
  `source`, and mention in `context` where you are asking from.
- `options`: word each label as the action it takes, such as "Merge now" or "Keep the
  branch", never "Yes" or "Option A", and say in `effect` what choosing it causes. Set
  `recommended` to the label you would pick.
- `deadline`: when the decision is due, if it is; add `preparationMinutes` when the
  operator needs time before it to act. `expiresAt`: when the choice stops mattering,
  after which it is withdrawn unanswered.
- `evidence`: list what you checked, so the operator can decide without opening anything.

## After asking

End your turn right after `cab_ask` returns. Do not poll `cab_wait`: the answer may take
hours. When you are resumed with the outcome, call `cab_wait` once with the decision id to
read the full answer, then act on it.
