import AVFoundation
import Combine
import CallKit
import MediaPlayer
import UIKit

/// "Режим відтворення": the mixed /stream or two channels (music straight from /queue + voice from /voice/next)
enum PlaybackMode: String, CaseIterable {
    case stream
    case twoChannels

    static let key = "playback-mode"

    private static let movedKey = "playback-mode-moved-to-two-channels"

    /// Two channels by default: the new server has no /stream (410). A saved .stream is moved once; a later choice stays.
    static func load(_ defaults: UserDefaults = .standard) -> PlaybackMode {
        if !defaults.bool(forKey: movedKey) {
            defaults.set(true, forKey: movedKey)
            PlaybackMode.twoChannels.save(defaults)
        }
        return defaults.string(forKey: key).flatMap(PlaybackMode.init(rawValue:)) ?? .twoChannels
    }

    func save(_ defaults: UserDefaults = .standard) { defaults.set(rawValue, forKey: Self.key) }
}

/// Where the voice goes while no music plays.
enum VoiceEar: String, CaseIterable {
    case both, left, right

    /// -1 left, 0 both, 1 right; the phone's own speaker has no ears, there one side would only be quieter
    func pan(musicPlaying: Bool, onSpeaker: Bool) -> Float {
        if musicPlaying || onSpeaker { return 0 }
        switch self {
        case .both: return 0
        case .left: return -1
        case .right: return 1
        }
    }
}

/// Two-channel playback: the music plays straight on the device (GET /queue), the voice comes from the /voice/next long poll
/// and is played over it with a duck. The mixed /stream is not opened. Log lines are prefixed "2ch:" and go to player.log.
@MainActor
final class TwoChannelPlayer: ObservableObject {
    @Published private(set) var isActive = false
    @Published private(set) var speaking = false
    @Published private(set) var note: String?
    /// the language of the spoken summaries, from the station settings
    var summaryLang: () -> String? = { nil }
    /// another device took the two-channel mode over and this one stopped by itself; until the user starts again
    @Published private(set) var takenOver = false
    /// switching while playing stops one player and starts the other
    @Published var mode: PlaybackMode {
        didSet {
            guard mode != oldValue else { return }
            mode.save(defaults)
            log("mode \(mode.rawValue)")
            ui("mode \(mode.rawValue)")
            switch mode {
            case .twoChannels: if radio.wantsPlaying { radio.stop(); start(claim: true) }
            case .stream: if isActive { stop(); radio.play() }
            }
        }
    }

    private static let duckVolume: Float = 0.12
    var cancellablesForApp = Set<AnyCancellable>()

    // MARK: Switch and levels of this device
    // Both channels are played here, so the switch and the sliders belong to this phone; the station's own settings are for /stream.

    /// the only on/off of the music: the «Музика» switch, the lock screen, the headset and headphones-out all set it
    @Published private(set) var musicOn: Bool
    /// slider positions, 0...1
    @Published private(set) var musicLevel: Double
    @Published private(set) var voiceLevel: Double
    private static let musicOnKey = "two-channel-music-on"
    private static let musicLevelKey = "two-channel-music-level"
    private static let voiceLevelKey = "two-channel-voice-level"

    /// which ear hears the voice while no music plays; the other stays open for the surroundings
    @Published var voiceEar: VoiceEar {
        didSet {
            guard voiceEar != oldValue else { return }
            defaults.set(voiceEar.rawValue, forKey: Self.voiceEarKey)
            log("voice ear \(voiceEar.rawValue)")
            ui("ear \(voiceEar.rawValue)")
            updateVoicePan()
        }
    }
    private static let voiceEarKey = "two-channel-voice-ear"

    /// decided when a message starts and when the music is switched during it
    private func updateVoicePan() {
        guard let music = musicChannel else { return }
        // music of another app counts as well: the voice goes over it in both ears
        let playing = (music.isPlaying && !music.userPaused) || music.yielded
        let speaker = AVAudioSession.sharedInstance().currentRoute.outputs.allSatisfy { $0.portType == .builtInSpeaker }
        voicePlayback?.pan = voiceEar.pan(musicPlaying: playing, onSpeaker: speaker)
    }

    /// a slider moves evenly to the ear when the gain is the square of its position
    static func gain(_ level: Double) -> Float { Float(level * level) }
    private var musicBase: Float { Self.gain(musicLevel) }
    private var voiceBase: Float { Self.gain(voiceLevel) }

    static func bases(musicDb: Double, voiceDb: Double) -> (music: Float, voice: Float) {
        let m = pow(10, musicDb / 20), v = pow(10, voiceDb / 20)
        let top = max(m, v, 1)
        return (Float(m / top), Float(v / top))
    }

    /// The user's switch, lock screen, headset or headphones-out. Turning it on always wins: a stale hold and yield are cleared
    /// (not during a call), the session is activated again, the keep-alive restarted, the music played.
    func setMusicOn(_ on: Bool, _ why: String) {
        if on { voiceChannel?.release("route", why) }
        let changed = on != musicOn
        if changed {
            musicOn = on
            defaults.set(on, forKey: Self.musicOnKey)
            log("music switch \(on ? "on" : "off") (\(why))")
        }
        if on {
            if !userTakesOver(why) { musicChannel?.setUserPaused(false) }
        } else if changed {
            musicChannel?.setUserPaused(true)
            afterMusicOff(why)
        }
        if changed { updateVoicePan() }
    }

