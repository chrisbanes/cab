# First run: `cab-assistant init`

`cab-assistant init` takes a fresh install to a working Today without hand-editing JSON. It
asks only when stdin is a terminal; otherwise every choice comes from flags and stdin
carries the sign-in password.

```
cab-assistant init [--runtime claude|codex] [--model MODEL] [--install-service]
                   [--starter NAME] [--sample] [--check-ins HH:MM,...|none]
                   [--connect claude,codex,antigravity] [--port N] [--origin URL]...
                   [--data-dir DIR]
```

Run it again at any time: each step reports what it did or skipped, and nothing is replaced
without a prompt or an explicit flag.

## Supported setup

macOS is the first qualified platform, and the background service is its LaunchAgent. It
works best on a Mac that stays awake; a laptop works too. A watch that was due while the
machine slept or cab was stopped does not catch up: on the next check it skips the missed
slots, for daily and interval schedules alike, and runs once for the latest one.
Automations shows "N missed runs skipped" on that run.

`assistant/` is portable Node and SQLite, so a spare Mac mini or a Linux host reached over
Tailscale can run `cab-assistant serve` in the foreground or under your own process
supervisor, or as a `systemd --user` service
([Linux service guide](operations/assistant-service-linux.md)). Windows is not supported.

## What it does

1. **Runtime and login.** Finds `claude` and `codex` on `PATH` and asks each whether it is
   signed in (`claude auth status --json`, `codex login status`, ten seconds each). Only
   the signed-in state is kept; account details are never printed or stored. With one
   runtime signed in, init uses it. With both, it asks (non-interactively: claude). With
   neither, it prints the login commands (`claude auth login`, `codex login`), writes
   nothing and exits 1. `--runtime` overrides detection and only warns when that runtime is
   not signed in.
2. **`config.json`.** Validated against the same schema `serve` uses, written atomically
   with mode 0600. Every other key (`secrets`, `wiki`, …) is kept. An existing `agent` for a
   different runtime is replaced only when you confirm, or pass `--runtime`. An invalid
   existing file is left byte-identical and init exits 1, naming the field at fault.
   `--model` sets `agent.model`. Just before writing, init reads `config.json` again and
   applies only its own changes, so an edit made while it asked is kept.
3. **Check-in times.** Asks for the weekday times you check cab, comma-separated `HH:MM`
   on a 24-hour clock, in the zone saved in `attention.checkIns.timeZone`, or this machine's
   zone when none is saved; init never changes a saved zone, so change it on the Settings
   page. Enter takes 08:30, 13:00, 17:30, and
   `skip` sets none, so cab keeps using `attention.checkIntervalMinutes`. The times go to
   `attention.checkIns.weekdays` with that zone as `timeZone`; when none is saved and the
   machine's zone has no IANA name, `timeZone` is left out and `serve` uses the system zone. An existing `weekends`
   list is kept; without one, weekends use the weekday times. Other `attention` keys are
   kept. With check-ins already set, the prompt shows them: Enter keeps them unchanged and
   `none` removes them. An invalid answer is explained and asked again, up to three times,
   then the current setting is kept. `--check-ins 09:00,17:00` sets the times without
   asking and `--check-ins none` removes them; an invalid list exits 1 naming the problem,
   with nothing written. A run without a terminal and without the flag leaves check-ins as
   they are. The web app's Settings page edits the same `attention.checkIns`, weekend times
   included, without a restart.
4. **Password.** A masked prompt, entered twice. When stdin is not a terminal, init reads
   the password from stdin, as `password` does; empty stdin keeps an existing password and
   fails when there is none. A password change takes effect when a running service restarts.
   When no password was set as init started and another setup sets one before init writes
   its own, init exits 1, leaving `config.json` and that password unchanged.
