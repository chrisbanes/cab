import AppKit
import XCTest

@testable import CabApplication

@MainActor
final class MenuTests: XCTestCase {
    /// Every main action has a menu item, with the keys mac/README.md lists.
    func testTheMenusHoldEveryMainAction() throws {
        _ = NSApplication.shared
        let delegate = AppDelegate()
        let items = delegate.mainMenu().items.flatMap { $0.submenu?.items ?? [] }
        let down = "\u{F701}"
        let up = "\u{F700}"
        let expected: [(String, String, NSEvent.ModifierFlags)] = [
            ("Today", "1", .command), ("Tasks", "2", .command), ("Threads", "3", .command),
            ("Automations", "4", .command),
            ("Back", "[", .command), ("Forward", "]", .command),
            ("New Thread", "n", .command), ("Reload", "r", .command),
            ("Show Questions", "", .command),
            ("Give Recommended Answer", "\r", .command),
            ("Snooze…", "s", [.command, .shift]), ("Dismiss", "d", [.command, .shift]),
            ("Undo Last Action", "z", [.command, .option]),
            ("Next Question", down, [.command, .option]),
            ("Previous Question", up, [.command, .option]),
            ("cab", "0", .command), ("Settings…", ",", .command),
            ("Service Address…", "", .command),
            ("Sign Out", "", .command), ("Quit cab", "q", .command),
        ]
        for (title, key, modifiers) in expected {
            let item = try XCTUnwrap(items.first { $0.title == title }, title)
            XCTAssertEqual(item.keyEquivalent, key, title)
            XCTAssertEqual(item.keyEquivalentModifierMask, modifiers, title)
            let action = try XCTUnwrap(item.action, title)
            if let target = item.target { XCTAssertTrue(target.responds(to: action), title) }
        }
        XCTAssertEqual(
            Set(items.compactMap { $0.representedObject as? String }),
            Set(AppMessage.Action.allCases.map(\.rawValue)))
        let keys = items.filter { !$0.keyEquivalent.isEmpty }.map {
            "\($0.keyEquivalentModifierMask.rawValue) \($0.keyEquivalent)"
        }
        XCTAssertEqual(keys.count, Set(keys).count, "Two items share a shortcut")
    }

    /// Its two states are all it can show: `sign` takes no count.
    func testTheMenuBarItemIsAnOutlineUntilLit() throws {
        let calm = AppDelegate.sign(lit: false)
        let lit = AppDelegate.sign(lit: true)
        XCTAssertTrue(calm.isTemplate)
        XCTAssertFalse(lit.isTemplate)
        XCTAssertEqual(calm.size, lit.size)
        XCTAssertEqual(calm.accessibilityDescription, "cab")
        XCTAssertEqual(lit.accessibilityDescription, "cab, a question needs you")
        XCTAssertEqual(try middle(of: calm).alphaComponent, 0)
        let amber = try middle(of: lit)
        XCTAssertEqual(amber.alphaComponent, 1)
        XCTAssertGreaterThan(amber.redComponent, amber.blueComponent + 0.4)
    }

    private func middle(of image: NSImage) throws -> NSColor {
        let bitmap = try XCTUnwrap(image.tiffRepresentation.flatMap(NSBitmapImageRep.init(data:)))
        return try XCTUnwrap(
            bitmap.colorAt(x: bitmap.pixelsWide / 2, y: bitmap.pixelsHigh / 2)?
                .usingColorSpace(.sRGB))
    }
}
