import AppKit
import WebKit

/// One view of cab's web app, for the window or the popover: it loads the page, tries again while
/// the service can't be reached, and carries messages both ways.
@MainActor
final class CabPage: NSObject {
    /// Every message but those this class handles, once the page's state is up to date.
    var onMessage: (PageMessage) -> Void = { _ in }
    var onReached: (Bool) -> Void = { _ in }
    /// The page opened something in another app.
    var onLeave: () -> Void = {}
    var onChangeAddress: () -> Void = {}

    let view = NSView()
    let web: WKWebView
    /// Nil until the page says.
    private(set) var signedIn: Bool?
    /// What the page shows, as it last said.
    private(set) var path: String?
    private(set) var title = "cab"

    private(set) var isReached = false {
        didSet {
            web.isHidden = !isReached
            overlay.isHidden = isReached
            if isReached != oldValue { onReached(isReached) }
        }
    }

    /// What shows while the page can't.
    var noticeText: String { notice.stringValue }

    private let address: ServiceAddress
    private let query: String
    /// What to load: the last address asked for or shown.
    private var start: String
    private let notice = NSTextField(wrappingLabelWithString: "Connecting to cab…")
    private let overlay: NSStackView
    private var retry: Task<Void, Never>?
    private var failures = 0
    /// The load this class last started, until it ends.
    private var loading: WKNavigation?
    /// Whether any page here ever used the app's messages. Before that, none can hold an action.
    private var hasSpoken = false
    private var asked: (path: String, at: Date)?
    private var settling: [CheckedContinuation<Bool, Never>] = []
    private var settleLimit: Task<Void, Never>?

    /// `query` tells the page which part of the app shows it. `store` is the address's own, unless
    /// a test keeps its data in memory.
    init(address: ServiceAddress, query: String, store: WKWebsiteDataStore? = nil) {
        self.address = address
        self.query = query
        start = "/today"
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore =
            store ?? WKWebsiteDataStore(forIdentifier: address.storeIdentifier)
        // Out of sight, the page still listens for changes: they light the menu bar item.
        configuration.preferences.inactiveSchedulingPolicy = .none
        configuration.preferences.tabFocusesLinks = true
        web = WKWebView(frame: .zero, configuration: configuration)
        overlay = NSStackView(views: [notice])
        super.init()

        configuration.userContentController.add(WeakHandler(self), name: "cab")
        web.navigationDelegate = self
        web.uiDelegate = self
        web.underPageBackgroundColor = .clear
        #if DEBUG
            web.isInspectable = true
        #endif
        web.isHidden = true

        notice.alignment = .center
        notice.isSelectable = false
        overlay.addArrangedSubview(
            NSButton(title: "Change Address…", target: self, action: #selector(changeAddress)))
        overlay.orientation = .vertical
        overlay.spacing = 12
        for part in [web, overlay] {
            part.translatesAutoresizingMaskIntoConstraints = false
            view.addSubview(part)
        }
        // Below the window's toolbar; the popover has none.
        let area = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            web.leadingAnchor.constraint(equalTo: area.leadingAnchor),
            web.trailingAnchor.constraint(equalTo: area.trailingAnchor),
            web.topAnchor.constraint(equalTo: area.topAnchor),
            web.bottomAnchor.constraint(equalTo: area.bottomAnchor),
            overlay.centerXAnchor.constraint(equalTo: area.centerXAnchor),
            overlay.centerYAnchor.constraint(equalTo: area.centerYAnchor),
            overlay.widthAnchor.constraint(lessThanOrEqualTo: area.widthAnchor, constant: -48),
        ])
    }

    @objc private func changeAddress() { onChangeAddress() }

    // MARK: Loading

    func load() {
        retry?.cancel()
        signedIn = nil
        asked = nil
        let page = start + (start.contains("?") ? "&" : "?") + query
        guard let url = address.page(page) else { return }
        loading = web.load(
            URLRequest(url: url, cachePolicy: .reloadRevalidatingCacheData, timeoutInterval: 10))
    }

    func reload() {
        if isReached { loading = web.reload() } else { load() }
    }

    /// Shows `path`: in place once the page runs signed in, otherwise by loading it.
    func go(_ path: String) {
        // One click can ask twice, which would add two steps to the history.
        if let asked, asked.path == path, Date.now.timeIntervalSince(asked.at) < 0.5 { return }
        asked = (path, .now)
        if isReached, signedIn == true, let shown = self.path {
            if shown != path { tell(.go(path: path)) }
            return
        }
        start = path
        load()
        asked = (path, .now)
    }

