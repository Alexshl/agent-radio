import AVFoundation
import Combine
import MediaPlayer

// MARK: - Contract models

struct QueueTrack: Decodable, Equatable {
    let id: String
    let title: String
    let artist: String?
    let durationSec: Double?
    let url: String
}

/// GET /api/app/queue: what the current station should play
enum QueueInfo: Decodable, Equatable {
    case relay(url: String)
    case tracks(shuffle: Bool, tracks: [QueueTrack])
    case silence

    private enum K: String, CodingKey { case type, url, order, tracks }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: K.self)
        switch try c.decode(String.self, forKey: .type) {
        case "relay": self = .relay(url: try c.decode(String.self, forKey: .url))
        case "tracks":
            let list = try c.decode([QueueTrack].self, forKey: .tracks)
            self = .tracks(shuffle: (try c.decodeIfPresent(String.self, forKey: .order)) == "shuffle", tracks: list)
        default: self = .silence
        }
    }

    /// stable while the content is the same: signed track urls are left out, they change on every fetch
    var signature: String {
        switch self {
        case let .relay(url): return "relay:\(url)"
        case let .tracks(shuffle, tracks): return "tracks:\(shuffle ? "shuffle" : "sequential"):\(tracks.map { $0.id }.joined(separator: ","))"
        case .silence: return "silence"
        }
    }

    var label: String {
        switch self {
        case .relay: return "relay"
        case let .tracks(shuffle, tracks): return "tracks \(shuffle ? "shuffle" : "sequential") n=\(tracks.count)"
        case .silence: return "silence"
        }
    }
}

struct VoiceMessage: Decodable, Equatable {
    let id: String
    let session: String?
    let text: String
    let durationSec: Double?
    let createdAt: String?
    let audioUrl: String?
}

struct VoiceNextResponse: Decodable { let messages: [VoiceMessage] }

/// the calls the two channels make; Api is the real one, tests inject a mock
protocol VoiceTransport {
    func queue() async throws -> QueueInfo
    func voiceNext(device: String, wait: Int) async throws -> [VoiceMessage]
    func voiceState(id: String, device: String, state: String) async throws
    func voiceDeviceGone(device: String) async throws
    func voiceAudio(path: String) async throws -> Data
}

enum PlayerDevice {
    /// random UUID, created once and kept in UserDefaults (the key keeps the id of the earlier test build)
    static func id(_ defaults: UserDefaults = .standard) -> String {
        let key = "voiceProbeDeviceId"
        if let v = defaults.string(forKey: key), !v.isEmpty { return v }
        let v = UUID().uuidString
        defaults.set(v, forKey: key)
        return v
    }
}

/// retry delays of the voice long poll: at once, then 1 s, 2 s, 5 s, 5 s, ...
struct VoiceBackoff {
    private static let steps: [TimeInterval] = [0, 1, 2, 5]
    private var failures = 0
    mutating func next() -> TimeInterval {
        defer { failures += 1 }
        return Self.steps[min(failures, Self.steps.count - 1)]
    }
    mutating func reset() { failures = 0 }
}

enum TrackOrder {
    /// the play order of one pass over `count` tracks; a shuffled pass does not start with `avoidFirst`
    static func pass(count: Int, shuffle: Bool, avoidFirst: Int? = nil, using rng: inout some RandomNumberGenerator) -> [Int] {
        var order = Array(0..<count)
        guard shuffle else { return order }
        order.shuffle(using: &rng)
        if count > 1, order.first == avoidFirst { order.swapAt(0, count - 1) }
        return order
    }
}

// MARK: - Music channel

/// Plays what GET /queue says, straight on the device. Local next/previous, the server's station is not touched.
@MainActor
final class MusicChannel {
    private let transport: () -> VoiceTransport?
    private let log: (String) -> Void
    /// true while the queue is a track list (next/previous make sense)
    var onKind: ((Bool) -> Void)?
    var onNote: ((String?) -> Void)?