5. **Phone access.** Web Push on a phone needs HTTPS. `--origin` may be given more than
   once; init passes every one to `serve` and the service, and shows the first `https`
   one as the phone address. `http://127.0.0.1:PORT` and `http://localhost:PORT` are always
   accepted and need no `--origin`. With no `--origin`, if `tailscale` is on `PATH` and
   signed in, init prints `tailscale serve --bg http://127.0.0.1:PORT` (it never runs it),
   the private URL `https://NAME.ts.net` and a terminal QR code of it, and uses that URL as
   the origin. Otherwise it prints how to put an HTTPS proxy in front of the service and
   pass `--origin`. The Tailscale macOS app's CLI is
   `/Applications/Tailscale.app/Contents/MacOS/Tailscale`; put it on `PATH` for detection.
   With a service already installed for the data directory, init prints that service's
   first `https` address (or its first, when none is `https`) instead of Tailscale or proxy guidance.
   Open the URL on your phone, add Today to the Home Screen, and enable notifications there.

   **On the Mac**, Today can run as a Dock app; these steps are unverified on a real
   install. In Safari (macOS Sonoma or later), open the URL and choose File › Add to Dock.
   In Chrome, choose the install icon in the address bar, or the menu's Cast, save and
   share › Install cab (or Install page as app). Open cab from the Dock, go to Settings ›
   Notifications, choose Turn on alerts and allow notifications when asked. The address
   must be `https`, `http://127.0.0.1:PORT` or `http://localhost:PORT`; elsewhere Settings
   says alerts aren't available. Without `attention.vapidSubject`, Settings says to set it
   in `config.json`; after setting it, reload Settings before turning alerts on.

   The manifest asks for an app named cab that starts at `/today` in its own window
   (`display: standalone`). The service worker only shows alerts and handles a click on
   one: it caches nothing, so the app always loads from the service. On a click it asks to
   reuse a cab window already open on that address, else to open one; even in a Chrome tab
   that click is [not proven end to end](evidence/2026-10-17-web-push-host-browser.md).
   Unverified: that Safari and Chrome offer these install entries; that cab opens in its
   own window with a Dock icon; that alerts can be turned on in the Dock app (the
   permission prompt, the subscription, an alert arriving at all), including with no cab
   window open; and that a click opens the decision in the Dock window rather than a
   browser tab.
6. **Service.** On macOS and Linux, offers to install the background service
   ([macOS](operations/assistant-service-macos.md) and
   [Linux](operations/assistant-service-linux.md) guides); `--install-service` does it
   without asking. Elsewhere (Windows is not supported), even with
   `--install-service`, it says the background service runs on macOS and Linux only, prints the
   `cab-assistant serve` command and does not count it as a failure; run that command in
   the foreground or under your own process supervisor. If declined, it prints the same
   command.
   An already installed service is reported and left alone, and the sign-in address init
   prints is the one that service was installed with. An install failure is reported,
   the rest of init continues, and the exit code is 1.
7. **MCP clients.** Offers to connect Claude Code, Codex and Antigravity to
   [`cab-assistant mcp`](mcp.md), one at a time, defaulting to yes for a client whose
   executable (`claude`, `codex`, `agy`) is on `PATH`. `--connect claude,codex,antigravity`
   (or some of them) connects those without asking; without it a non-interactive run
   connects none. Each accepted client is set up as
   [`cab-assistant connect`](mcp.md#connecting-a-coding-agent) sets it up, at
   `http://127.0.0.1:PORT` (an installed service's port, else `--port`): the offer, or
   `--connect`, is its confirmation. It gets a `read-write` credential named `Claude Code`,
   `Codex` or `Antigravity` in `<data dir>/tokens/<client>.token` (mode 0600, directory
   0700), its own `mcp add` command runs, and, for Antigravity, the cab skill is written to its skills
   directory. The token is never printed. A re-run keeps a live credential and replaces an
   expired or revoked one. A client not on `PATH` is reported with the setup to apply by
   hand, and a step that fails is reported; either way the rest of init continues and the
   exit code is 1. A new credential whose token file cannot be written is revoked.
8. **Starter watch.** Lists the package's bundled starters (`assistant/starters/`, see
   [watch files](watch-files.md)) and imports the one you choose (`--starter ID`, the file
   name without `.md`) paused, as `watch import` does, printing what it requires. A watch
   of the same name that already exists is not imported twice. When the starter's
   `allowedDomains` names hosts `config.json`'s `network.allowedDomains` lacks, an interactive
   init asks whether to add them (default no) and, on yes, adds them, keeping every other
   key. Otherwise, and always when not interactive, it prints the domains and the JSON to add.
9. **Sample decision.** When cab-assistant answers on `http://127.0.0.1:PORT` (its `/api/session` returns JSON), offers to ask
   one decision (`--sample`) so Today has something to show. It uses a read-write
   credential named `cab-assistant init` that exists only for that request: it is revoked
   afterwards and its token is never printed. If the service is not running, init prints how
   to ask one later with [`cab-assistant ask`](ask.md).

In a non-interactive run an offer is taken only when its flag is given.

## API keys

cab never takes or stores a provider API key. Sign the runtime's own CLI in with a key
instead (`codex login --with-api-key`, or Claude Code's own API-key sign-in), then run init:
the sign-in check passes the same way. The `secrets` in `config.json` are not the route,
because runs strip provider key variables from the agent's environment.

## First-run check on `serve`

`cab-assistant serve` exits 1 with "No sign-in password: run cab-assistant init" when
`auth.json` is missing, and warns when `config.json` is missing, since tasks do not run
until it exists.

## Exit codes

0 done, 1 a failure (nothing signed in, invalid config, a step that failed), 2 a usage
error, 130 cancelled with Ctrl-C.
