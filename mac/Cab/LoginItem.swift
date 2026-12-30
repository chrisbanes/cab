import Observation
import ServiceManagement

/// Whether macOS opens the app at login. macOS keeps the choice, which System Settings change too.
@MainActor @Observable
final class LoginItem {
    enum State: String {
        case off, on
        /// Chosen here, and turned off in System Settings.
        case needsApproval

        init(_ status: SMAppService.Status) {
            switch status {
            case .enabled: self = .on
            case .requiresApproval: self = .needsApproval
            default: self = .off
            }
        }
    }

    private(set) var state = State(SMAppService.mainApp.status)
    /// Why the last change failed.
    private(set) var problem: String?

    func refresh() { state = State(SMAppService.mainApp.status) }

    func set(_ on: Bool) {
        problem = nil
        do {
            if on {
                try SMAppService.mainApp.register()
            } else {
                try SMAppService.mainApp.unregister()
            }
        } catch {
            problem = error.localizedDescription
        }
        refresh()
        // macOS refuses to register an app that waits for approval, which the page then says.
        if state == .needsApproval { problem = nil }
    }
}
