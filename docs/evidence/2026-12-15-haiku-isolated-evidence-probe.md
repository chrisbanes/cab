# Haiku with isolated settings: live evidence probe, 15 December 2026

Three one-turn live runs of the real service on the real Claude runtime, each started with
the prompt `Say ok`, to show what a live evidence run costs before and after the Haiku and
isolation guidance in [docs/development.md](../development.md#running-the-assistant).

## Method

- Source: commit `54d7d91dceec94d1fdc9622d3d7cf8fecdf990c2`, built with `npm run build`;
  every probe ran that `dist`. P1 sets neither the model nor the variable, so it runs the
  options a build without the switch passes (shown by the runtime test, which asserts no
  `settingSources` key and a `model` only from `agent.model`).
- Each probe: a fresh temporary data directory, the password set from stdin,
  `credential issue` for a `read-write` credential, `config.json` with
  `{"agent": {"runtime": "claude"[, "model": ...]}}`, then
  `node dist/assistant/server/cli.js serve --data-dir DIR --port PORT` and one
  `POST /api/assistant/v1/threads` with `Say ok`. The service was stopped and the directory
  removed after each probe.
- Tokens are the service's recorded run usage (`runs.usage`, from the SDK result), not
  estimates: `inputTokens` is every input token including cache writes and reads.
- The model, Claude Code version, counts and `num_turns` come from the session's init and
  result messages, copied by a wrapper placed first on `PATH` that ran the real `claude`
  and teed its output. The service was otherwise unchanged. No credential was read or
  printed.

## Results

| | P1 before | P2 after | P3 attribution |
| --- | --- | --- | --- |
| Model | not set | `claude-haiku-5-5` | `claude-haiku-5-5` |
| `CAB_ASSISTANT_EVIDENCE_ISOLATION` | unset | `1` | unset |
| Init model | `claude-opus-5-5` | `claude-haiku-5-5` | `claude-haiku-5-5` |
| Claude Code | 2.1.347 | 2.1.347 | 2.1.347 |
| `inputTokens` | 319,455 | 25,296 | 320,174 |
| `cachedInputTokens` | 0 | 0 | 0 |
| `outputTokens` | 40 | 4 | 4 |
| SDK `total_cost_usd` | 2.5566 | 0.0052 | 0.3203 |
| Result | success, `ok` | success, `ok` | success, `ok` |
| `num_turns` | 1 | 1 | 1 |
| Run time | 4.5 s | 1.7 s | 6.1 s |
| Init plugins | 11 | 5 | 11 |
| Init MCP servers | 10 | 1 (`cab`) | 10 |
| Init skills | 107 | 25 | 107 |
| Init tools | 282 | 15 | 282 |

The init's `apiKeySource` was `none` in all three: the runs used the service user's
subscription login.

- Settings-derived entries in P1 and P3: plugins `chrisbanes-skills`, `mattpocock-skills`,
  `ponytail`, `modern-web-guidance`, `frontend-design` and `impeccable`; MCP servers `arr`,
  `homeassistant`, `stitch`, `pencil` (failed to connect), and the claude.ai Docs, Notion,
  Google Drive, Gmail and Google Calendar connectors.
- Still present with isolation on (P2): the five `cc-plugin-*` plugins and `cab`. Their
  source was not traced; they are not settings-file plugins the operator can switch off
  with this variable.

## Reading

- Isolation keeps login: P2 ran on the same subscription login with no sign-in error.
- Isolation is what cuts the input: Haiku alone (P3) used 320,174 input tokens, as Opus
  did (P1, 319,455), while Haiku with isolation (P2) used 25,296, about 8% of either.
- The model is what cuts the cost per token: P3 cost about an eighth of P1 for the same
  input, and P2 about a sixtieth of P3.
- User-scope MCP servers did not remain with isolation on (only `cab`), so no
  `strictMcpConfig` is set.
