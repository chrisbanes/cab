import AppKit
import Carbon.HIToolbox
import XCTest

@testable import CabApplication

final class ShortcutTests: XCTestCase {
    func testNeedsAModifierUnlessItIsAFunctionKey() {
        XCTAssertNil(Shortcut(code: kVK_ANSI_J, modifiers: [], key: "j"))
        XCTAssertNil(Shortcut(code: kVK_ANSI_J, modifiers: .shift, key: "j"))
        XCTAssertEqual(Shortcut(code: kVK_F5, modifiers: [], key: "\u{F708}")?.name, "F5")
        XCTAssertEqual(
            Shortcut(code: kVK_ANSI_J, modifiers: [.command, .shift, .capsLock], key: "j")?.name,
            "⇧⌘J")
        XCTAssertEqual(Shortcut.standard.name, "⌥Space")
    }

    @MainActor
    func testKeepsTheChosenShortcutAndIgnoresAMalformedOne() throws {
        let defaults = try XCTUnwrap(UserDefaults(suiteName: "ShortcutTests"))
        defer { defaults.removePersistentDomain(forName: "ShortcutTests") }
        let chosen = try XCTUnwrap(
            Shortcut(code: kVK_F19, modifiers: [.control, .option, .command], key: "\u{F716}"))
        HotKey(defaults: defaults) {}.change(to: chosen)
        XCTAssertEqual(HotKey(defaults: defaults) {}.shortcut, chosen)
        defaults.set(
            Data(#"{"code":38,"flags":0,"key":"j"}"#.utf8), forKey: HotKey.defaultsKey)
        XCTAssertEqual(HotKey(defaults: defaults) {}.shortcut, .standard)
    }
}

final class DestinationTests: XCTestCase {
    func testAnAddressBelongsToItsMainPage() {
        XCTAssertEqual(Destination(path: "/"), .today)
        XCTAssertEqual(Destination(path: "/today/abc?repository=a"), .today)
        XCTAssertEqual(Destination(path: "/tasks?repository=a%2Fb"), .tasks)
        XCTAssertEqual(Destination(path: "/threads/new"), .threads)
        XCTAssertNil(Destination(path: "/missing"))
    }
}
