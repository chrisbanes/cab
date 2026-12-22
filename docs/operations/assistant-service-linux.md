# Running cab-assistant as a Linux service

On Linux, `cab-assistant service` runs `cab-assistant serve` as a `systemd --user` unit,
so the assistant starts with your user manager and restarts if it crashes. It needs
systemd 240 or later, refuses to run as root, and installs no system-level unit.

The lifecycle is the same as the [macOS service](assistant-service-macos.md): install and
upgrade stage a copy of the package and the Node binary under the data directory, one
service command runs at a time, install refuses before staging anything when no
password is set or the port or data directory is taken, an upgrade never runs two
versions at once, and a failed upgrade leaves the service stopped with
`service/last-failure.txt`. Read that page for the details; this one covers what differs.
A data directory whose path contains whitespace is not refused up front: install stages,
fails to write the unit (its log paths cannot hold whitespace) and undoes itself.

The test suite runs the lifecycle against a fake `systemctl`. CI on the GitHub Actions
Ubuntu runner also checks the generated unit with `systemd-analyze verify` and runs
install, status, upgrade and uninstall against a real `systemd --user` manager.

## Commands

Install the package from a tarball with `npm i -g`, as on macOS, then:

```sh
cab-assistant password                 # set or change the sign-in password, read from stdin
cab-assistant service install          # http://127.0.0.1:8788, unit cab-assistant.service
cab-assistant service status
cab-assistant service upgrade          # after npm i -g of the new tarball
cab-assistant service uninstall
```

`install` takes `[--port N] [--origin URL]... [--label NAME]`; `--origin` is repeatable,
as on macOS, and loopback is always accepted. As on macOS, `upgrade` refuses before
stopping anything a unit whose origins this version refuses, and going back to a version
that takes one `--origin` after installing with several origins or an `http://localhost`
origin needs `cab-assistant service uninstall` with the newer CLI first, then install with
the older one. `--label` names the unit
`NAME.service` (default `cab-assistant`): letters, digits, `_`, `.` and `-`, starting with
a letter or digit, without the `.service` suffix. Install refuses when
`~/.config/systemd/user/NAME.service` already exists or systemd already knows a unit of
that name from anywhere else.

`status` adds one line on Linux, `Starts at boot without login: yes|no|unknown`, from
`loginctl show-user` (`unknown` when `loginctl` gives no answer). `install` and `upgrade` print how to turn lingering on when it is
off.

## Files

| Path | Contents |
|---|---|
| `service/cab-assistant.service` (in the data directory) | The installed unit: name, port, origins and the staged version it runs. |
| `${XDG_CONFIG_HOME:-~/.config}/systemd/user/NAME.service` | The activation copy `systemctl --user` loads. |
| `service/versions/`, `service/last-failure.txt`, `logs/service.out.log`, `logs/service.err.log` | As on macOS. |

The unit runs `ExecStart=` with the staged `node`, the staged `cli.js` and `serve
--data-dir … --port …` and one `--origin …` per origin, every argument quoted; a unit with
one origin from an earlier version upgrades unchanged. Its only environment is `PATH`,
captured at install or upgrade so `claude` and `codex` resolve; run `upgrade` after
moving either. Output is appended to the data directory's `logs/` (not the journal), so
the data directory's path must not contain whitespace. `Restart=on-failure` restarts a
crashed service, and `WantedBy=default.target` starts it with your user manager.

A command refuses when the activation unit differs from the data directory's copy, never
replaces or removes a unit file it did not write, and stops a unit only when systemd runs
its `ExecStart` from this data directory's `service/versions/`. Removing the unit runs
`systemctl --user disable`, deletes the activation file and runs `daemon-reload`.

## Starting at boot: lingering

A `systemd --user` manager normally runs only while you have a login session, so the
service stops when you log out of the last one and starts again at your next login. To
start it at boot and keep it running without a login, which a headless host needs, turn
lingering on once for your account:

```sh
sudo loginctl enable-linger "$USER"
```

cab never turns lingering on itself. `loginctl disable-linger "$USER"` turns it off again.

## No user manager

When `systemctl --user` cannot reach a user manager, `install` refuses and `status`
reports `no systemd user manager for this login`; `upgrade` and `uninstall` cannot confirm
the service stopped, so they start and remove nothing. That happens in a shell from `su`
or `sudo -u`, or over SSH on hosts where SSH does not start a logind session, because
`XDG_RUNTIME_DIR` is unset there. Log in as the account directly, or turn lingering on
and run the command with `XDG_RUNTIME_DIR=/run/user/$(id -u)` set.

## Going back to an earlier version

As on macOS, each successful upgrade deletes the other staged versions, so go back by
installing the old tarball and running `upgrade` (for a version that has the `service`
command), or by running `uninstall` and then `cab-assistant serve` in the foreground.

1. `npm i -g` the old version's tarball.
2. If the newer version migrated the database, stop the service and keep it from
   starting until the restore is finished:

   ```sh
   systemctl --user disable --now NAME.service     # cab-assistant.service by default
   ```

   Check that no process serves the data directory: `systemctl --user is-active
   NAME.service` prints `inactive` or `failed`, and `fuser "<data dir>/service.lock"`
   lists no process (exit 1). Then follow steps 2 to 5 of the restore in
   [Storage](../design/assistant-api.md#storage), without its step 6.
3. Run `cab-assistant service upgrade`, which stages and starts the version npm installed
   and enables the unit again. Then do Storage's step 7.

`disable` leaves the unit file in place, so `upgrade` still finds the installed service.
