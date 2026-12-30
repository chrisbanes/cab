import XCTest

@testable import CabApplication

@MainActor
final class ConnectionTests: XCTestCase {
    func testClosingTheWindowCancelsTheAddressChange() async {
        let started = expectation(description: "started")
        let connection = ConnectionWindow { _ in
            started.fulfill()
            try? await Task.sleep(for: .seconds(5))
            return !Task.isCancelled
        }
        let change = Task { await connection.connect(to: .standard) }
        await fulfillment(of: [started], timeout: 2)
        connection.windowWillClose(Notification(name: NSWindow.willCloseNotification))
        let changed = await change.value
        XCTAssertFalse(changed)
    }
}
