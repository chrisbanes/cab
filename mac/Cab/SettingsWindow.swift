import AppKit
import ServiceManagement
import SwiftUI

/// The app's own settings, apart from cab's: the service's address, the popover's
/// shortcut, alerts and opening at login. Before there is an address, it asks for one.
@MainActor
final class SettingsWindow: NSObject, NSWindowDelegate {
    private let window = NSWindow(
        contentRect: .zero, styleMask: [.titled, .closable], backing: .buffered, defer: false)
    private let hotKey: HotKey
    private let notifications: Notifications
    private let loginItem = LoginItem()
    private let connect: (ServiceAddress) async -> Bool

    /// `connect` answers whether the app now uses the address.
    init(
        hotKey: HotKey, notifications: Notifications,
        connect: @escaping (ServiceAddress) async -> Bool
    ) {
        self.hotKey = hotKey
        self.notifications = notifications
        self.connect = connect
        super.init()
        window.isReleasedWhenClosed = false
        window.delegate = self
    }

    func show(address: ServiceAddress?) {
        if !window.isVisible {
            let connect = connect
            let view = SettingsView(
                hotKey: address == nil ? nil : hotKey,
                notifications: notifications,
                loginItem: loginItem,
                saved: address,
                text: (address ?? .standard).origin,
                connect: { [weak self] in
                    let connected = await connect($0)
                    if connected, address == nil { self?.window.close() }
                    return connected
                })
            window.title = address == nil ? "Connect to cab" : "Mac App Settings"
            window.contentViewController = NSHostingController(rootView: view)
            window.center()
        }
        NSApp.activate()
        window.makeKeyAndOrderFront(nil)
    }

    /// Also on the way back from System Settings, which change both.
    func windowDidBecomeKey(_ notification: Notification) {
        notifications.refresh()
        loginItem.refresh()
    }

    func windowDidResignKey(_ notification: Notification) { hotKey.stopRecording() }

    func windowWillClose(_ notification: Notification) { hotKey.stopRecording() }
}

private struct SettingsView: View {
    /// Nil before there is an address, when only that is asked for.
    let hotKey: HotKey?
    let notifications: Notifications
    let loginItem: LoginItem
    @State var saved: ServiceAddress?
    @State var text: String
    let connect: (ServiceAddress) async -> Bool
    @State private var refused = false
    @State private var isConnecting = false

    var body: some View {
        Form {
            Section {
                TextField("Address", text: $text)
                    .autocorrectionDisabled()
                    .onChange(of: text) { refused = false }
                    .onSubmit(save)
                if refused {
                    Text(
                        "Enter an https address without a path. A plain http address works only for this Mac, such as \(ServiceAddress.standard.origin)."
                    )
                    .foregroundStyle(.red)
                }
                HStack {
                    Spacer()
                    Button("Connect", action: save)
                        .keyboardShortcut(.defaultAction)
                        .disabled(isConnecting || ServiceAddress(text).map { $0 == saved } ?? false)
                }
            } header: {
                Text("cab service")
            } footer: {
                Text(
                    "Where cab-assistant runs. On another Mac, use its https address, which the service must list with --origin. You sign in once for each address."
                )
                .foregroundStyle(.secondary)
            }
            if let hotKey {
                Section("Questions popover") {
                    LabeledContent("Shortcut") {
                        Button(hotKey.isRecording ? "Type a shortcut…" : hotKey.shortcut.name) {
                            hotKey.isRecording ? hotKey.stopRecording() : hotKey.record()
                        }
                        .accessibilityLabel(
                            hotKey.isRecording
                                ? "Type a shortcut" : "Shortcut, \(hotKey.shortcut.name)")
                        if hotKey.shortcut != .standard {
                            Button("Use \(Shortcut.standard.name)") {
                                hotKey.stopRecording()
                                hotKey.change(to: .standard)
                            }
                        }
                    }
                    if hotKey.isRecording {
                        Text("Use ⌘, ⌥ or ⌃ with a key, or a function key. Esc cancels.")
                            .foregroundStyle(.secondary)
                    } else if !hotKey.isAvailable {
                        Text(
                            "\(hotKey.shortcut.name) isn’t available. Another app may use it; choose another shortcut."
                        )
                        .foregroundStyle(.red)
                    }
                }
                alerts
            }
        }
        .formStyle(.grouped)
        .frame(width: 460)
        .fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder private var alerts: some View {
        Section {
            if let problem = notifications.permission.problem {
                Text(problem).foregroundStyle(.red)
                if notifications.permission == .undecided {
                    Button("Allow Notifications…") { notifications.ask() }
                } else {
                    Button("Open Notifications Settings…") { notifications.openSystemSettings() }
                }
            }
            if let doubled = Notifications.doubled(notifications.otherAlerts) {
                Text(doubled)
            }
            Toggle(
                "Open at login",
                isOn: Binding(get: { loginItem.state != .off }, set: { loginItem.set($0) }))
            if loginItem.state == .needsApproval {
                Text("cab won’t open at login until you allow it in System Settings.")
                    .foregroundStyle(.red)
                Button("Open Login Items Settings…") {
                    SMAppService.openSystemSettingsLoginItems()
                }
            } else if let problem = loginItem.problem {
                Text("Couldn’t change opening at login. \(problem)").foregroundStyle(.red)
            }
        } header: {
            Text("Alerts")
        } footer: {
            Text("cab alerts you to a question at risk only while it is open and signed in.")
                .foregroundStyle(.secondary)
        }
    }

    private func save() {
        guard let address = ServiceAddress(text) else {
            refused = true
            return
        }
        guard !isConnecting, address != saved else { return }
        isConnecting = true
        Task {
            if await connect(address) {
                saved = address
                text = address.origin
            }
            isConnecting = false
        }
    }
}
