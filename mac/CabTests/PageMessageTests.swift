import XCTest

@testable import CabApplication

final class PageMessageTests: XCTestCase {
    func testReadsEachMessage() {
        XCTAssertEqual(PageMessage(["v": 1, "type": "size", "height": 640]), .size(height: 640))
        XCTAssertEqual(PageMessage(["v": 1, "type": "lit", "lit": true]), .lit(true))
        XCTAssertEqual(PageMessage(["v": 1, "type": "close"]), .close)
        XCTAssertEqual(PageMessage(["v": 1, "type": "open", "path": "/today"]), .open(path: "/today"))
    }

    func testDropsAnythingElse() {
        let refused: [Any] = [
            "close", ["type": "close"], ["v": 2, "type": "close"], ["v": true, "type": "close"],
            ["v": 1, "type": "quit"], ["v": 1, "type": "close", "extra": 1],
            ["v": 1, "type": "lit", "lit": 1], ["v": 1, "type": "lit", "lit": true, "count": 3],
            ["v": 1, "type": "size", "height": true], ["v": 1, "type": "size", "height": 0],
            ["v": 1, "type": "size", "height": Double.infinity], ["v": 1, "type": "size"],
            ["v": 1, "type": "open", "path": "https://example.com"],
        ]
        for body in refused { XCTAssertNil(PageMessage(body), "\(body)") }
    }
}