    func setMusicLevel(_ level: Double, fromUI: Bool = true) {
        musicLevel = min(max(level, 0), 1)
        defaults.set(musicLevel, forKey: Self.musicLevelKey)
        musicChannel?.setVolume(speaking ? musicBase * Self.duckVolume : musicBase)
        if fromUI { logSlider("music", musicLevel) }
    }

    func setVoiceLevel(_ level: Double, fromUI: Bool = true) {
        voiceLevel = min(max(level, 0), 1)
        defaults.set(voiceLevel, forKey: Self.voiceLevelKey)
        voicePlayback?.volume = voiceBase
        if fromUI { logSlider("voice", voiceLevel) }
    }

    /// a slider is logged once it stops moving for 1 s
    private var sliderLogs: [String: Task<Void, Never>] = [:]
    private func logSlider(_ name: String, _ value: Double) {
        sliderLogs[name]?.cancel()
        sliderLogs[name] = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 1_000_000_000)
            guard !Task.isCancelled else { return }
            self?.ui("slider \(name) level=\(Int((value * 100).rounded()))% gain=\(String(format: "%.2f", Self.gain(value)))")
        }
    }

    /// first run only: start from the balance set on the station, after that the phone keeps its own
    func adoptStationLevels(musicDb: Double, voiceDb: Double) {
        guard defaults.object(forKey: Self.musicLevelKey) == nil, defaults.object(forKey: Self.voiceLevelKey) == nil else { return }
        let b = Self.bases(musicDb: musicDb, voiceDb: voiceDb)
        setMusicLevel(Double(b.music).squareRoot(), fromUI: false)
        setVoiceLevel(Double(b.voice).squareRoot(), fromUI: false)
    }

    private let radio: RadioPlayer
    private let api: () -> Api?
    private let defaults: UserDefaults
    let library: LocalLibrary
    private var localTask: Task<Void, Never>?
    private var musicChannel: MusicChannel?
    private var voiceChannel: VoiceChannel?
    private var voicePlayback: ClipVoicePlayback?
    /// DELETE voice/device of the last stop(); sign-out sends its logout after it
    private(set) var departure: Task<Void, Never>?
    private var otherAudioTask: Task<Void, Never>?
    private var silent: AVAudioPlayer?
    private var tracker = InterruptionTracker()
    private var gate = RemoteCommandGate()
    private var lastRouteHFP = false
    private var watchdog = PlaybackWatchdog()
    private var hintOverride = false
    private var lastProbe: Date?
    private var sessionOK = false
    private var tick = 0
    private var rebuildTask: Task<Void, Never>?
    private var activationTask: Task<Void, Never>?
    private var activationThens: [() -> Void] = []
    private var bgTask: UIBackgroundTaskIdentifier = .invalid
    private var bgUntil = Date.distantPast
    private var bgEnd: Task<Void, Never>?
    @Published private(set) var status: TwoChannelStatus = .playing
    private var cancellables = Set<AnyCancellable>()
    private var observers: [NSObjectProtocol] = []

    init(radio: RadioPlayer, api: @escaping () -> Api?, defaults: UserDefaults = .standard, library: LocalLibrary? = nil) {
        self.radio = radio
        self.api = api
        self.defaults = defaults
        self.library = library ?? LocalLibrary(defaults: defaults)
        self.mode = PlaybackMode.load(defaults)
        musicOn = defaults.object(forKey: Self.musicOnKey) as? Bool ?? true
        musicLevel = defaults.object(forKey: Self.musicLevelKey) as? Double ?? 1
        voiceLevel = defaults.object(forKey: Self.voiceLevelKey) as? Double ?? 1
        voiceEar = defaults.string(forKey: Self.voiceEarKey).flatMap(VoiceEar.init(rawValue:)) ?? .both
        registerRemoteCommands()
        registerInterruption()
        registerCalls()
        // a phone folder picked or dropped while playing
        self.library.$selectedId.dropFirst().removeDuplicates().sink { [weak self] id in self?.syncLocal(id: id) }.store(in: &cancellables)
        self.library.$shuffle.dropFirst().removeDuplicates().sink { [weak self] _ in
            Task { @MainActor in self?.syncLocal(id: self?.library.selectedId, restart: true) }
        }.store(in: &cancellables)
        // two-channel mode owns the audio: a stray start of the mixed stream is undone
        radio.$wantsPlaying.sink { [weak self] wants in
            guard let self, wants, self.isActive else { return }
            self.log("WARNING: radio started in two-channel mode, stopping it")
            Task { @MainActor in self.radio.stop(); self.configureSession(duck: false) }
        }.store(in: &cancellables)
    }

    func log(_ message: String) { radio.log.add("2ch: \(message)") }
    /// a user action from the screen
    func ui(_ message: String) { radio.log.add("ui: \(message)") }

    func toggle() {
        ui("\(isActive ? "stop" : "play") pressed mode=\(mode.rawValue)")
        if isActive { stop() } else { start(claim: true) }
    }

    /// `claim`: a person starts the mode (the play button, the mode picker); a rebuild, a resume after a reply or the
    /// music switch never claim
    func start(rebuilt: Bool = false, claim: Bool = false) {
        guard !isActive else { return }
        guard api() != nil else { log("not signed in"); return }
        if radio.wantsPlaying { log("radio was playing, stopping it"); radio.stop() }
        if !rebuilt { watchdog.reset() }
        tracker.clear()
        hintOverride = false
        lastProbe = nil
        tick = 0
        takenOver = false
        lastRouteHFP = Self.routeIsHFP()
        isActive = true
        RadioPlayer.remoteSuppressed = true
        // as verified: a mixable session and the silent loop first, the exclusive session once the music runs
        configureSession(duck: false)
        startSilentLoop()
        let remote = MPRemoteCommandCenter.shared()
        remote.nextTrackCommand.isEnabled = false
        remote.previousTrackCommand.isEnabled = false
        let transport: () -> VoiceTransport? = { [weak self] in self?.api() }
        let logLine: (String) -> Void = { [weak self] in self?.log($0) }

        let music = MusicChannel(transport: transport, log: logLine)
        music.onKind = { has in
            remote.nextTrackCommand.isEnabled = has
            remote.previousTrackCommand.isEnabled = has
        }
        music.onNote = { [weak self] in self?.note = $0 }
        musicChannel = music

        let playback = ClipVoicePlayback(transport: transport, log: logLine)
        playback.willSpeak = { [weak self] in
            guard let self else { return }
            self.speaking = true
            self.updateVoicePan()
            self.configureSession(duck: true)
            self.musicChannel?.setVolume(self.musicBase * Self.duckVolume)
            self.log("music ducked to \(Self.duckVolume)")
        }
        playback.didSpeak = { [weak self, weak playback] in
            // a clip cut by stop() ends after it: the session may already belong to the recording of a voice reply
            guard let self, self.isActive, let playback, self.voicePlayback === playback else { return }
            self.speaking = false
            self.endDuck()
        }
        playback.volume = voiceBase
        playback.reactivate = { [weak self] in self?.configureSession(duck: true) }
        playback.synthUsed = { [weak self] in self?.requestBuffer() }
        playback.lang = { [weak self] in self?.summaryLang() }
        voicePlayback = playback

        let voice = VoiceChannel(deviceId: PlayerDevice.id(defaults), transport: transport, playback: playback, log: logLine)
        voiceChannel = voice
        voice.onTakenOver = { [weak self] in self?.stopTakenOver() }
        music.setVolume(musicBase)
        if !musicOn { music.setUserPaused(true) }
        // a picked phone folder plays instead of the server queue
        syncLocal(id: library.selectedId)
        music.start()
        voice.start(claim: claim)
        configureSession(duck: false)
        // once a second: other apps' audio, stale holds, the keep-alive loop, the watchdog, the voice poll
        otherAudioTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self, self.isActive else { return }
                self.supervise()
                try? await Task.sleep(nanoseconds: 1_000_000_000)
            }
        }
    }

    func stop() {
        rebuildTask?.cancel()
        rebuildTask = nil
        teardown()
    }

    /// another device plays now: everything stops like the stop button; no restart from the watchdog, rebuild, foreground
    /// or the media reset path (all of them need isActive)
    private func stopTakenOver() {
        guard isActive else { return }
        log("taken over by another device: stopping the mode")
        rebuildTask?.cancel()
        rebuildTask = nil
        teardown()
        takenOver = true
    }

    private func teardown() {
        guard isActive else { return }
        cancelActivation()
        tracker.clear()
        sessionOK = false
        isActive = false
        otherAudioTask?.cancel()
        otherAudioTask = nil
        localTask?.cancel()
        localTask = nil
        departure = voiceChannel?.stop()
        voiceChannel = nil
        voicePlayback = nil
        musicChannel?.stop()
        musicChannel = nil
        speaking = false
        note = nil
        silent?.stop()
        silent = nil
        RadioPlayer.remoteSuppressed = false
        let remote = MPRemoteCommandCenter.shared()
        remote.nextTrackCommand.isEnabled = false
        remote.previousTrackCommand.isEnabled = false
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        MPNowPlayingInfoCenter.default().playbackState = .stopped
        do { try AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation) } catch { logSession("setActive(false)", error) }
        log("stopped")
    }

    /// stop and start again, keeping the music switch, the folder choice and the second of a phone file
    private func rebuild(_ why: String) {
        guard isActive else { return }
        log("rebuild: \(why)")
        let resume = musicChannel?.localPosition()
        // a user's start that the server has not confirmed yet must not be lost
        let claim = voiceChannel?.claimState == .pending
        teardown()
        let departed = departure
        rebuildTask = Task { [weak self] in
            // DELETE voice/device must not land after the new poll registers the device again
            _ = await withDeadline(3) { await departed?.value }
            guard let self, !Task.isCancelled else { return }
            self.rebuildTask = nil
            self.start(rebuilt: true, claim: claim)
            self.musicChannel?.forcedResume = resume
            self.watchdog.clearTracking()
        }
    }

    /// plays the picked phone folder (nil: back to the server's queue); the server source is set to silence by the UI
    private func syncLocal(id: String?, restart: Bool = false) {
        guard isActive, let music = musicChannel else { return }
        localTask?.cancel()
        guard let id else { localTask = nil; music.stopLocal(); return }
        if music.isLocal && !restart && localId == id { return }
        localId = id
        music.beginLocal()
        localTask = Task { [weak self] in
            guard let self else { return }
            guard let opened = await self.library.open(id) else {
                self.log("phone folder cannot be opened")
                self.note = tr("music.folderFailed")
                return
            }
            guard !Task.isCancelled, let m = self.musicChannel else { opened.release(); return }
            m.playLocal(files: opened.files, shuffle: self.library.shuffle, release: opened.release)
        }
    }
    private var localId: String?

    /// the station's source or music switch changed
    func sourceChanged() { musicChannel?.sourceChanged() }

    func observeSource(_ changes: AnyPublisher<String?, Never>) {
        changes.removeDuplicates().dropFirst().sink { [weak self] key in
            guard let self else { return }
            self.sourceChanged()
        }.store(in: &cancellables)
    }

    // MARK: - Session

    private func logSession(_ what: String, _ error: Error) {
        let e = error as NSError
        log("\(what) error code=\(e.code) domain=\(e.domain) \(e.localizedDescription)")
    }

    /// the usual 23 ms: a shorter buffer only costs dropouts here
    private func requestBuffer() {
        do { try AVAudioSession.sharedInstance().setPreferredIOBufferDuration(0.023) } catch { logSession("io buffer", error) }
    }

    @discardableResult
    private func configureSession(duck: Bool, logFailure: Bool = true) -> Bool {
        let s = AVAudioSession.sharedInstance()
        requestBuffer()
        do {
            // our own music playing: be the main (non-mixable) audio so the headset buttons and Now Playing come to us
            if let m = musicChannel, !m.yielded {
                try s.setCategory(.playback, mode: .default, options: [])
                try s.setActive(true)
                sessionOK = true
                log("session .playback exclusive (own music) active")
                return true
            }
            try s.setCategory(.playback, mode: .default, options: duck ? [.mixWithOthers, .duckOthers] : [.mixWithOthers])
            try s.setActive(true)
            sessionOK = true
            log("session .playback \(duck ? "mixWithOthers+duckOthers" : "mixWithOthers") active")
            return true
        } catch {
            sessionOK = false
            if logFailure { logSession("session config", error) }
            return false
        }
    }

    /// Activates the session; when that fails ('!pla' and others) it is retried on the ActivationRetry schedule until it works or
    /// a new interruption or a call cancels it. Never during a call or a reply recording. `then` runs after the success (holds are
    /// released only then). Only the first failure, every fifth retry and the success are logged.
    private func activateWithRetry(_ why: String, then: @escaping () -> Void = {}) {
        activationThens.append(then)
        if activationTask != nil { return }
        let blocked = inCall || ReplyAudio.recording
        if !blocked, configureSession(duck: speaking) { runActivated(); return }
        holdBackground("activation retry", seconds: 40)
        log(blocked ? "session: activation deferred (\(inCall ? "call" : "recording")) (\(why))" : "session: activation failed (\(why)), retrying")
        let began = Date()
        activationTask = Task { [weak self] in
            var attempt = 0
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: UInt64(ActivationRetry.delay(attempt: attempt) * 1_000_000_000))
                guard let self, !Task.isCancelled, self.isActive else { return }
                if self.inCall || ReplyAudio.recording { self.holdBackground("activation retry", seconds: 40); continue }
                attempt += 1
                if self.configureSession(duck: self.speaking, logFailure: ActivationRetry.logsFailure(retry: attempt)) {
                    self.log("session: activated after \(attempt) retries, \(String(format: "%.1f", Date().timeIntervalSince(began))) s (\(why))")
                    self.activationTask = nil
                    self.runActivated()
                    return
                }
                self.holdBackground("activation retry", seconds: 40)
            }
        }
    }

    private func runActivated() {
        let list = activationThens
        activationThens = []
        list.forEach { $0() }
    }

    private func cancelActivation() {
        activationTask?.cancel()
        activationTask = nil
        activationThens = []
    }

    /// keeps the app running for a while (a gap in the audio must not suspend it)
    private func holdBackground(_ why: String, seconds: TimeInterval) {
        if bgTask == .invalid {
            bgTask = UIApplication.shared.beginBackgroundTask(withName: "radio-\(why)") { [weak self] in
                Task { @MainActor in self?.releaseBackground() }
            }
        }
        let until = Date().addingTimeInterval(seconds)
        guard until > bgUntil else { return }
        bgUntil = until
        bgEnd?.cancel()
        bgEnd = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
            guard !Task.isCancelled else { return }
            self?.releaseBackground()
        }
    }

    private func releaseBackground() {
        bgEnd?.cancel()
        bgEnd = nil
        bgUntil = .distantPast
        guard bgTask != .invalid else { return }
        UIApplication.shared.endBackgroundTask(bgTask)
        bgTask = .invalid
    }

    /// gives the music (ours or other apps') its volume back after a phrase
    private func endDuck() {
        musicChannel?.setVolume(musicBase)
        if let music = musicChannel, music.isPlaying {
            // our own music: duck by volume, keep the session active so it keeps playing
            log("music volume back to 1")
            if isActive { activateWithRetry("duck end") }
            return
        }
        // only another app's audio that we ducked needs the session deactivated to get its volume back; otherwise the session
        // stays active, so the loop keeps the app alive and the next message arrives in the background
        if AVAudioSession.sharedInstance().isOtherAudioPlaying {
            holdBackground("duck end", seconds: 20)
            silent?.pause()
            do { try AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation) } catch { logSession("setActive(false) after speech", error) }
            sessionOK = false
            if isActive { activateWithRetry("after speech") { [weak self] in self?.restartKeepAlive("after speech") } }
        } else if isActive {
            activateWithRetry("duck end") { [weak self] in self?.restartKeepAlive("duck end") }
        }
    }

    /// keeps the app alive in the background so it can poll; plays zeros, so nothing is audible
    private func startSilentLoop() {
        #if !BACKGROUND_KEEPALIVE
        log("keep-alive is off in this build: background voice needs our music playing")
        return
        #else
        let rate = 8000, frames = rate
        var wav = Data()
        func u32(_ v: Int) { var x = UInt32(v).littleEndian; wav.append(Data(bytes: &x, count: 4)) }
        func u16(_ v: Int) { var x = UInt16(v).littleEndian; wav.append(Data(bytes: &x, count: 2)) }
        wav.append("RIFF".data(using: .ascii)!); u32(36 + frames * 2); wav.append("WAVEfmt ".data(using: .ascii)!)
        u32(16); u16(1); u16(1); u32(rate); u32(rate * 2); u16(2); u16(16)
        wav.append("data".data(using: .ascii)!); u32(frames * 2); wav.append(Data(count: frames * 2))
        do {
            let p = try AVAudioPlayer(data: wav)
            p.numberOfLoops = -1
            p.volume = 1
            if p.play() {
                silent = p
                log("silent loop keeps the app alive in the background")
            } else {
                silent = nil
                log("silent loop: play() returned false")
            }
        } catch { logSession("silent loop", error) }
        #endif
    }

    /// "restarted" is logged only when the loop really plays; otherwise the session is activated again and it is tried again
    @discardableResult
    private func restartKeepAlive(_ why: String) -> Bool {
        guard Self.keepAlive, isActive else { return true }
        if silent?.isPlaying == true { return true }
        if sessionOK, silent?.play() == true, silent?.isPlaying == true { log("keep-alive resumed (\(why))"); return true }
        silent = nil
        if sessionOK { startSilentLoop() }
        if silent?.isPlaying == true { log("keep-alive restarted (\(why))"); return true }
        log("keep-alive NOT playing (\(why)) session=\(sessionOK ? "active" : "inactive")")
        // an active session with a loop that will not play is tried again by the next tick; an inactive one is activated first
        if !sessionOK { activateWithRetry("keep-alive: \(why)") { [weak self] in self?.restartKeepAlive("after activation") } }
        return false
    }

    #if BACKGROUND_KEEPALIVE
    static let keepAlive = true
    #else
    static let keepAlive = false
    #endif
    /// our music is audible now (not silence, not paused, not yielding to another app)
    @Published private(set) var musicAudible = false

    /// music went off (switch, headset, lock screen, headphones out): only the loop keeps the app alive now, so the session and the
    /// loop are checked at once, after 1 s and after 5 s, and the app is kept running meanwhile
    private func afterMusicOff(_ why: String) {
        guard isActive else { return }
        holdBackground("music off", seconds: 15)
        for delay in [0.0, 1, 5] {
            Task { [weak self] in
                if delay > 0 { try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000)) }
                guard let self, self.isActive, !self.musicOn else { return }
                self.checkLoop("music off (\(why)) +\(Int(delay)) s")
            }
        }
    }

    private func checkLoop(_ why: String) {
        let blocked = inCall || micTaken || ReplyAudio.recording || activationTask != nil
        switch LoopHealth.decide(keepAlive: Self.keepAlive, loopPlaying: silent?.isPlaying == true, sessionActive: sessionOK, blocked: blocked) {
        case .none: break
        case .reactivateSession:
            log("loop check (\(why)): session inactive, activating")
            activateWithRetry(why) { [weak self] in self?.restartKeepAlive(why) }
        case .restartLoop:
            log("loop check (\(why)): loop not playing, restarting")
            restartKeepAlive(why)
        }
    }

    // MARK: - Supervisor (once a second)

    private var micTaken: Bool { tracker.micTaken }

    private var supervising = false

    private func supervise(now: Date = Date()) {
        guard isActive, let m = musicChannel, !supervising else { return }
        supervising = true
        defer { supervising = false }
        tick += 1
        let session = AVAudioSession.sharedInstance()
        // another app plays media (Reels): the system hints that secondary audio should be silent. An explicit user play over
        // an ongoing hint is not undone; a new false -> true flip yields as before
        let hint = session.secondaryAudioShouldBeSilencedHint
        if !hint { hintOverride = false }
        let other = hint && !hintOverride
        let audible = m.isPlaying && !m.userPaused
        if audible != musicAudible { musicAudible = audible }
        // the relay is not reopened while the activation retries run: it is reopened once, after they succeed
        if other != m.yielded, !inCall, !micTaken, !(!other && activationTask != nil) {
            log("other app audio \(other ? "started" : "stopped")")
            m.yieldToOtherAudio(other)
            if !speaking { activateWithRetry("other app audio \(other ? "started" : "stopped")") }
            restartKeepAlive("other app audio \(other ? "started" : "stopped")")
        }
        // watchdog: music that is wanted must move
        let wants = musicOn && !m.yielded && !inCall && !micTaken && !ReplyAudio.recording && m.expectsItem && !m.sourceIsSilence
        let holdOff = m.retryPending || (!m.isLocal && !NetworkMonitor.shared.online)
        let action = watchdog.tick(wants: wants, position: m.watchPosition, status: m.watchStatus, now: now, holdOff: holdOff)
        switch action {
        case .none: break
        case .reopen:
            log("watchdog: no progress for \(Int(watchdog.stuckSeconds(at: now))) s, reopening")
            m.reopen("watchdog")
        case .restart:
            log("watchdog: still no progress, rebuilding the mode")
            rebuild("watchdog")
            return
        }
        let progressing = wants && audible && watchdog.stuckSeconds(at: now) < 2 && m.watchPosition != nil
        reconcileHolds(progressing: progressing)
        if micTaken { maybeRecover(.timer, now: now) }
        // keep-alive loop and session, voice poll
        checkLoop("tick")
        voiceChannel?.supervise(now: now)
        // what the remote shows
        let voice = voiceChannel
        let stalled = VoiceStall.stalled(fifo: voice?.fifoCount ?? 0, held: voice?.held ?? false, waitingSince: voice?.waitingSince, lastPlayed: voice?.lastPlayedAt, now: now)
        let loopProblem = Self.keepAlive && silent?.isPlaying != true && !audible
        let new = TwoChannelStatus.compute(inCall: inCall, held: m.yielded || micTaken, musicOn: musicOn, sourceSilence: m.sourceIsSilence,
                                           wants: wants, stuckSeconds: watchdog.stuckSeconds(at: now),
                                           pollsFailing: (voice?.pollAge(now) ?? 0) > 60, voiceProblem: stalled, loopProblem: loopProblem)
        if new != status { status = new }
    }

    /// holds that outlived their reason are released (each correction is logged)
    private func reconcileHolds(progressing: Bool) {
        guard let voice = voiceChannel, voice.held, activationTask == nil else { return }
        let outputs = AVAudioSession.sharedInstance().currentRoute.outputs
        let external = outputs.contains { $0.portType != .builtInSpeaker && $0.portType != .builtInReceiver }
        let stale = HoldReconcile.stale(holds: voice.holdKeys, inCall: inCall, micTaken: micTaken, musicProgressing: progressing, routeExternal: external)
        for (key, why) in stale {
            log("hold \"\(key)\" is stale (\(why)), releasing")
            if key == "interruption" { tracker.clear() }
            voice.release(key, "stale: \(why)")
        }
    }

    // MARK: - Interruptions

    private static func routeIsHFP() -> Bool {
        let r = AVAudioSession.sharedInstance().currentRoute
        return (r.inputs + r.outputs).contains { $0.portType == .bluetoothHFP }
    }

    private static func routeText() -> String {
        let r = AVAudioSession.sharedInstance().currentRoute
        return "out=\(r.outputs.map { $0.portType.rawValue }) in=\(r.inputs.map { $0.portType.rawValue })"
    }

    private func registerInterruption() {
        let nc = NotificationCenter.default
        observers.append(nc.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] n in
            Task { @MainActor in self?.interruption(n) }
        })
        observers.append(nc.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] n in
            let raw = n.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt
            Task { @MainActor in self?.routeChanged(raw.flatMap(AVAudioSession.RouteChangeReason.init(rawValue:))) }
        })
        // after these all AVPlayer / AVAudioPlayer objects are dead: everything is rebuilt
        observers.append(nc.addObserver(forName: AVAudioSession.mediaServicesWereLostNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in self?.log("media services were LOST") }
        })
        observers.append(nc.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in
                guard let self else { return }
                self.log("media services were RESET")
                self.rebuild("media services reset")
            }
        })
        observers.append(nc.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in self?.becameActive() }
        })
    }

    /// cuts the clip that sounds now or is still loading; the hold is set first, so the message goes back to the queue
    private func cutVoice(_ why: String = "clip cut") {
        guard speaking || voicePlayback?.loading == true else { return }
        log("voice: \(why)")
        voicePlayback?.cancel()
    }

    /// headphones out: the voice must not go on through the speaker (private text); hold it until they are back or play is pressed
    private func routeChanged(_ reason: AVAudioSession.RouteChangeReason?) {
        guard isActive else { return }
        let hfp = Self.routeIsHFP()
        if hfp != lastRouteHFP {
            lastRouteHFP = hfp
            gate.hfpRouteChanged(at: Date())
        }
        // the headset mic route went away while another app held the audio: the mic looks free
        if micTaken, tracker.routeChanged(hfp: Self.routeIsHFP()) {
            log("route left HFP while held, checking in 0.5 s")
            Task { [weak self] in
                try? await Task.sleep(nanoseconds: 500_000_000)
                self?.maybeRecover(.route)
            }
        }
        guard let reason else { return }
        if reason == .oldDeviceUnavailable {
            log("route lost: holding the voice, pausing the music")
            voiceChannel?.hold("route", "route lost")
            cutVoice()
            setMusicOn(false, "headphones out")
        } else if reason == .newDeviceAvailable {
            voiceChannel?.release("route", "new output")
        }
    }

    private func interruption(_ n: Notification) {
        guard isActive else { return }
        let t = (n.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt) ?? 99
        let reason = (n.userInfo?[AVAudioSessionInterruptionReasonKey] as? UInt).map(String.init) ?? "none"
        let options = (n.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt).map(String.init) ?? "none"
        let suspended = (n.userInfo?[AVAudioSessionInterruptionWasSuspendedKey] as? Bool).map(String.init) ?? "none"
        let media = AVAudioSession.sharedInstance().secondaryAudioShouldBeSilencedHint
        log("interruption \(t == 1 ? "began" : t == 0 ? "ended" : "type \(t)") reason=\(reason) options=\(options) wasSuspended=\(suspended) otherMedia=\(media) call=\(inCall) app=\(DiagMonitor.appState) \(Self.routeText())")
        // a call or Reels stops the clip without a delegate callback: end it as failed so the queue and the duck do not hang
        if t == 1, speaking { log("voice: clip interrupted"); voicePlayback?.cancel() }
        if t == 1 {
            cancelActivation()
            sessionOK = false
            // the headphones went away: iOS reports that as an interruption that never ends, but nobody took the audio.
            // The "route" hold keeps the voice silent; the loop must go on, or the app sleeps and misses their return
            if InterruptionRecovery.isRouteLoss(reason: n.userInfo?[AVAudioSessionInterruptionReasonKey] as? UInt), !inCall {
                activateWithRetry("route lost") { [weak self] in self?.restartKeepAlive("route lost") }
                return
            }
            if inCall || !media {
                if !speaking { cutVoice() }   // a clip still loading must not start under the call or the recorder
                // a phone call, dictation or a voice recorder: no sound from us at all until it ends
                tracker.began(now: Date(), hfp: Self.routeIsHFP())
                voiceChannel?.hold("interruption", inCall ? "phone call" : "another app took the audio (mic?)")
                musicChannel?.yieldToOtherAudio(true)
                return
            }
            if let m = musicChannel {
                // another app plays media (Reels): our music yields, voice goes on over it as a mixable session
                m.yieldToOtherAudio(true)
                // the interruption stopped our players, the keep-alive loop too: without it iOS suspends us under Reels
                activateWithRetry("interruption began") { [weak self] in self?.restartKeepAlive("interruption began") }
            }
        }
        if t == 0 {
            if inCall { tracker.clear(); voiceChannel?.release("interruption", "interruption ended during a call"); return }
            // the hold is released only after the session is active again
            activateWithRetry("interruption ended") { [weak self] in self?.finishInterruption("interruption ended") }
        }
    }

    /// the audio is ours again: the hold goes, the music is let go (the next second un-yields it), the loop restarts
    private func finishInterruption(_ how: String) {
        gate.audioReturned(at: Date())
        tracker.clear()
        lastProbe = nil
        voiceChannel?.release("interruption", how)
        guard !inCall else { return }
        restartKeepAlive(how)
        supervise()
    }

    /// An interruption .began without .ended (iOS does not guarantee it) would hold everything for good. Our own app in the
    /// foreground and active is the strong signal; leaving the headset mic route is another. Never during a call or a reply.
    private func maybeRecover(_ trigger: InterruptionRecovery.Trigger, now: Date = Date()) {
        guard isActive, micTaken else { return }
        let s = AVAudioSession.sharedInstance()
        let input = InterruptionRecovery.Input(
            trigger: trigger, micTaken: micTaken, since: tracker.since, hfpSeen: tracker.hfpSeen, hfpNow: Self.routeIsHFP(),
            inCall: inCall, recording: ReplyAudio.recording, appActive: UIApplication.shared.applicationState == .active,
            hint: s.secondaryAudioShouldBeSilencedHint, otherAudioPlaying: s.isOtherAudioPlaying, recovering: activationTask != nil,
            lastProbe: lastProbe, now: now)
        guard InterruptionRecovery.shouldRecover(input) else { return }
        lastProbe = now
        let held = tracker.since.map { Int(now.timeIntervalSince($0)) } ?? 0
        log("stale interruption: recovering (\(trigger.rawValue), held \(held) s, hfpSeen=\(tracker.hfpSeen), \(Self.routeText()))")
        activateWithRetry("stale interruption (\(trigger.rawValue))") { [weak self] in
            self?.log("stale interruption: session active, treating it as ended")
            self?.finishInterruption("stale interruption")
        }
    }

    /// back in the foreground: the app may have been suspended; everything is checked again
    private func becameActive() {
        guard isActive else { return }
        log("foreground: checking")
        voiceChannel?.pollNow(olderThan: 40)
        if micTaken {
            maybeRecover(.foreground)
            // the route change can arrive just after the foreground
            Task { [weak self] in
                try? await Task.sleep(nanoseconds: 1_000_000_000)
                self?.maybeRecover(.foreground)
            }
        } else if !inCall {
            activateWithRetry("foreground") { [weak self] in self?.restartKeepAlive("foreground") }
        }
        supervise()
    }

    /// an explicit user play wins over every hold and yield (not over a call); false when a call is going on
    @discardableResult
    private func userTakesOver(_ why: String) -> Bool {
        guard isActive else { return true }
        if inCall { log("user play ignored by the audio: on a call (\(why))"); return false }
        let hint = AVAudioSession.sharedInstance().secondaryAudioShouldBeSilencedHint
        hintOverride = hint
        watchdog.reset()
        cancelActivation()
        if micTaken { log("user play clears the interruption hold (\(why))") }
        tracker.clear()
        voiceChannel?.release("interruption", "user play")
        voiceChannel?.release("call", "user play")
        musicChannel?.userPlay()
        activateWithRetry("user play") { [weak self] in self?.restartKeepAlive("user play") }
        return true
    }

    // MARK: - Phone calls

    private let callObserver = CXCallObserver()
    private lazy var callDelegate = CallWatch { [weak self] in self?.callsChanged() }
    private var inCall: Bool { callObserver.calls.contains { !$0.hasEnded } }

    private func registerCalls() {
        callObserver.setDelegate(callDelegate, queue: .main)
    }

    /// during any call (phone, FaceTime, WhatsApp via CallKit) the radio makes no sound: voice held, the playing clip cut
    private func callsChanged() {
        guard isActive else { return }
        log("call state changed: inCall=\(inCall) calls=\(callObserver.calls.count)")
        if inCall {
            cancelActivation()
            voiceChannel?.hold("call", "phone call")
            cutVoice("clip cut by a call")
            musicChannel?.yieldToOtherAudio(true)
        } else {
            // the holds go once the session is active again
            activateWithRetry("call ended") { [weak self] in
                guard let self else { return }
                self.voiceChannel?.release("call", "call ended")
                self.finishInterruption("call ended")
            }
        }
    }

    // MARK: - Remote commands

    private func registerRemoteCommands() {
        let c = MPRemoteCommandCenter.shared()
        let list: [(String, MPRemoteCommand)] = [("play", c.playCommand), ("pause", c.pauseCommand), ("togglePlayPause", c.togglePlayPauseCommand), ("nextTrack", c.nextTrackCommand), ("previousTrack", c.previousTrackCommand)]
        for (name, command) in list {
            command.addTarget { [weak self] _ in
                Task { @MainActor in
                    guard let self else { return }
                    self.log("remote command \(name) active=\(self.isActive) musicOn=\(self.musicOn)")
                    guard self.isActive, let m = self.musicChannel else { return }
                    switch name {
                    case "play":
                        self.setMusicOn(true, "play pressed")
                    // the system may keep sending pause for the headset press; pause while paused means resume
                    case "pause", "togglePlayPause":
                        // the headphones send a pause of their own around a dictation: not a press (the window logic is in the gate)
                        if let ignored = self.gate.ignoreReason(command: name, heldFor: self.micTaken ? (self.tracker.since.map { Date().timeIntervalSince($0) } ?? 0) : nil,
                                                                    hfpNow: Self.routeIsHFP(), now: Date()) {
                            self.log("\(name) ignored: \(ignored.reason)")
                            return
                        }
                        // pause only what is audible now; pause on silent music (switch off, paused) means resume
                        let pause = m.isPlaying && !m.userPaused
                        self.setMusicOn(!pause, "\(name) pressed")
                    case "nextTrack": m.next()
                    default: m.previous()
                    }
                }
                return .success
            }
        }
    }

    // MARK: - State line

    func snapshot(now: Date = Date()) -> StateSnapshot {
        var s = StateSnapshot()
        let a = AVAudioSession.sharedInstance()
        let m = musicChannel, v = voiceChannel
        s.add("mode", "2ch")
        s.add("active", isActive ? 1 : 0)
        s.add("status", "\(status)")
        s.add("musicOn", musicOn ? 1 : 0)
        s.add("yielded", m?.yielded == true ? 1 : 0)
        s.add("micTaken", micTaken ? 1 : 0)
        s.add("inCall", inCall ? 1 : 0)
        s.add("holds", v?.holdKeys.isEmpty == false ? v!.holdKeys.joined(separator: ",") : "-")
        s.add("speaking", speaking ? 1 : 0)
        s.add("fifo", v?.fifoCount ?? 0)
        s.add("drain", v?.drainRunning == true ? 1 : 0)
        if let c = v?.currentClip {
            s.add("clip", "\(c.id.prefix(8))@\(String(format: "%.1f", voicePlayback?.clipPosition ?? -1))", volatile: true)
        } else { s.add("clip", "-") }
        s.add("voiceAge", v?.lastPlayedAt.map { "\(Int(now.timeIntervalSince($0)))s" } ?? "-", volatile: true)
        m?.addDiag(to: &s)
        let stuck = watchdog.stuckSeconds(at: now)
        s.add("progress", stuck < 3 ? "ok" : "stuck")
        s.add("stuck", "\(Int(stuck))s", volatile: true)
        s.add("vvol", String(format: "%.2f", voiceBase))
        s.add("loop", silent?.isPlaying == true ? 1 : 0)
        s.add("sessionOK", sessionOK ? 1 : 0)
        s.add("cat", "\(a.category.rawValue.replacingOccurrences(of: "AVAudioSessionCategory", with: ""))/\(a.categoryOptions.contains(.mixWithOthers) ? "mix" : "")\(a.categoryOptions.contains(.duckOthers) ? "+duck" : "")")
        s.add("hint", a.secondaryAudioShouldBeSilencedHint ? 1 : 0)
        s.add("otherAudio", a.isOtherAudioPlaying ? 1 : 0)
        s.add("route", Self.routeText())
        s.add("hw", "\(a.currentRoute.outputs.first?.portType.rawValue ?? "-") \(Int(a.sampleRate.rounded()))Hz io=\(Int((a.ioBufferDuration * 1000).rounded()))ms")
        let age = v?.pollAge(now) ?? 0
        s.add("pollAge", "\(Int(age))s", volatile: true)
        s.add("pollsOk", age < 60 ? 1 : 0)
        s.add("app", DiagMonitor.appState)
        s.add("sysVol", String(format: "%.2f", a.outputVolume))
        s.add("net", NetworkMonitor.shared.online ? "up" : "down")
        return s
    }
}

private final class CallWatch: NSObject, CXCallObserverDelegate {
    let changed: () -> Void
    init(_ changed: @escaping () -> Void) { self.changed = changed }
    func callObserver(_ callObserver: CXCallObserver, callChanged call: CXCall) { changed() }
}
