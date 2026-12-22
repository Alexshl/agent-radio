import Foundation

typealias DiagEvent = (t: Double, msg: String)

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
    private(set) var pending: [DiagEvent] = []
    func takePending(maxEvents: Int = DiagBatch.maxEvents, maxBytes: Int = DiagBatch.maxBytes) -> [DiagEvent] {
        let n = DiagBatch.fit(pending, maxEvents: maxEvents, maxBytes: maxBytes)
        let batch = Array(pending.prefix(n)); pending.removeFirst(batch.count); return batch
    }
    /// events that were not delivered go back to the front; the 200 limit holds, the oldest are dropped
    func putBack(_ batch: [DiagEvent]) {
        pending.insert(contentsOf: batch, at: 0)
        if pending.count > limit { pending.removeFirst(pending.count - limit) }
    }

    var text: String { entries.joined(separator: "\n") }
}

/// Batches for POST /api/app/diag: the server answers 413 over 8 KiB of body or 100 events.
enum DiagBatch {
    static let maxEvents = 100
    /// under the server's 8 KiB, with room to spare
    static let maxBytes = 7 * 1024

    /// the size of the encoded body of `events`
    static func size(_ events: [DiagEvent]) -> Int {
        (try? JSONEncoder().encode(DiagBody(events: events)).count) ?? Int.max
    }

    /// how many events from the front fit one request (at least 1 when there are any)
    static func fit(_ events: [DiagEvent], maxEvents: Int = maxEvents, maxBytes: Int = maxBytes) -> Int {
        guard !events.isEmpty else { return 0 }
        // `{"events":[` + `]}` around the events, a comma between them
        var total = 13
        var n = 0
        for e in events.prefix(maxEvents) {
            let one = size([e]) - 13
            if n > 0, total + one + 1 > maxBytes { break }
            total += one + (n > 0 ? 1 : 0)
            n += 1
        }
        return n
    }

    /// Sends one batch the server can take: 413 halves it and retries, a single event that still gets 413 is dropped,
    /// 400 drops the batch, any other error returns the events (to be put back, in order).
    static func deliver(_ batch: [DiagEvent], send: ([DiagEvent]) async throws -> Void) async -> [DiagEvent] {
        guard !batch.isEmpty else { return [] }
        do {
            try await send(batch)
            return []
        } catch ApiError.http(413) {
            if batch.count == 1 { return [] }
            let mid = batch.count / 2
            let left = await deliver(Array(batch[..<mid]), send: send)
            if !left.isEmpty { return left + Array(batch[mid...]) }
            return await deliver(Array(batch[mid...]), send: send)
        } catch ApiError.http(400) {
            return []
        } catch {
            return batch
        }
    }

    /// one tick of the 15 s loop: up to a few batches, stops at the first failure
    @MainActor
    static func flush(_ log: EventLog, rounds: Int = 5, send: ([DiagEvent]) async throws -> Void) async {
        for _ in 0..<rounds {
            let batch = log.takePending()
            if batch.isEmpty { return }
            let back = await deliver(batch, send: send)
            if !back.isEmpty { log.putBack(back); return }
        }
    }
}
