/// The web app's main pages, which the sidebar and the Go menu list.
enum Destination: String, CaseIterable {
    case today, tasks, threads, automations, settings

    var title: String { rawValue.capitalized }
    var path: String { "/\(rawValue)" }

    var symbol: String {
        switch self {
        case .today: "tray"
        case .tasks: "checklist"
        case .threads: "bubble.left.and.bubble.right"
        case .automations: "clock.arrow.2.circlepath"
        case .settings: "gearshape"
        }
    }

    /// The page an address belongs to, such as Threads for one thread.
    init?(path: String) {
        let first = path.dropFirst().prefix { !"/?#".contains($0) }
        self.init(rawValue: first.isEmpty ? "today" : String(first))
    }
}
