# cab for the Mac

A Swift app around cab's web app ([ADR-1019](../docs/adr/1019-mac-app-channel.md)). It is a
client of a `cab-assistant` service that is already running: it does not install, start or
stop one. `mac/` and `assistant/` share no code, only the messages in
[`PageMessage.swift`](Cab/PageMessage.swift) and
[`mac-app.ts`](../assistant/web/src/mac-app.ts).

It has the menu bar item and its popover. The window, Settings and first-run prompt are not
built yet ([#2401](https://github.com/chrisbanes/cab/issues/2401)), so links to the rest of
cab open in the browser. The app is not signed for distribution
([#2402](https://github.com/chrisbanes/cab/issues/2402)).

## Build and test

It needs an Apple silicon Mac on macOS 26 or later, Xcode and XcodeGen
(`brew install xcodegen`).

```sh
mac/Scripts/check.sh   # generates Cab.xcodeproj, builds the app and runs its tests
```

## Run

Start a service from this checkout, which has the popover's page
([running the assistant](../docs/development.md#running-the-assistant)), then:

```sh
open "mac/.build/Build/Products/Debug/cab Dev.app" --args -serviceAddress http://127.0.0.1:8788
```

The address defaults to `http://127.0.0.1:8788`. To keep another one, use
`defaults write dev.chrisbanes.cab.Debug serviceAddress ADDRESS`. Plain HTTP works on loopback
only; an address that isn't allowed is ignored. Each address has its own sign-in.

A service without the popover's page shows its normal phone layout there.

## The popover

⌥Space or a click on the menu bar item opens and closes it. If another app holds the
shortcut, the item's menu (right-click) says so. The first time, sign in once in it.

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
opens with questions waiting, until the popover is opened.
