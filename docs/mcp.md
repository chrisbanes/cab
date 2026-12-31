# Asking from an MCP client

`cab-assistant mcp` is an MCP server on stdio. It gives an agent that cab does not run, such
as Claude Code, Codex or Antigravity, eleven tools: `cab_ask` asks you a decision, which shows in Today
named by the credential that asked it, `cab_notify` posts a Notice, which asks nothing, `cab_wait` waits for your answer, `cab_update`
changes a decision in place, `cab_withdraw` takes back a decision that no longer matters,
`cab_list_open` lists what it has asked and posted, `cab_next_check_in` says when you next check in, and `cab_add_task`, `cab_update_task`, `cab_may_i` and `cab_list_tasks` keep [repository tasks](#repository-tasks). An agent ends its turn after
`cab_ask` rather than waiting; see [Waiting](#waiting). It is a client
of the [outside decision routes](design/assistant-api.md#outside-decisions), like
[`cab-assistant ask`](ask.md), and follows the same rules.

```
cab-assistant mcp [--url URL] [--token-file FILE]
```

## Connecting a coding agent

```
cab-assistant connect claude|codex|antigravity [--url URL] [--print] [--yes] [--rotate]
                                               [--data-dir DIR]
cab-assistant connect claude|codex|antigravity --url URL --token-stdin [--print] [--yes]
cab-assistant disconnect claude|codex|antigravity [--data-dir DIR]
```

The web app does the same from Settings › Connected agents; see
[From the web app](#from-the-web-app).

`connect` installs cab in a local coding agent: a credential and the agent's `cab` MCP entry,
which carries cab's [guidance](#cab-guidance) as its instructions; Antigravity also gets the
cab skill. It changes only what differs, says what it did or
kept, and never prints the token.

1. **Credential.** A `read-write` credential named `Claude Code`, `Codex` or `Antigravity`
   in `<data dir>/tokens/<client>.token` (mode 0600, directory 0700), the same one
   [init](init.md#what-it-does) sets up. A live one is kept. A missing, expired or revoked
   one is replaced and reported. `--rotate` issues a new one and revokes the old; if that
   revoke fails, the old id stays in `<client>.displaced` beside the token file, and the
   next `connect` or `disconnect` retries it and says so in one line. `connect` lists that
   revoke among its changes, so it needs `--yes` or a confirmation like the rest. A token
   file or journal that cannot be read is reported and kept, and nothing is revoked. A
   replacement keeps the apps its asks may name and the delivery setting of the one it
   replaces. A running agent's `cab-assistant mcp` read its token when it started: after a
   replacement,
   restart the agent or reconnect its cab MCP server.
2. **MCP entry.** cab runs the agent's own command, without a shell:
   `claude mcp add --scope user cab -- cab-assistant mcp --token-file FILE --url URL`,
   `codex mcp add cab -- …` or `agy mcp add cab -- …`. Codex's has no flag for
   `tool_timeout_sec`, so cab then sets `tool_timeout_sec = 120` in the `[mcp_servers.cab]`
   table it just added; that is the only client config cab edits itself, and the rest of
   `config.toml` is kept. An identical, enabled `cab` entry is left alone, read with
   `claude mcp get cab`, `codex mcp get cab --json` or `agy mcp list`; if that read fails,
   connect stops before changing anything. A `cab` entry that differs, or is disabled, is
   replaced (Claude Code's with `claude mcp remove cab --scope user` first). A Claude Code
   `cab` entry outside user scope is left alone: connect stops and says so.
3. **Skill.** For Antigravity, the cab skill is written to
   `~/.gemini/config/skills/cab/SKILL.md`. For Claude Code and Codex nothing is written:
   they read the [instructions](#cab-guidance). A skill an earlier cab wrote there, byte for
   byte, is deleted as a listed change and reported: `~/.claude/skills/cab/SKILL.md` (under
   `CLAUDE_CONFIG_DIR` when it is set) or `~/.codex/skills/cab/SKILL.md` (under `CODEX_HOME`
   when it is set). A `cab` skill there with other content is never overwritten or deleted;
   connect reports it. Nothing is installed in a project, and no `AGENTS.md` is edited.

The address is `--url`, else `http://127.0.0.1:PORT` with the port of the service installed
for the data directory, else 8788.

`connect` lists the changes and asks before making them. When stdin is not a terminal it
applies them only with `--yes`; without it, it prints the setup below, changes nothing and
exits 1. `--print` sets up the credential and prints the setup, even when the agent is already
connected, without running the agent or writing the Antigravity skill; it cannot be combined with
`--rotate`. When the agent's executable is not on `PATH`, connect prints the setup,
changes nothing and exits 1.

`disconnect` undoes it: it runs the agent's `mcp remove cab`, deletes the cab skill only
if its content is still what cab writes, revokes the credential and deletes its token
file. Each step says what it did or skipped, and a failed step does not stop the next; a
piece already gone is not an error, and a Claude Code `cab` entry outside user scope is
left alone. When the agent's executable is not on `PATH`, its entry cannot be removed:
disconnect still removes the skill and the credential, and exits 1. A cab
skill written by an older version of cab, whose text has changed since, counts as not
cab's and is left in place.

`--url` takes an `http:` or `https:` address, under the same rule as `mcp`'s.

`--token-stdin` connects an agent on a machine other than cab's, with a token from
Settings: it reads the token with a masked prompt, or from stdin when piped, saves it to
`<data dir>/tokens/<client>.token` (mode 0600) in place of issuing a credential, and then
adds the MCP entry, pointed at `--url`, and handles the skill as usual. It needs `--url`, cannot be
combined with `--rotate`, and never opens or creates a cab database. Piped, it changes
nothing without `--yes`, unless `--print` is given: `--print` saves the token and prints the
setup, as it sets up the credential without `--token-stdin`. When the agent's executable is
not on `PATH`, nothing is saved, and connect says to run it again with the same `--url` and
`--token-stdin` and give it the token again. On a machine with no cab database (no
`<data dir>/assistant.sqlite`), `disconnect` deletes the token file without revoking
anything; revoke the credential in Settings.

Exit codes: 0 done or declined; 1 a failure, an agent not on `PATH`, or a run without a
terminal and without `--yes`; 2 a usage error, such as a connect option given to
`disconnect` or `--token-stdin` input that is not a cab token; 130 cancelled.

### From the web app

Settings › Connected agents › **Connect agent** takes Claude Code, Codex or Antigravity
and where it runs:

- **This machine**, where cab runs. A confirmation names the agent's command and what it
  changes: its `cab` MCP entry, its token file, and its cab skill (written for Antigravity,
  deleted for Claude Code and Codex when an earlier cab wrote it). On confirm, the service
  runs connect's steps above as the user it runs as, with no further prompt, and shows
  each step done or skipped. The entry points at the service's own loopback address,
  `http://127.0.0.1:PORT`. A live credential is kept; a replacement is issued only when one
  is needed. When the agent's executable is not on the service's `PATH`, nothing changes and
  Settings shows the `cab-assistant connect <client>` command to run instead, with the
  service's `--url` and `--data-dir`; a step that fails shows the same command to finish.
- **Another machine.** Settings issues a `read-write` credential named for the agent and
  shows its token once, with `cab-assistant connect <client> --url <this page's origin>
  --token-stdin` to run on that machine and paste the token into. When the page is on a
  loopback origin, which another machine cannot reach, Settings says to use an address of
  cab that machine can reach, or a tunnel. Only one credential is issued at a time, so one
  token never replaces another not yet copied.

Each credential shows its state from the credential alone, since cab cannot see an
agent's config: Connected (live and used, with when it was last used), Never used, Expired
or Revoked. For its last 14 days, a live one reads "Expires in N days" instead, used or not,
and "Expires today" on the last. To replace an agent's key on this machine, **Revoke** it and
use **Connect agent**, which keeps its sources and delivery; for another machine,
**Disconnect** it and connect it again, which does not carry over the old key's sources or
delivery setting. **Disconnect** on a connection on this machine confirms, then runs
`disconnect`'s steps there, for the credential the page showed: if the agent's token file
now holds another, nothing changes and Settings asks to check the list. When the agent's
executable is not on the service's `PATH`, it changes nothing and shows the command, and
**Revoke** beside it still revokes the credential; a step that fails shows the command to
finish. On another machine's connection, a `read-write` credential named for the agent,
Disconnect revokes the credential after a confirmation and shows
`cab-assistant disconnect <client>` to run on that machine.

The host routes, `POST /api/assistant/v1/host-connections/connect` and `…/disconnect`,
serve a signed-in browser session with its CSRF token only, like every Settings change;
a bearer credential is refused. Their body is `{"client": "claude" | "codex" |
"antigravity"}`, and disconnect's also the `credentialId` the page showed, which is only
compared with the token file's: no other value reaches a command line. Any signed-in
session may use them; the confirmation is the only other gate. If the session ends while
one runs, the work it started finishes and the page is signed out: sign in again and check
the list before trying again.

### cab guidance

The guidance tells an agent when and how to use the tools, from one source in the package,
[`assistant/skills/cab/SKILL.md`](../assistant/skills/cab/SKILL.md). `cab-assistant mcp`
serves it to every client as the MCP server's `instructions`: line 1 is the skill's
description, a single-line trigger of at most 250 characters (all Codex shows before it loads
the tools), then a blank line and the skill's body; the whole text stays under 4096
characters, where Claude Code cuts it. Claude Code and Codex use it without anything
installed. Antigravity is expected to read the instructions only on demand, so it also gets
the cab skill, written by `connect` and removed by `disconnect` (which removes a cab-written
skill for every client, so older installs are cleaned up). It says: ask only when waiting
costs you more than the question does, name the app it asks from as `source`, word each
option as the action it takes, say what the question blocks only when it does, end its turn after
`cab_ask`, and post a Notice with `cab_notify`
only for a status or result worth seeing that needs no answer. A credential names no
source app until you allow one ([the source](ask.md#the-source)), so until then the
guidance's asks fall back to asking without a source.

### Repository skills

Two more skills ship in the package for [repository tasks](#repository-tasks):
[`cab-lead`](../assistant/skills/cab-lead/SKILL.md) for the thread that leads a repository, and
[`cab-task`](../assistant/skills/cab-task/SKILL.md) for one that does a task. They cover GitHub and
T3 Code only. `connect` installs neither. Both come in one plugin, `cab`, from this repository's
marketplace. In Claude Code:

```sh
claude plugin marketplace add chrisbanes/cab   # or /plugin marketplace add chrisbanes/cab
claude plugin install cab@cab                  # or /plugin install cab@cab
```

Claude Code may warn that the plugin's packages were not installed; the warning is harmless,
because the skills need no packages.

In Codex:

```sh
codex plugin marketplace add chrisbanes/cab
codex plugin add cab@cab
```

The skills are listed as `cab:cab-lead` and `cab:cab-task`. Remove any copies or links of
`cab-lead` and `cab-task` that you made by hand in `~/.claude/skills/` or `~/.codex/skills/`.

The marketplace follows `main`, so the skills can be newer than the `cab-assistant` you run.
To update them, run these commands, then restart the agent:

```sh
# Claude Code
claude plugin marketplace update cab
claude plugin update cab@cab

# Codex
codex plugin marketplace upgrade cab
```

## Credential and address

In the web app, Settings › Connected agents connects an agent
([from the web app](#from-the-web-app)), or issues a `read` or `read-write` credential and
shows its token once, with a suggested token file and, for `read-write`, the Claude Code and
Codex setup below for it; save the token to that file, readable only by you. Settings also
lists credentials with their state and revokes them. From the command line,
[`cab-assistant connect`](#connecting-a-coding-agent) sets up the credential, the entry and
the Antigravity skill; `init --connect` does the same. The credential expires after 90 days, like any
`credential issue`; run connect again to replace an expired or revoked one. To do it by
hand, issue a `read-write` credential for the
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

## Antigravity

Add the server for your user:

```sh
agy mcp add cab -- cab-assistant mcp --token-file ~/.cab-assistant/tokens/antigravity.token --url http://127.0.0.1:8788
```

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
| `approvesMerge`      | With `task`: the label of the one option that approves its merge ([task control](design/assistant-api.md#task-control)). |
| `deadline`           | ISO 8601 time with a UTC offset, such as `2026-12-16T17:00:00Z`.           |
| `preparationMinutes` | 0 to 10080, needs `deadline`: how long before it you need to act.          |
| `expiresAt`          | ISO 8601 time with a UTC offset, later than now and no earlier than `deadline`: from then the decision is withdrawn unanswered and leaves Today. |
| `subject`            | Groups the decision with this credential's earlier one with the same subject; never shown. |
| `threadId`           | Puts the decision in that thread.                                          |
| `commandId`          | A UUID keying the request. Without it, the server makes one.               |
| `source`             | Where the agent asks from, so Today can open it: `{app: "t3", environmentId, threadId}`, `{app: "github", url}` or `{app: "web", url, replyWebhook?}`. URLs are `https:`; a `web` one may be loopback `http:`. The server's credential must list the app, or the ask is refused with `source-not-allowed`; see [the source](ask.md#the-source). |
| `task`               | The id of the [repository task](#repository-tasks) it is about; left out for a question about none. |
| `evidence`           | What the agent checked, at most 8 items shown with the decision: `{kind: "fact", label, value, status?: "ok"\|"warn"\|"fail", checkedAt?}` or `{kind: "source", label, url?, quote?}`. The first four facts, in order, are what Today shows collapsed. An invalid item is an error result and nothing is asked; a secret in it is refused by the assistant. |
| `stopped`            | Why the agent cannot continue at all without the answer: one line of at most 200 characters. Shown as its own words, labelled "Stopped"; lists the question under Stopped on you. |
| `holdsUp`            | What waits on the answer: 1 to 5 items, each one line of at most 120 characters. Shown as its own words, labelled "Holds up"; lists the question under Holding up work. Neither field changes whether or when an alert is sent; see [what a question blocks](design/assistant-api.md#what-a-question-blocks). |

The result is the decision as JSON text: what the API returns, without `taskId`, the ID of
cab's own internal task. No tool here returns it. A decision about a repository task has that
task's ID as `repositoryTask.id`, when cab can show the repository task.

```json
{"apiVersion":1,"decision":{"id":"…","threadId":"…","status":"open","form":{…},"answers":null,"outside":{"credentialId":"…","name":"Claude Code"},…}}
```

`decision.id` is what `cab_wait` takes. A refused ask is an error result naming the reason,
such as `invalid-input: Review the request fields.`. When the outcome is unknown (the
assistant could not be reached, or failed), the error ends `retry with commandId ID`:
calling `cab_ask` again with that `commandId` and the same fields records the decision
only once.

### `cab_notify`

| Field        | Meaning                                                                    |
| ------------ | -------------------------------------------------------------------------- |
| `notice`     | The headline, under `cab_ask`'s rules for `question`.                      |
| `context`    | Optional: the detail.                                                      |
| `evidence`   | Optional: as `cab_ask` takes it.                                           |
| `expiresAt`  | Optional: ISO 8601 time with a UTC offset, later than now and at most 7 days ahead; 24 hours from now by default. From then it leaves Today. |
| `decisionId` | Optional: `decision.id` of an open Notice this credential posted, to replace its content in place. |
| `subject`, `threadId`, `source` | Optional: as `cab_ask` takes them, except that `source` takes no `replyWebhook`. An update keeps them, so they are refused with `decisionId`. |
| `commandId`  | A UUID keying the request. Without it, the server makes one.               |

It posts a Notice, a card that asks nothing, and returns `{"apiVersion":1,"decision":{…}}` as JSON
text, with `kind` `notice`. The Notice shows in Today at once, or waits behind the "N new"
button while the list is open, never alerts you and takes only a
dismissal; nothing is sent back to the agent when you dismiss it or it expires, so there is nothing
to wait for. `question`, `options`, `recommended`, `deadline`, `preparationMinutes`, `stopped` and
`holdsUp` are refused.
With `decisionId` it replaces the whole Notice, so a field left out is cleared and `expiresAt`
starts again at 24 hours; a decision, or a Notice already dismissed, withdrawn or expired, is an
error result saying so. `cab_withdraw` takes a Notice back, and `cab_list_open` lists it. When the
outcome is unknown, the error ends `retry with commandId ID`, as for `cab_ask`. See
[notices](ask.md#notices).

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

### `cab_update`

| Field        | Meaning                                                                    |
| ------------ | -------------------------------------------------------------------------- |
| `decisionId` | `decision.id` from `cab_ask`.                                              |
| `question`, `context`, `options`, `recommended`, `approvesMerge`, `deadline`, `preparationMinutes`, `expiresAt`, `evidence`, `stopped`, `holdsUp` | The whole question again, as `cab_ask` takes it. One left out is cleared. |
| `commandId`  | A UUID keying the request. Without it, the server makes one.               |

It replaces the content of an open decision this credential asked, so its card in Today changes
in place instead of a second card appearing, and returns `{"apiVersion":1,"decision":{…}}` as
JSON text. The thread, subject and source stay. A decision already answered, dismissed, withdrawn
or expired is a `conflict` error result saying which: ask a new one with `cab_ask`. One whose
source app the credential may no longer name is `source-not-allowed`. To undo an
update, send another with the earlier content. A decision this credential did not ask is a
`not-found` error result, and a Notice is refused: update it with `cab_notify`. When the outcome is
unknown, the error ends `retry with commandId ID`, as for `cab_ask`. See [updating](ask.md#updating) for alerts and answers in progress.

### `cab_withdraw`

| Field        | Meaning                                                                    |
| ------------ | -------------------------------------------------------------------------- |
| `decisionId` | `decision.id` from `cab_ask` or `cab_notify`.                              |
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

It lists the decisions this credential asked and the Notices it posted, newest first, and returns
`{"apiVersion":1,"decisions":[…],"hasMore":B}` as JSON text; `hasMore` is true when more
match than `limit`. Without `includeSettled`, only decisions still open (snoozed ones
included) are listed, so after a restart or a lost context an agent can find what it is
still waiting on, and wait on, update or withdraw each. Decisions other credentials or cab tasks asked are never listed. A
`read` credential may list too. A bad field, such as a `threadId` that is not a UUID, is an
`invalid-input` error result.

### `cab_next_check_in`

Takes no arguments. Returns `{"apiVersion":1,"nextCheckInAt":N|null}` as JSON text:
`nextCheckInAt` is when you next check in, in epoch milliseconds, or `null` when no check-in
windows are set. It is read-only and returns nothing else of Today, so an agent can time
its questions without seeing your decisions or threads.

### Repository tasks

These keep the record of an agent's work in a repository you added in Settings › Repositories or
with `cab-assistant repository add` on the cab machine.
cab stores what agents report and runs nothing. The rules, fields and what cab checks for itself are
in [assistant API v1](design/assistant-api.md#repositories). No tool or credential adds a repository,
or changes its lead, slots or merge setting.

| Tool              | Takes                                                                    |
| ----------------- | ------------------------------------------------------------------------ |
| `cab_add_task`    | `repository` (`owner/repo`) and `title`, with optional `stage` (`queued` by default), `note`, `issue`, `pr`, `waitsFor`, `files`, `thread` and `commandId`. |
| `cab_update_task` | `id`, and only the fields that changed; `null` clears `note`, `issue`, `pr` or `thread`. |
| `cab_may_i`       | `id` and `action` (`start` or `merge`), with `approval`, the id of a question answered with the option its `approvesMerge` named. |
| `cab_list_tasks`  | `repository`.                                                            |

`cab_may_i` returns `{"apiVersion":1,"allowed":…,"reasons":[…]}`; its
[reasons](design/assistant-api.md#task-control) are what cab refuses a start or a merge for. An
agent calls it right before each, and treats an error or no reply as a no; work under way goes on.

`cab_add_task` and `cab_update_task` return `{"apiVersion":1,"task":{…}}`. `cab_list_tasks` returns
`{"apiVersion":1,"repository":{…},"questions":[…],"yourThread":…}`: the repository's settings and
lead, its unfinished tasks and those finished in the last 7 days, and the questions about them with
your answers, so an agent that lost its context can carry on from it alone. It gives the last 10
history entries of each unfinished task and none of a finished one.

`T3CODE_THREAD_ID`, which T3 Code sets in an agent's environment, tells the server which thread calls.
It is recorded with each change, and returned as `yourThread`. When `thread` is left out, a task under
way that has none takes the calling thread, unless that thread is the repository's lead. When a client
does not pass the variable on, `yourThread` comes back null and the agent passes its own thread id as
the optional `yourThread` argument, which the add, update and list tools take. The variable wins when both are given.
cab does not check a thread the agent names.

## Waiting

After `cab_ask`, the agent should end its turn. You answer in cab Today, which may take
minutes or hours, and an agent that holds its session open polling `cab_wait` keeps it
running for nothing. When the ask names a T3 source, or a web source with a `replyWebhook`,
cab sends the outcome back to it and so resumes the agent ([replies](ask.md#replies));
otherwise cab does not deliver it. A resumed agent may call `cab_wait` once with the
`decision.id` to read the full answer.

`cab_wait` is for scripts and for answers expected within the call. A script waits in steps:
call `cab_wait` with a timeout below the client's tool-call timeout, and call it again while
`timedOut` is true. The [cab guidance](#cab-guidance) tells an agent to end its turn. To tell
it yourself, put it in its instructions, for example: "Ask with
cab_ask, then end your turn. When you are resumed, call cab_wait once with the decision id to
read the answer." For a script that must have the answer first: "Ask with cab_ask, then call
cab_wait until the decision is no longer open."
