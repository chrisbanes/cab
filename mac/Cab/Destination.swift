/// The web app's main pages, which the Go menu lists.
enum Destination: String, CaseIterable {
    case today, tasks, threads, automations

    var title: String { rawValue.capitalized }
    var path: String { "/\(rawValue)" }

    /// The page an address belongs to, such as Threads for one thread.
    init?(path: String) {
        let first = path.dropFirst().prefix { !"/?#".contains($0) }
        self.init(rawValue: first.isEmpty ? "today" : String(first))
    }
}
