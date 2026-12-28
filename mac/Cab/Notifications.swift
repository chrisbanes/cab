import AppKit
import Observation
import OSLog
import UserNotifications

/// Shows the alerts the page passes on from the service as Mac notifications, and knows what
/// keeps them from being seen. The service alone decides what may alert.
@MainActor @Observable
final class Notifications: NSObject, UNUserNotificationCenterDelegate {
    enum Permission {
        case allowed, denied, undecided

        init(_ status: UNAuthorizationStatus, style: UNAlertStyle) {
            switch status {
            case .notDetermined: self = .undecided
            case .denied: self = .denied
            default: self = style == .none ? .denied : .allowed
            }
        }

        /// What Settings say, unless alerts can be shown.
        var problem: String? {
            switch self {
            case .allowed: nil
            case .denied:
                "Alerts can’t be shown: notifications for cab are off, or show no alerts, in System Settings."
            case .undecided: "Alerts can’t be shown until you allow notifications."
            }
        }
    }

    private(set) var permission = Permission.undecided
    /// The browsers and Dock apps with alerts on at this address, as the page last said.
    var otherAlerts = 0
    private static let log = Logger(subsystem: "dev.chrisbanes.cab", category: "notifications")
    @ObservationIgnored private let center = UNUserNotificationCenter.current()
    /// Given the address a clicked alert opens.
    @ObservationIgnored private let onOpen: (String) -> Void
    @ObservationIgnored private var asking: Task<Void, Never>?
    /// Counts the addresses left, so an alert still waiting for permission is dropped with its own.
    @ObservationIgnored private var addressesLeft = 0

    /// Made before the app finishes launching, so a click that launched it is heard.
    init(onOpen: @escaping (String) -> Void) {
        self.onOpen = onOpen
        super.init()
        center.delegate = self
        refresh()
    }

    /// Asks for permission; macOS shows the question only while it is undecided.
    func ask() {
        asking = Task {
            _ = try? await center.requestAuthorization(options: [.alert, .sound, .badge])
            await read()
        }
    }

    /// At the first sign-in since launch.
    func askOnce() { if asking == nil { ask() } }

    func refresh() { Task { await read() } }

    private func read() async {
        let settings = await center.notificationSettings()
        permission = Permission(settings.authorizationStatus, style: settings.alertStyle)
    }

    func show(id: String, title: String, path: String) {
        let left = addressesLeft
        Task {
            // While the operator still decides, an alert waits: macOS would refuse it.
            await asking?.value
            guard left == addressesLeft else { return }
            do {
                try await center.add(Self.request(id: id, title: title, path: path))
            } catch {
                Self.log.error("macOS refused to show an alert")
            }
        }
    }

    /// Named by the alert's id, so a later alert for the same question replaces the one before.
    static func request(id: String, title: String, path: String) -> UNNotificationRequest {
        let content = UNMutableNotificationContent()
        content.title = title
        content.sound = .default
        content.userInfo = ["path": path]
        return UNNotificationRequest(identifier: id, content: content, trigger: nil)
    }

    /// The questions behind them are at an address the app has left.
    func removeAll() {
        addressesLeft += 1
        center.removeAllDeliveredNotifications()
    }

    static func badge(_ count: Int) -> String? { count > 0 ? "\(count)" : nil }

    /// Nil unless another place alerts too. The service can't tell which Mac a browser is on.
    static func doubled(_ count: Int) -> String? {
        guard count > 0 else { return nil }
        return
            "Alerts are also on in \(count == 1 ? "1 browser or Dock app" : "\(count) browsers or Dock apps"). If one is on this Mac, turn it off there, or each alert comes twice."
    }

    func openSystemSettings() {
        let id = Bundle.main.bundleIdentifier ?? ""
        URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=\(id)")
            .map { _ = NSWorkspace.shared.open($0) }
    }

    /// Without this, macOS shows nothing while cab is the active app.
    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .list, .sound])
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        if response.actionIdentifier == UNNotificationDefaultActionIdentifier,
            let path = response.notification.request.content.userInfo["path"] as? String
        {
            Task { @MainActor in onOpen(path) }
        }
        completionHandler()
    }
}
