import Foundation

typealias DiagEvent = (t: Double, msg: String)

/// Ring buffer of the last 1000 diagnostic events (also appended to the log file, see LogFile).
@MainActor
final class EventLog: ObservableObject {
    static let limit = 1000
    /// the upload buffer: the server file is shared and small
    static let pendingLimit = 600

    @Published private(set) var entries: [String] = []
    let file: LogFile?
    private let formatter: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = "yyyy-MM-dd HH:mm:ss.SSS"
        return f
    }()

    init(file: LogFile? = nil) { self.file = file }

    /// `upload`: nil = routine lines ("poll ok") stay local, everything else goes to the server diagnostics too
    func add(_ raw: String, upload: Bool? = nil) {
        let message = LogRedact.clean(raw)
        let line = "\(formatter.string(from: Date())) \(message)"
        entries.append(line)
        if entries.count > Self.limit { entries.removeFirst(entries.count - Self.limit) }
        file?.append(line)
        guard upload ?? !LogRedact.isRoutine(message) else { return }
        pending.append((Date().timeIntervalSince1970 * 1000, message))
        if pending.count > Self.pendingLimit { pending.removeFirst(pending.count - Self.pendingLimit) }
    }

    /// background and termination: what is buffered goes to disk now
    func flushFile() { file?.flush() }

    /// events not yet sent to the server diagnostics (POST /api/app/diag)
    private(set) var pending: [DiagEvent] = []
    func takePending(maxEvents: Int = DiagBatch.maxEvents, maxBytes: Int = DiagBatch.maxBytes) -> [DiagEvent] {
        let n = DiagBatch.fit(pending, maxEvents: maxEvents, maxBytes: maxBytes)
        let batch = Array(pending.prefix(n)); pending.removeFirst(batch.count); return batch
    }
    /// events that were not delivered go back to the front; the limit holds, the oldest are dropped
    func putBack(_ batch: [DiagEvent]) {
        pending.insert(contentsOf: batch, at: 0)
        if pending.count > Self.pendingLimit { pending.removeFirst(pending.count - Self.pendingLimit) }
    }

    var text: String { entries.joined(separator: "\n") }
}

/// Nothing secret reaches the log: tokens, k= values, signed url queries. Ids are cut to 8 characters where they are logged.
enum LogRedact {
    private static let url = try! NSRegularExpression(pattern: #"(https?://[^\s?#"'<>]*)[?#][^\s"'<>]*"#)
    private static let secret = try! NSRegularExpression(pattern: #"(?i)\b(k|token|sig|signature|key|auth|verifier|password|cookie)=[^\s&,;)"']+"#)
    private static let bearer = try! NSRegularExpression(pattern: #"(?i)(bearer|__Host-ar_session|ar_session)[ =:]+[A-Za-z0-9._~+/=-]+"#)

    static func clean(_ s: String) -> String {
        var t = s
        for (re, tpl) in [(url, "$1?…"), (secret, "$1=…"), (bearer, "$1 …")] {
            t = re.stringByReplacingMatches(in: t, range: NSRange(t.startIndex..., in: t), withTemplate: tpl)
        }
        return t
    }

    /// lines that only go to the local file
    static func isRoutine(_ message: String) -> Bool {
        // the 5 s refresh fails over and over while the server is away: it must not push the useful lines out of the upload buffer
        message.contains("poll ok") || message.hasPrefix("http: FAIL GET /app/radio")
    }
}

/// The first line of every launch: what build is this.
enum LaunchInfo {
    static func line() -> String {
        let info = Bundle.main.infoDictionary
        let version = info?["CFBundleShortVersionString"] as? String ?? "?"
        let build = info?["CFBundleVersion"] as? String ?? "?"
        let stamp = Bundle.main.executableURL.flatMap { try? FileManager.default.attributesOfItem(atPath: $0.path)[.modificationDate] as? Date }
            .map { ISO8601DateFormatter().string(from: $0) } ?? "?"
        var u = utsname()
        uname(&u)
        let model = withUnsafeBytes(of: &u.machine) { String(decoding: $0.prefix { $0 != 0 }, as: UTF8.self) }
        return "launch: version=\(version) build=\(build) stamp=\(stamp) device=\(model) ios=\(ProcessInfo.processInfo.operatingSystemVersionString)"
    }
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
