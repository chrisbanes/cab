# Development reference

For the product overview, see the [README](../README.md).

This repository builds, tests and releases one program, `cab-assistant`, in
`assistant/` ([ADR-1042](adr/1042-assistant-own-modules-and-database.md)). The retired
legacy task service is preserved at the `archive/legacy-task-service` tag.

Use the Node version in [`.nvmrc`](../.nvmrc) and the npm version in
`packageManager` (`package.json`). CI runs every job on that version.
`engines.node` is `>=26` as permissive metadata; Node 27 and later majors are not
qualified.

```sh
npm ci
npm run check
```

`check` runs `check:static`, then the tests only after every static task succeeds.
`check:static` runs the server compilation, web type checking, web bundling and
Biome lint/format checks concurrently. Biome covers `assistant/`, `scripts/` and the
docs.

`build` compiles `assistant/server` and `assistant/test` into `dist/assistant` and
bundles the web app into `dist/assistant/public`, which the compiled CLI serves.
`typecheck` checks the server and web app without emitting JavaScript. Deleting
`dist/` clears the incremental caches for a clean build.

## Tests

`npm run test:built` runs the compiled test of every `assistant/test/**/*.test.ts`
source and fails if one is not built, so stale output never runs. A test fails after 2
minutes; a file still running after 10, such as one whose tests left a server open, is
named and the run stops as failed. Two profiles:

```sh
npm run test:built                       # chromium (default): every case
npm run test:built -- --profile=service  # skips browser cases
```

Browser cases are registered with `browserTest` and run in Chromium; the service
profile skips them, for runs without browser executables. Tests use real SQLite in a
temporary data directory and a fake agent runtime driven by the test. An
import-boundary test fails if anything under `assistant/` imports a path outside it.
After a build, `node scripts/wiki-paths/sweep.mjs <context.js URL> <temp dir>`,
`node scripts/wiki-paths/ext.mjs <context.js URL> <temp dir>` and
`node scripts/wiki-paths/fuzz.mjs <context.js URL> <temp dir> <trees> <seed>` check the
wiki path rules against the system's own resolution, where `<context.js URL>` is
`file://` followed by the absolute path of `dist/assistant/server/context.js`.

## CI

CI runs on pull requests, pushes to `main`, manual dispatches and release calls. It
runs the `changes` gate, then `quality` (build, type checks, lint and format, once)
and two `assistant` lanes: `assistant-api` runs the service profile without browser
executables, and `assistant-browser` installs Chromium and runs every case. A change
under `mac/` or to `mac-release.yml`, or a manual dispatch, also runs the `mac` job, which builds
and tests the Mac app and checks its release scripts on macOS. The
required `check` context fails when any applicable job is missing, failed, cancelled
or unexpectedly skipped. Superseded PR runs are cancelled.

Pull requests that change only Markdown at the repository root or under `docs/`
skip the build and tests, and `check` passes on the skipped jobs. Changes to
`docs/design/`, `docs/evidence/` and `docs/operations/` run the checks.

## Running the assistant

```sh
npm run build
npm run assistant -- password --data-dir DIR   # reads the password from stdin
npm run assistant -- serve --data-dir DIR      # http://127.0.0.1:8788; --port, --origin (repeatable)
npm run assistant -- credential issue --data-dir DIR --name phone --scope read-write
npm run assistant -- credential revoke --data-dir DIR --id ID
npm run assistant -- watch import --data-dir DIR FILE [--active]   # see docs/watch-files.md
npm run assistant -- watch export --data-dir DIR ID                # prints the watch file
CAB_ASSISTANT_TOKEN=TOKEN npm run assistant -- ask "QUESTION" [--wait]  # see docs/ask.md
CAB_ASSISTANT_TOKEN=TOKEN npm run assistant -- ask --wait --id ID       # resume waiting
```

`--data-dir` defaults to `~/.cab-assistant`. It holds `assistant.sqlite`, `auth.json`
(the password verifier), `config.json`, a workspace directory per task, and
`service.lock`, which the serving service holds locked. Only one `serve` runs per data
directory; `password`, `credential` and `watch` can run alongside it, except that `credential` and
`watch` refuse while a schema migration is pending (restart `serve` on the new build first).
`config.json` is read on every use:

```json
{
  "agent": { "runtime": "claude", "model": "optional", "instructions": "optional" },
  "secrets": { "NAME": "value" },
  "wiki": "/absolute/path/to/wiki",
  "attention": { "vapidSubject": "mailto:you@example.com" },
  "sources": {
    "t3": {
      "webUrl": "https://t3.example.ts.net",
      "executable": "/opt/homebrew/bin/t3",
      "baseDir": "/Users/you/.t3"
    }
  }
}
```

