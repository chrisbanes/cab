import Foundation

/// What cab's page tells the app; assistant/web/src/mac-app.ts matches. Anything else is dropped,
/// so a newer or older service's page does no harm.
enum PageMessage: Equatable {
    static let version = 1

    /// The popover's content height, in points.
    case size(height: Double)
    /// Whether the menu bar item is lit.
    case lit(Bool)
    /// Escape was pressed.
    case close
    /// Show this address of the web app in the window.
    case open(path: String)
    /// The window's page moved to this address, under this title.
    case page(path: String, title: String)
    case session(signedIn: Bool)
    /// The operator signed out in this page.
    case signedOut
    /// After `settle`: whether everything waiting was confirmed.
    case settled(sent: Bool)
    /// Show this alert, whose click opens `path`. A later one with its id replaces it.
    case alert(id: String, title: String, path: String)
    /// How many questions are at risk.
    case badge(count: Int)
    /// The top row, which stands in for the title bar, was pressed.
    case drag
    /// It was pressed twice.
    case zoom
    /// The operator changed something under "This Mac" in Settings.
    case setting(MacSettings.Change)

    init?(_ body: Any) {
        guard var fields = body as? [String: Any],
            Self.number(fields.removeValue(forKey: "v")) == Double(Self.version),
            let type = fields.removeValue(forKey: "type") as? String
        else { return nil }
        switch (type, fields.count) {
        case ("size", 1):
            guard let height = Self.number(fields["height"]), height > 0, height <= 100_000
            else { return nil }
            self = .size(height: height)
        case ("lit", 1):
            guard let lit = Self.bool(fields["lit"]) else { return nil }
            self = .lit(lit)
        case ("close", 0):
            self = .close
        case ("open", 1):
            guard let path = Self.path(fields["path"]) else { return nil }
            self = .open(path: path)
        case ("page", 2):
            guard let path = Self.path(fields["path"]), let title = fields["title"] as? String
            else { return nil }
            self = .page(path: path, title: title)
        case ("session", 1):
            guard let signedIn = Self.bool(fields["signedIn"]) else { return nil }
            self = .session(signedIn: signedIn)
        case ("signedOut", 0):
            self = .signedOut
        case ("settled", 1):
            guard let sent = Self.bool(fields["sent"]) else { return nil }
            self = .settled(sent: sent)
        case ("alert", 3):
            guard let id = fields["id"] as? String, !id.isEmpty,
                let title = fields["title"] as? String, !title.isEmpty,
                let path = Self.path(fields["path"])
            else { return nil }
            self = .alert(id: id, title: title, path: path)
        case ("badge", 1):
            guard let count = Self.count(fields["count"]) else { return nil }
            self = .badge(count: count)
        case ("drag", 0):
            self = .drag
        case ("zoom", 0):
            self = .zoom
        case ("setting", 1):
            guard let change = (fields["change"] as? String).flatMap(MacSettings.Change.init)
            else { return nil }
            self = .setting(change)
        default:
            return nil
        }
    }

    private static func path(_ value: Any?) -> String? {
        guard let path = value as? String, path.hasPrefix("/") else { return nil }
        return path
    }

    private static func count(_ value: Any?) -> Int? {
        number(value).flatMap(Int.init(exactly:)).flatMap { $0 >= 0 ? $0 : nil }
    }

    private static func isBool(_ value: NSNumber) -> Bool {
        CFGetTypeID(value) == CFBooleanGetTypeID()
    }

    private static func bool(_ value: Any?) -> Bool? {
        guard let value = value as? NSNumber, isBool(value) else { return nil }
        return value.boolValue
    }

    private static func number(_ value: Any?) -> Double? {
        guard let value = value as? NSNumber, !isBool(value), value.doubleValue.isFinite
        else { return nil }
        return value.doubleValue
    }
}

/// What the app tells the page, as a `cab-mac` event.
enum AppMessage {
    enum Action: String, CaseIterable { case answer, snooze, dismiss, undo, next, previous }

    case shown, hidden
    /// Show this address of the web app.
    case go(path: String)
    /// Do this to the open question.
    case act(Action)
    case signOut
    /// The other page's session changed: look again.
    case session
    /// The operator signed out in the other page.
    case signedOut
    /// The page is about to go: send what waits for Undo now.
    case settle
    /// What "This Mac" in Settings shows.
    case settings(MacSettings)

    /// The event's `detail`.
    var detail: [String: Any] {
        var detail: [String: Any] =
            switch self {
            case .shown: ["type": "shown"]
            case .hidden: ["type": "hidden"]
            case .go(let path): ["type": "go", "path": path]
            case .act(let action): ["type": "act", "action": action.rawValue]
            case .signOut: ["type": "signOut"]
            case .session: ["type": "session"]
            case .signedOut: ["type": "signedOut"]
            case .settle: ["type": "settle"]
            case .settings(let settings):
                settings.detail.merging(["type": "settings"]) { $1 }
            }
        detail["v"] = PageMessage.version
        return detail
    }
}
