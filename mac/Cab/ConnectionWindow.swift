import AppKit
import SwiftUI

/// Asks for the address of the cab service, which its own Settings page can't: there may be no
/// page yet, or the wrong one.
@MainActor
final class ConnectionWindow: NSObject, NSWindowDelegate {
    private let window = NSWindow(
        contentRect: .zero, styleMask: [.titled, .closable, .fullSizeContentView],
        backing: .buffered, defer: false)
    private let connect: (ServiceAddress) async -> Bool
    private var connecting: Task<Bool, Never>?

    /// `connect` answers whether the app now uses the address. It is cancelled when the window closes.
    init(connect: @escaping (ServiceAddress) async -> Bool) {
        self.connect = connect
        super.init()
        window.delegate = self
        window.title = "Connect to cab"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.isMovableByWindowBackground = true
        window.isReleasedWhenClosed = false
    }

    func show(address: ServiceAddress?) {
        if !window.isVisible {
            let view = ConnectionView(
                saved: address, text: (address ?? .standard).origin,
                connect: { [weak self] in await self?.connect(to: $0) ?? false },
                close: { [weak self] in self?.window.close() })
            window.contentViewController = NSHostingController(rootView: view)
            window.center()
        }
        NSApp.activate()
        window.makeKeyAndOrderFront(nil)
    }

    func connect(to address: ServiceAddress) async -> Bool {
        let task = Task { await connect(address) }
        connecting = task
        return await task.value
    }

    func windowWillClose(_ notification: Notification) { connecting?.cancel() }
}

private struct ConnectionView: View {
    let saved: ServiceAddress?
    @State var text: String
    let connect: (ServiceAddress) async -> Bool
    let close: () -> Void
    @State private var refused = false
    @State private var isConnecting = false

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Image(nsImage: AppDelegate.sign(lit: true))
                .resizable()
                .frame(width: 66, height: 48)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
                Text("Connect to cab").font(.title2.weight(.semibold))
                Text(
                    "Enter the address where cab-assistant runs. You sign in once for each address."
                )
                .foregroundStyle(.secondary)
            }
            VStack(alignment: .leading, spacing: 6) {
                TextField("Service address", text: $text)
                    .textFieldStyle(.roundedBorder)
                    .controlSize(.large)
                    .autocorrectionDisabled()
                    .onChange(of: text) { refused = false }
                    .onSubmit(save)
                if refused {
                    Text(
                        "Enter an https address without a path. A plain http address works only for this Mac, such as \(ServiceAddress.standard.origin)."
                    )
                    .foregroundStyle(.red)
                } else {
                    Text(
                        "On another Mac, use its https address, which the service must list with --origin."
                    )
                    .foregroundStyle(.secondary)
                }
            }
            .font(.callout)
            HStack {
                Spacer()
                Button("Cancel", role: .cancel, action: close)
                    .keyboardShortcut(.cancelAction)
                Button("Connect", action: save)
                    .keyboardShortcut(.defaultAction)
                    .disabled(isConnecting)
            }
            .controlSize(.large)
        }
        .padding(24)
        .frame(width: 420)
        .fixedSize(horizontal: false, vertical: true)
    }

    private func save() {
        guard let address = ServiceAddress(text) else {
            refused = true
            return
        }
        guard !isConnecting else { return }
        guard address != saved else { return close() }
        isConnecting = true
        Task {
            if await connect(address) { close() }
            isConnecting = false
        }
    }
}
