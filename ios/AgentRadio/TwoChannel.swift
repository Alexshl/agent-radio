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
    /// what is spoken (the text translated to the summary language); absent on an older server
    var spokenText: String? = nil

    /// what the phone reads when there is no clip
    var fallbackText: String { spokenText.flatMap { $0.isEmpty ? nil : $0 } ?? text }
}

/// The voice of the phone for messages without a server clip.
enum PhoneVoice {
    struct Voice: Equatable { let id, language: String; let quality: Int; var name = "" }

    /// the installed voices of the language ("ru" matches "ru-RU")
    static func of(lang: String, in voices: [Voice]) -> [Voice] {
        let want = lang.lowercased().prefix(2)
        return voices.filter { $0.language.lowercased().prefix(while: { $0 != "-" && $0 != "_" }) == want }
    }

    /// the voice chosen on this device while it is installed, else the best one of the language; nil when there is none
    static func pick(lang: String, from voices: [Voice], chosen: String? = nil) -> Voice? {
        let all = of(lang: lang, in: voices)
        return all.first { $0.id == chosen } ?? all.max { $0.quality < $1.quality }
    }

    private static func key(_ lang: String) -> String { "phoneVoice.\(lang.lowercased().prefix(2))" }
    /// the voice chosen on this device, one per language
    static func chosen(lang: String, defaults: UserDefaults = .standard) -> String? { defaults.string(forKey: key(lang)) }
    static func choose(_ id: String, lang: String, defaults: UserDefaults = .standard) { defaults.set(id, forKey: key(lang)) }

    static func installed() -> [Voice] {
        AVSpeechSynthesisVoice.speechVoices()
            .filter { !$0.voiceTraits.contains(.isNoveltyVoice) && !$0.voiceTraits.contains(.isPersonalVoice) }
            .map { Voice(id: $0.identifier, language: $0.language, quality: $0.quality.rawValue, name: $0.name) }
    }

    /// one log line: which voices the phone has for the languages of the station
    static func summary(_ voices: [Voice]) -> String {
        ["ru", "uk"].map { l in "\(l)=\(pick(lang: l, from: voices).map { "\($0.id) q\($0.quality)" } ?? "NONE")" }.joined(separator: " ")
    }
}

/// The languages of the spoken summaries, in the order of the web page.
enum SummaryLang {
    static let codes = ["uk", "ru", "en", "lv", "et", "lt", "de", "sv"]

    static func hasServerVoice(_ lang: String, in voices: [VoicesInfo.Voice]) -> Bool { voices.contains { $0.lang == lang || $0.lang == "multi" } }

    /// only languages somebody can read: a server voice or a voice of this device; the one in use always stays
    static func offered(server: [VoicesInfo.Voice], installed: [PhoneVoice.Voice], current: String) -> [String] {
        codes.filter { $0 == current || hasServerVoice($0, in: server) || !PhoneVoice.of(lang: $0, in: installed).isEmpty }
            + (codes.contains(current) ? [] : [current])
    }

    /// the language in its own words, with a capital letter
    static func name(_ code: String) -> String {
        let own = Locale(identifier: code)
        guard let n = own.localizedString(forLanguageCode: code), let first = n.first else { return code.uppercased() }
        return String(first).uppercased(with: own) + n.dropFirst()
    }
}

/// The voice row: the server voices of the summary language, then the voices of the device.
struct VoiceMenu: Equatable {
    static let device = "device"
    static let devicePrefix = "device:"

    struct Item: Equatable, Identifiable { let id, name: String; var enhanced = false }
    let server, phone: [Item]
    /// the id of the voice that speaks now; "" when it is not known
    let selected: String

    /// nil: nothing to choose from (an older server, or no voice for the language)
    init?(server all: [VoicesInfo.Voice]?, defaultVoice: String?, voice: String?, lang: String?, installed: [PhoneVoice.Voice], chosen: String?) {
        guard let all, let lang else { return nil }
        let current = voice ?? defaultVoice
        // the voice in use stays in the list even when it speaks another language
        server = all.filter { $0.lang == lang || $0.lang == "multi" || $0.key == current }.map { Item(id: $0.key, name: $0.label) }
        phone = PhoneVoice.of(lang: lang, in: installed).sorted { ($1.quality, $0.name) < ($0.quality, $1.name) }
            .map { Item(id: Self.devicePrefix + $0.id, name: $0.name, enhanced: $0.quality > 1) }
        if server.isEmpty && phone.isEmpty { return nil }
        if current == Self.device {
            selected = PhoneVoice.pick(lang: lang, from: installed, chosen: chosen).map { Self.devicePrefix + $0.id } ?? ""
        } else {
            selected = server.contains { $0.id == current } ? current ?? "" : ""
        }
    }
}

