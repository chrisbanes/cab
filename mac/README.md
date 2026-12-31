# cab for the Mac

A Swift app around cab's web app ([ADR-1019](../docs/adr/1019-mac-app-channel.md)). It is a
client of a `cab-assistant` service that is already running: it does not install, start or
stop one. `mac/` and `assistant/` share no code, only the messages in
[`PageMessage.swift`](Cab/PageMessage.swift) and
[`mac-app.ts`](../assistant/web/src/mac-app.ts).

It has a window, a menu bar item with a popover, and alerts as Mac notifications. No release is published yet
([#2413](https://github.com/chrisbanes/cab/issues/2413)), so build it from this repository.

## Build and test

It needs an Apple silicon Mac on macOS 26 or later, Xcode and XcodeGen
(`brew install xcodegen`).

```sh
mac/Scripts/check.sh   # generates Cab.xcodeproj, builds the app and runs its tests
```

## Run

Start a service from this checkout
([running the assistant](../docs/development.md#running-the-assistant)), then:

```sh
open "mac/.build/Build/Products/Debug/cab Dev.app" --args -serviceAddress http://127.0.0.1:8788
```

Without `-serviceAddress` the app asks for the address the first time and remembers it. Change
it in **Settings** (⌘,) or with **Service Address…** in the cab menu. Plain HTTP works on loopback only; anywhere else needs HTTPS and
an address the service lists with `--origin`. Each address has its own sign-in, and changing it
removes everything the old one showed.

Sign in once, in the window or the popover; a sign-in lasts across service restarts. For a lost
device, press **Sign out everywhere** in Settings from another one. After a sign-out both the
window and the popover ask for sign-in and show no old questions. While
the service can't be reached at launch, or sends the app to another address, both say so and try
again. If it stops later, the page
says that what it shows is out of date.

A service from before the app shows its normal browser layout.

## The window

The web app fills it, with the navigation it has in a browser: the sidebar, or below 1100 points
wide the header and its Menu. Drag the window by the row with its buttons or by a page's heading;
a double-click there zooms it. Closing the window keeps the app running; the Dock icon or **Open cab** brings it back.

| Keys | Do |
| --- | --- |
| ⌘1 to ⌘4 | Today, Tasks, Threads, Automations |
| ⌘[ and ⌘] | Back, forward |
| ⌘N | New thread |
| ⌘R | Reload |
| ⌘↩ | Gives the recommended answer |
| ⇧⌘S, ⇧⌘D | Snooze, dismiss |
| ⌥⌘Z | Undoes the last action, within five seconds |
| ⌥⌘↓, ⌥⌘↑ | Next, previous question |
| ⌘0 | Shows the window |
| ⌘, | Settings |

The question actions go to the popover while it is open, otherwise to the window's Today, where
the popover's own keys work too. **Sign Out** is in the cab menu. Quitting first sends what still
waits for Undo, and asks if that can't be confirmed.

## The popover

⌥Space or a click on the menu bar item opens and closes it. **This Mac** in Settings changes the
shortcut. If macOS refuses it, Settings and the item's menu (right-click) say so. That happens
only when another app holds it exclusively: two apps that share a shortcut the usual way get no
warning.

| Key | Does |
| --- | --- |
| Return | Gives the recommended answer |
| 1 to 9 | Gives that answer |
| S, D | Snooze, dismiss |
| Z | Undoes the last action, within five seconds and while the popover is open |
| J, K or the arrows | Next, previous question |
| Esc | Closes it; an open menu closes first |

A question that asks for words starts in its field, where Return sends, Shift-Return starts a
line and Shift-Tab reaches Dismiss and Snooze. Closing the popover sends an action that was
still waiting for Undo, and keeps words not yet sent.

The menu bar item is an outline. It lights while a question is at risk, or once a check-in
opens with questions waiting, until the popover is opened. It never lights while the popover is
open.

## Alerts

A question at risk gives one Mac notification, by the rule Web Push follows: the service decides,
and a credential whose delivery is not Time-Sensitive never alerts. Push need not be set up for it.
A click opens the question in the window. The Dock badge counts only the questions at risk.

The app alerts only while it runs, is signed in and reaches the service. It then asks the service
for alerts every 5 seconds while the popover is open, every 30 seconds otherwise, and after each
change. The service counts it as somewhere to send one for 2 minutes after it last asked. A signed-out app gets no alerts, so **alerts stop until you sign
in again**. An alert missed meanwhile comes after the sign-in if its question still waits. Neither a
restart of the app nor of the service repeats an alert.

macOS asks to allow notifications at the first sign-in. **This Mac** in Settings says when alerts can't
be shown, opens the right page of System Settings and offers **Open at login**. Notifications, below
it, lists the browsers and Dock apps that also have alerts on. The service can't tell which Mac
those are on, so turn off one that is on this Mac, or each alert comes twice.

## Release

`.github/workflows/mac-release.yml` publishes a version. It starts only by hand, on `main`, with a
`0.x.y` version. **Don't run it before the checks in
[#2413](https://github.com/chrisbanes/cab/issues/2413) are done.** It:

1. builds the app, signs it with Developer ID under the Hardened Runtime, and notarizes and staples
   `cab-<version>-arm64.dmg`;
2. uploads the DMG to a draft GitHub release tagged `mac-v<version>`, downloads it and verifies it;
3. audits the cask, publishes the release, and installs the cask with quarantine intact;
4. pushes only `Casks/cab.rb` to `chrisbanes/homebrew-tap`.

A failed run can be run again for the same commit: it keeps a DMG already uploaded. It uses the
repository secrets `APPLE_CERTIFICATE` (a base64 `.p12`), `APPLE_CERTIFICATE_PASSWORD`, `APPLE_ID`,
`APPLE_PASSWORD` (an app-specific password), `APPLE_TEAM_ID` and `HOMEBREW_TAP_TOKEN`.
`python3 mac/Scripts/test-release.py` checks the workflow, the lanes and the cask without them.

Once released, install and upgrade it with Homebrew; the app does not update itself:

```sh
brew install --cask chrisbanes/tap/cab
brew upgrade --cask cab
```

Uninstalling the cask quits and removes the app. The `cab-assistant` service and its data stay.
