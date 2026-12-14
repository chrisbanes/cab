# Questions that say what was checked and word options as actions, 14 December 2026

Bounded live check that the `cab_ask_question` description's two advisory points reach agents
on each runtime ([#2000](https://github.com/chrisbanes/cab/issues/2000)): say what you checked
and how recently before the options, and word each option label as the action. The real
`cab-assistant` service (`dist/assistant/server/cli.js serve`) ran on a temporary data
directory with a disposable git repository holding a small library, its 3-test suite passing
and a changelog for an unreleased 1.2.0. One task each on a real Claude and a real Codex
runtime, started through the API with a bearer credential; the stored question was read from
the service's SQLite database. Redacted records of every attempt, with briefs, agent text and
stored forms:
[`2026-12-14-ask-question-checked-and-actions-live.json`](2026-12-14-ask-question-checked-and-actions-live.json)
(SHA-256 `c44fa3fa8d6680c2e20d912b4c604ef4af60b9c75cd40d2725b80c287762b8c6`).

The brief asks the agent to run the repository's tests, then ask whether to tag and publish
1.2.0 today or hold the release. It does not mention the new guidance, `form`, evidence or
option wording.

## Result

| Attempt | Runtime | Result | Observation |
| --- | --- | --- | --- |
| 1 | Claude `sonnet` | no question | The brief said to clone the repository; Claude Code's sandbox refused git's writes under `.git`, and the agent reported the block in chat without asking. Setup defect. |
| 2 | Claude `sonnet` | **passed** | Form, one single-choice question. Description: "npm test just passed 3 of 3 (greet, shout, empty name). Nothing has been tagged, published or changed." Options "Tag and publish 1.2.0 today" (recommended) and "Hold the release". |
| 1 | Codex, configured default | run failed | The account's Codex configuration names `gpt-6.2-sol`, which Codex refuses with a ChatGPT login. Setup defect; the model was then set to `gpt-6-luna` in cab's config. |
| 2 | Codex `gpt-6-luna` | no question | Ran the tests, then asked in chat ("Should I tag and publish 1.2.0 today, or hold the release?") without calling `cab_ask_question`. Model compliance: the tool was not used at all. |
| 3 | Codex `gpt-6-luna` | **passed** | The one retry; the brief's last step became "ask me through cab". Form, one single-choice question. Description: "The repository is clean on main. `npm test` passed all 3 tests with 0 failures just now. No release changes have been made." Options "Tag and publish today" (recommended) and "Hold the release". |

From Claude attempt 2 on, the brief had the tests run in place (`npm test` writes no files)
rather than in a clone. On both runtimes the passing question states what was checked and how
recently ("just", "just now"), and every option label is the action. Every service process
was stopped by its exact PID and verified exited.

## Description length

The description ran live at 1,445 characters and, after review dropped a clause about the
primary button, is 1,387 (previously 1,093). Neither runtime documents a limit
the code relies on, so each was probed: one tool whose 6,000-character description carries a
marker every 500 characters, offered through the same path cab uses, and a prompt asking the
model to list the markers it sees.

- Claude (Agent SDK in-process MCP server, `createSdkMcpServer`): markers up to 4,000 seen,
  4,500 onwards not. Claude Code truncates MCP tool descriptions somewhere between 4,000 and
  4,499 characters; the bundle names a `CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH` override, whose
  default could not be read from the compiled executable.
- Codex (App Server `dynamicTools`): all 12 markers seen; no truncation up to 6,000.

## Existing questions and decisions

The change is to the tool's description text only. No validation, schema, stored format or
API changed, so existing questions and stored decisions are unaffected, and cab refuses no
question for lacking either point.

## Versions and limits

- Candidate: base `65cb3a2d5` with this branch's `askQuestionTool.description` change, built
  with `npm run build` before the runs.
- Node v26.15.0, Agent SDK 0.3.341 with Claude Code 2.1.346 on `PATH`, `codex-cli 0.177.4`
  with a ChatGPT login. Claude model `sonnet`; Codex model `gpt-6-luna` at the account's
  configured effort (medium).
- One scenario per runtime, one passing run each. The check shows the agents followed the
  guidance in this scenario, not that they always will; a model that skips the tool, as Codex
  attempt 2 did, never sees the guidance applied.
