import XCTest

@testable import CabApplication

final class PageMessageTests: XCTestCase {
    func testReadsEachMessage() {
        XCTAssertEqual(PageMessage(["v": 1, "type": "size", "height": 640]), .size(height: 640))
        XCTAssertEqual(PageMessage(["v": 1, "type": "lit", "lit": true]), .lit(true))
        XCTAssertEqual(PageMessage(["v": 1, "type": "close"]), .close)
        XCTAssertEqual(PageMessage(["v": 1, "type": "open", "path": "/today"]), .open(path: "/today"))
        XCTAssertEqual(
            PageMessage(["v": 1, "type": "page", "path": "/tasks", "title": "Tasks"]),
            .page(path: "/tasks", title: "Tasks"))
        XCTAssertEqual(
            PageMessage(["v": 1, "type": "session", "signedIn": false]), .session(signedIn: false))
        XCTAssertEqual(PageMessage(["v": 1, "type": "signedOut"]), .signedOut)
        XCTAssertEqual(PageMessage(["v": 1, "type": "settled", "sent": true]), .settled(sent: true))
        XCTAssertEqual(
            PageMessage([
                "v": 1, "type": "alert", "id": "a", "title": "Soon", "path": "/threads/b?decision=a",
            ]), .alert(id: "a", title: "Soon", path: "/threads/b?decision=a"))
        XCTAssertEqual(PageMessage(["v": 1, "type": "badge", "count": 0]), .badge(count: 0))
        XCTAssertEqual(PageMessage(["v": 1, "type": "drag"]), .drag)
        XCTAssertEqual(PageMessage(["v": 1, "type": "zoom"]), .zoom)
        for change in MacSettings.Change.allCases {
            XCTAssertEqual(
                PageMessage(["v": 1, "type": "setting", "change": change.rawValue]),
                .setting(change))
        }
    }

    func testTellsThePageThisMacsSettings() {
        let detail = AppMessage.settings(
            MacSettings(
                shortcut: "⌥Space", isRecording: false, isShortcutAvailable: true,
                notifications: .undecided, login: .needsApproval, loginProblem: nil)
        ).detail
        XCTAssertEqual(
            detail as NSDictionary,
            [
                "v": 1, "type": "settings", "shortcut": "⌥Space", "standardShortcut": "⌥Space",
                "recording": false, "available": true, "notifications": "undecided",
                "login": "needsApproval",
            ])
    }

    func testDropsAnythingElse() {
        let refused: [Any] = [
            "close", ["type": "close"], ["v": 2, "type": "close"], ["v": true, "type": "close"],
            ["v": 1, "type": "quit"], ["v": 1, "type": "close", "extra": 1],
            ["v": 1, "type": "lit", "lit": 1], ["v": 1, "type": "lit", "lit": true, "count": 3],
            ["v": 1, "type": "size", "height": true], ["v": 1, "type": "size", "height": 0],
            ["v": 1, "type": "size", "height": Double.infinity], ["v": 1, "type": "size"],
            ["v": 1, "type": "open", "path": "https://example.com"],
            ["v": 1, "type": "page", "path": "/today"], ["v": 1, "type": "session", "signedIn": 1],
            ["v": 1, "type": "badge", "count": -1], ["v": 1, "type": "badge", "count": 1.5],
            ["v": 1, "type": "badge", "count": true], ["v": 1, "type": "setting"],
            ["v": 1, "type": "setting", "change": "quit"], ["v": 1, "type": "drag", "x": 1],
            ["v": 1, "type": "alert", "id": "", "title": "Soon", "path": "/today"],
            ["v": 1, "type": "alert", "id": "a", "title": "Soon", "path": "https://example.com"],
            ["v": 1, "type": "alert", "id": "a", "path": "/today"],
        ]
        for body in refused { XCTAssertNil(PageMessage(body), "\(body)") }
    }
}
