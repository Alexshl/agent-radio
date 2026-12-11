import Foundation

/// Ring buffer of the last 200 diagnostic events.
@MainActor
final class EventLog: ObservableObject {
    @Published private(set) var entries: [String] = []
    private let limit = 200
    private let formatter: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = "yyyy-MM-dd HH:mm:ss.SSS"
        return f
    }()

    func add(_ message: String) {
        entries.append("\(formatter.string(from: Date())) \(message)")
        if entries.count > limit { entries.removeFirst(entries.count - limit) }
        pending.append((Date().timeIntervalSince1970 * 1000, message))
        if pending.count > limit { pending.removeFirst(pending.count - limit) }
    }

    /// events not yet sent to the server diagnostics (POST /api/app/diag)
    private var pending: [(t: Double, msg: String)] = []
    func takePending(max: Int = 50) -> [(t: Double, msg: String)] {
        let batch = Array(pending.prefix(max)); pending.removeFirst(batch.count); return batch
    }
    func putBack(_ batch: [(t: Double, msg: String)]) { pending.insert(contentsOf: batch, at: 0) }

    var text: String { entries.joined(separator: "\n") }
}