    private(set) var info: QueueInfo?
    private var signature = ""
    private var fetchedAt = Date.distantPast
    static let maxAge: TimeInterval = 20 * 3600
    private var tracks: [QueueTrack] = []
    private var shuffle = false
    private var order: [Int] = []
    private var pos = 0
    private var generation = 0
    private var failStreak = 0
    private var player: AVPlayer?
    private(set) var volume: Float = 1
    private var refreshTask: Task<Void, Never>?
    private var statusObserver: AnyCancellable?
    private var endObserver: NSObjectProtocol?
    private var itemObservers: [NSObjectProtocol] = []
    private var playingObserver: AnyCancellable?
    /// the relay (or the first /queue) is not confirmed playing: it is reopened with a growing delay until it plays
    private var retryNeeded = false
    private var retryAttempt = 0
    private var retryTask: Task<Void, Never>?
    /// true while a retry itself reopens the relay: the backoff goes on instead of starting over
    private var reopening = false
    /// bumped by stop(): a /queue answer that was in flight then is dropped
    private var epoch = 0
    private let sleep: (TimeInterval) async -> Void
    /// the item the failure of which was handled already (the status and the notification both report it)
    private weak var failedItem: AVPlayerItem?
    static let stallGrace: TimeInterval = 10
    static let openGrace: TimeInterval = 15
    /// music from folders on the phone: /queue is not read while this is on
    private(set) var isLocal = false
    private var localRelease: (() -> Void)?
    private var localToken = 0
    private var localCurrent: (key: String, duration: Double)?
    private var timeObserver: Any?
    private let resume: ResumeStore

    init(resume: ResumeStore = ResumeStore(), transport: @escaping () -> VoiceTransport?, log: @escaping (String) -> Void,
         sleep: @escaping (TimeInterval) async -> Void = { try? await Task.sleep(nanoseconds: UInt64($0 * 1_000_000_000)) }) {
        self.resume = resume
        self.transport = transport
        self.log = log
        self.sleep = sleep
    }

    /// delay before the next reopen of the relay: PlaybackPolicy.backoff, not under 3 s
    static func retryDelay(attempt: Int) -> TimeInterval { max(3, PlaybackPolicy.backoff(attempt: attempt)) }

    /// something is loaded into the player
    var isPlaying: Bool { player?.currentItem != nil && !yielded }

    /// another app plays non-mixable audio (Reels, a video): our music pauses, voice messages still play
    private(set) var yielded = false
    private(set) var userPaused = false
    func setUserPaused(_ on: Bool) {
        let changed = on != userPaused
        userPaused = on
        if on { saveProgress() }
        if !on, changed, !yielded, !isLocal, case .relay = info {
            // a station is live: reopen it at the live edge instead of playing the old buffer
            log("music: switched on, reopening the relay")
            signature = ""
            retryNeeded = true
            Task {
                await refresh()
                // no network for /queue: the item already loaded is better than silence
                if signature.isEmpty, !userPaused, !yielded { player?.play() }
            }
            return
        }
        if on { player?.pause() } else if !yielded { player?.play() }
        if !on { resumeParkedRetry() }
        let c = MPNowPlayingInfoCenter.default()
        var np = c.nowPlayingInfo ?? [:]
        np[MPNowPlayingInfoPropertyPlaybackRate] = on ? 0.0 : 1.0
        if let t = player?.currentTime().seconds, t.isFinite { np[MPNowPlayingInfoPropertyElapsedPlaybackTime] = t }
        c.nowPlayingInfo = np
        c.playbackState = on ? .paused : .playing
        log("music: \(on ? "paused" : "resumed") by the user")
    }
    func yieldToOtherAudio(_ on: Bool) {
        guard on != yielded else { return }
        yielded = on
        if on {
            player?.pause()
            log("music: paused, other app audio is playing")
        } else if case .relay = info {
            log("music: other audio stopped, reopening the relay at the live edge")
            signature = ""
            retryNeeded = true   // no network right after a call: the failed fetch is retried
            Task { await refresh() }
        } else {
            if !userPaused { player?.play() }
            resumeParkedRetry()
            log("music: other audio stopped, resumed")
        }
    }

