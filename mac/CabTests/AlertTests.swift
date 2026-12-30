import ServiceManagement
import UserNotifications
import XCTest

@testable import CabApplication

@MainActor
final class AlertTests: XCTestCase {
    func testAnAlertIsNamedByItsIdAndCarriesItsAddress() {
        let request = Notifications.request(id: "a", title: "Soon", path: "/threads/b?decision=a")
        XCTAssertEqual(request.identifier, "a")
        XCTAssertEqual(request.content.title, "Soon")
        XCTAssertEqual(request.content.userInfo["path"] as? String, "/threads/b?decision=a")
        XCTAssertNil(request.trigger)
    }

    func testKnowsWhenAlertsCannotBeShown() {
        typealias Permission = Notifications.Permission
        XCTAssertEqual(Permission(.authorized, style: .banner), .allowed)
        XCTAssertEqual(Permission(.authorized, style: .none), .denied)
        XCTAssertEqual(Permission(.denied, style: .banner), .denied)
        XCTAssertEqual(Permission(.notDetermined, style: .none), .undecided)
    }

    func testTheBadgeIsGoneWithNothingAtRisk() {
        XCTAssertNil(Notifications.badge(0))
        XCTAssertEqual(Notifications.badge(2), "2")
    }

    func testOpeningAtLoginMayWaitForApproval() {
        XCTAssertEqual(LoginItem.State(.enabled), .on)
        XCTAssertEqual(LoginItem.State(.requiresApproval), .needsApproval)
        XCTAssertEqual(LoginItem.State(.notRegistered), .off)
        XCTAssertEqual(LoginItem.State(.notFound), .off)
    }
}
