# Network allowlist for agent runs, live, 15 December 2026

Bounded live check of the operator network allowlist
([#2128](https://github.com/chrisbanes/cab/issues/2128)). The real `cab-assistant` service
(`dist/assistant/server/cli.js serve`) ran on a temporary data directory on
`127.0.0.1:8799`, driven through the API with a bearer credential. Each check ran from a
build of these cab commits:

- `07001473d`: checks 1 (the main agent's tools) and 2 and 4 (Codex), and the first attempts
  at check 3, which found WebFetch missing from the turn's tools; `869ece4e6` fixed that.
- `869ece4e6` (built from its source before it was committed): checks 1 (the subagents),
  3 and 5, the settings checks (through the SDK with that build's options), and the FPL
  gate's watch run and sandboxed runs.
- `869ece4e6`'s build, with `dca87386e` (docs only after it) checked out: the FPL gate with
  the updated skill.
- The `onFailure: "block"` check ran a standalone SDK script against Claude Code, not a cab
  build; cab adopts the option in `f91d8ceda`.
- `904e46fd0` (code identical to `f91d8ceda`, where WebFetch's hook has its own matcher): the
  final-build checks below.

Runtimes:
Claude Code 2.1.346 through the Agent SDK, and Codex CLI 0.177.4 with model `gpt-6-luna`
(the service user's default Codex model, `gpt-6.2-sol`, is refused for a ChatGPT account,
with or without this change). Agent credentials came from the service user's existing
sign-ins. Each check asked the agent to run the command or tool once and quote the result.

## Outcome

The allowlist holds on both runtimes: Claude reaches a listed host through its sandbox and
WebFetch and nothing else, and Codex stays offline whatever the list holds.

**The FPL gate runs unmodified on cab with the updated skill.** On Claude Code 2.1.346,
through its sandbox proxy, the earlier gate's Python `urllib` download of FPL's 1.8 MB
response ended short of its `Content-Length` with `IncompleteRead` in 3 of 3 runs, while
`curl` received the whole response in 2 of 2 runs and WebFetch received it whole; outside
the sandbox that script passed in 3 of 3 runs. The skill's gate now downloads with `curl`
([#2134](https://github.com/chrisbanes/cab/issues/2134)); with it, the gate passed in 3 of 3
Claude watch runs.

## Checks

| # | Configuration | Check | Result |
| - | - | - | - |
| 1 | Claude, no list | `curl` FPL `bootstrap-static` | exit 56, `CONNECT tunnel failed, response 403`; sandbox `deny network-outbound fantasy.premierleague.com:443` |
| 1 | Claude, no list | WebFetch, WebSearch | neither tool offered; no `web-fetch` subagent offered; a `general-purpose` subagent reported "I have no WebFetch tool" |
| 2 | Codex, no list | `curl` FPL | exit 6, `Could not resolve host: fantasy.premierleague.com`; no web search tool |
| 3 | Claude, `fantasy.premierleague.com`, `httpbin.org` | `curl` FPL | exit 0, `200` |
| 3 | same | WebFetch FPL, through the `web-fetch` subagent | HTTP 200, `application/json`, 1,833,152 characters; first event id 1, "Gameweek 1" |
| 3 | same | `curl https://example.com/` | exit 56, `CONNECT tunnel failed, response 403`; sandbox `deny network-outbound example.com:443` |
| 3 | same | WebFetch `https://example.com/` | refused by cab's hook: `WebFetch is limited to fantasy.premierleague.com, httpbin.org.` |
| 3 | same | WebFetch `httpbin.org/redirect-to?url=https://example.com/` | `REDIRECT DETECTED`, 302 to `https://example.com/`, not followed |
| 3 | same | WebSearch | not offered to the agent or the subagent |
| 4 | Codex, `fantasy.premierleague.com` | `curl` FPL | exit 6, `Could not resolve host`; no web search tool |
| 5 | `allowedDomains: ["fantasy.premierleague.com", "https://example.com"]` | `serve` | printed `config.json network.allowedDomains[1]: "https://example.com" is not a host name`, exit 1; nothing listening on 8799 |
| 6 | Claude, `fantasy.premierleague.com` | FPL gate as a watch | see below |

**Final build.** On `904e46fd0`'s build, fresh data directory, Claude agent. With no list:
`curl` FPL exit 56, `CONNECT tunnel failed, response 403`, sandbox `deny network-outbound
fantasy.premierleague.com:443`; no WebFetch tool and no `web-fetch` subagent offered. With
`fantasy.premierleague.com` listed: `curl` FPL exit 0, `200`; WebFetch FPL through the
`web-fetch` subagent returned the data (first event id 1, "Gameweek 1"); `curl
https://example.com/` exit 56, refused by the sandbox (`CONNECT tunnel failed, response 403`,
`deny network-outbound example.com:443`); WebFetch `https://example.com/` refused by cab's
hook (`PreToolUse:WebFetch hook error: WebFetch is limited to fantasy.premierleague.com.`).

**WebFetch's place in the turn.** With the Agent tool in the turn, Claude Code 2.1.346 does
not give WebFetch to the main agent: its init tool list drops `WebFetch` and its agents
include `web-fetch`. The checks above fetched through that subagent, and its calls reached
cab's hook. cab registers that hook with `onFailure: "block"`; through the SDK, Claude Code
2.1.346 accepted the option and blocked a call whose PreToolUse hook threw
(`blocking because onFailure is "block"`).

**Settings that might widen the list.** Through the SDK with cab's options and
`fantasy.premierleague.com` listed, `curl https://example.com/` was still refused (exit 56)
with `sandbox.network.allowedDomains: ["example.com"]` set in the workspace's
`.claude/settings.json`, and again with it passed as the SDK's `settings`. A list in the
service user's own `~/.claude/settings.json` was not tested.

**Codex web search.** With an empty `CODEX_HOME`, Codex 0.177.4's `config/read` reports
`web_search: null` (unset); the service user's `~/.codex/config.toml` sets
`web_search = "cached"`. With `-c web_search=disabled`, `config/read` reports `"disabled"`,
and Codex runs reported no web search tool.

## FPL gate

The watch instruction from
[`deadline-brief-handover.md`](../operations/deadline-brief-handover.md), unchanged but for
`<skills>` (a copy of the `fpl-deadline-brief` skill in the configured `wiki`, as the
qualification did, since #2129 is open) and the entry id (a placeholder; the gate does not
use it), ran as a 5-minute Claude watch. Its run reached FPL, the gate failed with
`IncompleteRead` (16,221 bytes short) and the run asked the operator to check, as the
instruction's error path says.

| Where | Gate script, three runs | Result |
| - | - | - |
| Claude task, sandboxed | `python3 -B check_deadline.py` | exit 1 each time: `IncompleteRead(1807040 bytes read, 26334 more expected)`, `(1825984, 7390)`, `(1808384, 24990)` |
| Claude task, sandboxed | `curl` twice | `1833374 200` both times |
| Claude task, sandboxed | `urlopen` read to the end | `Content-Length` 1833374, 1819648 bytes received, no error raised |
| Operator's shell, unsandboxed | `python3 -B check_deadline.py` | exit 0 three times; `curl` received 1833374 bytes |

So the list lets the gate reach FPL, but on Claude Code 2.1.346 the gate's Python download
through the sandbox proxy is cut short in 3 of 3 runs, while `curl` (2 of 2) and WebFetch
receive the whole response and the script passes outside the sandbox (3 of 3). That is
runtime behaviour, not cab's.

**With the updated gate.** The skill's gate was changed to download with
`curl -fsS --max-time 25` (#2134). On a fresh data directory with `fantasy.premierleague.com`
listed, three Claude watch runs (Claude Code 2.1.346), with the same instruction and the
updated skill copied into the configured `wiki`, each replied `Quiet: no FPL deadline
tomorrow (checked 38 gameweeks for 2026-12-15)` in 6–9 seconds, and each occurrence settled
as quiet with no question or finding. These runs used the skill's uncommitted working copy:
`check_deadline.py` and `SKILL.md` were not yet committed in `personal-workflows`; the skill
commit is tracked in #2134.

## Not covered

- A `sandbox.network.allowedDomains` in the service user's own settings.
- The web app: no UI changed.

Deleted afterwards: the data directory, the wiki copy and the credential with it.
