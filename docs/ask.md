# Asking from outside cab

`cab-assistant ask` lets a script or an agent that cab does not run ask you a decision. The
decision shows in Today, named by the credential that asked it, and the command can wait for
your answer. It is a client of the [outside decision routes](design/assistant-api.md#outside-decisions)
([ADR-1044](adr/1044-outside-decisions.md)). An agent that speaks MCP can use
[`cab-assistant mcp`](mcp.md) instead.

```
cab-assistant ask QUESTION [--context TEXT] [--option "LABEL=WHAT CHOOSING IT CAUSES"]...
                  [--fact "LABEL=VALUE"]... [--source "LABEL=URL"]... [--evidence JSON]...
                  [--recommended LABEL] [--deadline ISO] [--preparation-minutes N]
                  [--subject TEXT] [--thread ID] [--command-id UUID]
                  [--from t3:ENV/THREAD|github:URL|web:URL [--reply-webhook URL]]
                  [--wait [--timeout SECONDS]] [--url URL] [--token-file FILE]
cab-assistant ask --wait --id DECISION_ID [--timeout SECONDS] [--url URL] [--token-file FILE]
```

## Credential and address

Issue a `read-write` credential for the asker:

```sh
cab-assistant credential issue --name "Build bot" --scope read-write
```

To let its asks name a [source](#the-source), list each app it may name with `--app`
(repeatable: `t3`, `github`, `web`), such as `--app t3`. A credential lists none by default, and
one whose apps list is empty asks without a source. Settings › Connected agents shows
each credential's apps and changes an active one's in place, widening or narrowing them
without a new token.

Each credential also has a delivery setting, changed in place on its row in Settings ›
Connected agents without a new token. **Time-Sensitive allowed**, the default for every
credential, lets an ask at risk of missing its deadline send a push alert. **Scheduled
Summary** never push-alerts: its asks wait in Today for your next check-in. **Muted** never
alerts either. Under every setting the asks still show in Today. Switching a credential back
to Time-Sensitive allowed alerts an ask of it that is still open and at risk. Each row also
counts that credential's interruptions: the decisions it asked that sent an alert, how many
of those were answered, dismissed or snoozed (these overlap: an ask snoozed and then
answered counts in both), and a signal-to-noise figure of answered to alerted.

`ask` reads it from `CAB_ASSISTANT_TOKEN`, or from the first line of `--token-file FILE`,
which wins when both are set. There is no option that takes the credential itself, because
it would show in the process list and shell history. `ask` never prints the credential.
Without one, or with one that holds anything but visible ASCII characters (such as a stray
line break), `ask` exits 2 before sending any request.

The assistant's address is `--url`, else `CAB_ASSISTANT_URL`, else `http://127.0.0.1:8788`.
A plain `http://` address is accepted only on loopback (`127.0.0.1`, `localhost`, `[::1]`),
because the credential would otherwise cross the network unencrypted: `ask` and `mcp` refuse
any other one with a usage error before sending a request. Reach a remote assistant over
`https://`, such as the address `tailscale serve` gives. A redirect is not followed; it fails
the request.

## The question

- `QUESTION` is the headline: one line of at most 120 characters, with no identifiers such as
  UUIDs or SHAs. Put the detail in `--context`.
- Without `--option`, you answer in free text.
- Each `--option "LABEL=WHAT CHOOSING IT CAUSES"` adds a choice; the question becomes a
  single choice. The text before the first `=` is the label, at most 80 characters, so a label
  cannot contain `=`; the text after says what choosing it causes. A missing `=` or an empty
  label or consequence is a usage error. `--recommended LABEL` marks one option as recommended.
- Evidence is what you checked before asking, shown with the decision (at most 8 items; display
  text only, cab fetches nothing). `--fact "LABEL=VALUE"` adds a fact and
  `--source "LABEL=URL"` a source with an http(s) link; both split at the first `=`, so a value
  or link may contain `=`. For a fact's `status` (`ok`, `warn`, `fail`) or `checkedAt`, or a
  source's `quote`, use `--evidence JSON`: one evidence item, or an array of them, such as
  `--evidence '{"kind":"fact","label":"Tests","value":"412 passed","status":"ok"}'`. The three
  flags repeat and mix; items keep command-line order. Malformed JSON, a missing `=`, an empty
  side, or an item the evidence rules refuse is a usage error naming the problem and the field,
  such as `evidence.0.url`, before any request. Evidence applies to a new question only, not
  `--wait --id`. The assistant checks it again, and refuses a secret in it.
- `--deadline` is an ISO 8601 time with a UTC offset, such as `2026-12-16T17:00:00Z`.
  `--preparation-minutes` (0 to 10080, needs `--deadline`) is how long before the deadline
  you need to act.
- `--expires` is an ISO 8601 time with a UTC offset, later than now and no earlier than
  `--deadline`: from then the decision is withdrawn unanswered and leaves Today, and a wait
  ends with exit code 3.
- `--thread ID` puts the decision in that thread. Otherwise `--subject TEXT` groups it with
  this credential's earlier decision with the same subject; else it starts a new thread
  titled from the question. The subject is never shown.
- `--command-id UUID` keys the request. Without it, `ask` makes one, and every retry within
  one run uses the same key. When an ask fails without a clear outcome, `ask` prints
  `retry with --command-id ID`: rerunning with that key and the same arguments records it
  only once. A rerun that changes any field, including a `--deadline` computed afresh, is
  refused as `conflict`.

The assistant checks everything else. A refusal prints `invalid-input: Review the request
fields.`, followed by the names of the fields when the request's shape is wrong, such as
`(deadline)`. A question its headline rules refuse names no field.

## The source

`--from` names where the question was asked, so Today can open it. The credential must list
its app, or the ask is refused with `source-not-allowed`, naming the app and the fix:
`This credential may not name t3 as a source. Let it name t3 in cab's Settings › Connected agents.` Without
`--from` the decision has no source.

- `--from t3:ENVIRONMENT/THREAD`: a T3 Code thread, by its environment and thread ids as T3 writes
  them (letters, digits, `.`, `_`, `:`, `%` and `-`). The card opens it in the T3 app (`t3-thread://v2/ENV/THREAD`) on a Mac.
  On an iPhone or iPad it opens T3's web address for the thread when `config.json` sets
  `sources.t3.webUrl` (the `https://` origin T3 serves, such as its `tailscale serve`
  address); otherwise the card says there is no link back to T3 Code on that device.
- `--from github:URL`: an `https://` GitHub address, opened as is on every device.
- `--from web:URL`: any `https://` page, or `http://` on loopback (`127.0.0.1`, `localhost`,
  `[::1]`). `--reply-webhook URL` (same rule) is stored with it for reply delivery, which is
  not built yet; it is never shown or returned.

A malformed `--from` or `--reply-webhook` is a usage error before any request. The assistant
refuses a secret in a source as it does in the question.

## Output

`ask` prints the decision as one line of JSON, as the API returns it:

```json
{"apiVersion":1,"decision":{"id":"…","threadId":"…","status":"open","form":{…},"answers":null,"outside":{"credentialId":"…","name":"Build bot"},…}}
```

`decision.id` names the decision. When it is answered, `decision.answers` holds the answer
by question: `answer` for a question asked through `ask`, as
`{"answer": {"optionIds": ["LABEL"], "text": ""}}` for a choice, or
`{"answer": {"optionIds": [], "text": "…"}}` for free text. A plain question without
`--context` or `--option` is stored as a `plain` decision, with `form: null`; its answer is
under `answer` too.

## When you next check in

`ask` has no mode for it. A script reads `nextCheckInAt` from Today with the same credential
(either scope works); it is epoch milliseconds, or `null` when no check-in windows are set:

```sh
curl -s -H "Authorization: Bearer $CAB_ASSISTANT_TOKEN" \
  "${CAB_ASSISTANT_URL:-http://127.0.0.1:8788}/api/assistant/v1/today" | jq .nextCheckInAt
```

An MCP agent calls [`cab_next_check_in`](mcp.md#cab_next_check_in) instead.

## Waiting

An agent should end its turn after asking, not wait. You answer in cab Today, and an agent
that holds its session open polling `--wait` keeps it running for nothing. cab does not yet
deliver your answer back to the agent; where the asking app can be replied to, cab is planned
to resume the agent with the answer. When it is resumed, the agent runs
`ask --wait --id DECISION_ID` once to read the answer. `--wait` is for scripts and for
answers expected within the call.

With `--wait`, `ask` reads the decision every 2 seconds until it is no longer open, then
prints it. A snoozed decision stays open, so waiting continues. `--timeout SECONDS` limits
the wait; there is no limit by default. While waiting, `ask` retries when the assistant
cannot be reached, answers 502, 503 or 504, or its reply is cut off mid-read, so it
survives a restart. Any other failure, such as a revoked credential, stops it.

`ask --wait --id DECISION_ID` resumes waiting on a decision this credential asked, such as
after a timeout.

## Withdrawing

`ask --withdraw --id DECISION_ID [--reason TEXT] [--command-id UUID]` withdraws a decision
this credential asked that no longer matters, so it leaves Today, and prints it. `--reason`
is one line of at most 200 characters, shown with the decision; a secret in it is refused.
A decision already answered, dismissed, withdrawn or expired is printed as it stands, so
check `decision.status`. `--command-id` keys the request as it does for an ask; without it
`ask` makes one, and an unclear outcome prints `retry with --command-id ID`. It takes no
question, `--wait` or other question flags.

## Listing

`ask --list [--subject TEXT] [--thread ID] [--limit N] [--all]` prints the decisions this
credential asked, newest first, as `{"apiVersion":1,"decisions":[…],"hasMore":B}`; `hasMore`
is true when more match than `--limit` (1 to 100, default 50). Without `--all`, only
decisions still open (snoozed ones included) are listed. `--subject` and `--thread` keep
only those asked with that subject or now in that thread. Decisions other credentials or cab tasks asked are
never listed, and a `read` credential may list too. It takes no question, `--id`, `--wait`,
`--withdraw` or other question flags, and `--all` and `--limit` need `--list`.

## Exit codes

| Code | Meaning                                                                       |
| ---- | ----------------------------------------------------------------------------- |
| 0    | Asked (without `--wait`), answered, withdrawn with `--withdraw`, or listed with `--list`. |
| 1    | Error: unreachable, refused by the assistant, or a bad reply. An ask still unrecorded when `--timeout` passes is an error too. |
| 2    | Usage: a missing or malformed credential, or a wrong option.                  |
| 3    | Dismissed or withdrawn.                                                       |
| 4    | `--timeout` passed before the asked decision was settled. The last read, if any, is printed. |

## Example

A deploy script that waits for a go-ahead:

```sh
#!/bin/sh
out=$(cab-assistant ask "Deploy 4.2 to production?" \
  --token-file ~/.config/deploy-bot/cab-token \
  --context "Staging has run clean for two days." \
  --option "Deploy=Ships 4.2 to every user now" \
  --option "Wait=Keeps 4.1 live until tomorrow" \
  --recommended Deploy \
  --subject "Release 4.2" \
  --wait --timeout 3600)
case $? in
  0) choice=$(printf '%s' "$out" | jq -r '.decision.answers.answer.optionIds[0]') ;;
  3) echo "Dismissed"; exit 1 ;;
  4) echo "No answer within an hour"; exit 1 ;;
  *) exit 1 ;;
esac
[ "$choice" = Deploy ] && ./deploy.sh
```