    func start() {
        refreshTask?.cancel()
        refreshTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                // /queue can be large: re-read only when older than ~20 h (source changes and failures re-read on their own)
                if Date().timeIntervalSince(self.fetchedAt) > Self.maxAge { await self.refresh() }
                try? await Task.sleep(nanoseconds: 600_000_000_000)
            }
        }
    }

    func stop() {
        refreshTask?.cancel()
        refreshTask = nil
        generation += 1
        epoch += 1
        cancelRetry()
        endLocal()
        teardown()
        releasePlayer()
        signature = ""
        fetchedAt = .distantPast
        info = nil
        tracks = []
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        onKind?(false)
        onNote?(nil)
    }

    func setVolume(_ v: Float) {
        volume = v
        player?.volume = v
    }

    /// the station's source or music switch changed
    func sourceChanged() {
        guard !isLocal else { log("music: station source changed, phone music keeps playing"); return }
        log("music: station source changed, refetching /queue")
        Task { await refresh() }
    }

    @discardableResult
    func refresh() async -> Bool {
        guard !isLocal else { return false }
        guard let t = transport() else { log("music: queue: not signed in"); return false }
        let ep = epoch
        do {
            let q = try await t.queue()
            // stop() or the phone folder came while it was loading: the answer is stale
            guard ep == epoch, !isLocal else { return false }
            fetchedAt = Date()
            apply(q)
            return true
        } catch {
            log("music: queue fetch FAILED \(error)")
            guard ep == epoch, !isLocal else { return false }
            // nothing plays yet or the relay is down: ask again later
            if retryNeeded || info == nil { retryNeeded = true; scheduleRetry(after: Self.retryDelay(attempt: retryAttempt), counted: true) }
            return false
        }
    }

    // MARK: Retry of the relay

    private func scheduleRetry(after delay: TimeInterval, counted: Bool = false, replace: Bool = true) {
        guard replace || retryTask == nil else { return }
        retryTask?.cancel()
        if counted { retryAttempt += 1 }
        log("music: retry in \(Int(delay)) s")
        retryTask = Task { [weak self] in
            guard let self else { return }
            await self.sleep(delay)
            guard !Task.isCancelled else { return }
            await self.retryFired()
        }
    }

    private func retryFired() async {
        retryTask = nil
        guard retryNeeded, !isLocal else { return }
        if yielded || userPaused {
            // not while another app or the user holds the music; the reopen on release starts the retry again
            log("music: retry parked (\(yielded ? "other audio" : "paused"))")
            return
        }
        if player?.timeControlStatus == .playing { confirmedPlaying(); return }
        log("music: reopening")
        signature = ""   // force a restart even when the queue is unchanged
        reopening = true
        await refresh()
        reopening = false
    }

    private func resumeParkedRetry() {
        guard retryNeeded, retryTask == nil, !isLocal else { return }
        scheduleRetry(after: Self.retryDelay(attempt: retryAttempt), counted: true)
    }

    private func cancelRetry() {
        retryNeeded = false
        retryAttempt = 0
        retryTask?.cancel()
        retryTask = nil
    }

    /// the player really plays (not only readyToPlay): the retry is over
    private func confirmedPlaying() {
        guard retryNeeded else { return }
        log("music: playing again")
        cancelRetry()
    }

    func apply(_ q: QueueInfo) {
        if q.signature == signature {
            // same content: only the signed urls are renewed, the playing item is not touched
            if case let .tracks(_, fresh) = q { tracks = fresh }
            return
        }
        log("music: queue \(q.label)")
        generation += 1
        failStreak = 0
        if reopening { retryTask?.cancel(); retryTask = nil; retryNeeded = false } else { cancelRetry() }
        signature = q.signature
        info = q
        teardown()
        switch q {
        case let .relay(u):
            guard let url = URL(string: u) else { log("music: relay url is invalid"); return }
            tracks = []
            onKind?(false)
            onNote?(tr("music.relay", url.host ?? tr("music.station")))
            play(url: url, title: url.host ?? "agent-radio", artist: nil, duration: nil)
            // until it really plays, a silent hang is reopened too
            retryNeeded = true
            scheduleRetry(after: Self.openGrace)
        case let .tracks(sh, list):
            guard !list.isEmpty else { applySilence(); return }
            tracks = list
            shuffle = sh
            order = []
            pos = 0
            newPass()
            onKind?(true)
            playCurrent()
        case .silence:
            applySilence()
        }
    }

    private func applySilence() {
        tracks = []
        releasePlayer()
        // keep a paused Now Playing entry, so play on the lock screen still reaches us and turns the music back on
        let c = MPNowPlayingInfoCenter.default()
        c.nowPlayingInfo = [MPMediaItemPropertyTitle: "agent-radio", MPNowPlayingInfoPropertyPlaybackRate: 0.0]
        c.playbackState = .paused
        onKind?(false)
        onNote?(tr("music.off"))
    }

    // MARK: Tracks

    private func newPass() {
        var rng = SystemRandomNumberGenerator()
        order = TrackOrder.pass(count: tracks.count, shuffle: shuffle, avoidFirst: order.last, using: &rng)
        pos = 0
    }

    private func advance(_ d: Int) {
        guard !tracks.isEmpty else { return }
        pos += d
        if pos >= order.count { newPass() } else if pos < 0 { pos = order.count - 1 }
    }

    func next() {
        guard !tracks.isEmpty else { log("music: next ignored, not a track list"); return }
        failStreak = 0
        advance(1)
        playCurrent()
    }

    func previous() {
        guard !tracks.isEmpty else { log("music: previous ignored, not a track list"); return }
        failStreak = 0
        advance(-1)
        playCurrent()
    }

    private func playCurrent() {
        guard !tracks.isEmpty, pos < order.count else { return }
        if isLocal { playLocalCurrent(); return }
        let t = tracks[order[pos]]
        guard let url = URL(string: t.url) else { log("music: track \(t.id) has a bad url"); advance(1); return }
        log("music: track start \(pos + 1)/\(order.count) id=\(t.id) \(t.title)")
        play(url: url, title: t.title, artist: t.artist, duration: t.durationSec)
        onNote?("\(t.artist.map { "\($0) — " } ?? "")\(t.title)")
    }

    // MARK: Player

    private func teardown() {
        statusObserver = nil
        if let o = endObserver { NotificationCenter.default.removeObserver(o); endObserver = nil }
        itemObservers.forEach { NotificationCenter.default.removeObserver($0) }
        itemObservers = []
    }

    private func play(url: URL, title: String, artist: String?, duration: Double?) {
        teardown()
        let item = AVPlayerItem(url: url)
        statusObserver = item.publisher(for: \.status).sink { [weak self, weak item] status in
            guard let self, let item else { return }
            Task { @MainActor in
                if status == .failed { self.itemFailed(item) } else if status == .readyToPlay { self.failStreak = 0 }
            }
        }
        endObserver = NotificationCenter.default.addObserver(forName: .AVPlayerItemDidPlayToEndTime, object: item, queue: .main) { [weak self, weak item] _ in
            Task { @MainActor in
                guard let self, let item else { return }
                self.itemEnded(item)
            }
        }
        itemObservers = [
            NotificationCenter.default.addObserver(forName: .AVPlayerItemFailedToPlayToEndTime, object: item, queue: .main) { [weak self, weak item] _ in
                Task { @MainActor in
                    guard let self, let item else { return }
                    self.itemFailed(item)
                }
            },
            NotificationCenter.default.addObserver(forName: .AVPlayerItemPlaybackStalled, object: item, queue: .main) { [weak self, weak item] _ in
                Task { @MainActor in
                    guard let self, let item else { return }
                    self.itemStalled(item)
                }
            },
        ]
        if player == nil {
            let p = AVPlayer()
            p.automaticallyWaitsToMinimizeStalling = true
            player = p
            playingObserver = p.publisher(for: \.timeControlStatus).sink { [weak self] status in
                guard status == .playing else { return }
                Task { @MainActor in self?.confirmedPlaying() }
            }
        }
        if timeObserver == nil, let p = player {
            timeObserver = p.addPeriodicTimeObserver(forInterval: CMTime(seconds: 5, preferredTimescale: 1), queue: .main) { [weak self] _ in
                Task { @MainActor in self?.saveProgress() }
            }
        }
        player?.volume = volume
        player?.replaceCurrentItem(with: item)
        if !yielded && !userPaused { player?.play() }

        var np: [String: Any] = [MPMediaItemPropertyTitle: title, MPNowPlayingInfoPropertyPlaybackRate: 1.0]
        if let artist { np[MPMediaItemPropertyArtist] = artist }
        if let duration { np[MPMediaItemPropertyPlaybackDuration] = duration }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = np
        MPNowPlayingInfoCenter.default().playbackState = userPaused ? .paused : .playing
    }

    private func releasePlayer() {
        if let o = timeObserver, let p = player { p.removeTimeObserver(o) }
        timeObserver = nil
        playingObserver = nil
        player?.pause()
        player = nil
    }

    // MARK: Phone music

    /// the next source is a phone folder: stops the server queue from taking over before the files are listed
    func beginLocal() {
        guard !isLocal else { return }
        saveProgress()
        isLocal = true
        generation += 1
        cancelRetry()
        signature = "local"
        info = nil
        teardown()
        releasePlayer()
        tracks = []
        onKind?(false)
    }

    /// plays the files of a phone folder; `release` ends the security-scoped access once the folder is left
    func playLocal(files: [URL], shuffle: Bool, release: @escaping () -> Void) {
        beginLocal()
        localRelease?()
        localRelease = release
        generation += 1
        failStreak = 0
        self.shuffle = shuffle
        tracks = files.map { QueueTrack(id: $0.path, title: LocalAudio.title($0), artist: nil, durationSec: nil, url: $0.absoluteString) }
        order = []
        pos = 0
        log("music: phone folder n=\(files.count) \(shuffle ? "shuffle" : "sequential")")
        guard !tracks.isEmpty else { applySilence(); onNote?(tr("music.emptyFolder")); return }
        newPass()
        onKind?(true)
        playCurrent()
    }

    /// back to the server's queue
    func stopLocal() {
        guard isLocal else { return }
        endLocal()
        generation += 1
        tracks = []
        signature = ""
        teardown()
        releasePlayer()
        onKind?(false)
        Task { await refresh() }
    }

    private func endLocal() {
        guard isLocal else { return }
        saveProgress()
        localToken += 1
        localCurrent = nil
        isLocal = false
        localRelease?()
        localRelease = nil
    }

    /// long audio (over 20 min) remembers where it was
    func saveProgress() {
        guard isLocal, let cur = localCurrent, let t = player?.currentTime().seconds, t.isFinite else { return }
        resume.save(position: t, duration: cur.duration, for: cur.key)
    }

    private func playLocalCurrent() {
        guard pos < order.count, let url = URL(string: tracks[order[pos]].url) else { return }
        saveProgress()
        localCurrent = nil
        localToken += 1
        let token = localToken
        let fallback = LocalAudio.title(url)
        onNote?(fallback)
        log("music: phone track start \(pos + 1)/\(order.count) \(fallback)")
        Task {
            let meta = await LocalMeta.load(url)
            guard token == localToken, isLocal else { return }
            let duration = meta.duration ?? 0
            let start = resume.position(for: url.path, duration: duration)
            play(url: url, title: meta.title ?? fallback, artist: meta.artist, duration: meta.duration)
            localCurrent = (url.path, duration)
            if start > 0 {
                log("music: resuming from \(Int(start)) s")
                player?.seek(to: CMTime(seconds: start, preferredTimescale: 600), completionHandler: { _ in })
            }
            onNote?("\(meta.artist.map { "\($0) — " } ?? "")\(meta.title ?? fallback)")
        }
    }

    private func itemEnded(_ item: AVPlayerItem) {
        guard item === player?.currentItem else { return }
        if tracks.isEmpty {
            log("music: relay stream ended, refetching /queue")
            relayBroke()
            return
        }
        failStreak = 0
        advance(1)
        playCurrent()
    }

    private func itemFailed(_ item: AVPlayerItem) {
        guard item === player?.currentItem, item !== failedItem else { return }
        failedItem = item
        let code = item.errorLog()?.events.last?.errorStatusCode ?? 0
        let reason = item.error.map { "\(($0 as NSError).domain) \(($0 as NSError).code)" } ?? "?"
        failStreak += 1
        log("music: track FAIL http=\(code) \(reason) streak=\(failStreak)")
        if tracks.isEmpty { relayBroke(); return }
        let expired = [401, 403, 410].contains(code)
        let gen = generation
        Task {
            await refresh()
            guard gen == generation else { return }   // the queue changed and restarted by itself
            if failStreak > tracks.count { try? await Task.sleep(nanoseconds: 5_000_000_000); failStreak = 0 }
            guard gen == generation else { return }
            // an expired url is retried with the fresh one, anything else is skipped
            if !expired || failStreak >= 3 { advance(1) }
            playCurrent()
        }
    }

    /// the relay ended or failed: /queue is read again after a delay, and again while it does not play
    private func relayBroke() {
        retryNeeded = true
        scheduleRetry(after: Self.retryDelay(attempt: retryAttempt), counted: true)
    }

    /// a relay that stalls gets a few seconds to recover by itself; server tracks and phone files buffer on their own
    private func itemStalled(_ item: AVPlayerItem) {
        guard item === player?.currentItem, tracks.isEmpty, case .relay = info else { return }
        log("music: relay stalled")
        retryNeeded = true
        scheduleRetry(after: Self.stallGrace, replace: false)
    }
}

