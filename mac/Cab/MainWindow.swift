import AppKit
import WebKit

/// cab's window: a native sidebar and toolbar around the web app. Closing it only hides it.
@MainActor
final class MainWindow: NSObject {
    let page: CabPage
    private let window: NSWindow
    private let sidebar = Sidebar()
    private var history: [NSKeyValueObservation] = []

    var destination: Destination? { page.path.flatMap(Destination.init(path:)) }
    var isOpen: Bool { window.isVisible }

    init(address: ServiceAddress) {
        page = CabPage(address: address, query: "app=mac")
        window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1180, height: 780),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered, defer: false)
        super.init()

        let content = NSViewController()
        content.view = page.view
        let split = NSSplitViewController()
        let side = NSSplitViewItem(sidebarWithViewController: sidebar)
        side.minimumThickness = 180
        side.maximumThickness = 280
        let main = NSSplitViewItem(viewController: content)
        // Narrower, the page needs its phone layout's navigation, which it leaves out here.
        main.minimumThickness = 720
        split.addSplitViewItem(side)
        split.addSplitViewItem(main)
        split.splitView.autosaveName = "main"

        window.contentViewController = split
        window.setContentSize(NSSize(width: 1180, height: 780))
        window.contentMinSize = NSSize(width: 720, height: 480)
        window.title = "cab"
        window.isReleasedWhenClosed = false
        window.tabbingMode = .disallowed
        let toolbar = NSToolbar(identifier: "main")
        toolbar.delegate = self
        toolbar.displayMode = .iconOnly
        window.toolbar = toolbar
        window.center()
        window.setFrameAutosaveName("main")

        sidebar.onSelect = { [weak self] in self?.page.go($0.path) }
        page.onReached = { [weak self] reached in
            guard let self else { return }
            if reached { window.makeFirstResponder(page.web) }
            update()
        }
        for key in [\WKWebView.canGoBack, \WKWebView.canGoForward] {
            history.append(
                page.web.observe(key) { [weak self] _, _ in
                    MainActor.assumeIsolated { self?.window.toolbar?.validateVisibleItems() }
                })
        }
        update()
        page.load()
    }

    func show() {
        NSApp.activate()
        window.makeKeyAndOrderFront(nil)
    }

    /// Follows what the page says it shows, and whether the operator is signed in.
    func update() {
        let signedIn = page.isReached && page.signedIn == true
        window.title = signedIn ? page.title : "cab"
        sidebar.show(destination, enabled: signedIn)
        window.toolbar?.validateVisibleItems()
    }

    func stop() {
        history = []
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
}

extension MainWindow: NSToolbarDelegate, NSToolbarItemValidation {
    private static let back = NSToolbarItem.Identifier("back")
    private static let forward = NSToolbarItem.Identifier("forward")
    private static let newThread = NSToolbarItem.Identifier("newThread")

    func toolbarDefaultItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] {
        [
            .toggleSidebar, .sidebarTrackingSeparator, Self.back, Self.forward, .flexibleSpace,
            Self.newThread,
        ]
    }

    func toolbarAllowedItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] {
        toolbarDefaultItemIdentifiers(toolbar)
    }

    func toolbar(
        _ toolbar: NSToolbar, itemForItemIdentifier id: NSToolbarItem.Identifier,
        willBeInsertedIntoToolbar flag: Bool
    ) -> NSToolbarItem? {
        let (label, symbol, action): (String, String, Selector)
        switch id {
        case Self.back: (label, symbol, action) = ("Back", "chevron.left", #selector(goBack))
        case Self.forward:
            (label, symbol, action) = ("Forward", "chevron.right", #selector(goForward))
        case Self.newThread:
            (label, symbol, action) = ("New Thread", "square.and.pencil", #selector(newThread))
        default: return nil
        }
        let item = NSToolbarItem(itemIdentifier: id)
        item.label = label
        item.toolTip = label
        item.image = NSImage(systemSymbolName: symbol, accessibilityDescription: label)
        item.isBordered = true
        item.isNavigational = id != Self.newThread
        item.target = self
        item.action = action
        return item
    }

    func validateToolbarItem(_ item: NSToolbarItem) -> Bool { canPerform(item.action) }
}

/// The list of main pages. A click on the selected one goes back to its first page.
private final class Sidebar: NSViewController, NSTableViewDataSource, NSTableViewDelegate {
    var onSelect: (Destination) -> Void = { _ in }
    private let table = NSTableView()
    /// The page changed the selection, not the operator.
    private var isFollowing = false

    override func loadView() {
        table.addTableColumn(NSTableColumn(identifier: .init("page")))
        table.headerView = nil
        table.style = .sourceList
        table.dataSource = self
        table.delegate = self
        table.target = self
        table.action = #selector(clicked)
        table.setAccessibilityLabel("cab")
        let scroll = NSScrollView()
        scroll.documentView = table
        scroll.drawsBackground = false
        view = scroll
    }

    func show(_ destination: Destination?, enabled: Bool) {
        loadViewIfNeeded()
        isFollowing = true
        defer { isFollowing = false }
        table.isEnabled = enabled
        view.alphaValue = enabled ? 1 : 0.5
        let row = enabled ? destination.flatMap(Destination.allCases.firstIndex) : nil
        table.selectRowIndexes(row.map { [$0] } ?? [], byExtendingSelection: false)
    }

    @objc private func clicked() { choose(table.clickedRow) }

    private func choose(_ row: Int) {
        if Destination.allCases.indices.contains(row) { onSelect(Destination.allCases[row]) }
    }

    func numberOfRows(in tableView: NSTableView) -> Int { Destination.allCases.count }

    func tableView(
        _ tableView: NSTableView, viewFor column: NSTableColumn?, row: Int
    ) -> NSView? {
        let destination = Destination.allCases[row]
        let cell = NSTableCellView()
        let text = NSTextField(labelWithString: destination.title)
        let image = NSImageView(
            image: NSImage(systemSymbolName: destination.symbol, accessibilityDescription: nil)
                ?? NSImage())
        cell.textField = text
        cell.imageView = image
        for part in [text, image] {
            part.translatesAutoresizingMaskIntoConstraints = false
            cell.addSubview(part)
            part.centerYAnchor.constraint(equalTo: cell.centerYAnchor).isActive = true
        }
        NSLayoutConstraint.activate([
            image.leadingAnchor.constraint(equalTo: cell.leadingAnchor, constant: 2),
            image.widthAnchor.constraint(equalToConstant: 22),
            text.leadingAnchor.constraint(equalTo: image.trailingAnchor, constant: 6),
            text.trailingAnchor.constraint(lessThanOrEqualTo: cell.trailingAnchor),
        ])
        return cell
    }

    func tableViewSelectionDidChange(_ notification: Notification) {
        if !isFollowing { choose(table.selectedRow) }
    }
}
