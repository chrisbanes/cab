# Running cab-assistant as a macOS service

`cab-assistant service` runs `cab-assistant serve` as a per-user LaunchAgent, so the
assistant starts at login and restarts if it crashes. It runs on macOS only and refuses
to run as root; on other platforms it exits with status 2 (a Linux systemd user unit is
planned).

The service never runs from the global npm package. Install and upgrade copy the
package and the Node binary running the command into a staged version directory, and
the LaunchAgent names those copies, so updating or removing the npm package does not
change the running service until you run `upgrade`.

## Commands

Install the package with npm (`npm i -g @chrisbanes/cab`), then run the commands from
that install. A source checkout is refused: it holds development dependencies and can
change under the service. Every command takes `--data-dir DIR` (default
`~/.cab-assistant`) and acts only on the service installed for that directory.

```sh
cab-assistant password                 # set the sign-in password, read from stdin
cab-assistant service install          # http://127.0.0.1:8788, label local.cab.assistant
cab-assistant service status
cab-assistant service upgrade          # after npm i -g @chrisbanes/cab@<version>
cab-assistant service uninstall
```

- **install** `[--port N] [--origin URL] [--label LABEL]` stages the package, writes the
  LaunchAgent, loads it and waits up to 60 seconds for `/api/session` to answer. It
  refuses when a service is already installed for the data directory, the activation
  plist already exists, or launchd already has the label loaded. A failed install is
  undone (the job unloaded, its plists and staged copy removed) and prints the service's
  error output. `--origin` is the public origin when served behind an HTTPS proxy; it
  defaults to `http://127.0.0.1:<port>`. These options apply to install only: the other
  commands read them from the installed plist. To change them, uninstall and install
  again.
- **status** reports whether the service is installed, whether it starts at login, whether
  it is running and its pid, the staged version, its URL and the last failure, if any.
- **upgrade** stages the npm package the command runs from while the old version keeps
  serving, then stops the old version, starts the new one and waits for it to serve.
  It starts the new version only once launchd no longer has the label, the old process
  has exited and the data directory's `service.lock` is free, so two versions never
  serve at once. When the new build has migrations, it snapshots the database before
  migrating it (see [Storage](../design/assistant-api.md#storage)). A successful upgrade
  deletes every other staged version.
- **uninstall** stops the service and removes the LaunchAgent and the staged versions. It
  keeps `assistant.sqlite`, `auth.json`, `config.json`, the push keys, `snapshots/` and
  `logs/`. If the service cannot be confirmed stopped, it removes nothing.

Only one service command runs at a time for a data directory; a second refuses while
another holds `service/command.lock`.

## Files

In the data directory:

| Path | Contents |
|---|---|
| `service/launchagent.plist` | The installed LaunchAgent: label, port, origin and the staged version it runs. |
| `service/versions/<version>-<UTC time>/` | A staged copy: `node` and `package/`. |
| `service/last-failure.txt` | The last failed install or upgrade, shown by `status`; removed by the next success. |
| `logs/service.out.log`, `logs/service.err.log` | The service's output. Never rotated or removed by cab. |

`~/Library/LaunchAgents/<label>.plist` is the activation copy launchd loads at login. A
command refuses when that file differs from the data directory's plist, so it never
acts on another job that uses the same label.

The plist's only environment variable is `PATH`, captured when you install or upgrade,
so `claude` and `codex` resolve under launchd. Run `upgrade` after moving either of them.
Secrets stay in `config.json`; none is passed in the plist or on the command line.

## When an upgrade fails

If the new version fails to start, the upgrade leaves the service stopped: it unloads
the job, removes the activation plist so login does not start it, keeps the data
directory's plist and every staged version, and writes the cause and the service's error
output to `service/last-failure.txt`. `status` shows it. If the old version cannot be
confirmed stopped, the upgrade starts nothing, removes the activation plist and records
the failure the same way; `status` shows whether it still runs. Fix the cause and run
`cab-assistant service upgrade` again.

To go back to an earlier version instead: the staged copy of the old version is deleted
by each successful upgrade, so it cannot be restarted in place.

1. `npm i -g @chrisbanes/cab@<old version>`.
2. If the newer version migrated the database, restore the snapshot it took, following
   the restore steps in [Storage](../design/assistant-api.md#storage). An older build
   refuses a database newer than it understands, so it will not start on the migrated
   database. To stop the service for the restore, run
   `launchctl bootout gui/$(id -u)/<label>` (`local.cab.assistant` by default).
3. `cab-assistant service upgrade`, which stages and starts the version npm installed,
   whichever direction that is.

## Node binary

The staged `node` is a copy of the binary that ran the command. A Node from a version
manager such as nvm is self-contained. A Homebrew Node links Homebrew's shared
libraries, so `brew upgrade` can break the staged copy; check with
`otool -L ~/.cab-assistant/service/versions/*/node` and run `upgrade` after upgrading
Homebrew.
