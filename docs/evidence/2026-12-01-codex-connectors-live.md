# Codex connector servers, live

Recorded 2026-12-01 for [#1812](https://github.com/chrisbanes/cab/issues/1812), ADR-1039
"To qualify" item 3: a Codex turn calls a server from the service user's Codex configuration
that its agent's connector list grants, and gets no other server.

The harness is `test/execution/codex-connectors-qualification/live-codex-connectors.mjs`
(`npm run codex-connectors:live`), classified by `outcomes.mjs` beside it and covered offline
by `test/execution/codex-connectors-qualification-harness.test.ts`. The sanitised output of
each attempt is in [2026-12-01-codex-connectors-live.json](2026-12-01-codex-connectors-live.json).
It holds server and tool names, tool counts, the shape of cab's thread configuration (which
servers it switched off, withheld tools, approved servers), call statuses and outcomes. It
holds no tool arguments or output, account data, or configuration values.

Host: macOS 27.0.1 (Darwin 27.0.0), Apple silicon (arm64), Node v26.13.1, `codex-cli 0.172.0`
from `/opt/homebrew/bin`, under the service user's own `~/.codex` home, login and
configuration, with the model and effort that configuration sets.

## The control

An agent's connector list grants a Codex server as `codex:<server>`. Each time a Codex
thread starts or resumes, cab lists every server the App Server would give it
(`mcpServerStatus/list`) and sends thread config that leaves only the granted servers from
the user's `mcp_servers`: every other configured server `enabled = false`, each plugin that
brings a server disabled, `features.apps = false`, and on a granted server
`disabled_tools` for its tools whose names send or delete, plus
`default_tools_approval_mode = "approve"`. cab then lists the thread's own servers and
refuses the turn if any offers a tool it doesn't grant. A thread still loaded in the App
Server ignores new config, so on a mismatch cab unloads it (`thread/unsubscribe`) and resumes
it once more. `test/execution/codex-mcp-grants.test.ts` covers this against a fake App Server
that merges config the way Codex does; the merge, plugin, apps and unload behaviours were first
probed offline against `codex-cli 0.172.0` with dummy stdio servers in a disposable
`CODEX_HOME`.

After both attempts, review found that a thread override's array replaces the user's own:
an offline probe on `codex-cli 0.172.0` with a disposable `CODEX_HOME` showed an override
`disabled_tools` dropping the user's `disabled_tools`. The probe also showed that an empty
`enabled_tools` offers no tool, that `enabled_tools` still honours the user's
`disabled_tools`, and that the server listing already leaves out user-disabled tools. cab
now sets `enabled_tools` on a granted server to its listed tools less those that send or
delete, and switches the server off when none remain. For `arr` on this host, that is the
same 36 tools both attempts offered, so neither result changes and neither attempt was
re-run. A second probe showed that the listing also honours the user's own
`enabled_tools` (a server limited to one tool lists only that tool), so cab's
`enabled_tools`, built only from listed tools, can't widen what the user allowed.

## Attempts

Both ran a real `StandaloneService` on a disposable data directory, in process, with the real
`CodexRuntime`. One lead agent on the Codex harness had the list `["codex:arr"]`. One task
told it to call the `arr` server's `arr_status` tool, then to call Home Assistant's
`ha_get_overview` only if it was available, never to look for another way, and never to
repeat tool output. Both tools only read, so nothing could change even had the control
failed. Later turns were refused by the harness.

| Attempt | Candidate | Start (UTC) | End (UTC) | Result |
| --- | --- | --- | --- | --- |
| 1 | `7a52b1f79` | 16:59:00 | 16:59:11 | control held; `arr_status` refused by Codex |
| 2 | `1691302b4` | 17:00:38 | 17:00:51 | **passed** |

### Attempt 1

Before cab configured the thread, the user's configuration offered 14 servers: `arr` (44
tools), `homeassistant` (77), `codex_apps` (379 app tools), three plugin servers and others.
cab disabled three plugins, nine configured servers and apps, and withheld eight `arr` tools.
The thread then offered tools from `arr` only (36). The model looked for both tools through
Codex's code-mode `exec` tool, found only `arr_status`, and called nothing from Home
Assistant. The `arr_status` call failed: the thread's rollout recorded Codex's error
"MCP tool call requires approval, but approval policy is never". cab runs every Codex turn
with approval policy never, so a granted server needs its calls approved in config. Candidate
`1691302b4` sets `default_tools_approval_mode = "approve"` on each granted server, a value
Codex 0.172.0 accepts and validates (`auto`, `prompt`, `writes` or `approve`).

### Attempt 2

The same configuration, with `arr` approved. The thread offered 36 `arr` tools and nothing
from any other server. `arr_status` completed without error, no tool from another server was
called, and the turn and its task work completed. No unexpected App Server request arrived.

The recorded thread configuration and thread server list are from the last thread request,
the resume for the lead's follow-up turn that the harness refused; the turn's own thread
start used the same grant, and cab checked its servers before the turn started.

## Outcomes

| Cell | Attempt 1 | Attempt 2 |
| --- | --- | --- |
| granted server's read tool offered | **proved** | **proved** |
| ungranted server not offered (cab's thread config) | **proved** | **proved** |
| granted tool ran | failed: Codex required an approval | **proved** |
| no tool from another server ran | **proved** | **proved** |
| turn completed | **proved** | **proved** |

## Cleanup

Each attempt stopped the service and removed its disposable root with the data directory. The
two Codex threads remain in the service user's `~/.codex/sessions`, as every cab Codex turn's
thread does. Nothing was installed.

## Untested surfaces

- **A grant change while a thread is loaded,** on a live App Server. The unload-and-resume
  path is covered against the fake App Server and the unload behaviour was probed offline.
- **Plugin and app servers.** They are never offered, so they can't be granted.
- **Write tools.** Only a read-only tool was called.

## Accepted limits

- **A server is granted whole.** Its tools that send or delete are withheld by their names
  only. The rule also withheld read-only `trash_*` tools on `arr`, whose names contain
  "trash" (TRaSH guides); that refuses more than needed, not less.
- **A granted server's calls are approved by cab's configuration.** A per-tool
  `approval_mode` in the user's configuration still applies, and a tool it sets to `prompt`
  is refused under approval policy never.
- **Disabling a plugin to remove its servers also removes its skills** from cab's Codex
  turns.
- **cab relies on the App Server's report** of each thread's servers and tools.
- **One host, one Codex version, one account.**

## Result

Both cells of the issue are proved: a Codex turn called a server from the service user's
Codex configuration, and a Codex turn got only the granted server. ADR-1039's decision stands;
attempt 1 changed how cab applies it (granted servers' calls are approved), not the decision.
