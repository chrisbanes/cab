import AppKit
import WebKit

/// Takes the keyboard while the previous app stays active, so closing it gives the keys back.
private final class Panel: NSPanel {
    override var canBecomeKey: Bool { true }

    /// Escape that the page left alone, such as while it can't be reached.
    override func cancelOperation(_ sender: Any?) { close() }

    override func close() { delegate.map { ($0 as? Popover)?.close() } }
}

/// The popover under the menu bar item: cab's page on the system's glass, loaded at launch and
/// kept, so it opens at once with what was typed in it.
@MainActor
final class Popover: NSObject, NSWindowDelegate {
    private static let width: CGFloat = 380
    private static let gap: CGFloat = 6

    var onLit: (Bool) -> Void = { _ in }
    var onOpen: (URL) -> Void = { _ in }
    var onShown: (Bool) -> Void = { _ in }

    private let address: ServiceAddress
    private let panel: Panel
    private let web: WKWebView
    private let notice = NSTextField(wrappingLabelWithString: "")
    private weak var anchor: NSStatusBarButton?
    private var contentHeight: CGFloat = 560
    private var retry: Task<Void, Never>?
    private var failures = 0
    private var closedAt = Date.distantPast

    private var isReached = false {
        didSet {
            web.isHidden = !isReached
            notice.isHidden = isReached
            layOut()
        }
    }

    init(address: ServiceAddress, anchor: NSStatusBarButton) {
        self.address = address
        self.anchor = anchor
        let frame = NSRect(x: 0, y: 0, width: Self.width, height: contentHeight)
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = WKWebsiteDataStore(
            forIdentifier: address.storeIdentifier)
        // Closed, the page still listens for changes: they light the menu bar item.
        configuration.preferences.inactiveSchedulingPolicy = .none
        configuration.preferences.tabFocusesLinks = true
        web = WKWebView(frame: frame, configuration: configuration)
        panel = Panel(
            contentRect: frame, styleMask: [.nonactivatingPanel, .borderless],
            backing: .buffered, defer: false)
        super.init()

        configuration.userContentController.add(WeakHandler(self), name: "cab")
        web.navigationDelegate = self
        web.uiDelegate = self
        web.underPageBackgroundColor = .clear
        // The only way to let the glass through a web view on macOS.
        web.setValue(false, forKey: "drawsBackground")
        web.isInspectable = true

        notice.alignment = .center
        notice.stringValue = "Connecting to cab…"
        let content = NSView(frame: frame)
        for view in [web, notice] {
            view.translatesAutoresizingMaskIntoConstraints = false
            content.addSubview(view)
        }
        NSLayoutConstraint.activate([
            web.leadingAnchor.constraint(equalTo: content.leadingAnchor),
            web.trailingAnchor.constraint(equalTo: content.trailingAnchor),
            web.topAnchor.constraint(equalTo: content.topAnchor),
            web.bottomAnchor.constraint(equalTo: content.bottomAnchor),
            notice.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 24),
            notice.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -24),
            notice.centerYAnchor.constraint(equalTo: content.centerYAnchor),
        ])
        web.isHidden = true

        let glass = NSGlassEffectView(frame: frame)
        glass.cornerRadius = 22
        glass.contentView = content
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
        load()
    }

    // MARK: Showing

    func toggle() {
        // A click on the menu bar item closes it by taking the keyboard, before this call.
        if panel.isVisible {
            close()
        } else if Date.now.timeIntervalSince(closedAt) > 0.25 {
            open()
        }
    }

    func open() {
        layOut()
        panel.makeKeyAndOrderFront(nil)
        panel.makeFirstResponder(isReached ? web : nil)
        web.evaluateJavaScript(AppMessage.shown.script)
        onShown(true)
        if !isReached { load() }
    }

    func close() {
        guard panel.isVisible else { return }
        closedAt = .now
        panel.orderOut(nil)
        web.evaluateJavaScript(AppMessage.hidden.script)
        onShown(false)
    }

    func windowDidResignKey(_ notification: Notification) { close() }

    /// Hangs the panel under the menu bar item, no taller than the screen leaves room for.
    private func layOut() {
        guard let anchor, let window = anchor.window,
            let screen = window.screen ?? NSScreen.main
        else { return }
        let item = window.convertToScreen(anchor.convert(anchor.bounds, to: nil))
        let room = screen.visibleFrame
        let height = min(isReached ? contentHeight : 120, room.height - 2 * Self.gap)
        let x = min(max(item.midX - Self.width / 2, room.minX + 8), room.maxX - Self.width - 8)
        let top = min(item.minY, room.maxY) - Self.gap
        panel.setFrame(
            NSRect(x: x, y: top - height, width: Self.width, height: height), display: true)
        panel.invalidateShadow()
    }

    // MARK: Loading

    private func load() {
        retry?.cancel()
        guard let page = address.page("/today?app=mac&view=popover") else { return }
        web.load(URLRequest(url: page, cachePolicy: .reloadRevalidatingCacheData, timeoutInterval: 10))
    }

    private func unreachable() {
        isReached = false
        onLit(false)
        notice.stringValue = "Can’t reach cab at \(address.origin). Trying again…"
        let delay = min(30, 1 << min(failures, 5))
        failures += 1
        retry?.cancel()
        retry = Task { [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            if !Task.isCancelled { self?.load() }
        }
    }

    fileprivate func received(_ message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, let page = message.frameInfo.request.url,
            address.contains(page), let message = PageMessage(message.body)
        else { return }
        switch message {
        case .size(let height):
            contentHeight = height
            layOut()
        case .lit(let lit): onLit(lit)
        case .close: close()
        case .open(let path):
            guard let page = address.page(path) else { return }
            close()
            onOpen(page)
        }
    }
}

