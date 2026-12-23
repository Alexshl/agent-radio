import AVFoundation
import Combine
import CallKit
import MediaPlayer

/// "Режим відтворення": the mixed /stream or two channels (music straight from /queue + voice from /voice/next)
enum PlaybackMode: String, CaseIterable {
    case stream
    case twoChannels

    static let key = "playback-mode"

    static func load(_ defaults: UserDefaults = .standard) -> PlaybackMode {
        defaults.string(forKey: key).flatMap(PlaybackMode.init(rawValue:)) ?? .stream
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
    /// switching while playing stops one player and starts the other
    @Published var mode: PlaybackMode {
        didSet {
            guard mode != oldValue else { return }
            mode.save(defaults)
            log("mode \(mode.rawValue)")
            switch mode {
            case .twoChannels: if radio.wantsPlaying { radio.stop(); start() }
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

    func setMusicOn(_ on: Bool, _ why: String) {
        if on { voiceChannel?.release("route", why) }
        guard on != musicOn else { return }
        musicOn = on
        defaults.set(on, forKey: Self.musicOnKey)
        log("music switch \(on ? "on" : "off") (\(why))")
        musicChannel?.setUserPaused(!on)
        updateVoicePan()
    }

    func setMusicLevel(_ level: Double) {
        musicLevel = min(max(level, 0), 1)
        defaults.set(musicLevel, forKey: Self.musicLevelKey)
        musicChannel?.setVolume(speaking ? musicBase * Self.duckVolume : musicBase)
    }

    func setVoiceLevel(_ level: Double) {
        voiceLevel = min(max(level, 0), 1)
        defaults.set(voiceLevel, forKey: Self.voiceLevelKey)
        voicePlayback?.volume = voiceBase
    }

    /// first run only: start from the balance set on the station, after that the phone keeps its own
    func adoptStationLevels(musicDb: Double, voiceDb: Double) {
        guard defaults.object(forKey: Self.musicLevelKey) == nil, defaults.object(forKey: Self.voiceLevelKey) == nil else { return }
        let b = Self.bases(musicDb: musicDb, voiceDb: voiceDb)
        setMusicLevel(Double(b.music).squareRoot())
        setVoiceLevel(Double(b.voice).squareRoot())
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

    func toggle() { isActive ? stop() : start() }

    func start() {
        guard !isActive else { return }
        guard api() != nil else { log("not signed in"); return }
        if radio.wantsPlaying { log("radio was playing, stopping it"); radio.stop() }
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
        voicePlayback = playback

        let voice = VoiceChannel(deviceId: PlayerDevice.id(defaults), transport: transport, playback: playback, log: logLine)
        voiceChannel = voice
        music.setVolume(musicBase)
        if !musicOn { music.setUserPaused(true) }
        // a picked phone folder plays instead of the server queue
        syncLocal(id: library.selectedId)
        music.start()
        voice.start()
        configureSession(duck: false)
        // pause our music while another app plays its own (Reels): the system hints that secondary audio should be silent
        otherAudioTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self, let m = self.musicChannel else { return }
                let other = AVAudioSession.sharedInstance().secondaryAudioShouldBeSilencedHint
                let audible = m.isPlaying && !m.userPaused
                if audible != self.musicAudible { self.musicAudible = audible }
                if other != m.yielded, !self.inCall, !self.micTaken {
                    self.log("other app audio \(other ? "started" : "stopped")")
                    m.yieldToOtherAudio(other)
                    if !self.speaking { self.configureSession(duck: false) }
                    self.restartKeepAlive("other app audio \(other ? "started" : "stopped")")
                }
                try? await Task.sleep(nanoseconds: 1_000_000_000)
            }
        }
    }

    func stop() {
        guard isActive else { return }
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

    private func configureSession(duck: Bool) {
        let s = AVAudioSession.sharedInstance()
        do {
            // our own music playing: be the main (non-mixable) audio so the headset buttons and Now Playing come to us
            if let m = musicChannel, !m.yielded {
                try s.setCategory(.playback, mode: .default, options: [])
                try s.setActive(true)
                log("session .playback exclusive (own music) active")
                return
            }
            try s.setCategory(.playback, mode: .default, options: duck ? [.mixWithOthers, .duckOthers] : [.mixWithOthers])
            try s.setActive(true)
            log("session .playback \(duck ? "mixWithOthers+duckOthers" : "mixWithOthers") active")
        } catch { logSession("session config", error) }
    }

    /// gives the music (ours or other apps') its volume back after a phrase
    private func endDuck() {
        if let music = musicChannel, music.isPlaying {
            // our own music: duck by volume, keep the session active so it keeps playing
            music.setVolume(musicBase)
            log("music volume back to 1")
            if isActive { configureSession(duck: false) }
            return
        }
        musicChannel?.setVolume(musicBase)
        // give the other audio its volume back
        silent?.pause()
        do { try AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation) } catch { logSession("setActive(false) after speech", error) }
        if isActive { configureSession(duck: false); silent?.play() }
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
            p.play()
            silent = p
            log("silent loop keeps the app alive in the background")
        } catch { logSession("silent loop", error) }
        #endif
    }

    private func restartKeepAlive(_ why: String) {
        guard Self.keepAlive, isActive else { return }
        if silent?.isPlaying == true { return }
        if silent?.play() == true { log("keep-alive resumed (\(why))"); return }
        silent = nil
        startSilentLoop()
        log("keep-alive restarted (\(why))")
    }

    #if BACKGROUND_KEEPALIVE
    static let keepAlive = true
    #else
    static let keepAlive = false
    #endif
    /// our music is audible now (not silence, not paused, not yielding to another app)
    @Published private(set) var musicAudible = false

    private func registerInterruption() {
        observers.append(NotificationCenter.default.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] n in
            Task { @MainActor in self?.interruption(n) }
        })
        observers.append(NotificationCenter.default.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] n in
            let raw = n.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt
            Task { @MainActor in self?.routeChanged(raw.flatMap(AVAudioSession.RouteChangeReason.init(rawValue:))) }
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
        guard isActive, let reason else { return }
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
        let media = AVAudioSession.sharedInstance().secondaryAudioShouldBeSilencedHint
        log("interruption \(t == 1 ? "began" : t == 0 ? "ended" : "type \(t)") reason=\(reason) otherMedia=\(media) call=\(inCall)")
        // a call or Reels stops the clip without a delegate callback: end it as failed so the queue and the duck do not hang
        if t == 1, speaking { log("voice: clip interrupted"); voicePlayback?.cancel() }
        if t == 1 {
            if inCall || !media {
                if !speaking { cutVoice() }   // a clip still loading must not start under the call or the recorder
                // a phone call, dictation or a voice recorder: no sound from us at all until it ends
                micTaken = true
                voiceChannel?.hold("interruption", inCall ? "phone call" : "another app took the audio (mic?)")
                musicChannel?.yieldToOtherAudio(true)
                return
            }
            if let m = musicChannel {
                // another app plays media (Reels): our music yields, voice goes on over it as a mixable session
                m.yieldToOtherAudio(true)
                configureSession(duck: false)
                // the interruption stopped our players, the keep-alive loop too: without it iOS suspends us under Reels
                restartKeepAlive("interruption began")
            }
        }
        if t == 0 {
            micTaken = false
            voiceChannel?.release("interruption", "interruption ended")
            if inCall { return }
            configureSession(duck: speaking); restartKeepAlive("interruption ended")
        }
    }

