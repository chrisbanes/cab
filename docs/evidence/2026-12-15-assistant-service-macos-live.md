# Running cab-assistant as a macOS LaunchAgent, 15 December 2026

A bounded live run of `cab-assistant service install`, `status`, `upgrade` and `uninstall`
([#2102](https://github.com/chrisbanes/cab/issues/2102), slice B) under the real `launchd`.
It followed the [operations doc](../operations/assistant-service-macos.md).

## Setup

- Candidate `e41fa02b17b67f7a41b6360e9cfdd6299b494875`, built with `npm run build` and packed
  with `npm pack`. Version A was the pack as built (`0.1.0`, sha256
  `f25fd039092704efa7e2936c9950333875a898538467db7c97c0e8786c717eb6`). Version B was the same
  pack with `package.json` set to `0.1.0-evidence.1` (sha256
  `eef0e5ba70cc6f7d5bf3728d6b56f08ead3366855ff02c015fde39559d973897`).
- Each version was installed with `npm i -g --prefix <temporary prefix> <tgz>` into prefixes
  `npm-a`, `npm-b` and `npm-c` under a `mktemp -d` directory (`$T` below). Nothing was
  installed globally or published. Prefix `npm-c` held version B with one line added at the
  top of `dist/assistant/server/cli.js` that makes `serve` print
  `evidence: forced start failure` and exit 1. That build was the forced failure.
- The data directory was `$T/data`, with a random password set through
  `cab-assistant password` on stdin. The password was not recorded. There was no
  `config.json`. Label `local.cab.assistant.evidence`, port 18799.
- macOS 27.0.1, Node v26.15.0 (installed by mise).
- Precheck: `launchctl list | grep -i -e cab -e haze` printed nothing (exit 1).
  `~/Library/LaunchAgents` held only `com.google.GoogleUpdater.wake.plist`,
  `com.google.keystone.agent.plist`, `com.google.keystone.xpcservice.plist` and
  `sh.brew.asimov.plist`. The run touched no other job, plist or data directory.

## Result

| Step | Command and outcome |
| --- | --- |
| No password | Before `cab-assistant password` ran, `npm-a/bin/cab-assistant service install …` exited 1 with `No sign-in password is set: run cab-assistant password first, then install`. Nothing was staged: `service/` held only `command.lock`. |
| Port in use | While a separate `node` process listened on 127.0.0.1:18799, `npm-a/bin/cab-assistant service install …` (the command in the next row) exited 1 with `Port 18799 is in use: stop what listens on it first`. Afterwards `service/` held only `command.lock`. The listener, the run's own background pid, was then stopped. |
| Install A | `npm-a/bin/cab-assistant service install --data-dir $T/data --label local.cab.assistant.evidence --port 18799`: exit 0, `Installed local.cab.assistant.evidence serving http://127.0.0.1:18799`. |
| Status | `Starts at login: yes`, `Running: yes, pid 83577`, `Version: 0.1.0 (0.1.0-2026-12-15T113929684Z)`, `URL: http://127.0.0.1:18799`. |
| launchd's view | `launchctl print gui/501/local.cab.assistant.evidence` reported `state = running`, `program = $T/data/service/versions/0.1.0-2026-12-15T113929684Z/node` and `pid = 83577`. The commands use that `program` line to stop only a job run from this data directory. |
| Serving | `curl http://127.0.0.1:18799/api/session`: `200 application/json; charset=utf-8`. |
| Plist | `plutil -lint` OK. The activation file is byte-identical to `service/launchagent.plist` (`cmp` exit 0). `ProgramArguments`: the staged `node`, the staged `package/dist/assistant/server/cli.js`, `serve --data-dir $T/data --port 18799 --origin http://127.0.0.1:18799`. `EnvironmentVariables` keys: `PATH` only. Also `RunAtLoad` true, `KeepAlive {SuccessfulExit: false}`, `ProcessType Background`, and logs in `$T/data/logs/`. |
| Upgrade to B | `npm-b/bin/cab-assistant service upgrade --data-dir $T/data`: exit 0, `Upgraded … to 0.1.0-evidence.1-2026-12-15T113935365Z`. Status: running, pid 83641, `Version: 0.1.0-evidence.1`. `ps -p 83577` found nothing. `service/versions` held only B's directory. |
| Staged copy is independent | After `rm -rf` of prefix `npm-a` and of `npm-b`'s `dist`, `/api/session` still answered 200. |
| Forced failed upgrade | `npm-c/bin/cab-assistant service upgrade`: exit 1 after 60 s: `Upgrade to 0.1.0-evidence.1-2026-12-15T113942784Z failed while starting it; the service is stopped and will not start at login. Run cab-assistant service upgrade again once the cause is fixed.`, followed by `The service did not answer http://127.0.0.1:18799/api/session within 60s` and six lines of `evidence: forced start failure` (launchd's KeepAlive restarts). |
| State after the failure | Status: `Starts at login: no`, `Running: no`, with the same text under `Last failure:`. `launchctl print gui/501/local.cab.assistant.evidence`: `Could not find service` (exit 113). The activation file was absent. `service/` kept `launchagent.plist`, `last-failure.txt` and both version directories. `curl` could not connect (exit 7). |
| Recovery | With `npm-b` reinstalled from its tgz, `service upgrade`: exit 0. Status: running, pid 84878, starts at login, with no `Last failure`. `last-failure.txt` was removed. `/api/session` answered 200. One version directory remained. |
| Uninstall | `service uninstall`: exit 0, `Uninstalled local.cab.assistant.evidence; the data directory, password, snapshots and logs are kept`. Status: `Installed: no`. `launchctl print`: exit 113. The activation file was absent. `ps -p 84878` found nothing. The data directory kept `assistant.sqlite`, `auth.json`, `service.lock`, and `logs/service.{out,err}.log`. `service/` kept only `command.lock`. |

`otool -L` of the staged `node` (mise's Node v26.15.0) lists only system libraries, so it
does not depend on any Homebrew library:

```text
/System/Library/Frameworks/CoreFoundation.framework/Versions/A/CoreFoundation (compatibility version 150.0.0, current version 3502.1.255)
/System/Library/Frameworks/Security.framework/Versions/A/Security (compatibility version 1.0.0, current version 61439.120.27)
/usr/lib/libc++.1.dylib (compatibility version 1.0.0, current version 1900.180.0)
/usr/lib/libSystem.B.dylib (compatibility version 1.0.0, current version 1351.0.0)
```

Cleanup: afterwards `launchctl list | grep -i -e cab -e haze` printed nothing and nothing
listened on port 18799. No process from the run remained: `pgrep -fl $T` matched only the
`sed` in the logging pipeline. `$T` was then removed.

The data directory started fresh, so no upgrade migrated a database or took a snapshot.
Slice A's snapshot-before-migration is covered by its own tests and evidence.

Three earlier runs of the same sequence also passed, on `1668a68b`, `ec0f4dfd` and
`e0b78071`. Since then, each round of review changed install and upgrade:
- the upgrade failure message now puts the service's error output after the instruction;
- readiness is now tied to the job, and an upgrade that fails between stop and start
  leaves the job stopped;
- `launchctl` calls are bounded, other jobs' labels and activation plists are left alone,
  and install is refused without a password.

This run repeats the whole sequence on the candidate. It adds the no-password and
port-in-use refusals, and it records launchd's `program` line, which the ownership check
reads.
