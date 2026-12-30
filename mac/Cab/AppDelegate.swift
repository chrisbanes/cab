import AppKit
import ServiceManagement

@MainActor
public final class AppDelegate: NSObject, NSApplicationDelegate {
    private var item: NSStatusItem?
    private var address: ServiceAddress?
    private var popover: Popover?
    private var window: MainWindow?
    private var hotKey: HotKey?
    private var connection: ConnectionWindow?
    private var notifications: Notifications?
    private let loginItem = LoginItem()

    public override init() {}

    public func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.regular)
        NSApp.mainMenu = mainMenu()
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        self.item = item
        item.button?.target = self
        item.button?.action = #selector(clicked)
        item.button?.sendAction(on: [.leftMouseDown, .rightMouseDown])
        light(false)

        let hotKey = HotKey { [weak self] in self?.togglePopover() }
        self.hotKey = hotKey
        let notifications = Notifications { [weak self] in self?.show($0) }
        self.notifications = notifications
        connection = ConnectionWindow { [weak self] address in
            guard let self, await settle(orAsk: "Change the address anyway?", "Change Anyway")
            else { return false }
            address.save()
            notifications.removeAll()
            connect(to: address)
            return true
        }
        if let address = ServiceAddress.saved() {
            connect(to: address)
        } else {
            showConnection()
        }
        Task { [weak self] in
            for await settings in Observations({ self?.macSettings }) { self?.tell(settings) }
        }
    }

    /// Also on the way back from System Settings, which change both.
    public func applicationDidBecomeActive(_ notification: Notification) {
        notifications?.refresh()
        loginItem.refresh()
    }

    public func applicationShouldHandleReopen(
        _ application: NSApplication, hasVisibleWindows: Bool
    ) -> Bool {
        showWindow()
        return false
    }

    public func applicationShouldTerminate(
        _ application: NSApplication
    ) -> NSApplication.TerminateReply {
        guard window != nil else { return .terminateNow }
        Task {
            application.reply(
                toApplicationShouldTerminate: await settle(orAsk: "Quit anyway?", "Quit Anyway"))
        }
        return .terminateLater
    }

    // MARK: The two pages

    /// Shows this address alone: the pages of the one before it go, with all they showed.
    private func connect(to address: ServiceAddress) {
        popover?.stop()
        window?.stop()
        light(false)
        NSApp.dockTile.badgeLabel = nil
        self.address = address
        guard let button = item?.button else { return }

        let popover = Popover(address: address, anchor: button)
        let window = MainWindow(address: address)
        self.popover = popover
        self.window = window
        popover.onShown = { [weak button] in button?.highlight($0) }
        for page in [popover.page, window.page] {
            page.onChangeAddress = { [weak self] in self?.showConnection() }
        }
        // Otherwise the next key pressed elsewhere would be taken for the shortcut.
        window.onAway = { [weak self] in self?.hotKey?.stopRecording() }
        popover.page.onMessage = { [weak self, weak popover, weak window] message in
            guard let self, let popover, let window else { return }
            switch message {
            case .size(let height): popover.contentHeight = height
            case .lit(let lit): light(lit)
            case .close: popover.close()
            case .open(let path): show(path)
            case .alert(let id, let title, let path):
                notifications?.show(id: id, title: title, path: path)
            case .badge(let count):
                NSApp.dockTile.badgeLabel = Notifications.badge(count)
            default: share(message, of: popover.page, with: window.page)
            }
        }
        window.page.onMessage = { [weak self, weak popover, weak window] message in
            guard let self, let popover, let window else { return }
            switch message {
            case .page: window.update()
            case .drag: window.drag()
            case .zoom: window.zoom()
            case .setting(let change): apply(change)
            case .session:
                // A reload ends the page that was recording, maybe for the sign-in form.
                hotKey?.stopRecording()
                window.update()
                fallthrough
            default: share(message, of: window.page, with: popover.page)
            }
        }
        window.show()
    }

    /// Shows an address the popover or an alert opened in the window.
    private func show(_ path: String) {
        popover?.close()
        window?.page.go(path)
        showWindow()
    }

    private var macSettings: MacSettings? {
        guard let hotKey, let notifications else { return nil }
        return MacSettings(hotKey: hotKey, notifications: notifications, loginItem: loginItem)
    }

    private func tell(_ settings: MacSettings?) {
        if let settings { window?.page.tell(.settings(settings)) }
    }

    /// Does what the operator chose under "This Mac" in Settings, which then hears of the change.
    private func apply(_ change: MacSettings.Change) {
        guard let hotKey, let notifications else { return }
        switch change {
        case .read: tell(macSettings)
        case .recordShortcut: hotKey.record()
        case .stopRecording: hotKey.stopRecording()
        case .useStandardShortcut:
            hotKey.stopRecording()
            hotKey.change(to: .standard)
        case .allowNotifications: notifications.ask()
        case .openNotificationSettings: notifications.openSystemSettings()
        case .openAtLogin: loginItem.set(true)
        case .dontOpenAtLogin: loginItem.set(false)
        case .openLoginSettings: SMAppService.openSystemSettingsLoginItems()
        case .changeAddress: showConnection()
        }
    }

    /// The pages share one session, so each hears when the other's starts or ends.
    private func share(_ message: PageMessage, of page: CabPage, with other: CabPage) {
        switch message {
        case .signedOut: other.tell(.signedOut)
        case .session(let signedIn):
            if signedIn { notifications?.askOnce() }
            if let known = other.signedIn, known != signedIn { other.tell(.session) }
        default: break
        }
    }

    /// Sends the actions still waiting for Undo. When one isn't confirmed, the operator decides.
    private func settle(orAsk question: String, _ proceed: String) async -> Bool {
        guard let popover = popover?.page, let window = window?.page else { return true }
        // Both, whatever the first says: going ahead anyway must not leave the other unsent.
        async let popoverSent = popover.settle()
        async let windowSent = window.settle()
        let sent = await (popoverSent, windowSent) == (true, true)
        // The operator cancelled what this was for meanwhile.
        if Task.isCancelled { return false }
        if sent { return true }
        let alert = NSAlert()
        alert.messageText = question
        alert.informativeText =
            "cab couldn’t confirm that your last answer, snooze or dismissal was sent. If it wasn’t, the question stays open."
        alert.addButton(withTitle: "Cancel")
        alert.addButton(withTitle: proceed)
        NSApp.activate()
        return alert.runModal() == .alertSecondButtonReturn
    }

    // MARK: The menu bar item

    private func togglePopover() {
        if let popover { popover.toggle() } else { showConnection() }
    }

    @objc private func clicked() {
        guard NSApp.currentEvent?.type == .rightMouseDown
            || NSApp.currentEvent?.modifierFlags.contains(.control) == true
        else { return togglePopover() }
        // Set only while it shows, so a plain click still opens the popover.
        item?.menu = itemMenu()
        item?.button?.performClick(nil)
        item?.menu = nil
    }

    private func itemMenu() -> NSMenu {
        let menu = NSMenu()
        let open = menu.add("Show Questions", #selector(showQuestions), to: self)
        if let hotKey, hotKey.isAvailable {
            open.keyEquivalent = hotKey.shortcut.key
            open.keyEquivalentModifierMask = hotKey.shortcut.modifiers
        } else if let hotKey {
            menu.addItem(
                withTitle: "\(hotKey.shortcut.name) isn’t available", action: nil,
                keyEquivalent: "")
        }
        menu.add("Open cab", #selector(showWindow), to: self)
        menu.addItem(.separator())
        menu.add("Settings…", #selector(showSettings), ",", to: self)
        menu.addItem(.separator())
        menu.add("Quit cab", #selector(NSApplication.terminate), "q")
        return menu
    }

    /// The roof sign: an outline, or amber when lit. It never shows a count.
    private func light(_ lit: Bool) {
        let sign = Self.sign(lit: lit)
        item?.button?.image = sign
        item?.button?.setAccessibilityLabel(sign.accessibilityDescription)
    }

    static func sign(lit: Bool) -> NSImage {
        let image = NSImage(size: NSSize(width: 22, height: 16), flipped: false) { _ in
            let sign = NSBezierPath()
            sign.lineJoinStyle = .round
            sign.lineWidth = lit ? 2 : 1.4
            sign.move(to: NSPoint(x: 3, y: 4))
            sign.line(to: NSPoint(x: 19, y: 4))
            sign.line(to: NSPoint(x: 16.2, y: 12))
            sign.line(to: NSPoint(x: 5.8, y: 12))
            sign.close()
            (lit ? NSColor(srgbRed: 1, green: 0.77, blue: 0.24, alpha: 1) : .black).set()
            if lit { sign.fill() }
            sign.stroke()
            return true
        }
        image.isTemplate = !lit
        image.accessibilityDescription = lit ? "cab, a question needs you" : "cab"
        return image
    }

    // MARK: Menu actions

    @objc private func showQuestions() {
        if let popover { popover.open() } else { showConnection() }
    }

    @objc private func showWindow() {
        if let window { window.show() } else { showConnection() }
    }

    /// cab's own Settings page, which holds this app's too.
    @objc private func showSettings() { show("/settings") }

    @objc private func showConnection() {
        popover?.close()
        connection?.show(address: address)
    }

    @objc private func go(_ sender: NSMenuItem) {
        window?.page.go(Destination.allCases[sender.tag].path)
        showWindow()
    }

    @objc private func newThread() {
        window?.newThread()
        showWindow()
    }

    @objc private func goBack() { window?.goBack() }
    @objc private func goForward() { window?.goForward() }
    @objc private func reload() { window?.page.reload() }

    @objc private func act(_ sender: NSMenuItem) {
        guard let action = (sender.representedObject as? String).flatMap(AppMessage.Action.init)
        else { return }
        questionPage?.tell(.act(action))
    }

    /// Whose open question a menu acts on: the popover's while it is open, else the window's.
    private var questionPage: CabPage? {
        if let popover, popover.isOpen { return popover.page }
        return window.flatMap { $0.isOpen ? $0.page : nil }
    }

    /// The popover's waiting actions go first, while the session still accepts them.
    @objc private func signOut() {
        guard let popover, let window else { return }
        popover.close()
        window.show()
        Task {
            if await popover.page.settle() {
                window.page.tell(.signOut)
            } else {
                let alert = NSAlert()
                alert.messageText = "You’re still signed in"
                alert.informativeText =
                    "cab couldn’t confirm that your last answer, snooze or dismissal was sent. Open the questions popover to send it again or discard it."
                alert.runModal()
            }
        }
    }

    // MARK: The main menu

    func mainMenu() -> NSMenu {
        let app = NSMenu(title: "cab")
        app.add("About cab", #selector(NSApplication.orderFrontStandardAboutPanel(_:)))
        app.addItem(.separator())
        app.add("Settings…", #selector(showSettings), ",", to: self)
        app.add("Service Address…", #selector(showConnection), to: self)
        app.addItem(.separator())
        app.add("Sign Out", #selector(signOut), to: self)
        app.addItem(.separator())
        app.add("Hide cab", #selector(NSApplication.hide), "h")
        app.add(
            "Hide Others", #selector(NSApplication.hideOtherApplications), "h", [.command, .option])
        app.add("Show All", #selector(NSApplication.unhideAllApplications))
        app.addItem(.separator())
        app.add("Quit cab", #selector(NSApplication.terminate), "q")

        let file = NSMenu(title: "File")
        file.add("New Thread", #selector(newThread), "n", to: self)
        file.addItem(.separator())
        file.add("Close", #selector(NSWindow.performClose), "w")

        let edit = NSMenu(title: "Edit")
        edit.add("Undo", Selector(("undo:")), "z")
        edit.add("Redo", Selector(("redo:")), "z", [.command, .shift])
        edit.addItem(.separator())
        edit.add("Cut", #selector(NSText.cut), "x")
        edit.add("Copy", #selector(NSText.copy), "c")
        edit.add("Paste", #selector(NSText.paste), "v")
        edit.add("Select All", #selector(NSText.selectAll), "a")

        let view = NSMenu(title: "View")
        view.add("Reload", #selector(reload), "r", to: self)
        view.addItem(.separator())
        view.add(
            "Enter Full Screen", #selector(NSWindow.toggleFullScreen), "f", [.command, .control])

        let go = NSMenu(title: "Go")
        for (index, destination) in Destination.allCases.enumerated() {
            go.add(destination.title, #selector(self.go), "\(index + 1)", to: self).tag = index
        }
        go.addItem(.separator())
        go.add("Back", #selector(goBack), "[", to: self)
        go.add("Forward", #selector(goForward), "]", to: self)

        let question = NSMenu(title: "Question")
        question.add("Show Questions", #selector(showQuestions), to: self)
        question.addItem(.separator())
        let down = String(UnicodeScalar(NSDownArrowFunctionKey)!)
        let up = String(UnicodeScalar(NSUpArrowFunctionKey)!)
        let actions: [(String, AppMessage.Action, String, NSEvent.ModifierFlags)] = [
            ("Give Recommended Answer", .answer, "\r", .command),
            ("Snooze…", .snooze, "s", [.command, .shift]),
            ("Dismiss", .dismiss, "d", [.command, .shift]),
            ("Undo Last Action", .undo, "z", [.command, .option]),
            ("Next Question", .next, down, [.command, .option]),
            ("Previous Question", .previous, up, [.command, .option]),
        ]
        for (title, action, key, modifiers) in actions {
            question.add(title, #selector(act), key, modifiers, to: self).representedObject =
                action.rawValue
        }

        let windows = NSMenu(title: "Window")
        windows.add("Minimize", #selector(NSWindow.performMiniaturize), "m")
        windows.add("Zoom", #selector(NSWindow.performZoom))
        windows.addItem(.separator())
        windows.add("cab", #selector(showWindow), "0", to: self)
        NSApp.windowsMenu = windows

        let menu = NSMenu()
        for submenu in [app, file, edit, view, go, question, windows] {
            menu.addItem(withTitle: submenu.title, action: nil, keyEquivalent: "").submenu = submenu
        }
        return menu
    }
}

extension AppDelegate: NSMenuItemValidation {
    public func validateMenuItem(_ item: NSMenuItem) -> Bool {
        switch item.action {
        case #selector(act):
            guard let page = questionPage, page.isReached, page.signedIn == true else { return false }
            return page === popover?.page || window?.destination == .today
                || item.representedObject as? String == AppMessage.Action.undo.rawValue
        case #selector(go), #selector(newThread), #selector(goBack), #selector(goForward),
            #selector(signOut):
            return window?.canPerform(item.action) ?? false
        case #selector(reload): return window != nil
        default: return true
        }
    }
}

extension NSMenu {
    /// Without a `target`, the item acts on whatever has the keyboard.
    @discardableResult
    fileprivate func add(
        _ title: String, _ action: Selector, _ key: String = "",
        _ modifiers: NSEvent.ModifierFlags = .command, to target: AnyObject? = nil
    ) -> NSMenuItem {
        let item = addItem(withTitle: title, action: action, keyEquivalent: key)
        item.keyEquivalentModifierMask = modifiers
        item.target = target
        return item
    }
}
