# Running cab-assistant as a macOS service

`cab-assistant service` runs `cab-assistant serve` as a per-user LaunchAgent, so the
assistant starts at login and restarts if it crashes. It refuses to run as root. On Linux
it runs a `systemd --user` unit instead ([Linux service](assistant-service-linux.md)); on
other platforms it exits with status 2.

The service never runs from the global npm package. Install and upgrade copy the
package and the Node binary running the command into a staged version directory, and
the LaunchAgent names those copies, so updating or removing the npm package does not
change the running service until you run `upgrade`.

## Commands

Install the package with npm, then run the commands from that install. The package is not
published to the npm registry yet, so install it from a tarball: in a checkout, run
`npm ci`, `npm run build` and `npm pack`, then `npm i -g ./chrisbanes-cab-<version>.tgz`.
A source checkout itself is refused: it holds development dependencies and can change
under the service. Every command takes `--data-dir DIR` (default
`~/.cab-assistant`) and acts only on the service installed for that directory. Run every
service command with the same absolute data-directory path you installed with, spelled the
same way (keep any symbolic link in it). Through a different
path to the same directory (a symbolic link, or the real path behind one), a command may
refuse the job or act on it under the other path, so don't rely on either.

```sh
cab-assistant password                 # set or change the sign-in password, read from stdin
cab-assistant service install          # http://127.0.0.1:8788, label local.cab.assistant
cab-assistant service status
cab-assistant service upgrade          # after npm i -g of the new tarball
cab-assistant service uninstall
```

