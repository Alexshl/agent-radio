import Foundation

/// The log on disk: Library/Caches/logs/radio.log, rotated at 2 MB to radio.1.log ... radio.4.log. Own serial queue, writes are
/// buffered and flushed every 2 s (and on demand: background, termination). Writable while the phone is locked.
final class LogFile: @unchecked Sendable {
    static let shared = LogFile(directory: FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("logs"))

    let directory: URL
    private let maxBytes: Int
    private let keep: Int
    private let queue = DispatchQueue(label: "agent-radio.logfile")
    private var buffer = Data()
    private var size = -1
    private var timer: DispatchSourceTimer?
    private static let protection: [FileAttributeKey: Any] = [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication]

    init(directory: URL, maxBytes: Int = 2 * 1024 * 1024, keep: Int = 4, flushEvery: TimeInterval = 2) {
        self.directory = directory
        self.maxBytes = maxBytes
        self.keep = keep
        let t = DispatchSource.makeTimerSource(queue: queue)
        t.schedule(deadline: .now() + flushEvery, repeating: flushEvery)
        t.setEventHandler { [weak self] in self?.write() }
        t.resume()
        timer = t
    }

    deinit { timer?.cancel() }

    /// n = 0: radio.log, n >= 1: radio.<n>.log
    func url(_ n: Int) -> URL { directory.appendingPathComponent(n == 0 ? "radio.log" : "radio.\(n).log") }

    func append(_ line: String) {
        queue.async {
            self.buffer.append(Data((line + "\n").utf8))
            if self.buffer.count >= 64 * 1024 { self.write() }
        }
    }

    /// waits until everything appended so far is on disk
    func flush() { queue.sync { write() } }

    /// all files, oldest first, as one text
    func allText() -> String {
        flush()
        return queue.sync {
            (0...keep).reversed().compactMap { try? String(contentsOf: url($0), encoding: .utf8) }.joined()
        }
    }

    /// the joined text as a file to share
    func exportFile() throws -> URL {
        let text = allText()
        let out = FileManager.default.temporaryDirectory.appendingPathComponent("radio-log.txt")
        try Data(text.utf8).write(to: out, options: .atomic)
        return out
    }

    // MARK: on the queue

    private func write() {
        guard !buffer.isEmpty else { return }
        let data = buffer
        buffer = Data()
        let fm = FileManager.default
        try? fm.createDirectory(at: directory, withIntermediateDirectories: true, attributes: Self.protection)
        let cur = url(0)
        if size < 0 { size = (try? fm.attributesOfItem(atPath: cur.path)[.size] as? Int) ?? 0 }
        if size > 0, size + data.count > maxBytes { rotate(); size = 0 }
        if !fm.fileExists(atPath: cur.path) { fm.createFile(atPath: cur.path, contents: nil, attributes: Self.protection); size = 0 }
        guard let h = try? FileHandle(forWritingTo: cur) else { return }
        defer { try? h.close() }
        _ = try? h.seekToEnd()
        try? h.write(contentsOf: data)
        size += data.count
    }

    private func rotate() {
        let fm = FileManager.default
        try? fm.removeItem(at: url(keep))
        for n in stride(from: keep - 1, through: 0, by: -1) {
            try? fm.moveItem(at: url(n), to: url(n + 1))
        }
    }
}