    // MARK: - Phone calls

    /// a non-media interruption (dictation, a recorder) is active
    private var micTaken = false
    private let callObserver = CXCallObserver()
    private lazy var callDelegate = CallWatch { [weak self] in self?.callsChanged() }
    private var inCall: Bool { callObserver.calls.contains { !$0.hasEnded } }

    private func registerCalls() {
        callObserver.setDelegate(callDelegate, queue: .main)
    }

    /// during any call (phone, FaceTime, WhatsApp via CallKit) the radio makes no sound: voice held, the playing clip cut
    private func callsChanged() {
        guard isActive else { return }
        if inCall {
            voiceChannel?.hold("call", "phone call")
            cutVoice("clip cut by a call")
            musicChannel?.yieldToOtherAudio(true)
        } else {
            voiceChannel?.release("call", "call ended")
            micTaken = false
            voiceChannel?.release("interruption", "call ended")
            configureSession(duck: speaking); restartKeepAlive("call ended")
        }
    }

    // MARK: - Remote commands

    private func registerRemoteCommands() {
        let c = MPRemoteCommandCenter.shared()
        let list: [(String, MPRemoteCommand)] = [("play", c.playCommand), ("pause", c.pauseCommand), ("togglePlayPause", c.togglePlayPauseCommand), ("nextTrack", c.nextTrackCommand), ("previousTrack", c.previousTrackCommand)]
        for (name, command) in list {
            command.addTarget { [weak self] _ in
                Task { @MainActor in
                    guard let self, self.isActive, let m = self.musicChannel else { return }
                    self.log("remote command \(name)")
                    switch name {
                    case "play":
                        self.setMusicOn(true, "play pressed")
                    // the system may keep sending pause for the headset press; pause while paused means resume
                    case "pause", "togglePlayPause":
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
}

private final class CallWatch: NSObject, CXCallObserverDelegate {
    let changed: () -> Void
    init(_ changed: @escaping () -> Void) { self.changed = changed }
    func callObserver(_ callObserver: CXCallObserver, callChanged call: CXCall) { changed() }
}