- **install** `[--port N] [--origin URL]... [--label LABEL]` stages the package, writes the
  LaunchAgent, loads it and waits up to 60 seconds for `/api/session` to answer. It
  refuses, before staging anything, when no password is set (`serve` cannot start
  without one), a service is already installed for the data directory, the activation
  plist already exists, launchd has the label loaded or does not answer, another
  `cab-assistant` serves the data directory, or something listens on the port at
  `127.0.0.1` or `[::1]` (a host without IPv6 loopback has no `[::1]` to check). It counts the service as
  ready only when the job is still running after `/api/session` answers and the data
  directory's `service.lock` is held. A failed install is undone (the job unloaded, its
  plists and staged copy removed) and prints the service's error output; if the job
  cannot be confirmed stopped, install keeps its plist and staged copy, writes
  `service/last-failure.txt`, and `uninstall` cleans up. Undo removes the job, both
  plists and the staged copy, but not database changes: if the new build migrated the
  database before failing, its snapshot is in `snapshots/`, and going back to an older
  build needs the restore in [Storage](../design/assistant-api.md#storage). `--origin` is a public origin
  when served behind an HTTPS proxy, repeatable for several; with none, the plist records
  `http://127.0.0.1:<port>`. `serve` always accepts `http://127.0.0.1:<port>` and
  `http://localhost:<port>` besides those, and install refuses an origin `serve` would
  refuse. The plist records each origin as its own `--origin`, so `status` and `upgrade`
  show and keep every one; a plist with one origin from an earlier version upgrades
  unchanged. These options apply to install only: the other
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
  deletes every other staged version. If one cannot be deleted, the upgrade still succeeds
  and names it; the next upgrade or uninstall deletes it. An upgrade refuses, before
  stopping anything, a job whose origins this version refuses, such as
  `https://localhost:<port>` from an earlier version, which shares its host with the
  always-accepted `http://localhost:<port>`: the old version keeps running, and uninstalling
  and installing again without that origin fixes it. It also refuses, before staging or
  stopping anything, when something holds the port at `[::1]`, unless the running job
  answers `/api/session` there, as versions that also serve on `[::1]` do.
- **uninstall** stops the service and removes the LaunchAgent and the staged versions. It
  keeps `assistant.sqlite`, `auth.json`, `config.json`, the push keys, `snapshots/` and
  `logs/`. If the service cannot be confirmed stopped, it removes nothing. With no service
  installed, it removes any staged copies an interrupted install left behind.

Only one service command runs at a time for a data directory; a second refuses while
another holds `service/command.lock`.

## Files

In the data directory:

| Path | Contents |
|---|---|
| `service/launchagent.plist` | The installed LaunchAgent: label, port, origins and the staged version it runs. |
| `service/versions/<version>-<UTC time>/` | A staged copy: `node` and `package/`. |
| `service/last-failure.txt` | The last failed upgrade, or an install whose job could not be confirmed stopped, shown by `status`; removed by the next success. |
| `logs/service.out.log`, `logs/service.err.log` | The service's output. Never rotated or removed by cab. |

`~/Library/LaunchAgents/<label>.plist` is the activation copy launchd loads at login. A
command refuses when that file differs from the data directory's plist, never replaces
or removes one it did not write, and stops a job only when launchd runs it from this data
directory's `service/versions/`, so it never acts on another job that uses the same label.
Each `launchctl` call is given at most 15 seconds; one that does not answer never counts
as the job having stopped or started.

The plist's only environment variable is `PATH`, captured when you install or upgrade,
so `claude` and `codex` resolve under launchd. Run `upgrade` after moving either of them.
Secrets stay in `config.json`; none is passed in the plist or on the command line.

## When an upgrade fails

If anything fails after the old version is stopped (the port is taken, a plist cannot be
written, or the new version does not start), the upgrade leaves the service stopped: it
unloads the job, removes the activation plist so login does not start it, keeps the data
directory's plist and every staged version, and writes the cause and the service's error
output to `service/last-failure.txt`. `status` shows it. If the activation plist cannot be
removed, the message says so; it still matches the data directory's plist, and login
starts the version that plist names. If the old version cannot be confirmed stopped, the upgrade starts
nothing, removes the activation plist and records the failure the same way; `status`
shows whether it still runs. Fix the cause and run
`cab-assistant service upgrade` again.

To go back to an earlier version instead: the staged copy of the old version is deleted
by each successful upgrade, so it cannot be restarted in place. `upgrade` always stages
the package of the `cab-assistant` that runs it, so going back through `upgrade` works
only to a version that has the `service` command.

1. `npm i -g` the old version's tarball.
2. If the newer version migrated the database, restore the snapshot it took. First stop
   the service and keep it from starting at login until the restore is finished, so that
   no build serves the restored database before its credentials are checked and its sign-ins
   are ended:

   ```sh
   launchctl bootout gui/$(id -u)/<label>      # local.cab.assistant by default
   rm ~/Library/LaunchAgents/<label>.plist     # the data directory keeps its own copy
   ```

   `bootout` can return before the process exits, and a job launchd restarted can still
   be shutting down. Before moving any database file, check that no process serves the
   data directory, whether the job was running or already stopped:
   `launchctl print gui/$(id -u)/<label>` must exit 113 ("Could not find service"), and
   `lsof "<data dir>/service.lock"` must list no process (exit 1).

   Then follow steps 2 to 6 of the restore in
   [Storage](../design/assistant-api.md#storage): move the database aside, copy the
   snapshot, list the credentials to revoke, revoke them until step 4's check prints
   nothing, and delete the sign-ins. Do not do its step 7 by starting `serve` by hand:
   step 3 below starts the service instead. An older build refuses a database newer than it
   understands, so it will not start on the migrated database.
3. Once Storage's step 4 check prints nothing and its step 6 has deleted the sign-ins, run
   `cab-assistant service upgrade`, which takes the place of Storage's step 7. It stages
   and starts the version npm installed, whichever direction that is, and writes the
   activation plist again. Then do Storage's step 8.

A version that takes one `--origin` cannot read or serve a job installed with several
origins or with an `http://localhost` origin. To go back to one, run `cab-assistant service
uninstall` with the newer CLI first, then install with the older one.

To go back to a version without the `service` command, run `cab-assistant service
uninstall` first (it keeps the data), then install the old tarball, restore the snapshot
(see [Storage](../design/assistant-api.md#storage)) if a migration ran, and run `cab-assistant serve` in the foreground.

## Node binary

The staged `node` is a copy of the binary that ran the command. A Node from a version
manager such as nvm is self-contained. A Homebrew Node links Homebrew's shared
libraries, so `brew upgrade` can break the staged copy; check with
`otool -L ~/.cab-assistant/service/versions/*/node` and run `upgrade` after upgrading
Homebrew.
