import AppKit

@MainActor
public final class AppDelegate: NSObject, NSApplicationDelegate {
    private var item: NSStatusItem?
    private var popover: Popover?
    private var hotKey: HotKey?

    public override init() {}

    public func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        NSApp.mainMenu = Self.mainMenu()
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        self.item = item
        guard let button = item.button else { return }
        button.target = self
        button.action = #selector(clicked)
        button.sendAction(on: [.leftMouseDown, .rightMouseDown])
        light(false)

        let popover = Popover(address: .configured(), anchor: button)
        popover.onLit = { [weak self] in self?.light($0) }
        popover.onShown = { [weak button] in button?.highlight($0) }
        // Until the app has its window, the browser shows the rest of cab.
        popover.onOpen = { NSWorkspace.shared.open($0) }
        self.popover = popover
        hotKey = HotKey { [weak popover] in popover?.toggle() }
    }

    @objc private func clicked() {
        guard NSApp.currentEvent?.type == .rightMouseDown
            || NSApp.currentEvent?.modifierFlags.contains(.control) == true
        else {
            popover?.toggle()
            return
        }
        // Set only while it shows, so a plain click still opens the popover.
        item?.menu = itemMenu()
        item?.button?.performClick(nil)
        item?.menu = nil
    }

    @objc private func openPopover() { popover?.open() }

    private func itemMenu() -> NSMenu {
        let menu = NSMenu()
        let open = menu.addItem(
            withTitle: "Show Questions", action: #selector(openPopover), keyEquivalent: "")
        open.target = self
        if hotKey == nil {
            menu.addItem(
                withTitle: "\(HotKey.name) isn’t available", action: nil, keyEquivalent: "")
        } else {
            open.keyEquivalent = " "
            open.keyEquivalentModifierMask = .option
        }
        menu.addItem(.separator())
        menu.addItem(
            withTitle: "Quit cab", action: #selector(NSApplication.terminate), keyEquivalent: "q")
        return menu
    }

    /// The roof sign: an outline, or amber when lit. It never shows a count.
    private func light(_ lit: Bool) {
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
        item?.button?.image = image
        item?.button?.setAccessibilityLabel(lit ? "cab, a question needs you" : "cab")
    }

    /// Never seen while the app has no window, but its key equivalents make editing work in the page.
    private static func mainMenu() -> NSMenu {
        let edit = NSMenu(title: "Edit")
        edit.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        edit.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        edit.addItem(.separator())
        edit.addItem(withTitle: "Cut", action: #selector(NSText.cut), keyEquivalent: "x")
        edit.addItem(withTitle: "Copy", action: #selector(NSText.copy), keyEquivalent: "c")
        edit.addItem(withTitle: "Paste", action: #selector(NSText.paste), keyEquivalent: "v")
        edit.addItem(
            withTitle: "Select All", action: #selector(NSText.selectAll), keyEquivalent: "a")
        let menu = NSMenu()
        for submenu in [NSMenu(title: "cab"), edit] {
            menu.addItem(withTitle: submenu.title, action: nil, keyEquivalent: "").submenu = submenu
        }
        return menu
    }
}
