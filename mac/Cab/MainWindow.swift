import AppKit
import WebKit

/// Keeps the press its page may ask to move the window with, which by then isn't the current event.
private final class Window: NSWindow {
    private(set) var press: NSEvent?

    override func sendEvent(_ event: NSEvent) {
        if event.type == .leftMouseDown { press = event }
        super.sendEvent(event)
    }
}

/// cab's window: the web app from edge to edge, under the window's buttons. Closing it only hides
/// it.
@MainActor
final class MainWindow: NSObject, NSWindowDelegate {
    let page: CabPage
    /// The operator turned to another window, or the page went.
    var onAway: () -> Void = {}
    private let window: Window

    var destination: Destination? { page.path.flatMap(Destination.init(path:)) }
    var isOpen: Bool { window.isVisible }

    init(address: ServiceAddress) {
        page = CabPage(address: address, query: "app=mac")
        window = Window(
            contentRect: NSRect(x: 0, y: 0, width: 1180, height: 780),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered, defer: false)
        super.init()

        window.contentView = page.view
        // Narrower, the page's phone header would put its controls under the window's buttons.
        window.contentMinSize = NSSize(width: 720, height: 480)
        window.title = "cab"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        // Empty: it only insets the window's buttons to the height of the page's top row.
        window.toolbar = NSToolbar(identifier: "main")
        // For the notice, while there is no page to say where it can be dragged.
        window.isMovableByWindowBackground = true
        window.isReleasedWhenClosed = false
        window.tabbingMode = .disallowed
        window.delegate = self
        window.center()
        window.setFrameAutosaveName("main")

        page.onReached = { [weak self] reached in
            guard let self else { return }
            if reached { window.makeFirstResponder(page.web) } else { onAway() }
            update()
        }
        page.load()
    }

    func show() {
        NSApp.activate()
        window.makeKeyAndOrderFront(nil)
    }

    /// Follows what the page says it shows, and whether the operator is signed in.
    func update() {
        window.title = page.isReached && page.signedIn == true ? page.title : "cab"
    }

    /// The page's top row was pressed, which stands in for the title bar.
    func drag() {
        guard NSEvent.pressedMouseButtons & 1 == 1, let press = window.press else { return }
        window.performDrag(with: press)
    }

    func zoom() { window.performZoom(nil) }

    func stop() {
        window.close()
        page.stop()
    }

    @objc func newThread() { page.go("/threads/new") }
    @objc func goBack() { page.web.goBack() }
    @objc func goForward() { page.web.goForward() }

    func canPerform(_ action: Selector?) -> Bool {
        guard page.isReached, page.signedIn == true else { return false }
        return switch action {
        case #selector(goBack): page.web.canGoBack
        case #selector(goForward): page.web.canGoForward
        default: true
        }
    }

    func windowDidResignKey(_ notification: Notification) { onAway() }

    /// In full screen the empty toolbar would cover the page's top row.
    func window(
        _ window: NSWindow,
        willUseFullScreenPresentationOptions options: NSApplication.PresentationOptions = []
    ) -> NSApplication.PresentationOptions {
        options.union([.autoHideToolbar, .autoHideMenuBar])
    }
}
