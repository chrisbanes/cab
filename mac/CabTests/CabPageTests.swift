import Network
import WebKit
import XCTest

@testable import CabApplication

/// The page host against a small service of its own, whose page is signed out and holds an answer.
@MainActor
final class CabPageTests: XCTestCase {
    func testAsksASignedOutPageAndOneItCanNoLongerReach() async throws {
        let service = try await Service(
            """
            HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nConnection: close\r\n\r\n
            <script>
            const tell = (m) => webkit.messageHandlers.cab.postMessage({ v: 1, ...m });
            addEventListener("cab-mac", ({ detail }) => {
              if (detail.type === "settle") tell({ type: "settled", sent: false });
            });
            tell({ type: "session", signedIn: false });
            </script>
            """)
        let page = CabPage(
            address: service.address, query: "app=mac", store: .nonPersistent())
        let reached = expectation(description: "reached")
        let lost = expectation(description: "lost")
        page.onReached = { $0 ? reached.fulfill() : lost.fulfill() }
        page.load()
        await fulfillment(of: [reached], timeout: 10)
        XCTAssertEqual(page.signedIn, false)
        let signedOut = await page.settle()
        XCTAssertFalse(signedOut)

        // The service stops: the page that was there stays under the notice, with what it holds.
        service.stop()
        page.reload()
        await fulfillment(of: [lost], timeout: 10)
        let asked = Date.now
        let unreachable = await page.settle()
        XCTAssertFalse(unreachable)
        XCTAssertLessThan(Date.now.timeIntervalSince(asked), 4, "It answered; nothing timed out.")
        page.stop()
    }

    func testAPageThatNeverLoadedHoldsNothing() async throws {
        let service = try await Service("")
        service.stop()
        let page = CabPage(
            address: service.address, query: "app=mac", store: .nonPersistent())
        page.load()
        let settled = await page.settle()
        XCTAssertTrue(settled)
        page.stop()
    }

    func testSaysWhereARedirectWent() async throws {
        let service = try await Service(
            "HTTP/1.1 302 Found\r\nLocation: https://sign-in.example/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        )
        let page = CabPage(
            address: service.address, query: "app=mac", store: .nonPersistent())
        page.load()
        for _ in 0..<100 where !page.noticeText.contains("sign-in.example") {
            try await Task.sleep(for: .milliseconds(50))
        }
        XCTAssertTrue(page.noticeText.contains("sign-in.example"), page.noticeText)
        XCTAssertFalse(page.isReached)
        page.stop()
        service.stop()
    }
}

/// Answers every request on a free loopback port with the same response.
private final class Service: Sendable {
    let address: ServiceAddress
    private let listener: NWListener

    init(_ response: String) async throws {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        let listener = try NWListener(using: parameters)
        listener.newConnectionHandler = { connection in
            connection.start(queue: .global())
            connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { _, _, _, _ in
                connection.send(
                    content: Data(response.utf8), contentContext: .finalMessage,
                    completion: .contentProcessed { _ in connection.cancel() })
            }
        }
        await withCheckedContinuation { (ready: CheckedContinuation<Void, Never>) in
            listener.stateUpdateHandler = { if $0 == .ready { ready.resume() } }
            listener.start(queue: .global())
        }
        self.listener = listener
        address = try XCTUnwrap(
            ServiceAddress("http://127.0.0.1:\(try XCTUnwrap(listener.port).rawValue)"))
    }

    func stop() { listener.cancel() }
}
