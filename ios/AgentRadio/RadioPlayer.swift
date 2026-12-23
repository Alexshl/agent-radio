import AVFoundation
import MediaPlayer
import UIKit

/// Plays the live stream and always resumes by reconnecting fresh (never from an old buffer).
/// Decisions come from `PlaybackPolicy`; this class only performs them.
@MainActor
final class RadioPlayer: NSObject, ObservableObject {
    @Published private(set) var wantsPlaying = false
    @Published private(set) var isPlaying = false
    @Published private(set) var trackTitle: String?
    @Published private(set) var streamURL: URL?

    let log = EventLog(file: LogFile.shared)

    // MARK: stream quality (docs/stream-quality.md): auto | high | low
    enum Quality: String, CaseIterable { case auto, high, low }
    @Published var quality: Quality = Quality(rawValue: UserDefaults.standard.string(forKey: "stream-quality") ?? "") ?? .auto {
        didSet {
            UserDefaults.standard.set(quality.rawValue, forKey: "stream-quality")
            log.add("quality \(quality.rawValue)")
            log.add("ui: quality \(quality.rawValue)")
            // the auto state belongs to the auto setting only
            auto.clear()
            autoLight = false
            recoverTask?.cancel()
            recoverTask = nil
            if wantsPlaying { startFresh("quality changed") }
        }
    }
    /// the light stream; nil when the server has none
    var loURL: URL?
    /// auto mode is on the light stream now
    @Published private(set) var autoLight = false
    @Published private(set) var playingLight = false
    private var auto = AutoQuality()
    private var recoverTask: Task<Void, Never>?

    /// the start of a reconnect episode; 2 within 60 s move auto to the light stream
    private func registerDrop() {
        if auto.registerDrop(at: Date(), canGoLight: quality == .auto && loURL != nil) {
            autoLight = true
            log.add("auto: switching to the light stream")
        }
        // every drop on the light stream postpones the way back
        armRecover()
    }

