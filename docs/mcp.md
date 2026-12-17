# Asking from an MCP client

`cab-assistant mcp` is an MCP server on stdio. It gives an agent that cab does not run, such
as Claude Code or Codex, five tools: `cab_ask` asks you a decision, which shows in Today
named by the credential that asked it, `cab_wait` waits for your answer, `cab_withdraw`
takes back a decision that no longer matters, `cab_list_open` lists the decisions it has
asked, and `cab_next_check_in` says when you next check in. An agent ends its turn after
`cab_ask` rather than waiting; see [Waiting](#waiting). It is a client
of the [outside decision routes](design/assistant-api.md#outside-decisions), like
[`cab-assistant ask`](ask.md), and follows the same rules.

```
cab-assistant mcp [--url URL] [--token-file FILE]
```

## Credential and address

In the web app, Settings › Connected agents issues a `read` or `read-write` credential and
shows its token once, with a suggested token file and, for `read-write`, the Claude Code and
Codex setup below for it; save the token to that file, readable only by you. Settings also
lists credentials and revokes them. From the command line,
`cab-assistant init --connect claude,codex` (or one of them) sets up a credential for each
client in a token file and prints the setup below with its path; see
[init](init.md#what-it-does). The credential expires after 90 days, like any
`credential issue`, and a re-run keeps the token file: to replace it, revoke the credential,
delete the file and run init again. To do it by hand, issue a `read-write` credential for the
agent straight into a file only you can read, so the token is never shown; `set -C` keeps
an existing token file:

```sh
(umask 077; set -C; mkdir -p ~/.cab-assistant/tokens &&
  cab-assistant credential issue --name "Claude Code" --scope read-write \
    > ~/.cab-assistant/tokens/claude.token)
```

The name is what Today shows as the decision's source. `mcp` reads the credential from
`CAB_ASSISTANT_TOKEN`, or from the first line of `--token-file FILE`, which wins when both
are set. Keep a token file readable by you only (`chmod 600`). Without a credential, or with
one that holds anything but visible ASCII characters, `mcp` exits 2 with a message on stderr
before serving. A revoked or expired credential is found on the first tool call, which
fails with `credential-invalid`. Neither the tools nor stderr ever show the credential.

The assistant's address is `--url`, else `CAB_ASSISTANT_URL`, else `http://127.0.0.1:8788`.
A plain `http://` address other than loopback makes `mcp` exit 2 before serving; see the rule
in [ask](ask.md).

## Claude Code

Add the server for your user, naming the token file:

```sh
claude mcp add --scope user cab -- cab-assistant mcp --token-file ~/.cab-assistant/tokens/claude.token --url http://127.0.0.1:8788
```

Or check a `.mcp.json` into a project that names a token file, so the credential stays out
of the repository:

```json
{
  "mcpServers": {
    "cab": {
      "command": "cab-assistant",
      "args": ["mcp", "--token-file", "/Users/you/.config/cab/claude-token"]
    }
  }
}
```

## Codex

Add the server to `~/.codex/config.toml`:

```toml
[mcp_servers.cab]
command = "cab-assistant"
args = ["mcp", "--token-file", "/Users/you/.config/cab/codex-token"]
tool_timeout_sec = 120
```

Codex stops a tool call after `tool_timeout_sec`, 60 seconds by default. Keep `cab_wait`'s
`timeoutSeconds` below it. `codex exec` rejects tool approval requests, so for
non-interactive runs also set `default_tools_approval_mode = "approve"` on the server.

## Tools

### `cab_ask`

Asks a decision and returns at once; it does not wait for the answer. The agent should end
its turn after asking.

| Field                | Meaning                                                                    |
| -------------------- | -------------------------------------------------------------------------- |
| `question`           | The headline: one line of at most 120 characters, with no identifiers such as UUIDs or SHAs. |
| `context`            | The detail you need to decide.                                             |
| `options`            | `[{label, effect}]`: each choice's label, at most 80 characters, and what choosing it causes. Without options you answer in free text. |
| `recommended`        | The label of the option the agent recommends.                              |
| `deadline`           | ISO 8601 time with a UTC offset, such as `2026-12-16T17:00:00Z`.           |
| `preparationMinutes` | 0 to 10080, needs `deadline`: how long before it you need to act.          |
| `expiresAt`          | ISO 8601 time with a UTC offset, later than now and no earlier than `deadline`: from then the decision is withdrawn unanswered and leaves Today. |
| `subject`            | Groups the decision with this credential's earlier one with the same subject; never shown. |
| `threadId`           | Puts the decision in that thread.                                          |
| `commandId`          | A UUID keying the request. Without it, the server makes one.               |
| `source`             | Where the agent asks from, so Today can open it: `{app: "t3", environmentId, threadId}`, `{app: "github", url}` or `{app: "web", url, replyWebhook?}`. URLs are `https:`; a `web` one may be loopback `http:`. The server's credential must list the app, or the ask is refused with `source-not-allowed`; see [the source](ask.md#the-source). |
| `evidence`           | What the agent checked, at most 8 items shown with the decision: `{kind: "fact", label, value, status?: "ok"\|"warn"\|"fail", checkedAt?}` or `{kind: "source", label, url?, quote?}`. An invalid item is an error result and nothing is asked; a secret in it is refused by the assistant. |

The result is the decision as the API returns it, as JSON text:

```json
{"apiVersion":1,"decision":{"id":"…","threadId":"…","status":"open","form":{…},"answers":null,"outside":{"credentialId":"…","name":"Claude Code"},…}}
```

`decision.id` is what `cab_wait` takes. A refused ask is an error result naming the reason,
such as `invalid-input: Review the request fields.`. When the outcome is unknown (the
assistant could not be reached, or failed), the error ends `retry with commandId ID`:
calling `cab_ask` again with that `commandId` and the same fields records the decision
only once.

### `cab_wait`

| Field            | Meaning                                                            |
| ---------------- | ------------------------------------------------------------------ |
| `id`             | `decision.id` from `cab_ask`.                                      |
| `timeoutSeconds` | How long to wait, up to 3600; 50 by default.                       |

It reads the decision every 2 seconds until it is no longer open, or until the timeout
passes, and returns `{"apiVersion":1,"decision":{…},"timedOut":false|true}` as JSON text.

- `decision.status` is `answered`, `dismissed` or `withdrawn` once settled. The answer is
  in `decision.answers.answer`: `{"optionIds": ["LABEL"], "text": ""}` for a choice, or
  `{"optionIds": [], "text": "…"}` for free text.
- `timedOut: true` means the decision is still open, or could not be read in time; a
  snoozed decision stays open. The result adds a line telling the agent to call `cab_wait`
  again with the same id.
- While waiting it retries when the assistant cannot be reached, answers 502, 503 or 504,
  or its reply is cut off mid-read, so a wait survives a restart. Any other failure, such as
  a revoked credential, is an error result.

### `cab_withdraw`

| Field        | Meaning                                                                    |
| ------------ | -------------------------------------------------------------------------- |
| `decisionId` | `decision.id` from `cab_ask`.                                              |
| `reason`     | Optional: why, one line of at most 200 characters, shown to you with the decision. A secret in it is refused. |
| `commandId`  | A UUID keying the request. Without it, the server makes one.               |

It withdraws an open decision this credential asked, so it leaves Today, and returns
`{"apiVersion":1,"decision":{…}}` as JSON text. A decision you already answered or dismissed,
or one already withdrawn or expired, comes back as it stands: check `decision.status`, since
you may have answered first. A decision this credential did not ask is a `not-found` error
result. When the outcome is unknown, the error ends `retry with commandId ID`, as for
`cab_ask`.

### `cab_list_open`

| Field            | Meaning                                                                |
| ---------------- | ---------------------------------------------------------------------- |
| `subject`        | Optional: only decisions asked with this `subject`.                    |
| `threadId`       | Optional: only decisions in this thread.                               |
| `limit`          | Optional: at most this many, 1 to 100; default 50.                     |
| `includeSettled` | Optional: also list answered, dismissed and withdrawn decisions; default false. |

It lists the decisions this credential asked, newest first, and returns
`{"apiVersion":1,"decisions":[…],"hasMore":B}` as JSON text; `hasMore` is true when more
match than `limit`. Without `includeSettled`, only decisions still open (snoozed ones
included) are listed, so after a restart or a lost context an agent can find what it is
still waiting on, and wait on or withdraw each. Decisions other credentials or cab tasks asked are never listed. A
`read` credential may list too. A bad field, such as a `threadId` that is not a UUID, is an
`invalid-input` error result.

### `cab_next_check_in`

Takes no arguments. Returns `{"apiVersion":1,"nextCheckInAt":N|null}` as JSON text:
`nextCheckInAt` is when you next check in, in epoch milliseconds, or `null` when no check-in
windows are set. It is read-only and returns nothing else of Today, so an agent can time
its questions without seeing your decisions or threads.

## Waiting

After `cab_ask`, the agent should end its turn. You answer in cab Today, which may take
minutes or hours, and an agent that holds its session open polling `cab_wait` keeps it
running for nothing. When the ask names a T3 source, or a web source with a `replyWebhook`,
cab sends the outcome back to it and so resumes the agent ([replies](ask.md#replies));
otherwise cab does not deliver it. A resumed agent may call `cab_wait` once with the
`decision.id` to read the full answer.

`cab_wait` is for scripts and for answers expected within the call. A script waits in steps:
call `cab_wait` with a timeout below the client's tool-call timeout, and call it again while
`timedOut` is true. Tell an agent how to ask in its instructions, for example: "Ask with
cab_ask, then end your turn. When you are resumed, call cab_wait once with the decision id to
read the answer." For a script that must have the answer first: "Ask with cab_ask, then call
cab_wait until the decision is no longer open."
