---
status: accepted
---

# Build cab's Mac app in Swift around the web app

cab gets a Mac app: a window and a menu bar popover, so a question can be answered over
whatever the operator is doing. It is written in Swift, shows the existing web app in
`WKWebView`, and is a client of the `cab-assistant` service the operator already runs.
The window, its menus, the popover, the menu bar item, the global shortcut, notifications, the Dock badge and opening at login are built in
[`mac/`](../../mac/README.md). The workflow that signs, notarizes and publishes the cask is
written and has never run, so no release exists. Delivery is
[#2112](https://github.com/chrisbanes/cab/issues/2112). The app does not gate the npm
release ([ADR-1011](1011-packaging-and-distribution.md)).

## Decision

- **Swift owns the Mac parts; React draws cab.** Swift owns the window, menus, menu bar item,
  global shortcut, Dock badge and notifications. The web app fills the window, navigation
  included, and draws the popover's content, from the same components the browser and phone use.
  The window has no title bar or toolbar: its buttons sit in the page's top row, and the page
  tells Swift when that row is pressed, to move or zoom the window.
- **One Settings page.** ⌘, opens cab's Settings, whose "This Mac" section shows the app's own
  settings: the shortcut, alerts, opening at login and the service's address. Swift keeps and
  changes them; the page shows what Swift last said. Only the address has a native window,
  because it is needed when there is no page.
- **The app is a thin client.** It bundles no Node and does not install, start, stop or
  upgrade the service. Quitting it leaves the service running.
- **The service can be on another Mac.** The app asks for its address on first run, Settings
  and the cab menu change it, and it defaults to the service on the same Mac. Plain HTTP is for loopback only.
  Any other address is HTTPS and one the service lists with `--origin`: the service listens
  on loopback only, so a proxy such as `tailscale serve` makes it reachable. Sign-in is per
  address, and after a change nothing from the old address is shown.
- **The operator signs in once for each address, through the web app.** The window and the
  popover share one web data store, so they share one browser session. A bearer credential is
  not enough: only a signed-in session may answer, dismiss or snooze
  ([ADR-1044](1044-outside-decisions.md)).
- **The menu bar item stays calm.** It is an outline until a question is at risk or a
  check-in window opens with questions waiting, then it lights. It shows no count.
- **Alerts are Mac notifications, decided by the service.** Web Push is not expected to work
  in a third-party `WKWebView`. The service keeps the one rule for what may interrupt, and
  the app only shows what it is told to. The app's page asks for alerts while it runs, and the
  service counts it as somewhere to send one while it keeps asking, in memory only; the alerts
  themselves are the records Web Push uses. The app alerts only while it is running, so it can
  open at login. Web Push stays for browsers and the iPhone.
- **It ships like Portico.** A signed and notarized `darwin-arm64` app, installed and
  upgraded with a cask in the operator's Homebrew tap. It does not update itself.

## Consequences

- The repository gains a second language and an Xcode build. CI needs a macOS lane for it.
- The app renders in WebKit, and the browser tests run in Chromium only, so the app needs
  its own checks of the screens it shows.
- The app and the service upgrade separately, so an app can meet an older or newer service.
  The web app comes from the service, which keeps the difference to the messages between the
  page and Swift. With a service from before the page drew the app's navigation, only the menus
  move between pages.

## Unproved

A throwaway popover answered by keyboard, resized with its content and kept typed text, with
the keys sent straight to its panel. It ran on a locked Mac, so these remain open and are
still to be checked in the built app, on an unlocked Mac:

- the popover opens without a visible delay or blank frame;
- it takes the keyboard without a click, and Escape gives it back to the previous app;
- its text is readable on the system's glass over a busy window.

If the web view fails these, the popover's content is redrawn in SwiftUI and the window
keeps the web app.

## Considered options

- **A native sidebar, toolbar and Settings window.** Rejected after building them: the sidebar
  repeated the web app's without its sign, counts and repositories, and there were two Settings.
- **Electron.** Rejected: it keeps everything in TypeScript and in the engine the tests use,
  but ships a browser of several hundred megabytes, and its documentation offers the older
  blur effects and not the system's current glass. Portico already has a Swift menu bar app,
  signing, notarization and a cask to copy from.
- **Tauri.** Rejected: it uses the same `WKWebView` but adds Rust, and the popover would be
  built by hand.
- **Electrobun.** Rejected: small and all TypeScript, but too young to depend on.
- **All SwiftUI.** Rejected: every screen would be built and kept in step twice.
- **Safari's Add to Dock.** Kept as a way to use cab without the app. Rejected as the Mac
  app: it has no menu bar item, global shortcut or menus of its own.
- **Bundling the service in the app.** Rejected: it needs a bundled Node, launchd
  registration and safe replacement under a running service, which npm and
  `cab-assistant service` already handle.
