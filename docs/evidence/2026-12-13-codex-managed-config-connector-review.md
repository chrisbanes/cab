# Administrator-managed Codex configuration and connector review

Recorded 2026-12-13 for [#1893](https://github.com/chrisbanes/cab/issues/1893): can an
administrator-managed Codex layer stop cab's connector review from applying at
`escalate-auto-review`?

Source: `openai/codex` tag `rust-v0.177.3`, commit
[`58a34cd`](https://github.com/openai/codex/tree/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs),
matching the installed `codex-cli 0.177.3`. The precedence table and the custom-server approval
path are the same at `rust-v0.173.0` (commit `fcff6f6`), on which the connector review was
qualified. These answers come from reading the source. No managed configuration was installed:
the legacy file is read only from `/etc/codex/managed_config.toml`, and the MDM key only from a
forced macOS managed preference, so a live check would change the host's administrator
configuration.

## What cab sends

When an agent has granted servers at `escalate-auto-review`, cab starts or resumes the thread
with a `config` override. It gives each granted server `default_tools_approval_mode = "prompt"`
and each of its enabled tools `approval_mode = "prompt"`, and switches off every other server,
every plugin that brings a server, and apps. Each turn then sends `approvalsReviewer:
"auto_review"` with the granular policy (`mcp_elicitations: true`).

The App Server merges a request's `config` into its CLI overrides
([`app-server/src/config_manager.rs:808`](https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/app-server/src/config_manager.rs#L808)), which become
the `SessionFlags` layer ([`config/src/loader/mod.rs:485`](https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/config/src/loader/mod.rs#L485)).

## 1. Can a managed layer set an MCP approval mode that outranks thread config?

**Yes: the legacy `managed_config.toml`.** Layer precedence
([`config/src/config_layer_source.rs:80`](https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/config/src/config_layer_source.rs#L80)):

| Layer                                     | Precedence |
| ----------------------------------------- | ---------- |
| packaged defaults                         | -10        |
| MDM (`Mdm`)                               | 0          |
| system `/etc/codex/config.toml`           | 10         |
| enterprise-managed cloud bundle           | 15         |
| user `config.toml` (profile 21)           | 20         |
| project `.codex/config.toml`              | 25         |
| `SessionFlags` (App Server thread config) | 30         |
| legacy `managed_config.toml` from a file  | 40         |
| legacy `managed_config.toml` from MDM     | 50         |

The loader appends the two legacy layers "on top of everything else", after the session
and thread layers ([`config/src/loader/mod.rs:497`](https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/config/src/loader/mod.rs#L497)). The file is
`/etc/codex/managed_config.toml` on Unix
([`config/src/loader/layer_io.rs:22`](https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/config/src/loader/layer_io.rs#L22)). The MDM layer is
the `com.openai.codex` managed preference `config_toml_base64`
([`config/src/loader/macos.rs:28`](https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/config/src/loader/macos.rs#L28)). Layers merge table by
table, so a legacy layer's `mcp_servers.<server>` keys replace cab's.

A custom server's approval mode is the merged per-tool `approval_mode`, otherwise the merged
`default_tools_approval_mode`
([`codex-mcp/src/server.rs:577`](https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/codex-mcp/src/server.rs#L577),
[`core/src/mcp_tool_call.rs:2360`](https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/core/src/mcp_tool_call.rs#L2360)). Under `approve` the
call needs no approval
([`codex-mcp/src/mcp/mod.rs:98`](https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/codex-mcp/src/mcp/mod.rs#L98)). Under `auto`, a call whose
annotations don't call for review needs none, and under `writes` neither does a read-only call
([`core/src/mcp_tool_call.rs:3126`](https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/core/src/mcp_tool_call.rs#L3126)). Either way the call
then never reaches the reviewer
([`core/src/mcp_tool_call.rs:1838`](https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/core/src/mcp_tool_call.rs#L1838)). So a legacy
`approval_mode` other than `prompt` on a granted server's tool skips connector review. So does a
`default_tools_approval_mode` other than `prompt` for a tool that has no per-tool mode.

The other managed layers rank below `SessionFlags`, so cab's thread config overrides them. The
`requirements.toml` layers (system file, cloud, MDM `requirements_toml_base64`, and the legacy
file read again as requirements) can't set an approval mode for a custom server. Their MCP
control is an identity, command or URL allowlist
([`protocol/src/mcp_policy.rs:52`](https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/protocol/src/mcp_policy.rs#L52)) that only disables
servers. The other requirement tables give no path either:

- `apps`: its per-tool approval settings
  ([`config/src/config_requirements.rs:1116`](https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/config/src/config_requirements.rs#L1116)) and
  per-app reviewers
  ([`core/src/connectors.rs:451`](https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/core/src/connectors.rs#L451)) apply only to the
  `codex_apps` server.
- `features`: if it forced apps on, `codex_apps` would offer tools, and cab's check of the
  thread's servers refuses it (below).
- `auto_review.required_on_models`: only forces the auto reviewer.
- `rules`: exec policy for shell commands, not MCP calls.
- `config_server`: delivers the enterprise-managed bundle (precedence 15).
- Exact-value requirements
  ([`config/src/config_requirements.rs:2024`](https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/config/src/config_requirements.rs#L2024)): don't
  cover `mcp_servers`.

A legacy layer can also re-enable what cab's thread config switches off: `enabled = true` on an
ungranted server, `plugins.<id>.enabled = true`, `features.apps = true`, or a wider
`enabled_tools`. Each of these appears in the thread's own `mcpServerStatus/list`. That listing
is built from the thread's layers with the current managed layers on top
([`app-server/src/request_processors/mcp_processor.rs:459`](https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/app-server/src/request_processors/mcp_processor.rs#L459)),
and cab's existing check refuses a thread that offers such a server or tool.

## 2. Requirements that exclude `auto_review`, or forbid cab's approval policy

**cab's turn doesn't start.** `allowed_approval_policies` and `allowed_approvals_reviewers` each
become a constraint that rejects a value not in the list
([`config/src/config_requirements.rs:2462`](https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/config/src/config_requirements.rs#L2462)). A turn's
`approvalPolicy` is applied with `set`, and its `approvalsReviewer` with `can_set`
([`core/src/session/step_settings.rs:335`](https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/core/src/session/step_settings.rs#L335)). `turn/start`
previews the turn's overrides and answers with a JSON-RPC error, `invalid thread settings
override: …`
([`app-server/src/request_processors/turn_processor.rs:1139`](https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/app-server/src/request_processors/turn_processor.rs#L1139)).
Codex doesn't fall back to another value for the request, and no call reaches the client or is
approved. The fallback the documentation describes applies to configured values at load time,
not to a turn's request. When a call is made, the reviewer is resolved against the same
requirements. It falls back to the required reviewer only when the requested one isn't allowed
([`core/src/connectors.rs:451`](https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/core/src/connectors.rs#L451)). That can't happen for a turn
whose `auto_review` request was accepted.

## 3. A requirements `mcp_servers` allowlist that disables a granted server

**It only narrows.** A server the allowlist doesn't match is set `enabled = false`, with
requirements as the reason
([`core/src/config/mod.rs:2456`](https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/core/src/config/mod.rs#L2456)), and it is constrained, so
cab's thread config can't enable it. It offers no tools: cab's listing shows the granted server
without tools, or not at all, so cab's thread config sets it `enabled = false` or leaves it out.
cab's existing check of the thread's own listing refuses the thread if it still offers any of
that server's tools. cab raises no separate operator notice for a granted server that ends up
unavailable.

A thread Codex already loaded doesn't take a later allowlist change. Its server listing reloads
configuration with the thread's own session layers
([`app-server/src/request_processors/mcp_processor.rs:455-465`](https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/app-server/src/request_processors/mcp_processor.rs#L455-L465)).
The session builds its MCP state from the session configuration it holds
([`core/src/session/mcp_runtime.rs:78-95`](https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/core/src/session/mcp_runtime.rs#L78-L95)).
So a server disabled after the thread loaded may stay available to it. cab still grants that
server and its thread config still says `prompt`, so its calls go to the reviewer. This is a
limit of Codex's own enforcement, not a review bypass.

## Outcome

Question 1 is a bypass. When connector calls are reviewed, cab reads `config/read` with
`includeLayers: true` just before each `thread/start` or `thread/resume`, the reload after an
unload included. The App Server lists the legacy layers as `legacyManagedConfigTomlFromFile` and
`legacyManagedConfigTomlFromMdm`
([`app-server/src/config_manager_service.rs:192`](https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/app-server/src/config_manager_service.rs#L192)).
For each granted server the thread enables, cab works out the effective
`default_tools_approval_mode` and each tool's `approval_mode` among the layers that outrank thread
config. Where two set a key the higher precedence wins, and a layer from a source cab doesn't know
is ranked above and hides nothing. If one is anything but `prompt`, cab refuses the turn before
that thread request. A layer Codex can't serialize is listed with `null` config
([`config/src/state.rs:221`](https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/config/src/state.rs#L221)).
Such a layer above thread config, or one whose `mcp_servers` entries aren't tables, refuses every
checked server. A granted server the listing shows without tools, as after a requirements
allowlist, is switched off and not checked (question 3). Turns without review, and reviewed turns
with no such setting, run as before.

Not detected: a change to the managed layer after cab's read, either before Codex loads the thread
(each load reads the layers again) or while the thread stays loaded. When an archived Codex
conversation is resumed, cab restores it before this check. Questions 2 and 3 need no change.