    /// Ends the page for good.
    func stop() {
        retry?.cancel()
        settled(false)
        web.stopLoading()
        web.navigationDelegate = nil
        web.uiDelegate = nil
        web.configuration.userContentController.removeAllScriptMessageHandlers()
        view.removeFromSuperview()
    }

    private func unreachable(_ reason: String? = nil) {
        loading = nil
        isReached = false
        settled(false)
        notice.stringValue =
            (reason ?? "Can’t reach cab at \(address.origin).") + " Trying again…"
        let delay = min(30, 1 << min(failures, 5))
        failures += 1
        retry?.cancel()
        retry = Task { [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            if !Task.isCancelled { self?.load() }
        }
    }

    // MARK: Messages

    func tell(_ message: AppMessage) {
        web.callAsyncJavaScript(
            #"window.dispatchEvent(new CustomEvent("cab-mac", { detail }))"#,
            arguments: ["detail": message.detail], in: nil, in: .page)
    }

    /// Has the page send what waits for Undo; false when it couldn't confirm all of it in time.
    func settle() async -> Bool {
        // Asked signed out and unreachable too: the page then still holds what wasn't confirmed.
        guard hasSpoken else { return true }
        return await withCheckedContinuation { continuation in
            settling.append(continuation)
            tell(.settle)
            settleLimit?.cancel()
            settleLimit = Task { [weak self] in
                try? await Task.sleep(for: .seconds(5))
                if !Task.isCancelled { self?.settled(false) }
            }
        }
    }

    private func settled(_ sent: Bool) {
        settleLimit?.cancel()
        let waiting = settling
        settling = []
        for continuation in waiting { continuation.resume(returning: sent) }
    }

    fileprivate func received(_ message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, let page = message.frameInfo.request.url,
            address.contains(page), let message = PageMessage(message.body)
        else { return }
        hasSpoken = true
        switch message {
        case .settled(let sent): return settled(sent)
        case .session(let signedIn): self.signedIn = signedIn
        case .page(let path, let title):
            self.path = path
            self.title = title
            start = path
        default: break
        }
        onMessage(message)
    }
}

extension CabPage: WKNavigationDelegate, WKUIDelegate {
    func webView(
        _ webView: WKWebView, decidePolicyFor action: WKNavigationAction
    ) async -> WKNavigationActionPolicy {
        guard let url = action.request.url else { return .cancel }
        let isMain = action.targetFrame?.isMainFrame == true
        if isMain, address.contains(url) { return .allow }
        if action.navigationType == .linkActivated {
            openElsewhere(url)
        } else if isMain {
            unreachable(
                "\(address.origin) sent cab to \(url.host() ?? "another address"), which isn’t the address you chose."
            )
        }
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

    func webView(
        _ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
        initiatedByFrame frame: WKFrameInfo
    ) async -> [URL]? {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = parameters.allowsDirectories
        return await panel.begin() == .OK ? panel.urls : nil
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        failures = 0
        loading = nil
        isReached = true
    }

    func webView(
        _ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!,
        withError error: Error
    ) {
        failed(navigation, error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        failed(navigation, error)
    }

    private func failed(_ navigation: WKNavigation?, _ error: Error) {
        let isCancelled =
            (error as? URLError)?.code == .cancelled
            || (error as NSError).domain == "WebKitErrorDomain"
        // Cancelled, it matters only as the present load: a newer one replaced any other, or this
        // class refused it and has said why.
        if isCancelled, loading == nil || navigation !== loading { return }
        unreachable()
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { unreachable() }

    /// Another site, or the T3 Code thread a question was asked from.
    private func openElsewhere(_ url: URL) {
        guard ["https", "http", "t3-thread"].contains(url.scheme) else { return }
        onLeave()
        NSWorkspace.shared.open(url)
    }
}

/// The content controller keeps its handler, which would otherwise keep the page.
private final class WeakHandler: NSObject, WKScriptMessageHandler {
    private weak var page: CabPage?

    init(_ page: CabPage) { self.page = page }

    func userContentController(
        _ controller: WKUserContentController, didReceive message: WKScriptMessage
    ) {
        page?.received(message)
    }
}
