import AppKit
import Carbon.HIToolbox
import Observation

/// A key with its modifiers, such as ⌥Space.
struct Shortcut: Codable, Equatable {
    static let standard = Shortcut(code: kVK_Space, modifiers: .option, key: " ")!

    let code: UInt32
    /// What a menu calls the key: its character without modifiers.
    let key: String
    private let flags: UInt

    var modifiers: NSEvent.ModifierFlags { .init(rawValue: flags) }

    /// Nil without a modifier that keeps the key free for typing; a function key needs none.
    init?(code: Int, modifiers: NSEvent.ModifierFlags, key: String) {
        guard !key.isEmpty, (0...127).contains(code) else { return nil }
        let modifiers = modifiers.intersection([.command, .option, .control, .shift])
        guard !modifiers.isDisjoint(with: [.command, .option, .control])
            || Self.functionKeys[code] != nil
        else { return nil }
        self.code = UInt32(code)
        self.key = key
        flags = modifiers.rawValue
    }

    init?(_ event: NSEvent) {
        self.init(
            code: Int(event.keyCode), modifiers: event.modifierFlags,
            key: event.characters(byApplyingModifiers: []) ?? "")
    }

    init(from decoder: Decoder) throws {
        let stored = try decoder.container(keyedBy: CodingKeys.self)
        let read = Shortcut(
            code: try stored.decode(Int.self, forKey: .code),
            modifiers: .init(rawValue: try stored.decode(UInt.self, forKey: .flags)),
            key: try stored.decode(String.self, forKey: .key))
        guard let read else {
            throw DecodingError.dataCorrupted(
                .init(codingPath: decoder.codingPath, debugDescription: "Not a shortcut"))
        }
        self = read
    }

    var name: String {
        let marks: [(NSEvent.ModifierFlags, String)] = [
            (.control, "⌃"), (.option, "⌥"), (.shift, "⇧"), (.command, "⌘"),
        ]
        return marks.filter { modifiers.contains($0.0) }.map(\.1).joined()
            + (Self.functionKeys[Int(code)] ?? Self.namedKeys[Int(code)] ?? key.uppercased())
    }

    fileprivate var carbonModifiers: UInt32 {
        let masks: [(NSEvent.ModifierFlags, Int)] = [
            (.control, controlKey), (.option, optionKey), (.shift, shiftKey), (.command, cmdKey),
        ]
        return masks.filter { modifiers.contains($0.0) }.reduce(0) { $0 | UInt32($1.1) }
    }

    private static let namedKeys = [
        kVK_Space: "Space", kVK_Return: "↩", kVK_ANSI_KeypadEnter: "⌤", kVK_Tab: "⇥",
        kVK_Delete: "⌫", kVK_ForwardDelete: "⌦", kVK_Escape: "⎋", kVK_LeftArrow: "←",
        kVK_RightArrow: "→", kVK_UpArrow: "↑", kVK_DownArrow: "↓", kVK_Home: "↖", kVK_End: "↘",
        kVK_PageUp: "⇞", kVK_PageDown: "⇟",
    ]
    private static let functionKeys = Dictionary(
        uniqueKeysWithValues: [
            kVK_F1, kVK_F2, kVK_F3, kVK_F4, kVK_F5, kVK_F6, kVK_F7, kVK_F8, kVK_F9, kVK_F10,
            kVK_F11, kVK_F12, kVK_F13, kVK_F14, kVK_F15, kVK_F16, kVK_F17, kVK_F18, kVK_F19,
            kVK_F20,
        ].enumerated().map { ($1, "F\($0 + 1)") })
}

/// The global shortcut that opens the popover, kept in the app's defaults.
@MainActor @Observable
final class HotKey {
    static let defaultsKey = "popoverShortcut"
    private static var pressed: () -> Void = {}

    private(set) var shortcut: Shortcut
    /// False when the shortcut couldn't be registered, which the app then says.
    private(set) var isAvailable = false
    private(set) var isRecording = false
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private var reference: EventHotKeyRef?
    @ObservationIgnored private var monitor: Any?

    init(defaults: UserDefaults = .standard, _ pressed: @escaping () -> Void) {
        self.defaults = defaults
        shortcut =
            defaults.data(forKey: Self.defaultsKey)
            .flatMap { try? JSONDecoder().decode(Shortcut.self, from: $0) } ?? .standard
        Self.pressed = pressed
        var event = EventTypeSpec(
            eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        InstallEventHandler(
            GetApplicationEventTarget(),
            { _, _, _ in
                // Carbon calls back on the main thread.
                MainActor.assumeIsolated { HotKey.pressed() }
                return noErr
            }, 1, &event, nil, nil)
        register()
    }

    func change(to shortcut: Shortcut) {
        self.shortcut = shortcut
        defaults.set(try? JSONEncoder().encode(shortcut), forKey: Self.defaultsKey)
        register()
    }

    /// Takes the next key as the shortcut; Escape keeps the present one.
    func record() {
        guard !isRecording else { return }
        isRecording = true
        // Otherwise the present shortcut would open the popover instead of being recorded.
        unregister()
        monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self else { return event }
            if Int(event.keyCode) == kVK_Escape,
                event.modifierFlags.isDisjoint(with: [.command, .option, .control, .shift])
            {
                stopRecording()
            } else if let shortcut = Shortcut(event) {
                stopRecording()
                change(to: shortcut)
            } else {
                NSSound.beep()
            }
            return nil
        }
    }

    func stopRecording() {
        guard isRecording else { return }
        isRecording = false
        monitor.map(NSEvent.removeMonitor)
        monitor = nil
        register()
    }

    private func unregister() {
        reference.map { _ = UnregisterEventHotKey($0) }
        reference = nil
    }

    private func register() {
        unregister()
        let id = EventHotKeyID(signature: 0x6361_6221, id: 1)  // "cab!"
        // Fails only when another app holds the shortcut exclusively. One that holds it the usual
        // way goes unnoticed: this still succeeds.
        isAvailable =
            RegisterEventHotKey(
                shortcut.code, shortcut.carbonModifiers, id, GetApplicationEventTarget(),
                OptionBits(kEventHotKeyExclusive), &reference) == noErr
    }
}
