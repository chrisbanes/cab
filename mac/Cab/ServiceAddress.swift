import CryptoKit
import Foundation
import Network

/// The address of a cab service, as one origin: HTTPS anywhere, plain HTTP on loopback only.
struct ServiceAddress: Equatable {
    static let defaultsKey = "serviceAddress"
    static let standard = ServiceAddress("http://127.0.0.1:8788")!

    let origin: String
    let url: URL

    /// Nil unless `text` is an address the app may connect to, with no path, query or user name.
    init?(_ text: String) {
        guard
            let parts = URLComponents(string: text.trimmingCharacters(in: .whitespacesAndNewlines)),
            let scheme = parts.scheme?.lowercased(),
            // As the web view reports it: an international name in its ASCII form.
            let host = parts.encodedHost?.lowercased(), !host.isEmpty,
            parts.user == nil, parts.password == nil,
            parts.query == nil, parts.fragment == nil,
            parts.path.isEmpty || parts.path == "/",
            parts.port.map({ (1...65535).contains($0) }) ?? true,
            scheme == "https" || (scheme == "http" && Self.isLoopback(host))
        else { return nil }
        let port = parts.port == (scheme == "https" ? 443 : 80) ? nil : parts.port
        origin = "\(scheme)://\(host)" + (port.map { ":\($0)" } ?? "")
        guard let url = URL(string: origin) else { return nil }
        self.url = url
    }

    /// The address the operator chose; nil until there is one the app may connect to.
    static func saved(in defaults: UserDefaults = .standard) -> ServiceAddress? {
        defaults.string(forKey: defaultsKey).flatMap(ServiceAddress.init)
    }

    func save(in defaults: UserDefaults = .standard) {
        defaults.set(origin, forKey: Self.defaultsKey)
    }

    /// Names this address's own web data store, so nothing from one address shows at another.
    var storeIdentifier: UUID {
        let bytes = Array(SHA256.hash(data: Data(origin.utf8)))
        return NSUUID(uuidBytes: bytes) as UUID
    }

    /// The app's address at `path`; nil when that would leave this service.
    func page(_ path: String) -> URL? {
        guard path.hasPrefix("/"), let page = URL(string: path, relativeTo: url)?.absoluteURL,
            contains(page)
        else { return nil }
        return page
    }

    func contains(_ other: URL) -> Bool {
        guard let parts = URLComponents(url: other, resolvingAgainstBaseURL: true),
            let scheme = parts.scheme, let host = parts.encodedHost
        else { return false }
        let port = parts.port.map { ":\($0)" } ?? ""
        return ServiceAddress("\(scheme)://\(host)\(port)") == self
    }

    private static func isLoopback(_ host: String) -> Bool {
        if host == "localhost" || host == "[::1]" { return true }
        // Written in full, so no short form can mean another address to the web view.
        return host.split(separator: ".", omittingEmptySubsequences: false).count == 4
            && IPv4Address(host)?.rawValue.first == 127
    }
}