struct VoiceNextResponse: Decodable {
    let messages: [VoiceMessage]
    /// true: another device claimed the two-channel mode; absent on an older server
    let takenOver: Bool?

    init(messages: [VoiceMessage], takenOver: Bool? = nil) {
        self.messages = messages
        self.takenOver = takenOver
    }
}

/// the calls the two channels make; Api is the real one, tests inject a mock
protocol VoiceTransport {
    func queue() async throws -> QueueInfo
    func voiceNext(device: String, wait: Int) async throws -> VoiceNextResponse
    /// POST voice/claim: this device is the one that plays now (404 on a server without it: ApiError.http(404))
    func voiceClaim(device: String) async throws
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

    /// an explicit user "play" (switch, lock screen, headset) wins over a yield, a stale one included, and over a dead player
    func userPlay() {
        let wasYielded = yielded
        if wasYielded { yielded = false; log("music: user play clears the yield") }
        let wasPaused = userPaused
        userPaused = false
        if !isLocal, player?.currentItem == nil {
            // nothing is loaded: read the queue again
            log("music: user play, nothing loaded, reading /queue")
            signature = ""
            Task { await refresh() }
        } else if !isLocal, case .relay = info, wasPaused || wasYielded {
            log("music: user play, reopening the relay at the live edge")
            signature = ""
            retryNeeded = true
            Task {
                await refresh()
                if signature.isEmpty, !userPaused, !yielded { player?.play() }
            }
        } else {
            player?.play()
            resumeParkedRetry()
            log("music: user play")
        }
        let c = MPNowPlayingInfoCenter.default()
        var np = c.nowPlayingInfo ?? [:]
        np[MPNowPlayingInfoPropertyPlaybackRate] = 1.0
        c.nowPlayingInfo = np
        c.playbackState = .playing
    }

    // MARK: Watchdog and diagnostics

    /// the current position of an item that is loaded
    var watchPosition: Double? {
        guard player?.currentItem != nil, let t = player?.currentTime().seconds, t.isFinite else { return nil }
        return t
    }

    var watchStatus: PlaybackWatchdog.Status {
        switch player?.timeControlStatus {
        case .playing: return .playing
        case .waitingToPlayAtSpecifiedRate: return .waiting
        default: return .paused
        }
    }

    /// something is loaded or the queue says there should be music
    var expectsItem: Bool {
        if player?.currentItem != nil { return true }
        if isLocal { return !tracks.isEmpty }
        switch info {
        case .none, .some(.silence): return false
        default: return true
        }
    }

    var sourceIsSilence: Bool {
        if isLocal { return tracks.isEmpty }
        if case .silence? = info { return true }
        return false
    }

    /// the relay retry is pending: the watchdog leaves it alone
    var retryPending: Bool { retryTask != nil }

    /// the phone file that plays and the second it is at, kept over a rebuild of the mode
    func localPosition() -> (key: String, position: Double)? {
        guard isLocal, let cur = localCurrent, let t = watchPosition, t > 1 else { return nil }
        return (cur.key, t)
    }
    var forcedResume: (key: String, position: Double)?

    func addDiag(to s: inout StateSnapshot) {
        let p = player
        s.add("item", p?.currentItem != nil ? 1 : 0)
        s.add("tc", "\(watchStatus.rawValue)/\(p?.reasonForWaitingToPlay.map { $0.rawValue.replacingOccurrences(of: "AVPlayerWaitingFor", with: "") } ?? "-")")
        s.add("mvol", String(format: "%.2f", volume))
        s.add("src", isLocal ? "phone" : info.map { $0.label.split(separator: " ").first.map(String.init) ?? "?" } ?? "none")
        s.add("retry", retryNeeded ? "need#\(retryAttempt)\(retryTask != nil ? "+timer" : "")" : "none")
        // for the gurgling sound: how much is buffered ahead, stalls and bitrates of the item (volatile, they move all the time)
        if let item = p?.currentItem {
            let now = item.currentTime().seconds
            let ahead = item.loadedTimeRanges.map { $0.timeRangeValue }
                .filter { $0.start.seconds <= now + 0.5 && $0.end.seconds >= now }
                .map { $0.end.seconds - now }.max() ?? 0
            s.add("ahead", String(format: "%.1fs", ahead.isFinite ? max(0, ahead) : 0), volatile: true)
            if let e = item.accessLog()?.events.last {
                s.add("stalls", e.numberOfStalls, volatile: true)
                s.add("obr", Int(e.observedBitrate.isFinite ? e.observedBitrate : 0), volatile: true)
                s.add("ibr", Int(e.indicatedBitrate.isFinite ? e.indicatedBitrate : 0), volatile: true)
            }
        }
    }

