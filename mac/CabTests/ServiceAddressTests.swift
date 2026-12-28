import XCTest

@testable import CabApplication

final class ServiceAddressTests: XCTestCase {
    func testPlainHTTPIsForLoopbackOnly() {
        for allowed in [
            "http://127.0.0.1:8788", "http://localhost:8788", "http://[::1]:8788",
            "http://127.8.0.1", "https://mac.example.ts.net", "https://192.168.1.4:8443",
        ] {
            XCTAssertEqual(ServiceAddress(allowed)?.origin, allowed)
        }
        for refused in [
            "http://mac.example.ts.net", "http://192.168.1.4:8788", "http://127.0.0.1.example.com",
            "http://127.example.com", "http://127.1", "http://localhost.example.com",
            "ftp://127.0.0.1", "127.0.0.1:8788", "mac.example.ts.net", "https://", "",
        ] {
            XCTAssertNil(ServiceAddress(refused), refused)
        }
    }

    func testAnAddressIsOneOrigin() {
        XCTAssertEqual(ServiceAddress(" HTTPS://Mac.Example.ts.net:443/ ")?.origin, "https://mac.example.ts.net")
        for refused in [
            "https://mac.example/cab", "https://user@mac.example", "https://mac.example?a=1",
            "https://mac.example#a", "https://mac.example:0",
        ] {
            XCTAssertNil(ServiceAddress(refused), refused)
        }
    }

    func testAnInternationalNameIsTheOneTheWebViewReports() throws {
        let address = try XCTUnwrap(ServiceAddress("https://München.example"))
        XCTAssertEqual(address.origin, "https://xn--mnchen-3ya.example")
        XCTAssertEqual(address, ServiceAddress("https://xn--mnchen-3ya.example"))
        XCTAssertTrue(address.contains(URL(string: "https://xn--mnchen-3ya.example/today")!))
        XCTAssertEqual(
            address.page("/today")?.absoluteString, "https://xn--mnchen-3ya.example/today")
    }

    func testEachAddressHasItsOwnStore() throws {
        let one = try XCTUnwrap(ServiceAddress("https://one.example"))
        XCTAssertEqual(one.storeIdentifier, ServiceAddress("https://ONE.example:443/")?.storeIdentifier)
        XCTAssertNotEqual(one.storeIdentifier, ServiceAddress("https://two.example")?.storeIdentifier)
    }

    func testAPageNeverLeavesTheService() throws {
        let address = try XCTUnwrap(ServiceAddress("https://one.example"))
        XCTAssertEqual(address.page("/today?a=1")?.absoluteString, "https://one.example/today?a=1")
        for path in ["//two.example/today", "https://two.example/", "today", "/\\two.example"] {
            let page = address.page(path)
            XCTAssertTrue(page == nil || page?.host() == "one.example", path)
        }
        XCTAssertFalse(address.contains(URL(string: "http://one.example/")!))
        XCTAssertFalse(address.contains(URL(string: "https://one.example:8443/")!))
        XCTAssertTrue(address.contains(URL(string: "https://one.example/today")!))
    }

    func testOnlyAnAllowedAddressIsRemembered() throws {
        let defaults = try XCTUnwrap(UserDefaults(suiteName: "ServiceAddressTests"))
        defer { defaults.removePersistentDomain(forName: "ServiceAddressTests") }
        XCTAssertNil(ServiceAddress.saved(in: defaults))
        defaults.set("http://mac.example", forKey: ServiceAddress.defaultsKey)
        XCTAssertNil(ServiceAddress.saved(in: defaults))
        let address = try XCTUnwrap(ServiceAddress("https://mac.example"))
        address.save(in: defaults)
        XCTAssertEqual(ServiceAddress.saved(in: defaults), address)
    }
}