`sources.t3.webUrl` is optional: the `https:` origin T3 Code serves its threads at, such as
its `tailscale serve` address. A decision asked from a T3 thread then links to
`<webUrl>/<environmentId>/<threadId>` on an iPhone or iPad; without it, only the T3 app link
opens it, and those devices say there is no link back (see [ask](ask.md#the-source)).

`sources.t3.executable` and `sources.t3.baseDir` are optional absolute paths for sending
replies to T3 threads (see [ask](ask.md#replies)): the `t3` command (`t3` on the service's
`PATH` otherwise; the macOS LaunchAgent keeps the installer's `PATH`) and the T3 base directory
passed as `--base-dir` (`T3CODE_HOME` or `~/.t3` otherwise), whose `userdata/environment-id`
names this machine's T3 environment.

`serve` refuses to start, exiting 1, when `config.json` is unreadable, is not JSON, or holds
an unknown or invalid entry, and names it; a missing file means defaults. If the file breaks
while the service runs, cab keeps the last valid settings and says so in Today and, once per
problem, in the log; its own agent runs wait until the file is valid (see the
[API](design/assistant-api.md#invalid-configuration)).

`attention.vapidSubject` is the RFC 8292 contact push services see, a `mailto:` address or
an `https:` URL on a public host name (not `localhost`, `*.invalid` or an IP address). Push
alerts need it: without it browsers cannot turn alerts on, and only the
[Mac app](../mac/README.md#alerts) alerts.

`runtime` is `claude` or `codex`; each runs with the service user's own login, from
`claude` or `codex` on the `PATH`. Secrets are passed to the agent's environment and
redacted from every read. Codex's commands see them; Claude's tool subprocesses do not,
because Claude Code's subprocess scrub strips them, as in the legacy service. `wiki` is
optional: a directory every run may read in place and must not change. Each run resolves
it to its real path and checks that it is a readable directory; a real path with a glob
or rule character (`*?[]{}()!\`) is reported unavailable, so rename such a directory.
cab never grants the wiki as writable: Claude gets it as an additional directory with
its Edit and Write tools denied there and its sandboxed commands denied writing there,
and Codex's workspace-write sandbox already writes only to the workspace. cab refuses a
turn whose workspace or Claude temporary base shares a directory with the wiki, before
creating either and again at handoff. Existing directories are compared by identity
(device and inode) along their resolved real paths, so links and case variants that
resolve to one directory match, and on macOS a directory reached through a firmlink
also lies in `/System/Volumes/Data`, `/System/Volumes` and `/System`. A missing wiki is
judged by the path it would have once created: runs go on without it unless that path
would overlap a turn's writable
directories. Missing names are compared after NFC normalization and lowercasing, a
best-effort fold used only before cab creates a directory; the handoff check, by
identity, is authoritative, so where that fold misses, a refused turn may already have
created its workspace or base. A wiki at `/` refuses every run. If cab cannot resolve
the wiki, for example through a dangling link met as the system resolves its path (`..`
through links included), a `.` or `..` after a file, which the system refuses, or
permission denied, its runs are refused, while reads show it as unavailable. A refused
turn sends no turn and no prompt, though Codex may already
have received its `thread/start` or `thread/resume` naming the workspace. A wiki inside
the data directory that overlaps neither is reported unavailable. cab does not detect
these layouts, so avoid them: keep the wiki outside runtime state directories
(`CODEX_HOME`, `CLAUDE_CONFIG_DIR` and similar); never hard-link the wiki's files, or
bind-mount the wiki or any directory in it, into a directory a turn writes; and do not
replace or re-link the data directory, its
`workspaces` directory, Claude's temporary base or their parents while cab runs, since
cab checks those paths but does not lock them. cab adds no other enforcement. The server
listens on loopback only: 127.0.0.1 and, where the host has IPv6 loopback, `[::1]` on the
same port. `localhost` can resolve to either, so `serve` refuses to start when another
process holds `[::1]` on its port, since that process would receive the localhost session
cookie. It always accepts `http://127.0.0.1:PORT` and
`http://localhost:PORT`; `--origin`, given once per address, adds an address browsers use
when it is reached through a proxy, as an `https:` origin with no path. A request's `Host`
picks its origin, so two origins with the same host, such as `https://localhost:8788`
beside the loopback one, are refused at start. A proxy that sends cab a loopback `Host`
(`127.0.0.1:PORT` or `localhost:PORT`) can name the public one in `X-Forwarded-Host`: with
exactly one value equal to the host of a listed `https:` origin, the request is served as that
origin. Otherwise the header has no effect, and no other forwarding header is read. Each
origin has its own sign-in session: a session cookie from one works through no other. A
`Host` or `Origin` that is neither loopback nor listed is refused.

Live evidence runs, and only those, set `agent.model` to `claude-haiku-5-5` unless the
evidence is about model behaviour, and start `serve` with
`CAB_ASSISTANT_EVIDENCE_ISOLATION=1`. Only the exact value `1` enables it: Claude turns
then load no setting sources at all, dropping the service user's settings files (user
plugins, hooks, settings MCP servers, `CLAUDE.md` and skills) as well, and the login is
unchanged. Without it a Claude turn loads only the user source; project and local
settings, project skills and a workspace `CLAUDE.md` never load. Leave it unset for real
use and for evidence about what a real turn loads.
Nothing in `config.json` or the service install sets it.

## Previous implementation

The previous Rust pipeline implementation is preserved on the
`cb/pipeline-implementation` branch, and the BB prototype's documents remain in git
history. The pipeline implementation's configuration and persisted runs are not
compatibility requirements, and the BB prototype receives no new feature
development. Finish or explicitly retire existing work before operational cutover;
retained records do not prove safe resumption on another runtime. Earlier ADRs
retain product policy except where superseded by
[ADR-1004](adr/1004-standalone-service.md).