extension Popover: WKNavigationDelegate, WKUIDelegate {
    func webView(
        _ webView: WKWebView, decidePolicyFor action: WKNavigationAction
    ) async -> WKNavigationActionPolicy {
        guard let url = action.request.url else { return .cancel }
        if address.contains(url), action.targetFrame?.isMainFrame == true { return .allow }
        if action.navigationType == .linkActivated { openElsewhere(url) }
        return .cancel
    }

    func webView(
        _ webView: WKWebView, decidePolicyFor response: WKNavigationResponse
    ) async -> WKNavigationResponsePolicy {
        // A proxy answers for a service that is down.
        guard let http = response.response as? HTTPURLResponse, http.statusCode >= 500
        else { return .allow }
        unreachable()
        return .cancel
    }

    /// A link that asks for a new window belongs to another site or app.
    func webView(
        _ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
        for action: WKNavigationAction, windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if action.navigationType == .linkActivated, let url = action.request.url {
            openElsewhere(url)
        }
        return nil
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        failures = 0
        isReached = true
        guard panel.isVisible else { return }
        panel.makeFirstResponder(web)
        web.evaluateJavaScript(AppMessage.shown.script)
    }

    func webView(
        _ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!,
        withError error: Error
    ) {
        if (error as? URLError)?.code != .cancelled, (error as NSError).domain != "WebKitErrorDomain" {
            unreachable()
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        if (error as? URLError)?.code != .cancelled { unreachable() }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { unreachable() }

    /// Another site, or the T3 Code thread a question was asked from.
    private func openElsewhere(_ url: URL) {
        guard ["https", "http", "t3-thread"].contains(url.scheme) else { return }
        close()
        NSWorkspace.shared.open(url)
    }
}

/// The content controller keeps its handler, which would otherwise keep the popover.
private final class WeakHandler: NSObject, WKScriptMessageHandler {
    private weak var popover: Popover?

    init(_ popover: Popover) { self.popover = popover }

    func userContentController(
        _ controller: WKUserContentController, didReceive message: WKScriptMessage
    ) {
        popover?.received(message)
    }
}
