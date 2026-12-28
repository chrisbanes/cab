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
    /// Show this address of the web app outside the popover.
    case open(path: String)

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
            guard let value = fields["lit"] as? NSNumber, Self.isBool(value) else { return nil }
            self = .lit(value.boolValue)
        case ("close", 0):
            self = .close
        case ("open", 1):
            guard let path = fields["path"] as? String, path.hasPrefix("/") else { return nil }
            self = .open(path: path)
        default:
            return nil
        }
    }

    private static func isBool(_ value: NSNumber) -> Bool {
        CFGetTypeID(value) == CFBooleanGetTypeID()
    }

    private static func number(_ value: Any?) -> Double? {
        guard let value = value as? NSNumber, !isBool(value), value.doubleValue.isFinite
        else { return nil }
        return value.doubleValue
    }
}

/// What the app tells the page, as a `cab-mac` event.
enum AppMessage: String {
    case shown, hidden

    var script: String {
        """
        window.dispatchEvent(new CustomEvent("cab-mac", \
        { detail: { v: \(PageMessage.version), type: "\(rawValue)" } }))
        """
    }
}
