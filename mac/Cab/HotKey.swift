import Carbon.HIToolbox

/// The global shortcut that opens the popover: ⌥Space.
@MainActor
final class HotKey {
    static let name = "⌥Space"
    private static var pressed: (() -> Void)?
    private var reference: EventHotKeyRef?

    /// Nil when the system refuses the shortcut, which the app then says.
    init?(_ pressed: @escaping () -> Void) {
        var event = EventTypeSpec(
            eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        let installed = InstallEventHandler(
            GetApplicationEventTarget(),
            { _, _, _ in
                // Carbon calls back on the main thread.
                MainActor.assumeIsolated { HotKey.pressed?() }
                return noErr
            }, 1, &event, nil, nil)
        let id = EventHotKeyID(signature: 0x6361_6221, id: 1)  // "cab!"
        guard installed == noErr,
            RegisterEventHotKey(
                UInt32(kVK_Space), UInt32(optionKey), id, GetApplicationEventTarget(), 0,
                &reference) == noErr
        else { return nil }
        Self.pressed = pressed
    }
}
