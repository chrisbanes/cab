/// What the "This Mac" section of cab's Settings page shows; the page words it.
struct MacSettings: Equatable, Sendable {
    /// What the operator does there. `read` only asks for the present settings.
    enum Change: String, CaseIterable {
        case read, recordShortcut, stopRecording, useStandardShortcut, allowNotifications
        case openNotificationSettings, openAtLogin, dontOpenAtLogin, openLoginSettings
        case changeAddress
    }

    let shortcut: String
    let isRecording: Bool
    let isShortcutAvailable: Bool
    let notifications: Notifications.Permission
    let login: LoginItem.State
    let loginProblem: String?

    var detail: [String: Any] {
        var detail: [String: Any] = [
            "shortcut": shortcut, "standardShortcut": Shortcut.standard.name,
            "recording": isRecording, "available": isShortcutAvailable,
            "notifications": notifications.rawValue, "login": login.rawValue,
        ]
        detail["loginProblem"] = loginProblem
        return detail
    }
}

extension MacSettings {
    @MainActor
    init(hotKey: HotKey, notifications: Notifications, loginItem: LoginItem) {
        self.init(
            shortcut: hotKey.shortcut.name, isRecording: hotKey.isRecording,
            isShortcutAvailable: hotKey.isAvailable, notifications: notifications.permission,
            login: loginItem.state, loginProblem: loginItem.problem)
    }
}