    /// auto, on the light stream: after 5 quiet minutes the main stream is opened again (a normal fresh start)
    private func armRecover() {
        recoverTask?.cancel()
        recoverTask = nil
        guard quality == .auto, auto.light else { return }
        let wait = auto.recoverDelay(at: Date())
        recoverTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(wait * 1_000_000_000))
            guard !Task.isCancelled else { return }
            self?.recoverFired()
        }
    }

    private func recoverFired() {
        recoverTask = nil
        guard quality == .auto, auto.light else { return }
        guard auto.recoverDue(at: Date()) else { armRecover(); return }
        // not playing: the next start decides, chooseURL sees the quiet time
        guard wantsPlaying else { return }
        startFresh("auto: quiet time over")
    }

    private func chooseURL(_ base: URL) -> URL {
        guard let lo = loURL else { playingLight = false; return base }
        if quality == .auto, auto.recoverDue(at: Date()) {
            auto.clear()
            autoLight = false
            recoverTask?.cancel()
            recoverTask = nil
            log.add("auto: 5 quiet minutes, back to the main stream")
        }
        let light = quality == .low || (quality == .auto && autoLight)
        playingLight = light
        return light ? lo : base
    }

    static let keychainAccount = "stream-url"
    private static let stuckWaitingSeconds: UInt64 = 10

    private var player = AVPlayer()
    private var item: AVPlayerItem?
    private var timeControlObservation: NSKeyValueObservation?
    private var itemStatusObservation: NSKeyValueObservation?
    private var itemObservers: [NSObjectProtocol] = []
    private var observers: [NSObjectProtocol] = []
    private var retryTask: Task<Void, Never>?
    private var watchdogTask: Task<Void, Never>?
    private var attempt = 0
    /// Keeps the app running in the background while it reconnects, so retries are not frozen until it is opened.
    private var backgroundTask: UIBackgroundTaskIdentifier = .invalid
    private var startedAt: Date?

    override init() {
        super.init()
        if let saved = Keychain.load(account: Self.keychainAccount) {
            streamURL = StreamLink.parse(saved)
        }
        configurePlayer()
        registerNotifications()
        registerRemoteCommands()
        log.add("app started")
    }

    // MARK: - Public API

    func play() { apply(.userPlay) }
    func stop() { apply(.userStop) }
    func toggle() { wantsPlaying ? stop() : play() }

    /// Returns false when `raw` is not an http(s) URL.
    @discardableResult
    func saveURL(_ raw: String) -> Bool {
        guard let url = StreamLink.parse(raw) else { return false }
        Keychain.save(url.absoluteString, account: Self.keychainAccount)
        streamURL = url
        log.add("stream url saved, host=\(url.host ?? "?")")
        if wantsPlaying { startFresh("url changed") }
        return true
    }

    func clearURL() {
        apply(.userStop)
        Keychain.delete(account: Self.keychainAccount)
        streamURL = nil
        loURL = nil
        log.add("stream url removed")
    }

    // MARK: - Event handling

    private func apply(_ event: PlaybackEvent) {
        let action = PlaybackPolicy.decide(event, wantsPlaying: wantsPlaying)
        wantsPlaying = PlaybackPolicy.wantsPlaying(after: event, current: wantsPlaying)
        switch action {
        case .none:
            break
        case .stopItem:
            // Pause only: dropping the item leaves the app silent, and iOS then suspends it,
            // so the .ended notification and the retries would wait until the app is opened.
            cancelTimers()
            player.pause()
            if wantsPlaying { holdBackground("interruption") }
        case .stopAll:
            cancelTimers()
            recoverTask?.cancel()
            recoverTask = nil
            teardownItem()
            attempt = 0
            releaseBackground()
            // two-channel mode owns the session: headphones out or a stray stop must not switch it off
            if !Self.remoteSuppressed { try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation) }
        case .startFresh:
            startFresh("\(event)")
        case .rebuildAndStart:
            cancelTimers()
            teardownItem()
            player = AVPlayer()
            configurePlayer()
            startFresh("media services reset")
        }
        updateNowPlaying()
    }

    private func startFresh(_ reason: String) {
        retryTask?.cancel()
        retryTask = nil
        guard wantsPlaying, let base = streamURL else { releaseBackground(); return }
        // the two-channel player owns the audio session and the stray start is undone by it
        guard !Self.remoteSuppressed else { log.add("start (\(reason)) ignored: two-channel mode"); return }
        holdBackground(reason)
        do {
            try activateSession()
            log.add("session active (\(reason))")
        } catch {
            log.add("session activation failed (\(reason)): \(error.localizedDescription)")
            scheduleRetry("activation failed", quick: true)
            return
        }
        teardownItem()

        let newItem = AVPlayerItem(url: StreamLink.fresh(chooseURL(base)))
        if quality == .auto, auto.light, recoverTask == nil { armRecover() }
        newItem.preferredForwardBufferDuration = 2
        let output = AVPlayerItemMetadataOutput(identifiers: nil)
        output.setDelegate(self, queue: .main)
        newItem.add(output)

        itemStatusObservation = newItem.observe(\.status, options: [.new]) { [weak self] observed, _ in
            Task { @MainActor in self?.itemStatusChanged(observed) }
        }
        let center = NotificationCenter.default
        let names: [(Notification.Name, String)] = [
            (.AVPlayerItemFailedToPlayToEndTime, "failed to play to end"),
            (.AVPlayerItemPlaybackStalled, "playback stalled"),
            (.AVPlayerItemDidPlayToEndTime, "stream ended"),
        ]
        itemObservers = names.map { name, label in
            center.addObserver(forName: name, object: newItem, queue: .main) { [weak self] note in
                let error = (note.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey] as? NSError)?.localizedDescription
                Task { @MainActor in self?.itemProblem(label, detail: error) }
            }
        }

        item = newItem
        trackTitle = nil
        player.replaceCurrentItem(with: newItem)
        player.play()
        startedAt = Date()
        log.add("start fresh (\(reason)), host=\(base.host ?? "?"), \(playingLight ? "light" : "main"), attempt=\(attempt)")
    }

    private func teardownItem() {
        itemStatusObservation = nil
        itemObservers.forEach { NotificationCenter.default.removeObserver($0) }
        itemObservers = []
        player.replaceCurrentItem(with: nil)
        item = nil
    }

    private func cancelTimers() {
        retryTask?.cancel()
        retryTask = nil
        watchdogTask?.cancel()
        watchdogTask = nil
    }

    private func scheduleRetry(_ reason: String, quick: Bool = false) {
        guard wantsPlaying else { releaseBackground(); return }
        retryTask?.cancel()
        if attempt == 0 && !quick { registerDrop() }
        // a phone call can hold the session for a moment after it ends: retry activation every 0.5-1 s first
        let delay = quick && attempt < 8 ? (attempt < 2 ? 0.5 : 1.0) : PlaybackPolicy.backoff(attempt: attempt)
        attempt += 1
        log.add("retry in \(delay)s (\(reason))")
        retryTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
            guard !Task.isCancelled else { return }
            self?.startFresh("retry: \(reason)")
        }
    }

    /// buffer ahead and what the access log saw, for the diagnostics
    private var netInfo: String {
        guard let item else { return "no item" }
        let ahead = item.loadedTimeRanges.last.map { r -> Double in
            let e = CMTimeGetSeconds(CMTimeRangeGetEnd(r.timeRangeValue)); return e - CMTimeGetSeconds(item.currentTime())
        } ?? 0
        let ev = item.accessLog()?.events.last
        return String(format: "ahead=%.1fs stalls=%d observed=%.0fkbps bytes=%lld", ahead, ev?.numberOfStalls ?? -1,
                      (ev?.observedBitrate ?? 0) / 1000, ev?.numberOfBytesTransferred ?? -1)
    }

    private func itemProblem(_ label: String, detail: String?) {
        log.add("\(label)\(detail.map { ": \($0)" } ?? ""), \(netInfo)")
        if wantsPlaying { scheduleRetry(label) }
    }

    private func itemStatusChanged(_ observed: AVPlayerItem) {
        guard observed === item else { return }
        if observed.status == .failed {
            itemProblem("item failed", detail: observed.error?.localizedDescription)
        }
    }

    // MARK: - Player and session

    private func configurePlayer() {
        player.automaticallyWaitsToMinimizeStalling = true
        timeControlObservation = player.observe(\.timeControlStatus, options: [.new]) { [weak self] _, _ in
            Task { @MainActor in self?.timeControlChanged() }
        }
    }

    private func holdBackground(_ reason: String) {
        guard backgroundTask == .invalid else { return }
        backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "radio-reconnect") { [weak self] in
            Task { @MainActor in
                self?.log.add("background time expired")
                self?.releaseBackground()
            }
        }
        log.add("background hold (\(reason))")
    }

    private func releaseBackground() {
        guard backgroundTask != .invalid else { return }
        UIApplication.shared.endBackgroundTask(backgroundTask)
        backgroundTask = .invalid
    }

    private func activateSession() throws {
        let session = AVAudioSession.sharedInstance()
        // a voice reply is being recorded: keep the recording category, the radio plays through it
        if ReplyAudio.recording { try session.setActive(true); return }
        try session.setCategory(.playback, mode: .default, policy: .longFormAudio, options: [])
        try session.setActive(true)
    }

    private func timeControlChanged() {
        let status = player.timeControlStatus
        isPlaying = status == .playing
        watchdogTask?.cancel()
        watchdogTask = nil
        if status == .playing {
            if let startedAt {
                log.add(String(format: "playing after %.1fs", Date().timeIntervalSince(startedAt)))
                self.startedAt = nil
            }
            attempt = 0
            releaseBackground()
        } else if status == .waitingToPlayAtSpecifiedRate && wantsPlaying {
            watchdogTask = Task { [weak self] in
                try? await Task.sleep(nanoseconds: Self.stuckWaitingSeconds * 1_000_000_000)
                guard !Task.isCancelled, let self else { return }
                if self.wantsPlaying && self.player.timeControlStatus == .waitingToPlayAtSpecifiedRate {
                    self.log.add("stuck waiting > \(Self.stuckWaitingSeconds)s, \(self.netInfo), reason=\(self.player.reasonForWaitingToPlay?.rawValue ?? "-")")
                    self.scheduleRetry("stuck waiting")
                }
            }
        }
        updateNowPlaying()
    }

    // MARK: - Notifications

    private func observe(_ name: Notification.Name, _ handler: @escaping @MainActor (Notification) -> Void) {
        let token = NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { note in
            Task { @MainActor in handler(note) }
        }
        observers.append(token)
    }

    private func registerNotifications() {
        observe(AVAudioSession.interruptionNotification) { [weak self] in self?.handleInterruption($0) }
        observe(AVAudioSession.routeChangeNotification) { [weak self] in self?.handleRouteChange($0) }
        observe(AVAudioSession.mediaServicesWereResetNotification) { [weak self] _ in
            self?.log.add("media services were reset")
            self?.apply(.mediaServicesReset)
        }
        observe(UIApplication.willEnterForegroundNotification) { [weak self] _ in
            guard let self else { return }
            let live = self.player.currentItem != nil && self.player.timeControlStatus != .paused
            self.log.add("foreground, wantsPlaying=\(self.wantsPlaying), live=\(live)")
            self.apply(.enteredForeground(isPlaying: live))
        }
        // TODO(iOS 26+): if Apple ships newer interruption-lifecycle notifications (for example a
        // resumption recommendation), handle them here behind #available. The exact API names are
        // unverified, so nothing is invented. Dictation behaviour is visible in the in-app log.
    }

    private func handleInterruption(_ note: Notification) {
        let info = note.userInfo
        guard let typeRaw = info?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: typeRaw) else { return }
        let reasonRaw = info?[AVAudioSessionInterruptionReasonKey] as? UInt
        let reason = reasonRaw.map { "reason=\($0)" } ?? "reason=none"
        switch type {
        case .began:
            log.add("interruption began, \(reason)")
            apply(.interruptionBegan)
        case .ended:
            let optionsRaw = info?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
            let shouldResume = AVAudioSession.InterruptionOptions(rawValue: optionsRaw).contains(.shouldResume)
            log.add("interruption ended, options=\(optionsRaw), shouldResume=\(shouldResume), \(reason)")
            apply(.interruptionEnded(shouldResume: shouldResume))
        @unknown default:
            log.add("interruption unknown type \(typeRaw)")
        }
    }

    private func handleRouteChange(_ note: Notification) {
        let raw = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt
        let reason = raw.flatMap { AVAudioSession.RouteChangeReason(rawValue: $0) }
        let route = AVAudioSession.sharedInstance().currentRoute
        let outputs = route.outputs.map { $0.portType.rawValue }
        let previous = (note.userInfo?[AVAudioSessionRouteChangePreviousRouteKey] as? AVAudioSessionRouteDescription)?.outputs.map { $0.portType.rawValue } ?? []
        log.add("route change reason=\(raw.map(String.init) ?? "?"), outputs=\(outputs), inputs=\(route.inputs.map { $0.portType.rawValue }), previous=\(previous), app=\(DiagMonitor.appState)")
        if reason == .oldDeviceUnavailable {
            // two-channel mode handles the headphones itself (voice held, music switched off) and keeps its session
            if Self.remoteSuppressed { log.add("route lost: left to two-channel mode"); return }
            apply(.routeOldDeviceUnavailable)
        }
    }

    // MARK: - Lock screen and Control Center

    /// set while the two-channel mode is active, it handles the headset buttons itself
    static var remoteSuppressed = false

    private func registerRemoteCommands() {
        let commands = MPRemoteCommandCenter.shared()
        commands.playCommand.addTarget { [weak self] _ in
            Task { @MainActor in
                self?.log.add("remote command play stream=\(!Self.remoteSuppressed)")
                if !Self.remoteSuppressed { self?.play() }
            }
            return .success
        }
        commands.pauseCommand.addTarget { [weak self] _ in
            Task { @MainActor in
                self?.log.add("remote command pause stream=\(!Self.remoteSuppressed)")
                if !Self.remoteSuppressed { self?.stop() }
            }
            return .success
        }
        commands.togglePlayPauseCommand.addTarget { [weak self] _ in
            Task { @MainActor in
                self?.log.add("remote command togglePlayPause stream=\(!Self.remoteSuppressed)")
                if !Self.remoteSuppressed { self?.toggle() }
            }
            return .success
        }
    }

    /// the "state:" line of the mixed stream mode
    func snapshot() -> StateSnapshot {
        var s = StateSnapshot()
        let a = AVAudioSession.sharedInstance()
        s.add("mode", "stream")
        s.add("wants", wantsPlaying ? 1 : 0)
        s.add("playing", isPlaying ? 1 : 0)
        s.add("item", player.currentItem != nil ? 1 : 0)
        s.add("tc", "\(player.timeControlStatus.rawValue)/\(player.reasonForWaitingToPlay?.rawValue ?? "-")")
        s.add("attempt", attempt)
        s.add("retry", retryTask != nil ? 1 : 0)
        s.add("light", playingLight ? 1 : 0)
        s.add("quality", quality.rawValue)
        s.add("hint", a.secondaryAudioShouldBeSilencedHint ? 1 : 0)
        s.add("otherAudio", a.isOtherAudioPlaying ? 1 : 0)
        s.add("route", a.currentRoute.outputs.map { $0.portType.rawValue })
        s.add("app", DiagMonitor.appState)
        s.add("sysVol", String(format: "%.2f", a.outputVolume))
        s.add("net", NetworkMonitor.shared.online ? "up" : "down")
        return s
    }

    private func updateNowPlaying() {
        let center = MPNowPlayingInfoCenter.default()
        // the two-channel mode owns Now Playing then
        if Self.remoteSuppressed { return }
        guard wantsPlaying else {
            center.nowPlayingInfo = nil
            center.playbackState = .stopped
            return
        }
        center.nowPlayingInfo = [
            MPMediaItemPropertyTitle: trackTitle ?? "agent-radio",
            MPMediaItemPropertyArtist: "agent-radio",
            MPNowPlayingInfoPropertyIsLiveStream: true,
            MPNowPlayingInfoPropertyPlaybackRate: isPlaying ? 1.0 : 0.0,
        ]
        center.playbackState = isPlaying ? .playing : .paused
    }

    private func setTitle(from items: [AVMetadataItem]) async {
        let preferred = items.first { $0.commonKey == .commonKeyTitle } ?? items.first
        guard let preferred, let value = try? await preferred.load(.stringValue), !value.isEmpty else { return }
        trackTitle = value
        log.add("metadata title: \(value)")
        updateNowPlaying()
    }
}

extension RadioPlayer: AVPlayerItemMetadataOutputPushDelegate {
    nonisolated func metadataOutput(_ output: AVPlayerItemMetadataOutput,
                                    didOutputTimedMetadataGroups groups: [AVTimedMetadataGroup],
                                    from track: AVPlayerItemTrack?) {
        let items = groups.flatMap { $0.items }
        guard !items.isEmpty else { return }
        Task { @MainActor in await self.setTitle(from: items) }
    }
}