// MARK: - Voice channel

/// plays one message; `started` is called when the sound really starts
@MainActor
protocol VoicePlayback: AnyObject {
    func play(_ m: VoiceMessage, started: @escaping @MainActor () -> Void) async -> Bool
    func cancel()
}

/// Long poll of /voice/next, a FIFO of messages, dedupe by id and the state reports.
@MainActor
final class VoiceChannel {
    static let retrySteps: [TimeInterval] = [1, 2, 5]
    private static let maxReportAttempts = 8

    let deviceId: String
    private let transport: () -> VoiceTransport?
    private let playback: VoicePlayback
    private let log: (String) -> Void
    private let sleep: (TimeInterval) async -> Void
    private let wait: Int

    private var pollTask: Task<Void, Never>?
    private var drainTask: Task<Void, Never>?
    private var reportWorker: Task<Void, Never>?
    private var fifo: [VoiceMessage] = []
    /// reasons the voice must stay silent (headphones out, a phone call, another app on the mic): queued messages wait
    private var holds = Set<String>()
    /// counts holds ever set: a hold that came and went while one message was loading still sends it back to the queue
    private var holdEpoch = 0
    /// identifies the running drain, so one that was cancelled cannot clear a newer one
    private var drainId = 0
    var held: Bool { !holds.isEmpty }
    func hold(_ key: String, _ why: String) {
        guard holds.insert(key).inserted else { return }
        holdEpoch += 1
        log("voice: queue held (\(why))")
    }
    func release(_ key: String, _ why: String) {
        guard holds.remove(key) != nil else { return }
        log("voice: \(key) hold released (\(why))\(held ? ", still held" : "")")
        if !held { kick() }
    }
    private var known = Set<String>()
    private var knownOrder: [String] = []
    private var lastState: [String: String] = [:]
    private var reportQueue: [(id: String, state: String)] = []

