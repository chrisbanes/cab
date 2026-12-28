import AppKit

/// Takes the keyboard while the previous app stays active, so closing it gives the keys back.
private final class Panel: NSPanel {
    override var canBecomeKey: Bool { true }

    /// Escape that the page left alone, such as while it can't be reached.
    override func cancelOperation(_ sender: Any?) { close() }

    override func performClose(_ sender: Any?) { close() }

    override func close() { delegate.map { ($0 as? Popover)?.close() } }
}

/// The popover under the menu bar item: cab's page on the system's glass, loaded at launch and
/// kept, so it opens at once with what was typed in it.
@MainActor
final class Popover: NSObject, NSWindowDelegate {
    private static let width: CGFloat = 380
    private static let gap: CGFloat = 6

    var onShown: (Bool) -> Void = { _ in }

    let page: CabPage
    private let panel: Panel
    private weak var anchor: NSStatusBarButton?
    private var closedAt = Date.distantPast
    var contentHeight: CGFloat = 560 { didSet { layOut() } }
    var isOpen: Bool { panel.isVisible }

    init(address: ServiceAddress, anchor: NSStatusBarButton) {
        self.anchor = anchor
        page = CabPage(address: address, query: "app=mac&view=popover")
        let frame = NSRect(x: 0, y: 0, width: Self.width, height: contentHeight)
        panel = Panel(
            contentRect: frame, styleMask: [.nonactivatingPanel, .borderless],
            backing: .buffered, defer: false)
        super.init()

        // The only way to let the glass through a web view on macOS.
        page.web.setValue(false, forKey: "drawsBackground")
        page.onLeave = { [weak self] in self?.close() }
        page.onReached = { [weak self] _ in
            guard let self else { return }
            layOut()
            if isOpen { focusPage() }
        }

        let glass = NSGlassEffectView(frame: frame)
        glass.cornerRadius = 22
        glass.contentView = page.view
        // Glass alone lets a busy window show through the text.
        glass.tintColor = NSColor(name: nil) { appearance in
            appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
                ? NSColor(white: 0.11, alpha: 0.72) : NSColor(white: 1, alpha: 0.72)
        }
        panel.contentView = glass
        panel.level = .popUpMenu
        panel.hidesOnDeactivate = false
        panel.backgroundColor = .clear
        panel.isOpaque = false
        panel.hasShadow = true
        panel.animationBehavior = .none
        panel.isReleasedWhenClosed = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]
        panel.setAccessibilityLabel("cab questions")
        panel.delegate = self
        page.load()
    }

    func toggle() {
        // A click on the menu bar item closes it by taking the keyboard, before this call.
        if isOpen {
            close()
        } else if Date.now.timeIntervalSince(closedAt) > 0.25 {
            open()
        }
    }

    func open() {
        layOut()
        panel.makeKeyAndOrderFront(nil)
        focusPage()
        onShown(true)
        if !page.isReached { page.load() }
    }

    func close() {
        guard isOpen else { return }
        closedAt = .now
        panel.orderOut(nil)
        page.tell(.hidden)
        onShown(false)
    }

    func stop() {
        close()
        page.stop()
    }

    func windowDidResignKey(_ notification: Notification) { close() }

    private func focusPage() {
        panel.makeFirstResponder(page.isReached ? page.web : nil)
        page.tell(.shown)
    }

    /// Hangs the panel under the menu bar item, no taller than the screen leaves room for.
    private func layOut() {
        guard let anchor, let window = anchor.window,
            let screen = window.screen ?? NSScreen.main
        else { return }
        let item = window.convertToScreen(anchor.convert(anchor.bounds, to: nil))
        let room = screen.visibleFrame
        let height = min(page.isReached ? contentHeight : 140, room.height - 2 * Self.gap)
        let x = min(max(item.midX - Self.width / 2, room.minX + 8), room.maxX - Self.width - 8)
        let top = min(item.minY, room.maxY) - Self.gap
        panel.setFrame(
            NSRect(x: x, y: top - height, width: Self.width, height: height), display: true)
        panel.invalidateShadow()
    }
}
