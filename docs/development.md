# Development reference

For the product overview, see the [README](../README.md). For macOS service
operations and backup/restore, see the [operations procedure](operations/standalone-macos.md).

Use the Node version in [`.nvmrc`](../.nvmrc) and the npm version in
`packageManager` (`package.json`). CI runs every job on that version.
`engines.node` is `>=26` as permissive metadata; Node 27 and later majors are not
qualified.

```sh
npm ci
npm run check
```

`check` runs `check:static`, then tests only after every static task succeeds.
`check:static` runs service compilation, web type checking, web bundling and
Biome lint/format checks concurrently. Service compilation also checks its types,
so it does not repeat the standalone `typecheck:service` command. Biome assists
are disabled to keep the combined check equivalent to the separate lint and
format commands. Parallel tasks group their output by command and stop on failure.

`build` compiles the service and bundles the web app concurrently. `typecheck`
checks the service and web app concurrently without emitting JavaScript. Each
TypeScript operation keeps a separate incremental cache under `dist/`; deleting
`dist/` clears those caches for a clean build. CI builds from a clean checkout
without restoring TypeScript caches.

Tests include deterministic scheduler, supervision, recovery, power and
service-integration fixtures, coordination, inbox, interaction and
completion tests, and the operator auth, HTTP and browser tests. These are the
legacy suites: they cover the behaviour [ADR-1039](adr/1039-one-agent-per-task-behind-one-inbox.md)
replaces. Tests for the assistant that replaces it ([ADR-1041](adr/1041-subject-threads-and-decisions.md),
[#1918](https://github.com/chrisbanes/cab/issues/1918))
go in `test/assistant/`.

CI runs on pull requests, pushes to `main`, manual dispatches and release calls. On
each it runs the `changes` gate, then `quality` (build, type checks, lint and format,
once) and two `assistant` lanes: `assistant-api` runs the assistant suite without
browser executables, and `assistant-browser` runs the whole assistant suite in
Chromium. API cases run in both lanes; browser cases run only in the browser lane.
Both lanes pass `--allow-empty`, so only while the suite has no tests do they pass
and print a `No tests selected` notice. The browser lane installs Chromium once the
suite has any test, as the runner's own selection reports. The assistant lanes have
no WebKit path: run assistant WebKit cases with
`--profile=all` in a cloud session.
The required `check` context aggregates these jobs: it fails when any applicable job,
including its failure evidence upload, is missing, failed, cancelled or unexpectedly
skipped. Superseded PR runs are cancelled.

The legacy suites run in CI only on request. Start them on a branch with:

```sh
gh workflow run ci.yml --ref BRANCH -f legacy=true                # Chromium and service lanes
gh workflow run ci.yml --ref BRANCH -f legacy=true -f webkit=true # adds WebKit
```

`webkit` adds WebKit to the legacy browser lanes only, and alone also runs the legacy
suites. Release calls declare no inputs and never run them.
Pull requests, pushes to `main` and releases therefore do not test existing (legacy)
behaviour: it is covered only by local runs and these manual dispatches. Run the legacy
suites that cover a change locally, and dispatch them when a change could affect
behaviour that only CI exercises, such as WebKit on Linux. With them, `check` also
requires the `suites` job. It runs nine test jobs. Browser jobs run, in Chromium (and
WebKit with `webkit`), only the test files that mention a browser helper
(`--browser-files-only`): one combined `integrations` lane for the coordination,
sources, delivery, operations, infrastructure, execution and workspaces suites, and
four operator shards. Four service jobs run every legacy test file without browser
executables, so each file runs once per profile; service assertions in a mixed file
also run again in its browser lane. Logical suites remain separate directories even
when they share a CI lane. Runtime retention
tests are split by terminal events, threads and native input so the expensive
workloads can run on different service shards.

Shards use separate `all`, `chromium` and `service` weights in the checked-in
`scripts/test-timings.json`. Weights measure complete file durations, including
startup and imports; new files use the selected profile's median fallback.

To report CI failure history locally, authenticate `gh` and run:

```sh
node scripts/report-ci-failures.mjs --since 2026-11-02 --until 2026-11-03 --top 5
```

The report is JSON on stdout. Dates are inclusive UTC calendar dates: `--since`
must be before `--until`, and the window may span at most 31 days. `--top` is
between 1 and 100. The example spans two days and cannot qualify the 14-day
target. The command uses authenticated read-only GitHub API requests; it does not
print raw logs, schedule work or write to GitHub.

The denominator counts distinct completed `main` push CI run IDs with a success
or failure conclusion. All attempts are inspected, so a failed attempt remains
visible after a later pass. Failures on other branches and events are reported
separately. A later successful run on the same SHA, or a chronologically verified
later attempt, is corroboration rather than a cause; the comparison stops at the
`--until` horizon.

The exact `the pinned SDK is the qualified version` failure is excluded only
when PR metadata positively verifies an applicable Renovate Claude SDK version
bump and the owning job's step evidence supports excluding that failure. Missing
metadata, including an unverifiable old PR head, leaves the failure unclassified.
An aggregate `check` failure is accounted for only when its steps and log match
complete evidence for the known workflow dependencies. Missing or expired logs,
cancelled, timed-out or unsupported outcomes, and capped or incomplete history
remain explicit coverage gaps.

Runs from before 2026-11-01T14:44Z (#1411) used a different workflow job layout, so
their aggregate `check` failures are never accounted for and stay `incomplete`. A
window that includes such a failure reports `insufficient-evidence`, not `met` or
`not-met`. Start a measurement window after #1411 to avoid this limit.
The report accounts only for the layout from #1411 until the legacy suites became
manual ([#1919](https://github.com/chrisbanes/cab/issues/1919)). Aggregate `check`
failures in runs with the `assistant` lanes are never accounted for and stay
`incomplete`.

The lower rate bound is confirmed unrelated failures divided by the denominator;
confirmed unrelated defaults to zero without positive causal evidence. The upper
bound counts the union of potentially failing and incomplete eligible run IDs
once. Only a complete, elapsed 14-calendar-day UTC window with an upper bound at
or below 1 in 20 establishes that the target is met. A lower bound above 1 in 20
establishes that it is not met; otherwise the evidence is insufficient. A current
or future window is incomplete at the report's `asOf` time and cannot establish
that the target is met.

Pull requests that change only Markdown at the repository root or under `docs/`
skip the build and tests, and `check` passes on the skipped jobs. Changes to
`docs/design/`, `docs/evidence/` and `docs/operations/`, which tests read, run the
automatic checks.

Manual workflow runs always run the build and the assistant lanes. Local
`npm run check` runs all tests in Chromium. For focused checks after building, use:

```sh
npm run test:built -- --suite=operator --shard=1/4
npm run test:built -- --profile=service
npm run test:built -- --profile=all   # adds WebKit
```

`chromium` is the default profile; `all` adds WebKit, and `service` excludes
browser-dependent cases while retaining service assertions in mixed test files.
Browser cases use `browserSuite` or `browserTest`; engine-specific cases declare
their engine. `--browser-files-only` serves the legacy browser lanes: it selects any
file whose text mentions `browserSuite` or `browserTest`, including an aliased import
such as `browserTest as test` and a mention in a comment or string. Missing compiled tests, unknown suites/options and empty shards
fail explicitly. `--allow-empty` lets a selection of no tests pass, with
`files=0 (no tests yet; allowed by --allow-empty)` on the selection line, a
`manifest.json` evidence record and, in GitHub Actions, a `::notice`. It cannot be
combined with `--fixture-preflight`, `--browser-files-only` or a shard other than
`1/1`. With it, the run
fails whenever the selected suites hold files that look like tests but are not
discovered, such as `*.spec.ts` or `*.test.tsx`: name tests `*.test.ts`. `--suite=all` includes the assistant suite. Each normal test run writes `file-timings.ndjson` in its test evidence
directory (set `CAB_TEST_EVIDENCE_DIR` to keep it after the run); CI uploads these with
the synthetic evidence. Refresh a profile from the evidence of a run, or any of
its shards, using:

```sh
node scripts/update-test-timings.mjs chromium 26 /path/to/evidence
```

Use `all 24` or `service 26` for the other profiles. Keep receipts from one run
separate from other runs. The updater merges the receipts over the profile's
existing weights: a measured file takes its new weight, a current file without a
successful receipt keeps its old weight, and weights for files no longer in
`test/` are dropped. It skips unsuccessful or invalid receipts and rejects a
duplicate receipt for one file. A stale weight only unbalances shards; the runner
falls back to the median for a file without one.
The Chromium and service weights use hosted CI receipts; the `all` profile uses
local measurements. Refresh the Chromium and service weights from a green manual
legacy run when they drift, and refresh `all` as runner performance changes.

When a browser fixture's `browser.close` does not complete, the fixture kills the
process group of the browser that launch started and records `browser.kill` in the
cleanup evidence; it closes listeners, auth and backing state only once that process
has exited. Otherwise, or when execution times out, that state stays held. The runner passes
`--test-force-exit`, so a file holding such state exits once its tests have reported
instead of idling until the run deadline; Playwright kills its browsers on exit.

`test:built` and `check` run the tests under a per-run `cab-run-*` directory in the
OS temp root, passed to the test process tree as `TMPDIR`, so fixtures that call
`os.tmpdir()` place their large sandboxes there. The runner removes the directory
when the run ends, including after a failure, a timeout or a forwarded SIGTERM or
SIGINT. At the next start it removes `cab-run-*` directories of the current user
whose recorded owner process has exited, which covers a runner killed outright;
directories with a live, missing or unreadable owner are kept. Test evidence
outlives the run only when `CAB_TEST_EVIDENCE_DIR` is set, as in CI. Harnesses run
directly (the `*:live` commands) and `node --test` invocations bypass the runner and
manage their own temp directories. The runner also points `CODEX_HOME` at an absent
directory inside the run root, so a service started by a test links its Codex login to
a dangling target there, never to the operator's own login. It scans the run root every
second and once after the run, and fails the run if any link into the operator's Codex
home, or any `codex/home/auth.json` link leaving the root, ever appears. A direct
`node --test` run bypasses both and must set `CODEX_HOME` to a disposable directory
itself. If the final scan cannot finish, the runner warns and keeps the run's own
status. The per-run `TMPDIR` override applies to POSIX only. A direct `node --test`
of a suite that starts a service, such as
`dist/test/execution/process-signal-shutdown.test.js`, needs a symlink-free `TMPDIR`. On macOS the default `/var/folders/...` resolves through `/var`, and
the service refuses that data directory, so pass the resolved `/private/var/...`
path as the runner does.

### Workspace lifetime qualification

Workspace generations and attributable lifecycle clocks are persisted, and the
automatic maintenance pass applies the four installation limits. Its policy, cap
ordering and Inbox item are tested with a fake clock and size table in
`test/workspaces/workspace-maintenance.test.ts`, which also measures a real disposable
tree in the worker and holds a measurement and a Git child to show coordination goes
on meanwhile; `test/operator/operator-workspace-maintenance-browser.test.ts` covers
the Inbox item in Chromium. The service tests inject the measurement, clock and wake
through the test-only `maintenancePass` option, never sleeping on real time.

`test/execution/workspace-environment-qualification/runtime-contract.mjs` qualifies
per-thread Codex scratch environment and historical resume at a new cwd, plus Claude
per-query scratch with its existing managed temporary base. Its live run passed for
both runtimes; the records are in
[`docs/evidence/1727-workspace-lifecycle-2026-11-15/`](evidence/1727-workspace-lifecycle-2026-11-15/)
(Codex in `t1-runtime-qualification.md`, Claude in
`t1-runtime-qualification-attempt-3.md`). Its deterministic tests cover request capture,
crossed-path sensitivity, production SQLite admission and terminal identity through
restart, and retained uncertainty without redispatch; they alone do not prove real
runtime behavior.
The live command refuses before runtime/auth initialization unless it receives
`--live --one-attempt --grant-file FILE` and the separately authorized grant digest
in `CAB_WORKSPACE_QUALIFICATION_AUTHORIZED_GRANT_SHA256`. A grant names exact binary
hashes, models, native disposable configuration homes, fixture and evidence roots,
expiry and the 15-minute ceiling. It names both runtimes with eight turns, or Claude
alone with four when an earlier Codex pass is reused. A grant file or its digest is not itself
permission: the controller must authorize those exact resources separately. No live
grant is bundled, and an existing checkpoint refuses a new attempt. Unknown execution
or shutdown settlement retains its identities and fixture data for reconciliation.

### Running the check in a cab-managed workspace

Agents run the full check in their cab-managed task workspaces. A task's checkout
there is a detached worktree of a bare reftable repository, and its commands run in
the harness sandbox. CI and developer checkouts use the `files` ref format, so read refs
through Git commands, never from the checkout's `refs/` or `packed-refs`. Browser engines do not start in these sandboxes,
so the check there runs with the service profile: `npm ci`, then
`npm run typecheck`, `npm run lint` and `npm run format:check`, then
`npm run build && npm run test:built -- --profile=service`. The workspace needs this
environment:

- **Codex:** the sandbox writes only the task workspace and the managed repository's
  Git roots; the OS temp root, `/tmp` and `~/.npm` are not writable. Every task turn
  sets `CAB_SCRATCH_DIR` to the task's `scratch` directory and `TMPDIR` to the same
  directory. Set `npm_config_cache="$CAB_SCRATCH_DIR/npm"` before `npm ci`. Tests
  listen on loopback, and Codex allows that only with the project's command network
  access on.
- **Claude:** every task turn sets `CAB_SCRATCH_DIR` as for Codex; the sandbox points
  `TMPDIR` at the task's private temporary directory. Set `npm_config_cache` as for
  Codex. Loopback listening needs the project's local listening setting on.

Keep temporary files and caches under `$CAB_SCRATCH_DIR`, not in the checkout. Scratch
is the task's own disposable space: its contents survive between turns, but cab does
not preserve them as work.

Tests that need host access a sandbox denies check it once, before they run, and
skip with the reason (`# SKIP process identity is unavailable here: ...` or
`# SKIP writing directly under /tmp is denied here ...`): reading process identity
with `ps`, and creating the Claude runtime's `/tmp/ens-*` temporary base directly
under `/tmp`. Everywhere the access works, including CI, those tests run in full. The
probes are in `test/fixtures/host-access.ts`; mark a new test that needs such access
with `{ skip: processIdentityDenied() }` or `{ skip: slashTmpDenied() }`. With `CI` set,
a probe that finds its access denied fails the test run instead of skipping.

To reproduce the Codex sandbox from a workspace's `repo-1` without a model, run each
step (`npm ci`, `npm run build`, then the tests) through `codex sandbox` with the
policy cab gives a task turn; the last step is:

```sh
W="$(cd .. && pwd)" M="$(git rev-parse --path-format=absolute --git-common-dir)"
mkdir -p "$W/tmp" "$W/npm-cache"
TMPDIR="$W/tmp" npm_config_cache="$W/npm-cache" codex sandbox \
  -c 'sandbox_mode="workspace-write"' \
  -c sandbox_workspace_write.exclude_slash_tmp=true \
  -c sandbox_workspace_write.exclude_tmpdir_env_var=true \
  -c sandbox_workspace_write.network_access=true \
  -c "sandbox_workspace_write.writable_roots=[\"$W\",\"$M/objects\",\"$M/reftable\",\"$(git rev-parse --path-format=absolute --git-dir)\"]" \
  -- npm run test:built -- --profile=service
```

Real App Server
qualification is separate and runs only when requested explicitly, for example
`npm run recovery:live` and `npm run planned-restart:live`,
which require their `--live` opt-in
(see the other `*:live` scripts in `package.json`). Signal restart and bound-turn
recovery use `node test/execution/signal-qualification/live-signals.mjs --live
--max-turns 20 --max-attempts 1 --deadline-ms 1800000 --grant GRANT_FILE`. It
refuses without a root grant naming the clean head and tree, and it rebuilds
`dist/` first. Its offline contract test runs without opt-in. Set
`CAB_SIGNAL_OFFLINE_MATRIX=1` on macOS to also run the full six-case journey over
model-free fake runtimes before a live attempt. These checks do not prove
physical sleep/wake behavior, operational host-restart recovery or private remote
Tailscale access.

The production service runs the Claude runtime
([ADR-1008](adr/1008-claude-code-execution-harness.md)) beside Codex; agents
select it explicitly. Both use the service user's native subscription login and
configuration. Preserve `HOME`, `CODEX_HOME` and `CLAUDE_CONFIG_DIR`; sign in with
the harness's own tools. cab accepts no new token-reference or skill-selection
writes. See [native setup](operations/standalone-macos.md#native-coding-harness-setup)
for environment, migration and rollback details.

`node test/execution/user-setup-qualification/run.mjs --live
--facet=lifecycle --grant-file APPROVED_LEDGER_PATH` runs the bounded
production-service lifecycle proof; use `--facet=native` for native compatibility.
It requires an explicit retained grant, records failed starts and
turn reservations, enforces attempt/turn/time limits and verifies exact owned
process cleanup. Do not renew an expired window or infer extra attempts. Earlier
qualification drivers, including `mixed-runtime:live`, retain their historical
fixture inputs and grants; they do not replace the native-setup proof or authorise
new token use.

The command surface is `npm run service -- <serve|operator|run|list> ABSOLUTE_DATA_DIR`.
`run` also takes `workId`, `prompt`, an existing absolute workspace directory,
and optionally `previousWorkId` for a follow-up in a completed conversation.
`serve` initializes the database and App Server, then waits for SIGINT or SIGTERM.
Both `serve` and `operator` also stop with an unsuccessful exit status after an
unexpected service-owned background failure. Provider failures already recorded
as incomplete source observations or power-admission holds remain visible through
those existing states; they do not trigger this fatal exit. Normal signal-driven
shutdown remains successful. Each also writes a start and an exit line to stderr, and
a failure writes its sanitised error there; see
[the macOS guide](operations/standalone-macos.md) for the log contents.
Reusing a work ID never resubmits it. A held turn is released only by held-turn
release; there is no force unlock. Automatic retry is limited to an exact
terminal `serverOverloaded` or `rateLimitExceeded` failure with known retry
telemetry, settled effects, ended callbacks, and no Stop or known survivor. Codex
and cab retries share a two-retry limit; uncertain or other failures remain
held.
On first use, the directory must be empty or carry cab's standalone marker.
Claiming an empty directory owned by the service user sets its mode to `0700`; an
existing marked directory keeps its mode, and readiness reports one that permits
group or other access.
Startup can also recover an interrupted first start when the only files are an
empty `.cab-owner.sqlite`, its SQLite journal if present, and an absent or
partial marker whose contents match the beginning of the expected marker.
Unrelated unmarked contents, including prototype data, remain refused.
The service database is `standalone.sqlite`; `.cab-owner.sqlite` provides
cross-process ownership of the marked directory.
Initialize a separate operator password with
`npm run operator-auth -- init ABSOLUTE_AUTH_FILE`, then set
`CAB_OPERATOR_AUTH_FILE` and `CAB_OPERATOR_ORIGIN` before starting the
`operator` command. Use the exact loopback origin (including port) for local
access or an HTTPS origin for a separately managed private transport. Use a
canonical origin without a trailing slash. The server binds to `127.0.0.1` by
default; see [the macOS guide](operations/standalone-macos.md) for host service
configuration. It does not configure Tailscale Serve.
After starting `operator`, use the live service as the same OS account:

```sh
node dist/src/cli/main.js auth status --local --local-state /absolute/private/cab-data
node dist/src/cli/main.js project list --local --local-state /absolute/private/cab-data
node dist/src/cli/main.js connection local development --local-state /absolute/private/cab-data
node dist/src/cli/main.js connection use development
```

No token, Keychain or separate CLI login is needed. Without a saved selection the
CLI automatically discovers `CAB_LOCAL_STATE`, else the default installed service
by its install record, else the default data directory; select another installed
service with `--local --local-installation STATE/launchd/LABEL.json`.
Existing selected token connections remain restricted and never fall back. The
service-managed `DATA_DIR.local-access` sidecar must stay private (directory 0700,
file 0600), beside rather than inside the data directory. Do not copy it into a
task workspace or snapshot. Restart rotates it without a new CLI login; stale or
unsafe state fails with a repair instruction. Local login/logout explain
OS-account access; logout cannot disable that access. Browser login remains
password-based. This trusts all processes under that OS account; the managed
assignment guard is not process isolation.

Sessions are in-memory and reset on restart. The [command boundary](design/s04a-command-boundary.md)
describes domain commands and admission records; the [operator UI design](design/s04c-operator-ui.md)
describes the authenticated web boundary and its UI limits.

`StandaloneService.provisionTask` durably binds a domain task to one retained
workspace, including repository-free and multiple-repository tasks.
`submitTask` resolves that binding and captured assignment revisions before
writer admission. Capacity-waiting turns own neither a writer nor a reservation.
A bound successful terminal report admits a successor only after registered
cab callbacks finish and no hold or known survivor remains. `stopTask`
synchronously persists the Stop hold and returns a bounded observation; only
`resumeTask` clears the independent Stop hold. Startup reconciliation observes
exact execution identities and never replays an ambiguous generation. Held-turn release
frees only the exact generation's writer and capacity holds.
`replaceConversation` keeps assignment snapshots while advancing its conversation
revision, and `recordTaskResult` rejects early or stale results.
`removeTaskWorkspace` takes only a trigger, derives every safety fact itself and
refuses unresolved task work.
These service contracts do not provide physical process containment. An untracked
detached child may overlap a later writer after qualified normal success.

Held turns are released by held-turn release (`src/standalone/held-turn-release.ts`);
receipts of the retired recovery commands that earlier builds recorded still read back
through `operation get`. Independent holds remain and a release dispatches nothing.
The retained factory receives the same privacy-aware `OperatorApi` as the SPA.
Offline signal fixtures exercise real adapter child spawns without model turns;
real-runtime signal/recovery qualification remains separate from browser coverage.

## Operator CLI

The packaged `cab` executable (`package.json` `bin`, built to
`dist/src/cli/main.js`) talks only to a running `operator` service. Install it from
a checkout with `npm run build && npm pack`, then `npm install -g ./cab-*.tgz`,
or run `node dist/src/cli/main.js` directly.

This packed install exercises the existing command surface. The primary release
target is the same `@chrisbanes/cab` package published to npm, containing both the
server and operator commands; there is no separate CLI product. npm publishing
and npm-based service install/upgrade remain unimplemented and unqualified
([ADR-1011](adr/1011-packaging-and-distribution.md)).

The npm packaging tests install the packed tarball with default npm caching, not
`--prefer-offline`, so a local cache that predates a dependency bump revalidates its
registry metadata instead of failing with `ETARGET`; the tests therefore need registry
access, as CI has. The release script's `verify-npm` step keeps `--prefer-offline` so
release verification does not depend on registry availability; if it fails with
`ETARGET` on a stale cache, run `npm cache verify` and retry with network access, or
point `npm_config_cache` at an empty directory.

`cab` (bare, which exits 2 with the `Fix:` line on stderr) and `cab --help`
print a short start-here block: `auth login`, `doctor`, `project list`, `task list`,
`task get`, `task create` and `inbox list`, the area names and these forms.
`cab help AREA` and `cab AREA --help` print that area's commands (exit 0,
stdout); `cab --help --all` lists every command and option, with the `service`
and `snapshot` commands in their own block after the operator commands. Help is
plain text on stdout, also with `--output json`. A usage error prints its message,
then the usage lines of that command (or of its area, or the area names when the
command is not recognised), then `Fix: Run 'cab --help'.`.

1. Sign in to the web UI and create a credential under **Settings → CLI
   credentials**. Choose read-only or read/write and a lifetime of 7–90 days. The
   token is shown once; rotate to issue a replacement, then revoke the old one.
   Revocation is irreversible.
2. `cab auth login --url ORIGIN` stores connection `local` (the name `service
   install` uses) unless `--connection NAME` or `CAB_CONNECTION` names another.
   A name nobody chose refuses (exit 2, nothing prompted, sent or changed) to re-point
   an existing `local` at a different origin, to add `local` for an origin another
   connection already has, or to add `local` beside saved connections when none is the
   default (every bare command would then be ambiguous); the `Fix:` line names the
   connections. It never changes the default: `cab connection use NAME` does. Pass
   `--connection NAME` to log in to a second service, to replace a named connection, or
   to add a second one for the same service. It says where the token comes from, then
   prompts for it with masked input and stores it in the macOS Keychain (service
   `cab-cli`, account = connection name). For unattended callers, pass `--token-file PATH` instead: a
   regular, non-symlink file owned by you with mode `0600` or stricter, holding one
   token. The file is referenced, never copied. There is no literal-token flag and no
   plaintext fallback; without the Keychain or a token file, login fails with
   `credential-store-unavailable`. Success ends with `Next: cab doctor` (with
   `--connection NAME` when that login is not the one a bare command selects).
3. `cab auth status` (the connection, its saved `URL:`, the installation, the
   credential and `API: version N`; the capability list and the service's own origin
   are in `--output json`), `cab task get TASK_ID [--output json]`,
   `cab connection list|use NAME|remove NAME` and `cab auth logout`.
   Logout and removal delete only local state; the server credential stays active
   until revoked or expired.
   `task get` prints the task's State as the web UI's column (Ready, Running, Waiting,
   Paused, Stopping, Uncertain, Draft, Done or Cancelled), then `Version:`, `Lead:`
   (the lead's name and, once it has one, its assignment id, the `--to` of `task
   message`; no line without a lead), `Execution:` (the execution state, with the holds
   in the UI's words after `held:`) and `Next:` (who acts next, by the List's rule; an
   operator action also names `cab inbox list --project ID`). The three ownership
   holds (writer, capacity and uncertainty) read as one `Ownership held`; `Stop
   requested` and `Task hold` are the others. The separate flags stay in JSON and
   in `recovery get`.
Project lifecycle commands use the selected service and normal request journal:

```sh
cab project archive PROJECT_ID
cab project restore PROJECT_ID
cab project delete PROJECT_ID --preview
cab project delete PROJECT_ID --confirm-name 'Exact project name' --expected-version VERSION --preview-digest DIGEST
```

Archive requires a paused, drained project. Restore keeps it paused. Inspect the deletion
preview before confirming: deletion can force-discard dirty, untracked and unpushed work
in captured managed worktrees. External branches, PRs, issues and tracker items remain.
There is no `--yes` or `--force` bypass. `project get` reads archived history or the old ID's
deleted tombstone; cleanup progress is separate from the original deletion receipt.

A lost lifecycle reply retains its request ID. Check the original operation before retrying.
When an archive/restore attempt selected a version automatically, use the original
`--expected-version` printed with the failure and its `--request-id`; the CLI never substitutes
a newer version for that request. Lifecycle journal entries retain only a body digest,
not the confirmation body or private cleanup material. Delete retries require the same
name, version and preview digest. The service rechecks every confirmation atomically.

4. Read-only browsing, with either credential scope:
   - `project list [--archived]`, `project get ID`, `project instructions ID [--revision N]`,
     `project revisions ID` and the same
     for `profile`;
   - `task list [--project ID] [--state open|done|cancelled]`,
     `task search QUERY [--project ID] [--type task|decision|result] [--after T]
     [--before T] [--historical]` (times are ISO-8601 or epoch milliseconds) and
     `task messages TASK_ID`;
   - `assignment get|history|instructions ASSIGNMENT_ID`;
   - `result list TASK_ID`, `result get TASK_ID RESULT_ID` and
     `artifact get TASK_ID ARTIFACT_ID --out PATH`.

   Tables lead with the title or name and end with the full id, which every command
   takes: `task list` is `Title`, `Project` (the name, and omitted under `--project`),
   `State` and `Next` (the web UI's column and who acts next), `Lead` and `Task id`;
   `task search` is `Title`, `Project` (omitted under `--project`), `Type`, `Created`, `Excerpt` and `Task id`;
   `project list` is `Name`, `Lead` (the agent's name), `Paused`, `Version` and
   `Project id`; `--archived` adds an `Archived` column. `profile list` is `Name`, `Revoked`, `Version`, `Summary` and
   `Profile id`. `project list` and `profile list` end with a `Runtime:` line only when
   the runtime is unavailable.

   Lists take `--limit N` (default 50, at most 200; task list caps at 100 and search
   at 50, reported as `limit-capped`) and `--cursor TOKEN`. One invocation reads one
   page: human output ends with a `More:` line giving the next command, and
   `--output json` adds `pagination` and `coverage` (completeness, gap codes and the
   service observation time). A cursor tied to another command or other filters is
   rejected; one the service no longer recognises fails as `cursor-stale` (exit 4),
   so restart without `--cursor`. Instruction views are reconstructed from retained
   revision records, not the submitted prompt, and still redact credentials and
   private paths. `--out` creates a new file with mode `0600` only after the bytes
   match their digest; an existing path is refused (`output-exists`) and a mismatch
   (`integrity-mismatch`, exit 5) leaves no file.

5. Configuration changes, with a read/write credential to apply:
   - `profile prepare PROFILE_ID` (`--avatar EMOJI|INITIALS:COLOUR|none` sets the
     agent's avatar: one emoji, or one or two letters or digits with a colour such as
     `MB:teal`; anything else is refused before sending; `--connector-tools
     TOOL|codex:SERVER[,...]|none` replaces the agent's connector tool list (claude.ai
     tools for Claude turns, `codex:<server>` for Codex turns), refusing a malformed
     name or a tool that sends or deletes before sending; `profile get` adds who decides a
     listed call at each level and that a message can steer the agent), `profile prepare-create`, `project prepare
     PROJECT_ID`, `project prepare-create`, `project prepare-permitted-agents PROJECT_ID`
     (`--permitted-agents ID,ID|none`), and
     `capacity prepare` read the current state and write a change document with mode
     `0600`, to `--out FILE` or by default to `./cab-<kind>-<id8>.json` (kind
     such as `project-configure`, id8 the first eight characters of the target's ID;
     `cab-capacity-configure.json` for capacity). A default name that is taken
     becomes `-2` to `-99`, chosen by creating the file exclusively, so a prepare
     never overwrites a document and two at once never share one; when all 99 are
     taken the prepare is refused (`output-exists`). An explicit `--out` still
     refuses an existing path, and `--out -` and an empty `--out` are refused
     (`usage`). The `Apply with:` line quotes the path as one shell word. Nothing is
     sent. A document holds one command, the
     service installation, the target and expected revision (capacity: the limits it
     was prepared against), a diff and a preparation-time affected-assignment list.
     That list is informational: assignments created later may also become stale,
     and bound leads without an assignment row are not listed.
   - `profile apply`, `project apply` (project and Permitted agents documents) and
     `capacity apply` take `--file FILE [--request-id UUID]`. Apply refuses a
     symlinked, group/other-readable, oversized, malformed or modified document
     (`change-document-invalid`) and a document for another installation
     (`wrong-service`), then sends exactly the stored command. It never prompts,
     rebases or overwrites: a stale revision or capacity value is `conflict` (exit
     4); prepare again.
   - `apply --file FILE --dry-run` validates the document as `apply` does (owner-only,
     size, schema, digest, kind, command) and prints its stored change, the origin and
     installation it was prepared for and the `Apply with:` command, without connecting
     (no request, no journal line; `data` is `{file, document}`). It does not check
     staleness or the installation, and says so; `apply` still refuses both. It takes no
     `--request-id`.
   - Agent and project instructions are `--instructions TEXT|-` (`-` reads standard
     input, text only, as for `task create --outcome -`) or `--instructions-file PATH`
     on `profile|project prepare-create` and `profile|project prepare`; give one, and
     neither with `--restore-revision`. Instruction text is at most 16,000 Unicode
     characters (code points) however it is given. Other text-file flags
     (`--capabilities-file`, `--edit-file`, `--message-file` and the
     like) take files only.
     An empty `profile list` ends with a `Next:` line naming `profile prepare-create`.
   - `--restore-revision N` proposes revision N's exact instructions as a new
     revision, and refuses redacted or omitted text. `--revoked`, `--paused`,
     `--permitted-agents none` and
     `--project-limit PROJECT_ID=N|none` and `--agent-limit AGENT_ID=N|none` are the
     reverse paths. Creation is not
     reversible: revoke an agent or pause a project instead. Runtime, model, repository and GitHub settings are not offered.
   - `assignment apply-current ASSIGNMENT_ID --expected-version N` rebinds the
     assignment to the current agent and project revisions for its next turn; an
     active turn is not rewritten. Adoption is one-way: restore older text as a new
     revision and adopt again. A completed lead stays resumable: a later
     `task follow-up` resumes it under the adopted revisions.
   - `capacity get` shows the global limit, minimum lead slots and lead usage, and
     each agent's and project's limit (`none` without one) and usage.
     `capacity prepare` takes `--global-limit N`, `--min-lead-slots N`,
     `--agent-limit AGENT_ID=N|none` and `--project-limit PROJECT_ID=N|none`; a
     document prepared before minimum lead slots existed is refused and must be
     prepared again.
   - `workspace list` measures each task workspace's disk use on request and prints its
     task, title, size and the time since its last turn ended, then the total of the
     measured sizes. A size still being measured after 2 seconds reads `Measuring…` (run
     it again), and one that could not be measured reads `Unknown`; the total leaves both
     out and says how many. `--output json` carries sizes in bytes.
   - `operation get REQUEST_ID --scope project:ID|profile:ID|system:capacity --type
     TYPE` reads a recorded receipt; the same UUID in another scope or type never
     selects it.

   Before sending, a write appends its service installation, scope, type, key and
   document digest to `requests.jsonl` in the configuration directory (mode `0600`);
   it never holds request bodies, instructions or tokens. Re-running `apply` on the
   same document reuses that key, so the service replays the recorded receipt. A
   lost or ambiguous response exits 6 with the full identity, a ready-to-run
   `operation get` and the exact retry. `apply` reports what it knows of that from
   this machine's journal alone, in `data.replayed`: `true` when the journal already
   holds a receipt for the key (the output starts `Already applied (replay); nothing
   changed.` and omits the effect notes), `null` when an earlier attempt may have
   lost its reply, or `--request-id` names a key the journal has not seen (the
   second line says so; the change is still applied once), and `false` for a first
   apply. A replay of a key applied from another machine reads as `null`. Exit codes:
   2 invalid input, 3 authentication or scope, 4 conflict or policy denial (`policy-denied`), 5
   unavailable (including `journal-unavailable`, when nothing is sent), 6 unknown
   outcome, 7 unsupported service. Every operator command (including `auth`, `connection` and the read commands) refuses, before it acts, an option its usage line does not name (`usage`, exit 2, nothing sent or changed); `--connection`, `--local`, `--local-state`, `--local-installation`, `--output` and `--help` are always accepted (a local state or installation selector requires explicit local selection or adoption), and `--version` and `--help` are answered before any command. Every
   human error of the operator commands ends with one `Fix:` line on stderr
   (`src/cli/remedy.ts`). `service` and `snapshot` print their usage errors (the
   message, their own command lines and the same line) but keep their own lifecycle
   error reporting. A
   write that succeeds may end with `Next:` or `Waiting:`/`Fix:` lines; JSON and
   JSONL output carry neither, so envelopes, codes and exit codes do not change.
   A refused or unresolved connection (nothing sent) omits the request ID from the
   human line only.

   The `--expected-*` flags check different records, so each command's help prints one
   line under its usage naming the record its flag refers to and the command that shows
   it (the task, an assignment, an agent, a project or its Permitted agents, the source
   configuration, a placement conflict, a question, an approval or a publication review). No flag is renamed:
   `--expected-version`, `--expected-revision`, `--expected-task-version` and
   `--expected-conversation-revision` keep their meaning, and `task configure` keeps
   reading the version itself when `--expected-version` is omitted.


6. Execution diagnostics, with either credential scope:
   - `execution list (--task ID | --assignment ID | --project ID)` lists task-bound
     executions newest first with their capture state (`captured`, `baseline` or
     `not-captured`). `execution get WORK_ID` shows the bound identities and
     revisions, observed settings with their source (`service-admitted`,
     `runtime-reported` or `unknown`), counts and capture health.
   - `execution inputs WORK_ID [--compare-current]` shows the captured submission
     of cab-supplied inputs (request, role, review references, project and
     agent instructions) with the submitted byte count and SHA-256. It is not
     the runtime's effective prompt. It is the only diagnostic view that leaves the
     execution's own instruction text readable; credentials, patterns and private
     paths stay redacted, and `logs` shows instruction segments only as
     `[redacted]`. An execution without a captured submission shows a
     labelled reconstruction from retained revisions instead.
     A segment the resumed thread already held is listed with its revision and
     marked not sent, not as a gap; a turn normally carries each instruction
     revision once per thread. `--compare-current` compares bound and current instruction
     revisions and agent runtime settings.
   - `logs --execution WORK_ID [--kind input|setting|runtime|tool|service]
     [--severity info|warn|error] [--after T] [--before T] [--limit N] [--cursor
     TOKEN]` reads one ascending page; `data.resumeCursor` always resumes after it.
     `--follow` polls every `--interval S` (1–30, default 2) for at most
     `--max-duration S` (default 900, maximum 86400), holding one page at a time.
     It ends when the execution has finished and is drained, at the duration bound
     or on Ctrl-C, and prints a `Resume:` command. Each poll is a fresh
     authenticated request, so revocation or expiry stops it with exit 3; three
     consecutive unavailable polls exit 5 with the resume cursor. `--output jsonl`
     (logs only) writes one `cab.cli/v1` record per line: `item`, `gap`, `end`
     or `error`.
   - `doctor` reads the service's readiness checks (the same read as Settings →
     Readiness) and reports each as Pass, Fail or Not configured with one fix line
     per problem. It needs `diagnostics.read`, changes nothing, never prints token
     values or paths, and exits 0 whenever the read succeeds, whatever the checks
     report. `--output json` returns the unmodified service `data`.

   `execution list`, `execution get` and `logs` print their two capture notes (tool
   observation is incomplete; reasoning summaries are collected, unavailable or have no
   recorded request for that execution) only with `--verbose`, once
   each, and a `More:` or `Resume:` line keeps the flag. `coverage.notes` in JSON
   carries them either way. Only those three commands take `--verbose`; any other refuses it.

   Capture is on by default (`enhanced`) for task-bound executions; `project.configure`
   with `diagnosticCapture: "baseline"` (shown by `project get`) reduces later
   executions to an execution row and a `capture-baseline` gap, and `"enhanced"`
   restores it. Neither erases anything. Runtime events are tool-like items
   (command executions with command, working directory, status, exit code and
   bounded output; other item types by type and status only) and turn status.
   Claude records Bash as command executions (command, status, exit code and
   bounded output, with no working directory), `Write` and `Edit` as file changes,
   and other tools by name and status; its `cab_*` tools appear as coordination
   records, not runtime items, and its `TodoWrite` calls only as plan updates. Every
   runtime item is stamped with its observation time
   ([ADR-1025](adr/1025-conversation-activity-plans-and-change-notifications.md)); file
   changes keep up to 25 repository-relative paths (a path outside the workspace is
   stored as "outside workspace"), and allowlisted non-command tools keep one target
   (Read, Write and Edit path; Grep and Glob pattern; web search query; MCP
   `server/tool`; Agent subagent type), dropped whole when over its cap, with paths and
   Glob patterns never absolute, and redacted again on every read. No message text,
   deltas or reasoning enters diagnostic runtime items and tool observation is never
   claimed complete. [ADR-1028](adr/1028-reasoning-summaries.md) implements opt-in Claude
   summaries in separate turn storage, with a 16,000-character prefix cap and
   fail-closed turn-start/current/deleted-project redaction. The project setting
   applies at admission. Confirmed erasure fences old admissions durably and leaves
   the opt-in unchanged; retention follows conversation history, including replaced
   conversations. Detail and event health reports `collected` only for valid retained
   exact-bound summary metadata with available current redaction. An on/enhanced
   admission without it reports `unavailable`, including opted-in Codex, Claude with
   no summaries, and confirmed deletion. Off/baseline or no recorded eligible
   admission reports `not-requested`; historical unknowns do not establish that
   the setting was off. Today's opt-in/out and diagnostic pruning do not rewrite
   these facts. List notes stay neutral; follow uses its last successful page (or
   a neutral note before any page), once at the end.

   `logs --verbose` additionally requests retained summaries with
   `includeReasoningSummaries=true` on every events page, including follow polls
   and cursor resume. Human output shows a **Reasoning summary** block beneath
   the matching `execution-settled` service event, preserving the full retained
   multiline text. A truncated value adds `Reasoning summary truncated; only the
   retained prefix is shown.` JSON and JSONL carry optional
   `reasoningSummary: {text, truncated}` on that same event; no extra record is
   emitted. Human output uses the existing terminal-control protection; machine
   output escapes controls while preserving the decoded text.

   Only the returned settlement event can carry a summary. Kind, severity,
   inclusive `--after`/`--before` times and cursor paging apply to that event;
   follow prints it once after capture flush and settlement, even if the runtime
   failed. A cursor that already passed it does not replay it when verbose is
   added. Missing capture, a crash without settlement, execution item/byte limits,
   a failed settlement write or diagnostic pruning means no CLI summary, even if
   conversation storage still retains one. There is no fallback lookup or second
   truncation. Without `--verbose`, requests and human/JSON/JSONL output remain
   unchanged. Execution list/get still disclose only capture notes and metadata.

   Payloads are redacted before storage and again with current exclusions on every
   read; when exclusions are unavailable an item reads as
   `omitted/redaction-unavailable`. Capture, storage or pruning failures become
   gaps and never change admission, holds, recovery or a turn's outcome. Gaps map
   onto the coverage codes: omitted or size-limited items `item-omitted`, redacted
   text `content-redacted`, failed redaction `redaction-unavailable`, expired,
   evicted, failed, interrupted, late and limit gaps `evidence-gap`, and baseline or
   uncaptured executions `evidence-unavailable`.

   Agent plans are a separate curated record per assignment, not diagnostic items
   ([ADR-1025](adr/1025-conversation-activity-plans-and-change-notifications.md)).
   Codex `turn/plan/updated` notifications and the lead's successful Claude `TodoWrite`
   calls each record the plan's steps (text, and pending, in progress or done) with done
   and total counts; `explanation`, `activeForm` and subagent calls are dropped. At most
   50 steps are kept, a step over 1,024 UTF-8 bytes keeps only its status, and a payload
   of more than 1,000 steps or one that fails validation records nothing. Step text is
   redacted before storage and again on every read; without exclusions the snapshot is
   omitted and its counts kept. Only the assignment's newest change keeps its steps, an
   unchanged plan records nothing, and the rows are deleted with the project. Each plan
   tool is behind a CLI gate that cab sets: Codex starts with
   `tools.update_plan.enabled=true`, and Claude turns set `CLAUDE_CODE_ENABLE_TASKS=0`
   and `CLAUDE_CODE_ENABLE_TODO_TOOLS=1`, as qualified on codex-cli 0.166.0 and Claude
   Code 2.1.318. The agent decides whether to plan, so a missing plan is not evidence
   that none was made.

   Task change notices
   ([ADR-1025](adr/1025-conversation-activity-plans-and-change-notifications.md)) come
   from `TaskChangeFeed` (`src/standalone/task-change-feed.ts`), which observes every
   committed write at the shared `CachedDatabase` facade. A write binding a watched
   task's task, assignment, work or imported-item id is that task's; one binding its
   project id counts only when the commit wrote no task or assignment record, and a
   parameterless write that changed rows and names no watched id notifies every watched
   task. A commit whose attributed tables are all in `timelineCaptureTables` emits
   `timeline`, anything else `read`. Add a table there only when the task read never
   reads it, with a case in `test/operator/task-change-feed.test.ts`;
   `test/operator/task-change-coverage.test.ts` probes each write category.
   `GET /api/operator/tasks/:taskId/stream` (`src/standalone/operator-task-stream.ts`)
   relays them as `read`, `timeline` and `heartbeat` events with `data: {}`, coalesced
   per task for 200 ms, with a heartbeat every 15 s. A session holds at most 3 streams
   and the service 32; beyond either the route answers 503 with `retry-after: 30`. A
   reader stalled for two heartbeats is disconnected. The browser
   (`web/src/task-change-stream.ts`) debounces notices for 300 ms (2 s at most), treats
   45 s without a frame as a dropped stream, reconnects after 1 s doubling to 30 s with
   ±20% jitter, refetches once after each reconnect and closes after 60 s hidden. A write
   keyed only by another identifier (a delivery operation, a runtime question, another
   task) is not attributed, nor is a change made between the page's opening reads and
   its first connection, so the page polls every 60 s while the stream is healthy and
   every 15 s otherwise. Browser
   tests that drive the 15-second poll with the page clock call
   `withoutChangeStream(page)` from `test/fixtures/background-refresh.ts`.

   `project prepare PROJECT_ID --diagnostic-capture enhanced|baseline` previews and
   applies the mode change through the same revision-checked, replay-safe flow;
   omitting the flag leaves the mode unchanged.

   `project prepare PROJECT_ID --command-network-access true|false` changes the
   project's command network access the same way. It applies to Codex task turns
   admitted afterwards; running turns keep their policy.

   `project prepare PROJECT_ID --local-listening true|false` changes the project's
   local listening the same way. It applies to Claude Code task turns admitted
   afterwards; running turns keep their policy.

   `project prepare PROJECT_ID --sandbox strict|escalate-approval|escalate-auto-review|unsandboxed`
   changes the project's sandbox level the same way. It applies to task turns admitted
   afterwards (`escalate-approval` and `escalate-auto-review` to Codex task turns only;
   Claude Code turns stay `strict`); running turns keep their policy. The flag is explicit and asks no
   confirmation; Settings confirms a change to `unsandboxed`.

   Retention: items older than `CAB_DIAGNOSTIC_RETENTION_DAYS` (1–365,
   default 30) are deleted hourly; beyond `CAB_DIAGNOSTIC_STORAGE_MIB`
   (16–1048576, default 1024) the oldest items are evicted. Invalid values fail
   service startup. `service install|upgrade` take `--diagnostic-retention-days` and
   `--diagnostic-storage-mib` and write them into the LaunchAgent. Each execution
   keeps at most 16 MiB and 8192 items and each item at most 64 KiB (a 4 KiB
   command or 48 KiB text field over its cap is replaced whole, never cut). Pruning removes items only; executions and coalesced gap counts
   remain. The quota bounds stored payload text, not the database, WAL or backups,
   and older backups keep what they held.

7. Operating tasks and attention. `inbox list`, `question get` and `approval get`
   work with either scope; the rest need a read/write credential (a read-only one
   exits 3 before anything is sent):
   - `task create [--project ID] --title T (--outcome TEXT|- | --outcome-file FILE)
     [--ready true|false] [--blocker ID]... [--agent PROFILE_ID]`, `task configure
     TASK_ID [--expected-version N] [--title T] [--outcome TEXT|- | --outcome-file
     FILE] [--ready true|false]` and `task add-dependency|remove-dependency TASK_ID
     --blocker ID --expected-version N`. `--outcome -` reads standard input (text
     only, until it closes; Ctrl-C cancels), and the inline and file forms are
     mutually exclusive. Outcome and instruction text, however given, is at most
     16,000 Unicode characters (the service's text-field limit); longer text is refused
     before anything is sent. `task create` is ready unless `--ready false`; without
     `--project` the item belongs to the built-in project.
     `task configure` without `--expected-version` sends the version of the task read
     it already makes; an edit between that read and the send is a `conflict` (exit
     4). `--agent` names the task's agent: the project's default agent or one of its
     permitted agents (`forbidden`, exit 3, otherwise); without it the task gets the
     default agent. A lost reply is an unknown outcome (exit 6): repeat the command with the printed
     `--request-id` and `--expected-version` to settle it. The same command without
     them reads the current version, which is a new request if the lost one applied
     and the same request if it did not; if it applied, the old `--request-id` alone is
     refused as `conflict` rather than applied twice. Imported tasks keep provider-owned title and outcome
     (`policy-denied`) and readiness. The task and initial-assignment ids are derived
     from the request key, so a retry rebuilds the same command. `task create` and
     `task resume` end with the task's `Waiting:`/`Fix:` lines, as `task get` prints
     them, or with a `Next:` command (`task get`, or `task configure ... --ready
     true` for a task created not ready). A stale `--expected-version` on a task or
     assignment write is `conflict` (exit 4) naming the current version and the
     read command to run.
   - `task snooze TASK_ID --until TIME` hides an open task from Needs you, and from the
     actionable `inbox list` and push notifications, until TIME: ISO 8601 with `Z` or an
     offset, such as `2026-12-02T09:00:00Z` or `2026-12-02T09:00+01:00` (anything else is a
     usage error, exit 2; a time not in the future or a closed task is `invalid-input`).
     Nothing is answered or dismissed. `task unsnooze TASK_ID` ends it early; when TIME
     passes the task returns by itself. `task list --snoozed` lists snoozed tasks with a
     `Snoozed until` column; every `task list` shows `Priority`. `inbox dismiss` and
     `inbox restore` on a snoozed task's request exit 4 (`conflict`) naming the task to
     unsnooze. `task priority TASK_ID --level low|normal|high|urgent` sets the priority that
     orders Needs you; an agent can't change a priority set here until `task priority
     TASK_ID --agent-decides` hands it back, keeping its value. Neither takes
     `--expected-version`: they leave the task's version alone. `task get` prints
     `Priority:` and, while snoozed, `Snoozed: until TIME`.
   - `schedule list` (either scope) prints each schedule's id, name, times, next due time
     (`paused` while paused) and version. `schedule create [--project ID] --name N
     (--instructions TEXT|- | --instructions-file FILE) --at HH:MM [--days
     daily|weekdays|mon,tue,...] [--time-zone ZONE] [--agent PROFILE_ID]` creates one,
     in the built-in project without `--project`; `--days` defaults to `daily` and
     `--time-zone` to the CLI host's IANA zone. `schedule edit SCHEDULE_ID
     [--expected-version N] [--name N] [--instructions ...] [--at HH:MM] [--days ...]
     [--time-zone ZONE] [--agent PROFILE_ID|default]` changes the given fields, keeping
     the rest of the times; `schedule pause|resume SCHEDULE_ID [--expected-version N]`
     and `schedule delete SCHEDULE_ID [--expected-version N]` complete the set. Every
     form takes `[--request-id UUID]`. A time, day list or zone that doesn't parse is
     `invalid-input` before anything is sent; `--agent` follows `task create`'s rule.
     Without `--expected-version` a change sends the version `schedule list` reads, and
     a stale one is `conflict` (exit 4) naming the current version. A new schedule's id
     is derived from the request key. Deleting cannot be undone, and keeps the items
     the schedule created.
   - `task message TASK_ID --to ASSIGNMENT_ID --expected-version N --message-file
     FILE` addresses a pending or running assignment for its next eligible turn; it
     admits no work. A completed project lead is refused with a pointer to `task
     follow-up TASK_ID --expected-version N --message-file FILE` (N is the lead's
     assignment version), which resumes the lead of an open task subject to
     admission, pause, Stop, dependency and capacity holds. A done task is never
     reopened.
   - `inbox list [--status actionable|resolved|dismissed] [--kind question|approval|result-review|intervention|runtime|workspace-maintenance] [--project ID] [--limit N]
     [--cursor TOKEN]` pages server-side (at most 100). Interventions name `task get`. A
     `runtime` row (an execution runtime whose automatic restarts are exhausted) names the
     runtime and `runtime list`; it has no task, so `--project` excludes it.
   - `inbox dismiss ITEM_ID --expected-revision N [--note TEXT] [--request-id UUID]`
     hides an eligible item without answering or notifying an agent. Dismissing a question or
     approval also waives its completion requirement, without granting approval. Restore
     reinstates that requirement only while the request remains actionable. Withheld questions
     are dismissible by item ID without disclosing their forms. `inbox restore ITEM_ID
     --expected-revision N [--request-id UUID]` shows it again if it remains actionable.
     Use the item ID and Inbox revision from `inbox list`; this revision is separate from
     the interaction revision used for answers. Ownership-blocking interventions refuse
     dismissal. Resolved/superseded items refuse restoration. The journal and `operation get`
     reconcile lost replies for both commands. History retains dismissal time/note and
     resolution reason/time; `--status` defaults to `actionable`.
   - `question get TASK_ID INTERACTION_ID` prints the form, marks recommended and
     preselected options as information only and shows the answers-file shape:
     `{"QUESTION_ID": {"optionIds": [...], "text": "..."}}`. `question answer TASK_ID
     INTERACTION_ID --expected-revision N --answers-file FILE` (at most 256 KiB)
     needs an explicit entry for every question, validates it locally, and sends
     the same command as the web UI for plain, cab-form and native questions.
   - `approval get TASK_ID INTERACTION_ID` shows the exact action, target, material,
     material hash, revision and task holds. `approval decide TASK_ID INTERACTION_ID
     --decision approved|denied --expected-revision N [--material-hash HASH]` sends
     exactly what the service disclosed; the hash is required whenever material was
     recorded. Withheld or legacy material can only be denied.
   - `result deliver TASK_ID RESULT_ID [--expected-revision N]` sends an undelivered
     result (`task get TASK_ID` prints each one's `result deliver` command; its JSON
     lists `data.unresolvedResults`, and `result get` and `inbox list` point there) to the one
     recipient the service permits, the same `result.recipient` command as the task
     view. An omitted `--expected-revision` is the revision the command reads first.
     It refuses an unknown result, a result already delivered and a result whose
     recipient is unavailable, sending nothing. Delivery cannot be redirected or
     undone, and it does not complete the task: the recipient receives the result on
     its next eligible turn, subject to holds and admission.
   - `task stop TASK_ID [--expected-version N]` is best-effort cancellation: new
     turns are held, and effects may continue until termination is verified. It
     reads nothing first. `task resume TASK_ID [--expected-version N]` clears only
     the operator Stop and lists the holds that remain by the UI's names (`Task hold`, `Ownership held`). Both are receipted
     `task.stop`/`task.resume` commands; the web UI's Stop and the retained forms
     use the same hold.
   - `task workspace-recheck TASK_ID` reruns the worktree identity check of a
     workspace held only because Git could not read that identity, and returns it
     to ready when the check passes (effect `saved`; `none` when it was already
     ready). It is the receipted `task.workspace.recheck` command and takes no
     evidence. A check that still fails, and a hold that needs a person's
     judgement (interrupted cleanup, a path or repository mismatch, uncertain Git),
     exit with the conflict code and the reason, recording nothing. The service
     also rechecks such holds at startup and before admitting a turn.
   - `task workspace-remove TASK_ID [--discard-unpushed REPOSITORY=HEAD ...]`
     removes a done or cancelled task's workspace (effect `completed`) once the
     service proves it safe: every commit is held by a change request head the agent
     pushed and registered, or is the provisioned base. cab pushes nothing.
     Committed work no such head holds refuses, listing each repository's HEAD
     and printing the exact discard
     command; `--discard-unpushed REPOSITORY=HEAD`, once per listed repository,
     deletes exactly that work, and the service refuses it if any listed HEAD moved
     or another repository became unpushed. A repository with no recorded base
     commit cannot be discarded. It cannot be undone; pushed branches, change requests,
     results and conversations remain. It is the receipted `task.workspace.remove` command,
     naming only the current workspace; any failing check exits with the conflict
     code and the reason, recording nothing. `task show TASK_ID` is `task get`;
     both print the latest removal and trim records.
   - `task workspace-reconcile TASK_ID [--request-id UUID]` continues a removal
     that stopped part way and is held (effect `completed`): it finishes the
     removal, or releases one that deleted nothing so the workspace is ready
     again. It re-derives every check from the journal and a fresh readback and
     refuses, with the conflict code and nothing deleted, whatever it cannot
     prove preserved or already gone. A task without a held removal exits with
     the conflict code and sends nothing. `task get` names the held operation.

   Output names the effect (`data.effect`): `saved`, `queued` (admission and holds
   still decide), `cancellation-requested` or `none`. These writes reuse a journal
   key only while its outcome is unresolved (`sending` or `unknown`): rerunning the
   same command after exit 6 replays it once (`Reused unresolved request KEY`,
   `data.reusedRequest`), while a recorded key is never reused, so a second Stop,
   message or task is a new request. `--request-id` is always used as given. If a
   replayed Stop or Resume contradicts the current state, `data.stopInEffect` and
   the output say so; use a new `--request-id`. The exit-6 message names only the
   retry: `operation get` does not read these types. Creation, messages,
   follow-ups, answers and decisions cannot be undone; Stop/Resume, dependency
   add/remove and `--ready` are each other's reverse.

8. GitHub sources and delivery. `project sources` and `delivery get` work with
   either scope; the rest need a read/write credential (a read-only one exits 3):
   - `project sources PROJECT_ID` lists the source version, whether a credential
     reference is configured, selections (id, kind, descriptor, active, observation
     state and times, and stored observed/open/matching item counts), readiness, the
     closed-issue mode and placement conflicts; linked repositories are in `project get`. A
     complete read with open items and none matching the readiness rule adds a
     warning line naming `project prepare-source`; JSON carries the counts and
     `readinessRule`. Readiness reads as its summary and conditions ("all of 1
     condition: Status = Ready"), with Project fields named by the last complete read
     and node IDs otherwise. A GitHub Project selection adds a table of each
     single-select field's options with their open items and the Project, field and
     option node IDs a project-field condition takes; JSON carries it as each
     observation's `projectFields`. A project without a rule shows readiness "No readiness
     rule"; a withheld rule shows "(unavailable)". `task get` adds a `Readiness:` line naming an imported Draft
     task's unmet conditions. Queries, filters, paths and reference names are never shown. A
     partial observation is gap `evidence-gap`, an unavailable one
     `redaction-unavailable`, and an unreadable saved value `content-unavailable`.
   - `project prepare-source PROJECT_ID [--out FILE] --edit-file FILE
     [--expected-version N]` writes a `github.configure` change document; apply it
     with `project apply --file FILE`. The edit file (at most 64 KiB, not a symlink)
     is strict JSON with any of `addSelections` (selection definitions without
     `id`: `{"kind":"repository","repositoryId","owner","name"}`,
     `{"kind":"search","query"}` or `{"kind":"project","projectNodeId","filter"}`),
     `removeSelections` (ids), `readiness` (a rule replaces, `null` removes the
     rule, omitted keeps it; a saved rule the read withholds must be given),
     `closedIssues` (Closed issues at import: `"skip"`
     or `"done"`; omitted keeps the saved setting; it decides only first import, and an
     imported task completes when its issue closes once its work and delivery have settled) and `credentialRef` (`"env:NAME"` or
     `null`). The repository keys of earlier releases are refused with a pointer to
     `project prepare-repositories`. Saving makes every selection inactive until it is
     previewed again and marks observations incomplete until the next sync
     refresh. Removing a selection discards its saved definition. A saved value the
     read cannot name exits 4.
   - `project prepare-repositories PROJECT_ID [--out FILE] --edit-file FILE
     [--expected-version N]` writes a `repositories.configure` change document for
     the project's repository links (`repositories.version` in `project get`); apply
     it with `project apply --file FILE`. The edit file is strict JSON with any of
     `linkRepositories` (`{"repositoryId","path","ref"}`, GitHub on `github.com` with the
     repository's node ID, as `gh api repos/OWNER/NAME --jq .node_id` prints it; a
     GitLab link adds `"codeHost":"gitlab"`, its `"host"` and `"projectPath"`, with
     the numeric project ID as `repositoryId`), `unlinkRepositories`
     (ids), `setRefs` (`{"REPOSITORY_ID":"REF"}`) and `confirmUnlinkAll`. A kept link
     is sent with its saved code host and host but without its path, so the saved
     path is kept, and applying verifies every checkout, and a GitLab checkout's
     origin, before anything is recorded. Unlinking discards the path, and unlinking
     every link needs `confirmUnlinkAll`. A link change does not touch the GitHub source or its
     selections.
   - `project preview-source PROJECT_ID --selection ID --expected-version N`
     activates one selection after a complete provider read (an incomplete read
     exits 4). The receipt and output say whether the selection was already
     active at the previewed version; a receipt recorded before that field existed
     says neither. It imports no tasks and proves no sync. There is no deactivate
     command: saving any source change deactivates every selection. A rerun after a
     later save replays the original receipt and reports that the selection is not
     currently active.
   - `project place-task TASK_ID --to PROJECT_ID --expected-version N` chooses
     among the projects whose source matched an imported task (N is the task
     version). It neither starts work nor grants repository access and is final
     once the task has an assignment.
   - `delivery configure PROJECT_ID [--out FILE] [--expected-version N]
     [--credential-ref env:NAME|gh:github.com|none]` writes a `delivery.configure`
     change document for the project's delivery policy (`delivery.version` in `project
     get`); apply it with `project apply --file FILE`. The grants and whatever it is not
     asked to change are kept, and withheld saved rows are kept by reference. No change
     writes no document.
   - `delivery refresh TASK_ID` runs the existing installation-wide refresh: it
     reconciles unfinished delivery actions (it may re-attempt prepared or
     retryable ones) and re-reads every registered PR, then reports `outcome:
     complete|partial` for the task. A failed provider read or an unsettled action
     is `partial` (exit 0, gap `evidence-gap`), never "refreshed".
   - `delivery publish-review TASK_ID --target ID --expected-task-version N` records a
     pending review of publishing a local task as a GitHub issue (the task read's
     `publication` lists the target IDs and why a target is unavailable) and creates
     nothing. `publish-confirm`, `publish-send --review-id R --expected-task-version N`,
     `publish-link --publication-id R --issue N` and `publish-abandon --publication-id R`
     follow it. Creating the issue is irreversible from cab.

   Refresh requests are scoped `task:TASK_ID`. An identical rerun reuses the journal
   key and replays the recorded outcome. `operation get` reads
   `github.configure`, `repositories.configure` and `github.preview` receipts; placements and
   refreshes are settled by rerunning with the same key. `result deliver` is settled by
   rerunning with the printed `--request-id` and the `--expected-*` values, because a
   recorded delivery leaves the unresolved list; `operation get` does not read it.

9. Recovery. `recovery get ASSIGNMENT_ID`, and `recovery release` and `recovery restart`
   without `--yes`, work with either scope; with `--yes` they need a read/write
   credential (a read-only one exits 3 before anything is sent). cab interrupts a held
   turn and releases it itself when the runtime reports the turn ended, its process is
   verified to have exited, or 30 minutes pass with no event for it:
   - `recovery get ASSIGNMENT_ID` shows the assignment version, conversation
     revision, holds, whether Start again is offered (or the latest time cab releases
     a held turn it interrupted, or the reason it is blocked), and up to the 20 newest
     recovery generations: work ID, generation, intent and request state, process
     identity, held reason, predecessor, witnesses, observations and receipt, and
     whether `release` is eligible or what blocks it. Eligibility is advisory; the
     service re-checks everything. A string that redaction would change is withheld
     (gap `content-redacted` or `redaction-unavailable`); older generations are gap
     `item-omitted`, none at all `evidence-unavailable`. `assignment get` prints a
     `Recovery:` pointer while the assignment is held.
   - `recovery release ASSIGNMENT_ID [--work WORK_ID] [--yes] [--request-id UUID]`
     handles a held generation for which cab saved no thread or turn: cab saves the
     thread before it starts a turn, so such a generation never sent one. Without
     `--yes` it prints the generation, its held reason as evidence, and whether it
     can be released or each blocker (`thread-bound`, `turn-bound`,
     `independent-hold`, `callback-pending`, `known-survivor`, `ownership-released`,
     …), and writes nothing. With `--yes` it sends a release bound to that read: the
     generation is refused as never having run, writer and capacity are freed
     (`completed`), and the task offers Start again. A generation that changed or
     fails a check is refused with exit 4 and the current blockers. `--work` names
     the generation when several are held. The service also releases every such
     generation itself at startup, so this is for one it could not release then.
   - `recovery retire TASK_ID [--confirm DIGEST --reason TEXT] [--request-id UUID]`
     handles a done or cancelled task's leftover execution. Without `--confirm` it
     lists each unsettled or live request and each task hold other than Stop (marking
     archival holds with unresolved workspace effects), prints `Digest:` and whether it
     can be retired (`task-not-closed`, `live-turn`, `nothing-to-retire`), and writes
     nothing. With `--confirm DIGEST --reason TEXT` (both required, a read/write
     credential) it retires exactly that listing: each request is kept as history with
     its writer and capacity freed and each hold is deleted; the receipt names each.
     A changed listing, an open task or live execution exits 4 (`digest-changed`,
     `task-not-closed`, `live-turn`) with nothing applied. It cannot be undone. A lost
     reply exits 6 and is settled with the same command or `operation get KEY --scope
     task:ID --type recovery.retire`.
   - `recovery restart ASSIGNMENT_ID [--yes] [--work WORK_ID] [--request-id UUID]`
     confirms Start again once. Without `--yes` it names the request it would queue
     and sends nothing; with `--yes` it sends the same `task.start-again` as
     `task start-again` (`queued`), which continues the assignment's conversation.
     While cab is still releasing a held turn, or anything else blocks Start again,
     it exits 4 with the latest release time or the reason.

   For `release --yes` and `restart --yes`, an identical rerun replays the recorded
   receipt (`restart` with `--work` and the same `--request-id`); a lost reply exits
   6 and is settled with `operation get KEY --scope assignment:ID --type TYPE` or the
   same command. Keys recorded by the retired `recovery.pre-turn.adopt`,
   `recovery.no-turn.adopt`, `recovery.pre-turn.recover`, `recovery.no-turn.recover`,
   `recovery.bound-turn.recover` and `recovery.conversation.replace` commands still
   read back with `operation get`; the commands themselves are refused.

   Release cannot be undone. The recovery page offers the same Release with a
   confirmation and the same Start again as the task page. Pending request state is
   local to the page visit: navigation, sign-out or full reload discards it. Preserve
   the original command/key before leaving an uncertain outcome; recorded server
   receipts remain durable and can be read back through the operation endpoint.

`ORIGIN` is `http://127.0.0.1:PORT` for the service on this machine, or an
`https://` origin for a separately managed private transport. For a configured LAN
listener, a token login can use `http://HOST:PORT` with `--allow-http`. Consent is
saved only for that named connection. HTTP sends tokens without TLS; LAN browser
passwords and cookies are also unencrypted. Certificates are always verified; for a private CA set
`NODE_EXTRA_CA_CERTS`. Redirects are never followed, so a credential cannot reach
another origin. Connections live in `connections.json` under
`$CAB_CLI_CONFIG_DIR` (default `~/.config/cab`, directory `0700`, file
`0600`). With several connections, pass `--connection`, set `CAB_CONNECTION`, or set a
default with `connection use`.

Runtime children started by the service receive `CAB_MANAGED_ASSIGNMENT=1` and
no `CAB_CONNECTION` or `CAB_CLI_*` variables, and the CLI refuses to
authenticate when the marker is set. This guards against accidental privilege
crossing only; it is not OS isolation from same-user processes. The CLI8 live run
observed the marker in Codex tool shells (one host, one Codex version).

Troubleshooting:

- `service-identity-changed` (exit 3): the URL now reaches another installation.
  Log in again only if that change is intended.
- `credential-store-unavailable`: no Keychain (or no interactive terminal for the
  masked prompt); use `--token-file`. The Keychain lookup uses `HOME`'s login
  keychain; with a `HOME` that has none, `auth login` waits on `security` instead of
  failing.
- `managed-assignment` (exit 3): the command runs inside an agent turn, which must
  not use operator credentials.
- For another machine, use a private HTTPS route and trust a private CA with
  `NODE_EXTRA_CA_CERTS`, or explicitly opt a token connection into plaintext LAN
  HTTP with `cab auth login --connection NAME --url http://HOST:PORT --allow-http --token-file PATH`.
  See [the macOS guide](operations/standalone-macos.md) for host configuration.

`npm run check` covers the CLI with injected fakes and a packed offline install
against a real service over loopback, configured LAN HTTP and verified HTTPS. The Keychain test is
opt-in on macOS: `npm run build && CAB_KEYCHAIN_LIVE=1 node --test
dist/test/operations/operator-cli-keychain.test.js`; it adds and deletes only a throwaway
`cab-cli-test-<uuid>` item.

`node test/operator/cli-journey-qualification/live-journey.mjs --fixture` (run manually) drives the
installed binary through the assembled journey with a scripted runtime.
`npm run operator-cli:live` runs it once against Codex through the ChatGPT.app launcher with
at most two model turns, a Keychain login and verified cleanup; it prints sanitised
evidence JSON.

## Previous implementation

The previous Rust pipeline implementation is preserved on the
`cb/pipeline-implementation` branch, and the BB prototype's documents remain in git
history. The pipeline implementation's configuration and persisted runs are not
compatibility requirements, and the BB prototype receives no new feature
development. Finish or explicitly retire existing work before operational cutover;
retained records do not prove safe resumption on another runtime. Earlier ADRs
retain product policy except where superseded by
[ADR-1004](adr/1004-standalone-service.md).