    init(deviceId: String, transport: @escaping () -> VoiceTransport?, playback: VoicePlayback, log: @escaping (String) -> Void,
         wait: Int = 25, sleep: @escaping (TimeInterval) async -> Void = { try? await Task.sleep(nanoseconds: UInt64($0 * 1_000_000_000)) }) {
        self.deviceId = deviceId
        self.transport = transport
        self.playback = playback
        self.log = log
        self.wait = wait
        self.sleep = sleep
    }

    func start() {
        guard pollTask == nil else { return }
        log("voice: two-channel mode ON device=\(deviceId.prefix(8))")
        pollTask = Task { [weak self] in await self?.pollLoop() }
    }

    /// the returned task ends when DELETE voice/device has finished (sign-out waits for it)
    @discardableResult
    func stop() -> Task<Void, Never>? {
        guard pollTask != nil else { return nil }
        pollTask?.cancel()
        pollTask = nil
        drainTask?.cancel()
        drainTask = nil
        drainId += 1
        fifo = []
        playback.cancel()
        log("voice: two-channel mode OFF")
        guard let t = transport() else { return nil }
        let device = deviceId
        return Task { [log] in
            do { try await t.voiceDeviceGone(device: device); await MainActor.run { log("voice: DELETE device ok") } } catch { await MainActor.run { log("voice: DELETE device FAILED \(error)") } }
        }
    }

