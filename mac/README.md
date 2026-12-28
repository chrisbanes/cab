# cab for the Mac

A Swift app around cab's web app ([ADR-1019](../docs/adr/1019-mac-app-channel.md)). It is a
client of a `cab-assistant` service that is already running: it does not install, start or
stop one. `mac/` and `assistant/` share no code, only the messages in
[`PageMessage.swift`](Cab/PageMessage.swift) and
[`mac-app.ts`](../assistant/web/src/mac-app.ts).

It has a window, a menu bar item with a popover, and its own Settings. It is not signed for
distribution ([#2402](https://github.com/chrisbanes/cab/issues/2402)) and shows no
notifications.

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
it in **Mac App Settings** (⌘,). Plain HTTP works on loopback only; anywhere else needs HTTPS and
an address the service lists with `--origin`. Each address has its own sign-in, and changing it
removes everything the old one showed.

Sign in once, in the window or the popover. **A service restart signs the app out**, because the
service keeps its sessions in memory: both then ask for sign-in and show no old questions. While
the service can't be reached at launch, or sends the app to another address, both say so and try
again. If it stops later, the page
says that what it shows is out of date.

A service from before the app shows its normal browser layout, navigation included.

## The window

The sidebar has cab's main pages; the web app draws the rest. The repository filter, the count of
waiting questions and the alerts list, which the browser's sidebar has, are not in the window.
Closing the window keeps the app running; the Dock icon or **Open cab** brings it back.

| Keys | Do |
| --- | --- |
| ⌘1 to ⌘5 | Today, Tasks, Threads, Automations, Settings |
| ⌘[ and ⌘] | Back, forward |
| ⌘N | New thread |
| ⌘R | Reload |
| ⌘↩ | Gives the recommended answer |
| ⇧⌘S, ⇧⌘D | Snooze, dismiss |
| ⌥⌘Z | Undoes the last action, within five seconds |
| ⌥⌘↓, ⌥⌘↑ | Next, previous question |
| ⌃⌘S | Shows or hides the sidebar |
| ⌘0 | Shows the window |
| ⌘, | Mac App Settings |

The question actions go to the popover while it is open, otherwise to the window's Today, where
the popover's own keys work too. **Sign Out** is in the cab menu. Quitting first sends what still
waits for Undo, and asks if that can't be confirmed.

## The popover

⌥Space or a click on the menu bar item opens and closes it. Mac App Settings change the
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