    /// re-open what plays: a server track with a fresh signed url at the same position, a phone file at the same position,
    /// a relay at the live edge
    func reopen(_ why: String) {
        let pos = watchPosition
        log("music: reopen (\(why)) at \(pos.map { String(Int($0)) } ?? "-") s")
        if isLocal { playLocalCurrent(startAt: pos); return }
        if case .relay = info {
            signature = ""
            retryNeeded = true
            Task { await refresh() }
            return
        }
        if !tracks.isEmpty {
            let gen = generation
            Task {
                await refresh()
                guard gen == generation else { return }
                playCurrent(startAt: pos)
            }
            return
        }
        signature = ""
        Task { await refresh() }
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

    private func playCurrent(startAt: Double? = nil) {
        guard !tracks.isEmpty, pos < order.count else { return }
        if isLocal { playLocalCurrent(startAt: startAt); return }
        let t = tracks[order[pos]]
        guard let url = URL(string: t.url) else { log("music: track \(t.id) has a bad url"); advance(1); return }
        log("music: track start \(pos + 1)/\(order.count) id=\(t.id.prefix(8)) \(t.title)\(startAt.map { " at \(Int($0)) s" } ?? "")")
        play(url: url, title: t.title, artist: t.artist, duration: t.durationSec, startAt: startAt)
        onNote?("\(t.artist.map { "\($0) — " } ?? "")\(t.title)")
    }

    // MARK: Player

    private func teardown() {
        statusObserver = nil
        if let o = endObserver { NotificationCenter.default.removeObserver(o); endObserver = nil }
        itemObservers.forEach { NotificationCenter.default.removeObserver($0) }
        itemObservers = []
    }

    private func play(url: URL, title: String, artist: String?, duration: Double?, startAt: Double? = nil) {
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
            // code and domain only: the comment of an entry can hold the url
            NotificationCenter.default.addObserver(forName: .AVPlayerItemNewErrorLogEntry, object: item, queue: .main) { [weak self, weak item] _ in
                let e = item?.errorLog()?.events.last
                let line = e.map { "music: item error log entry code=\($0.errorStatusCode) domain=\($0.errorDomain)" }
                Task { @MainActor in if let line { self?.log(line) } }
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
        if let startAt, startAt > 1 { player?.seek(to: CMTime(seconds: startAt, preferredTimescale: 600), completionHandler: { _ in }) }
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

    private func playLocalCurrent(startAt: Double? = nil) {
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
            var start = resume.position(for: url.path, duration: duration)
            if let startAt { start = startAt }
            if let f = forcedResume, f.key == url.path { start = f.position; forcedResume = nil }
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
    var holdKeys: [String] { holds.sorted() }
    var fifoCount: Int { fifo.count }
    var drainRunning: Bool { drainTask != nil }
    /// the message that plays now and when it began
    private(set) var currentClip: (id: String, since: Date)?
    private(set) var lastPlayedAt: Date?
    /// since when messages wait (nil: the queue is empty)
    private(set) var waitingSince: Date?
    private(set) var lastPollOk: Date?
    private var startedAt = Date()
    private var iterationAt = Date()
    private var pollRunning = false
    private var pollGen = 0
    private var noPollLogged = false
    /// POST voice/claim: pending until the server answered (200 or 404); a takenOver answer is believed only after that
    enum ClaimState: Equatable { case settled, pending }
    private(set) var claimState = ClaimState.settled
    private var claimFirst: Task<Bool, Never>?
    private var claimTask: Task<Void, Never>?
    private(set) var claimAttempts = 0
    private(set) var tookOver = false
    /// another device took the mode over: the owner stops everything (called once)
    var onTakenOver: (() -> Void)?
    static let claimWait: TimeInterval = 3
    static let claimRetrySteps: [TimeInterval] = [1, 2, 5, 10, 30]
    private let deadlineSleep: (TimeInterval) async -> Void
    private let playDeadline: (VoiceMessage) -> TimeInterval
    func hold(_ key: String, _ why: String) {
        guard holds.insert(key).inserted else { return }
        holdEpoch += 1
        log("voice: queue held (\(why))")
    }
    func release(_ key: String, _ why: String) {
        guard holds.remove(key) != nil else { return }
        log("voice: \(key) hold released (\(why))\(held ? ", still held" : "")")
        if !held {
            if !fifo.isEmpty { waitingSince = Date() }
            kick()
        }
    }
    private var known = Set<String>()
    private var knownOrder: [String] = []
    private var lastState: [String: String] = [:]
    private var reportQueue: [(id: String, state: String)] = []

    init(deviceId: String, transport: @escaping () -> VoiceTransport?, playback: VoicePlayback, log: @escaping (String) -> Void,
         wait: Int = 25, sleep: @escaping (TimeInterval) async -> Void = { try? await Task.sleep(nanoseconds: UInt64($0 * 1_000_000_000)) },
         deadlineSleep: @escaping (TimeInterval) async -> Void = { try? await Task.sleep(nanoseconds: UInt64($0 * 1_000_000_000)) },
         playDeadline: @escaping (VoiceMessage) -> TimeInterval = VoiceChannel.defaultDeadline) {
        self.deadlineSleep = deadlineSleep
        self.playDeadline = playDeadline
        self.deviceId = deviceId
        self.transport = transport
        self.playback = playback
        self.log = log
        self.wait = wait
        self.sleep = sleep
    }

    /// last resort for one message in drain: download 30 s + the clip (or the text read aloud) + 15 s
    nonisolated static func defaultDeadline(_ m: VoiceMessage) -> TimeInterval {
        30 + (m.durationSec ?? Double(m.fallbackText.count) * 0.15 + 10) + 15
    }

    /// `claim`: a person started the mode, so this device tells the server it is the one that plays now
    func start(claim: Bool = false) {
        guard pollTask == nil else { return }
        log("voice: two-channel mode ON device=\(deviceId.prefix(8)) claim=\(claim)")
        startedAt = Date()
        tookOver = false
        if claim { startClaim() }
        launchPoll()
    }

    private func startClaim() {
        claimState = .pending
        claimAttempts = 0
        let first = Task { [weak self] in await self?.claimAttempt() ?? true }
        claimFirst = first
        claimTask = Task { [weak self] in
            var resolved = await first.value
            var failures = 0
            while !resolved, !Task.isCancelled {
                guard let self else { return }
                await self.sleep(Self.claimRetrySteps[min(failures, Self.claimRetrySteps.count - 1)])
                failures += 1
                guard !Task.isCancelled else { return }
                resolved = await self.claimAttempt()
            }
        }
    }

    /// true when the server answered (200 or 404) and nothing more is to be done
    private func claimAttempt() async -> Bool {
        guard let t = transport() else { log("voice: claim: not signed in"); return false }
        claimAttempts += 1
        do {
            try await t.voiceClaim(device: deviceId)
            if Task.isCancelled { return true }
            claimState = .settled
            log("voice: claim ok")
            return true
        } catch ApiError.http(404) {
            if Task.isCancelled { return true }
            claimState = .settled
            log("voice: claim: server has no claim (404), playing as before")
            return true
        } catch {
            if Task.isCancelled { return true }
            log("voice: claim FAILED \(error), retrying")
            return false
        }
    }

    private func launchPoll() {
        pollGen += 1
        let g = pollGen
        pollRunning = true
        iterationAt = Date()
        pollTask = Task { [weak self] in await self?.pollLoop(g) }
    }

    /// cancels the poll (a hanging request included) and starts a new one at once
    func restartPoll(_ why: String) {
        guard pollTask != nil else { return }
        log("voice: restarting the poll (\(why))")
        pollTask?.cancel()
        launchPoll()
    }

    /// seconds since the last poll that completed (since the start when none did)
    func pollAge(_ now: Date = Date()) -> TimeInterval { now.timeIntervalSince(lastPollOk ?? startedAt) }

    /// back in the foreground: a poll that is old is dropped and made again at once
    func pollNow(olderThan limit: TimeInterval, now: Date = Date()) {
        let age = pollAge(now)
        if age > limit { restartPoll("last poll ok \(Int(age)) s ago") }
    }

    /// once a second: a dead or stuck poll is restarted, a long silence is logged, a queue that waits without a hold is kicked
    func supervise(now: Date = Date()) {
        guard pollTask != nil else { return }
        if !pollRunning { restartPoll("poll task ended") }
        else if now.timeIntervalSince(iterationAt) > Double(wait) + 25 { restartPoll("poll stuck \(Int(now.timeIntervalSince(iterationAt))) s") }
        let age = pollAge(now)
        if age > 60 {
            if !noPollLogged { noPollLogged = true; log("voice: no poll completed for \(Int(age)) s") }
        } else { noPollLogged = false }
        if !fifo.isEmpty, !held, drainTask == nil { log("voice: queue waits and no drain runs, kicking"); kick() }
    }

    /// the returned task ends when DELETE voice/device has finished (sign-out waits for it)
    @discardableResult
    func stop() -> Task<Void, Never>? {
        guard pollTask != nil else { return nil }
        pollTask?.cancel()
        pollTask = nil
        claimTask?.cancel()
        claimTask = nil
        claimFirst = nil
        claimState = .settled
        drainTask?.cancel()
        drainTask = nil
        drainId += 1
        fifo = []
        waitingSince = nil
        currentClip = nil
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

    private func pollLoop(_ g: Int) async {
        defer { if g == pollGen { pollRunning = false } }
        var backoff = VoiceBackoff()
        var last: Date?
        // the claim goes first when the server answers fast: a displaced device must not be told takenOver from its old state
        if claimState == .pending, let first = claimFirst {
            _ = await withDeadline(Self.claimWait, sleep: deadlineSleep) { await first.value }
            if Task.isCancelled || g != pollGen { return }
        }
        while !Task.isCancelled, g == pollGen {
            iterationAt = Date()
            guard let t = transport() else { log("voice: poll: not signed in"); await sleep(5); continue }
            let began = Date()
            let gap = last.map { String(format: "gap=%.1fs", began.timeIntervalSince($0)) } ?? "gap=-"
            last = began
            do {
                let answer = try await t.voiceNext(device: deviceId, wait: wait)
                if Task.isCancelled || g != pollGen { return }
                backoff.reset()
                lastPollOk = Date()
                if answer.takenOver == true {
                    if claimState == .pending {
                        log("voice: poll says takenOver while the claim is not confirmed, ignoring \(gap)")
                        await sleep(1)
                        continue
                    }
                    guard !tookOver else { return }
                    tookOver = true
                    log("voice: poll says takenOver: another device plays now")
                    onTakenOver?()
                    return
                }
                let msgs = answer.messages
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
            if fifo.isEmpty { waitingSince = Date() }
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
            currentClip = (m.id, Date())
            let result = await withDeadline(playDeadline(m), sleep: deadlineSleep) { [playback] in
                await playback.play(m) { [weak self] in
                    guard let self, !startedSent else { return }
                    startedSent = true
                    self.report(m.id, "started")
                }
            }
            currentClip = nil
            if Task.isCancelled { break }
            guard let ok = result else {
                // the playback never came back (a lost delegate callback): cut it, report, go on with the queue
                log("voice: \(m.id.prefix(8)) playback hung, cut after \(Int(playDeadline(m))) s")
                playback.cancel()
                report(m.id, "failed")
                if fifo.isEmpty { waitingSince = nil }
                continue
            }
            if ok { lastPlayedAt = Date() }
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
        if fifo.isEmpty { waitingSince = nil }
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
    /// the session is activated again before a clip that stopped without a callback is retried
    var reactivate: () -> Void = {}
    /// the synthesizer was used: the output buffer is asked for again
    var synthUsed: () -> Void = {}
    /// the language of the spoken summaries (settings.lang); nil: unknown, the phone's language is used
    var lang: () -> String? = { nil }
    /// the clip that plays now and where it is (diagnostics)
    var clipPosition: Double? { audio?.currentTime }
    /// the «Голос» slider, 0...1
    var volume: Float = 1 { didSet { audio?.volume = volume } }
    /// -1 left ear only, 0 both, 1 right ear only
    var pan: Float = 0 { didSet { audio?.pan = pan } }
    private var audio: AVAudioPlayer?
    private var synth = AVSpeechSynthesizer()
    private var finish: CheckedContinuation<Bool, Never>?
    private var onSpeechStart: (() -> Void)?
    /// bumped by cancel(): a message that was still loading when it happened makes no sound
    private var generation = 0
    /// the clip is being downloaded, no sound yet
    private(set) var loading = false
    private var synthStarted = false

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
                let fetched: Result<Data, Error>? = await withDeadline(30) {
                    do { return .success(try await t.voiceAudio(path: path)) } catch { return .failure(error) }
                }
                guard let fetched else { throw ApiError.bad }
                let data = try fetched.get()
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
            let watch = Task { @MainActor [weak self] in await self?.watch(clip, gen: gen) }
            let ok = await withCheckedContinuation { (c: CheckedContinuation<Bool, Never>) in
                finish = c
                if clip.play() { once() } else { finish = nil; c.resume(returning: false) }
            }
            watch.cancel()
            audio = nil
            if ok || sent { return ok }
            if Task.isCancelled || gen != generation { return false }
            log("voice: clip did not start, falling back to on-device speech")
        } else {
            log("voice: FALLBACK on-device speech \(m.id.prefix(8))")
        }
        let u = AVSpeechUtterance(string: m.fallbackText)
        u.volume = volume
        // the synthesizer has no pan: it is given the one channel of the output instead (nil: all of them)
        let ear = pan < 0 ? kAudioChannelLabel_Left : kAudioChannelLabel_Right
        let channel = pan == 0 ? nil : AVAudioSession.sharedInstance().currentRoute.outputs.first?.channels?.first { $0.channelLabel == ear }
        synth.outputChannels = channel.map { [$0] }
        let want = lang() ?? Locale.preferredLanguages.first ?? "en-US"
        if let v = PhoneVoice.pick(lang: want, from: PhoneVoice.installed(), chosen: PhoneVoice.chosen(lang: want)) {
            u.voice = AVSpeechSynthesisVoice(identifier: v.id)
            log("voice: phone voice \(v.id) for \(want) spokenText=\(m.spokenText != nil)")
        } else {
            log("voice: NO phone voice for \(want), the system default reads")
        }
        synthStarted = false
        onSpeechStart = { [weak self] in self?.synthStarted = true; once() }
        // the synthesizer must start within 5 s and finish within a time by the text length
        let synthWatch = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 5_000_000_000)
            guard let self, !Task.isCancelled, self.finish != nil, !self.synthStarted else { return }
            self.log("voice: speech did not start in 5 s, cut")
            self.synth.stopSpeaking(at: .immediate)
            self.resume(false)
        }
        let overall = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: UInt64((10 + Double(m.fallbackText.count) * 0.15) * 1_000_000_000))
            guard let self, !Task.isCancelled, self.finish != nil else { return }
            self.log("voice: speech took too long, cut")
            self.synth.stopSpeaking(at: .immediate)
            self.resume(false)
        }
        let ok = await withCheckedContinuation { (c: CheckedContinuation<Bool, Never>) in
            finish = c
            synth.speak(u)
        }
        synthWatch.cancel()
        overall.cancel()
        onSpeechStart = nil
        // the synthesizer leaves the output with a 6 ms buffer for as long as it lives; the clips after it sound choppy
        synth.delegate = nil
        synth = AVSpeechSynthesizer()
        synth.delegate = self
        synthUsed()
        if ok { once() }
        return ok
    }

    /// The system can stop the player without a delegate callback (session deactivated, interruption, media reset): once a second
    /// the clip is checked. Not playing or no progress for 3 s, or past its length + 5 s: it is restarted once from the start after
    /// the session is activated again; the second time the message is reported failed. The queue goes on.
    private func watch(_ clip: AVAudioPlayer, gen: Int) async {
        var lastTime = clip.currentTime
        var stuck = 0
        var retried = false
        var began = Date()
        while !Task.isCancelled {
            try? await Task.sleep(nanoseconds: 1_000_000_000)
            guard !Task.isCancelled, finish != nil, gen == generation, audio === clip else { return }
            if !clip.isPlaying, clip.currentTime >= clip.duration - 0.15 {
                log("voice: clip ended without a callback")
                resume(true)
                return
            }
            if clip.isPlaying && clip.currentTime > lastTime + 0.05 { lastTime = clip.currentTime; stuck = 0 } else { stuck += 1 }
            let late = Date().timeIntervalSince(began) > clip.duration + 5
            guard stuck >= 3 || late else { continue }
            log("voice: clip hung (playing=\(clip.isPlaying) t=\(String(format: "%.1f", clip.currentTime))/\(String(format: "%.1f", clip.duration)) late=\(late))")
            clip.stop()
            if retried { resume(false); return }
            retried = true
            reactivate()
            clip.currentTime = 0
            if clip.play() {
                log("voice: clip restarted from the start")
                lastTime = 0; stuck = 0; began = Date()
            } else {
                resume(false)
                return
            }
        }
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