    /// waits until the FIFO is played and all reports are sent (tests)
    func settle() async {
        await drainTask?.value
        await reportWorker?.value
    }

    // MARK: Poll

    private func pollLoop() async {
        var backoff = VoiceBackoff()
        var last: Date?
        while !Task.isCancelled {
            guard let t = transport() else { log("voice: poll: not signed in"); await sleep(5); continue }
            let began = Date()
            let gap = last.map { String(format: "gap=%.1fs", began.timeIntervalSince($0)) } ?? "gap=-"
            last = began
            do {
                let msgs = try await t.voiceNext(device: deviceId, wait: wait)
                if Task.isCancelled { return }
                backoff.reset()
                log("voice: poll ok n=\(msgs.count) \(gap)")
                ingest(msgs)
                // a server that answers an empty poll at once must not be hammered
                if msgs.isEmpty, Date().timeIntervalSince(began) < 1 { await sleep(1) }
            } catch {
                if Task.isCancelled { return }
                let delay = backoff.next()
                log("voice: poll FAILED \(error) \(gap) retry in \(Int(delay)) s")
                if delay > 0 { await sleep(delay) }
            }
        }
    }

    func ingest(_ msgs: [VoiceMessage]) {
        for m in msgs {
            if known.contains(m.id) {
                if let s = lastState[m.id] {
                    log("voice: dedupe hit \(m.id.prefix(8)), resending \(s)")
                    report(m.id, s)
                } else {
                    log("voice: dedupe hit \(m.id.prefix(8)), not played yet")
                }
                continue
            }
            known.insert(m.id)
            knownOrder.append(m.id)
            if knownOrder.count > 500 { known.remove(knownOrder.removeFirst()) }
            fifo.append(m)
            log("voice: queued \(m.id.prefix(8)) fifo=\(fifo.count)")
        }
        kick()
    }

