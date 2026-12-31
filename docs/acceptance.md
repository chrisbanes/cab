# Standalone acceptance plan

This plan states the evidence cab still needs for a release: the npm package and its
service lifecycle, the scenarios below for the web app, its sign-in, agent questions and
the Claude runtime, and how evidence is recorded. The scope is reviewed and confirmed; a
change to scope or guarantees returns for review. Scenarios are requirements, not passing
results.

Each requirement is in one of three states:

- **Passed:** the named evidence meets the criteria within the scope its record states.
- **Bounded:** the evidence is a finite journey, a fixture or partial coverage; the
  claim stops at the limits its record states.
- **Unproved:** no qualifying evidence exists, so the requirement stands.

This plan records no evidence for a scenario below unless it names a state; treat it as
unproved.

Use real SQLite files and deterministic runtime doubles for fault coverage;
separately test the actual runtime and service/UI. Record exact source/runtime
versions, commands, observed effects, limitations and fixture cleanup. The agent
runs the complete journey; there is no incremental operator testing handoff. A
harness that successfully detects an unsafe effect still records a failed
capability.

## npm distribution evidence

The primary release channel is the single `@chrisbanes/cab` npm package
([ADR-1011](adr/1011-packaging-and-distribution.md)). The published-package items below
stay unproved; [#1267](https://github.com/chrisbanes/cab/issues/1267) owns delivery and
completion. The optional tarball and deferred desktop/Homebrew channel do not gate it.

- Install the exact CI-built package on an isolated macOS Apple Silicon installation with
  a supported Node runtime, without a checkout or build tools. Verify the server, built UI
  and commands are included, package installation starts no service, and remote operator
  use needs no local server.
- Install the service explicitly and prove readiness and authenticated UI/CLI
  access. Qualify the published npm package and upgrade to a second published
  version, recording package integrity, source commits and runtime versions.
- Update/remove the global npm package while a test service is installed. Prove
  that its running files remain intact and package operations do not implicitly
  migrate data. Upgrade through the documented service lifecycle with active test
  work: confirm old-service shutdown, a single writer, verified snapshot before
  migration, no duplicate dispatch/effects and retained uncertainty holds.
- Cover snapshot creation/verification failure, interrupted/repeated startup,
  incompatible older binaries and failed upgrades. Refuse unsafe startup and leave
  actionable diagnostics; do not claim rollback across forward-only migrations.
- Uninstall the service, remove the package and reinstall with retained data,
  auth and snapshots. Record automated fault coverage, bounded live results,
  cleanup and limits. Preserve the Haze prototype and separate cutover authority.

## Product scenarios

### Standalone-specific scenarios

| ID | Required observable result |
| --- | --- |
| R01 | Codex App Server uses the existing operator login on macOS, including restart. Expired/unavailable login visibly holds affected work; no silent switch of agent execution to API credentials or billing. |
| R04 | Web UI is privately reachable over Tailscale and independently requires a cab login. Unauthenticated requests cannot read private data or mutate controls; authenticated browser actions have session and origin/CSRF protection. |
| R05 | Conversation history and durable operator messages survive restart. Duplicate submission does not duplicate delivery; the next eligible turn receives the message without bypassing holds. No live steering is exposed. |
| R06 | Fresh standalone startup never reads or mutates the prototype database. Backup/restore preserves standalone records. Cutover records old active-work disposition before enabling competing work. |

### Operator UI scenarios

These scenarios qualify the corresponding contracts in
[SPEC.md](SPEC.md#operator-interface-and-human-requests). Use deterministic
integration/browser coverage for fault cases and a bounded actual-runtime journey for
structured request/answer transport. Existing plain-text question evidence cannot qualify
structured runtime interactions.

UI01 requires the full cab form model, qualified by deterministic
service/SQLite/browser tests or cab question tools. UI02 requires the native
shapes qualified by the [native input evidence](evidence/ui01-runtime-input.md):
its observed single-choice/custom-text round trip and deterministic grouped-shape
coverage. Native standalone free text, multiple selection and recommendation
fields are not additional MVP runtime-proof gates. Unsupported native requests stay
visibly unresolved; this does not claim support, permit fabricated answers or waive
identity, persistence, duplicate-prevention or hold requirements.

| ID | Given / when | Required observable result | Layer |
| --- | --- | --- | --- |
| UI01 | Agent issues individual and grouped questions using free text, single choice and multiple choice; operator answers on desktop and phone | Question/option text, descriptions, explicit recommendations and selection constraints are preserved; custom text is available when permitted; recommended/preselected choices do not submit themselves; validation identifies the affected question; failed submission retains input and unresolved status; confirmed submission shows a recorded answer, distinct from approval or ordinary messaging | Service + UI + SQLite |
| UI02 | Selected runtime issues its supported AskUserQuestion-style equivalent; restart around answer persistence/delivery, replay submissions, or answer a stale/cancelled/already answered request | The durable question maps to the exact requesting assignment/runtime request; persisted answers survive restart and produce no duplicate answer or continuation; stale/cancelled requests reject new answers and conflicting repeats cannot replace accepted answers; pause, Stop, dependency and ownership holds remain effective; unsupported/unavailable interactions are explicit, with no fabricated answer or silent chat fallback; record the actual runtime API/version and observed round trip | Runtime + service fault injection + UI |
| UI03N | Turn on browser notifications in a browser, then create a question, resolve a question, and turn the browser off and revoke another | One encrypted push per new alert per active browser: the payload contains no question or approval text, reason, task content, error text, credential, endpoint or key; an unchanged alert (including after a notifier restart and with a second browser turned on later) sends nothing; a 404 or 410 revokes the browser and a 400 or 403 does not; sends are bounded and a hung push service delays neither the Inbox nor other browsers; only vendor push hosts over HTTPS are contacted and redirects are never followed; every push route needs the browser session, Origin and CSRF token and refuses CLI credentials; the private key is only in an owner-only file; opening a notification link selects the exact request after sign-in and answers nothing; a revoked or turned-off browser receives nothing and can turn on again. | UI + service + browser |

### Claude execution harness scenarios

[ADR-1008](adr/1008-claude-code-execution-harness.md) requires these bounded real-runtime
journeys before the Claude runtime is enabled or advertised; all are **Bounded** by the
[#827 evidence](evidence/issue-827-claude-journeys-2026-10-12.md). Each runs under an
explicit grant against a disposable repository and temporary data only. Deterministic
tests already cover fault handling, capability rejection and policy denial.

| ID | Given / when | Required observable result | Layer |
| --- | --- | --- | --- |
| C5-1 | Claude lead on a disposable repository | The lead asks a question through `cab_ask_question`, receives the operator's answer | Service + Claude runtime |
| C5-3 | Stop a running Claude turn; separately, kill the service mid-turn and restart | Stop is observed or the hold stays visible. After the crash and restart, nothing retries automatically | Service + Claude runtime |
| C5-4 | Sandboxed Bash in a Claude turn reads its environment | The subprocess token scrub is qualified, or any residual exposure is recorded as a disclosed limit | Claude runtime |

## Failures and changes

A failure blocks the dependent claim. Only an explicit product decision changes a
requirement, and a changed contract is not a retroactive pass of an earlier probe.

## Evidence ownership

Evidence records live in [`docs/evidence/`](evidence/) as dated run records; a later run
adds a record rather than rewriting an earlier one. GitHub issues under [epic
#1799](https://github.com/chrisbanes/cab/issues/1799) own delivery scope, sequencing and
status; this plan owns the required evidence.

Record every proof as passed, failed or unproved with its runtime/source identity,
observed effects and limits. Missing evidence is never a pass.

Reuse still-valid evidence with its source/runtime identity and scope, and add only the
missing integration checks. Test pause, Stop, restart, replay, failure and session-expiry
combinations deterministically unless a changed integration boundary or a demonstrated
failure requires a bounded live check. A later gate alone is not a reason to repeat a live
journey. Final integrated visual/usability acceptance is a human decision tracked on
[#736](https://github.com/chrisbanes/cab/issues/736).

Technical readiness does not establish deployed operation or a completed cutover, and a
cutover is not a prerequisite for building or testing the release candidate.