    // MARK: Playback

    private func kick() {
        guard drainTask == nil, !fifo.isEmpty else { return }
        drainId += 1
        let id = drainId
        drainTask = Task { [weak self] in await self?.drain(id) }
    }

    private func drain(_ id: Int) async {
        while !fifo.isEmpty, !Task.isCancelled, !held {
            let m = fifo.removeFirst()
            var startedSent = false
            let epoch = holdEpoch
            let ok = await playback.play(m) { [weak self] in
                guard let self, !startedSent else { return }
                startedSent = true
                self.report(m.id, "started")
            }
            if Task.isCancelled { break }
            if ok {
                if !startedSent { report(m.id, "started") }
                report(m.id, "played")
            } else if !startedSent, holdEpoch != epoch {
                // silenced before any sound: the message waits at the front and plays after the release (the loop ends while held)
                fifo.insert(m, at: 0)
                log("voice: \(m.id.prefix(8)) back to the queue (held before any sound)")
            } else {
                report(m.id, "failed")
            }
        }
        // a drain cancelled by stop() must not clear a newer one; no await between the loop test and this line, so a kick cannot slip in
        if id == drainId { drainTask = nil }
    }

    // MARK: Reports

    func report(_ id: String, _ state: String) {
        lastState[id] = state
        reportQueue.append((id, state))
        guard reportWorker == nil else { return }
        reportWorker = Task { [weak self] in await self?.sendReports() }
    }

    private func sendReports() async {
        while let r = reportQueue.first {
            var attempt = 0
            while true {
                do {
                    guard let t = transport() else { throw ApiError.unauthorized }
                    try await t.voiceState(id: r.id, device: deviceId, state: r.state)
                    log("voice: state \(r.id.prefix(8)) \(r.state) ok")
                    break
                } catch {
                    attempt += 1
                    log("voice: state \(r.id.prefix(8)) \(r.state) FAILED \(error) attempt \(attempt)")
                    if attempt >= Self.maxReportAttempts { break }
                    await sleep(Self.retrySteps[min(attempt - 1, Self.retrySteps.count - 1)])
                }
            }
            reportQueue.removeFirst()
        }
        reportWorker = nil
    }
}

// MARK: - Real playback of a message

/// server clip (fetched with the session auth) through AVAudioPlayer, AVSpeechSynthesizer when there is none
@MainActor
final class ClipVoicePlayback: NSObject, VoicePlayback {
    private let transport: () -> VoiceTransport?
    private let log: (String) -> Void
    /// the music is ducked here and the session set up
    var willSpeak: () -> Void = {}
    var didSpeak: () -> Void = {}
    /// the «Голос» slider, 0...1
    var volume: Float = 1 { didSet { audio?.volume = volume } }
    /// -1 left ear only, 0 both, 1 right ear only
    var pan: Float = 0 { didSet { audio?.pan = pan } }
    private var audio: AVAudioPlayer?
    private let synth = AVSpeechSynthesizer()
    private var finish: CheckedContinuation<Bool, Never>?
    private var onSpeechStart: (() -> Void)?
    /// bumped by cancel(): a message that was still loading when it happened makes no sound
    private var generation = 0
    /// the clip is being downloaded, no sound yet
    private(set) var loading = false

    init(transport: @escaping () -> VoiceTransport?, log: @escaping (String) -> Void) {
        self.transport = transport
        self.log = log
        super.init()
        synth.delegate = self
    }

    func play(_ m: VoiceMessage, started: @escaping @MainActor () -> Void) async -> Bool {
        var clip: AVAudioPlayer?
        let gen = generation
        loading = true
        defer { if gen == generation { loading = false } }
        if let path = m.audioUrl, let t = transport() {
            do {
                let data = try await t.voiceAudio(path: path)
                let t0 = Date()
                let boosted = await Task.detached { try? VoiceBoost.wav(from: data) }.value
                if let boosted, let c = try? AVAudioPlayer(data: boosted) {
                    log("voice: clip \(m.id.prefix(8)) boosted +\(Int(VoiceBoost.gainDb)) dB in \(Int(Date().timeIntervalSince(t0) * 1000)) ms")
                    clip = c
                } else {
                    log("voice: clip \(m.id.prefix(8)) boost failed, playing the original")
                    clip = try AVAudioPlayer(data: data)
                }
            } catch { log("voice: clip \(m.id.prefix(8)) unavailable \(error)") }
        } else {
            log("voice: clip \(m.id.prefix(8)) has no audioUrl")
        }
        // stop(), a hold or a newer cancel() came while the clip was loading: no sound and no duck
        if Task.isCancelled || gen != generation {
            log("voice: \(m.id.prefix(8)) cancelled while loading")
            return false
        }
        loading = false
        willSpeak()
        defer { didSpeak() }
        var sent = false
        let once: @MainActor () -> Void = { if !sent { sent = true; started() } }
        if let clip {
            clip.delegate = self
            clip.volume = volume
            clip.pan = pan
            audio = clip
            log("voice: playing server clip \(m.id.prefix(8)) \(String(format: "%.1f", clip.duration)) s")
            let ok = await withCheckedContinuation { (c: CheckedContinuation<Bool, Never>) in
                finish = c
                if clip.play() { once() } else { finish = nil; c.resume(returning: false) }
            }
            audio = nil
            if ok || sent { return ok }
            if Task.isCancelled || gen != generation { return false }
            log("voice: clip did not start, falling back to on-device speech")
        } else {
            log("voice: FALLBACK on-device speech \(m.id.prefix(8))")
        }
        let u = AVSpeechUtterance(string: m.text)
        u.volume = volume
        // the synthesizer has no pan: it is given the one channel of the output instead (nil: all of them)
        let ear = pan < 0 ? kAudioChannelLabel_Left : kAudioChannelLabel_Right
        let channel = pan == 0 ? nil : AVAudioSession.sharedInstance().currentRoute.outputs.first?.channels?.first { $0.channelLabel == ear }
        synth.outputChannels = channel.map { [$0] }
        u.voice = AVSpeechSynthesisVoice(language: Locale.preferredLanguages.first ?? "en-US")
        onSpeechStart = once
        let ok = await withCheckedContinuation { (c: CheckedContinuation<Bool, Never>) in
            finish = c
            synth.speak(u)
        }
        onSpeechStart = nil
        if ok { once() }
        return ok
    }

    func cancel() {
        generation += 1
        loading = false
        audio?.stop()
        synth.stopSpeaking(at: .immediate)
        resume(false)
    }

    private func resume(_ ok: Bool) {
        finish?.resume(returning: ok)
        finish = nil
    }
}

extension ClipVoicePlayback: AVAudioPlayerDelegate, AVSpeechSynthesizerDelegate {
    nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        Task { @MainActor in self.resume(flag) }
    }
    nonisolated func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: Error?) {
        Task { @MainActor in self.log("voice: clip decode error"); self.resume(false) }
    }
    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didStart utterance: AVSpeechUtterance) {
        Task { @MainActor in self.onSpeechStart?() }
    }
    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        Task { @MainActor in self.resume(true) }
    }
    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        Task { @MainActor in self.resume(false) }
    }
}
