#if VOICE_PROBE
import AVFoundation
import Combine
import MediaPlayer
import SwiftUI
import UIKit
import UserNotifications

/// Probe log: shown on screen and mirrored into player.log (so it reaches /api/app/diag).
@MainActor
final class ProbeLog: ObservableObject {
    @Published private(set) var lines: [String] = []
    private let sink: EventLog
    private let formatter: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = "HH:mm:ss.SSS"
        return f
    }()
    init(sink: EventLog) { self.sink = sink }
    /// current mode for every line sent to the server: notif | live | live+music
    var mode: () -> String = { "notif" }
    static let model: String = {
        var u = utsname(); uname(&u)
        let id = withUnsafeBytes(of: u.machine) { String(decoding: $0.prefix { $0 != 0 }, as: UTF8.self) }
        return "\(UIDevice.current.model) \(id)"
    }()

    func add(_ message: String) {
        lines.append("\(formatter.string(from: Date())) \(message)")
        if lines.count > 400 { lines.removeFirst(lines.count - 400) }
        sink.add("probe[\(Self.model) \(mode())]: \(message)")
    }
    var text: String { lines.joined(separator: "\n") }
}

/// Collects the buffers AVSpeechSynthesizer.write hands out (any thread).
private final class SpeechCollector: @unchecked Sendable {
    let synth = AVSpeechSynthesizer()
    private let lock = NSLock()
    private var buffers: [AVAudioPCMBuffer] = []
    private var done = false
    func add(_ b: AVAudioPCMBuffer) { lock.lock(); buffers.append(b); lock.unlock() }
    var all: [AVAudioPCMBuffer] { lock.lock(); defer { lock.unlock() }; return buffers }
    func finishOnce() -> Bool { lock.lock(); defer { lock.unlock() }; if done { return false }; done = true; return true }
}

@MainActor
final class VoiceProbeController: NSObject, ObservableObject {
    // notification probe
    @Published var length = 25
    @Published var format: ProbeClipFormat = .cafPCM
    @Published private(set) var busy = false
    @Published private(set) var countdown: Int?
    // live voice
    @Published private(set) var liveOn = false
    @Published private(set) var speaking = false
    /// two channels: music straight from the station's source, voice overlaid by the app
    @Published var directMusic = false
    @Published private(set) var musicNote: String?
    private var musicChannel: MusicChannel?
    private var otherAudioTask: Task<Void, Never>?
    private var voiceChannel: VoiceChannel?
    private var voicePlayback: ProbeVoicePlayback?
    private static let duckVolume: Float = 0.25

    let log: ProbeLog
    private let player: RadioPlayer
    private let api: () -> Api?
    private let launched = Date()
    private var backgroundSince: Date?
    private var cancellables = Set<AnyCancellable>()
    private var observers: [NSObjectProtocol] = []
    private var pollTask: Task<Void, Never>?
    private var seen = Set<String>()
    private var lastPoll: Date?
    private var silent: AVAudioPlayer?
    private var speechPlayer: AVAudioPlayer?
    private let synth = AVSpeechSynthesizer()
    private var finish: CheckedContinuation<Void, Never>?

    init(player: RadioPlayer, api: @escaping () -> Api?) {
        self.player = player
        self.api = api
        self.log = ProbeLog(sink: player.log)
        super.init()
        log.mode = { [weak self] in
            guard let self else { return "notif" }
            return self.liveOn ? (self.musicChannel != nil ? "live+music" : "live") : "notif"
        }
        UNUserNotificationCenter.current().delegate = self
        synth.delegate = self
        registerObservers()
        registerRemoteCommands()
        // the radio owns the audio session: live voice needs it stopped
        player.$wantsPlaying.sink { [weak self] wants in
            guard let self, wants, self.liveOn else { return }
            if self.musicChannel != nil {
                // two-channel mode owns the audio: a stray start of the mixed stream is undone
                self.log.add("WARNING: radio started in two-channel mode (source: \(Thread.callStackSymbols.dropFirst(3).first ?? "?")), stopping it")
                Task { @MainActor in self.player.stop(); self.configureSession(duck: false) }
                return
            }
            self.log.add("WARNING: radio started while live voice is on, switching live voice off")
            self.setLive(false)
        }.store(in: &cancellables)
    }

    private var state: String {
        let bg = backgroundSince.map { String(format: "bg=%.0fs", Date().timeIntervalSince($0)) } ?? "fg"
        return String(format: "uptime=%.0fs %@", Date().timeIntervalSince(launched), bg)
    }

    // MARK: - Server speech

    /// stored TTS clip of a message; synthesizes it first when the server has none
    private func serverClip(_ api: Api, _ id: String) async -> Data? {
        do { return try await api.historyAudio(id: id) } catch ApiError.http(404) {
            do {
                try await api.synthesize(id: id)
                return try await api.historyAudio(id: id)
            } catch { log.add("server clip \(id.prefix(8)) after synthesize failed: \(error)") }
        } catch { log.add("server clip \(id.prefix(8)) failed: \(error)") }
        return nil
    }

    /// on-device fallback: AVSpeechSynthesizer rendered to samples
    private func deviceSpeechSamples(_ text: String) async -> [Float] {
        let collector = SpeechCollector()
        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = AVSpeechSynthesisVoice(language: Locale.preferredLanguages.first ?? "en-US")
        let buffers: [AVAudioPCMBuffer] = await withCheckedContinuation { cont in
            collector.synth.write(utterance) { buffer in
                guard let pcm = buffer as? AVAudioPCMBuffer else { return }
                if pcm.frameLength == 0 { if collector.finishOnce() { cont.resume(returning: collector.all) } } else { collector.add(pcm) }
            }
        }
        return buffers.flatMap { (try? ProbeClipMath.mono44k($0)) ?? [] }
    }

    // MARK: - Notification-sound probe

    private func buildSamples(_ api: Api) async throws -> [Float] {
        let history = try await api.history()
        let latest = Array(history.messages.prefix(3))
        guard !latest.isEmpty else { throw ProbeError.noMessages }
        var samples: [Float] = []
        for m in latest {
            if let data = await serverClip(api, m.id), let s = try? ProbeClipMath.decode(data), !s.isEmpty {
                log.add("message \(m.id.prefix(8)): server TTS \(String(format: "%.1f", Double(s.count) / ProbeClipMath.sampleRate)) s")
                samples += s
            } else {
                let s = await deviceSpeechSamples(m.text)
                log.add("message \(m.id.prefix(8)): FALLBACK on-device speech \(String(format: "%.1f", Double(s.count) / ProbeClipMath.sampleRate)) s")
                samples += s
            }
        }
        return samples
    }

    func scheduleNotification() {
        guard !busy else { return }
        busy = true
        let length = length, format = format
        Task {
            defer { busy = false }
            do {
                guard let api = api() else { throw ProbeError.notSignedIn }
                log.add("building clip: \(length) s, \(format.label)")
                let samples = try await buildSamples(api)
                let dir = FileManager.default.urls(for: .libraryDirectory, in: .userDomainMask)[0].appendingPathComponent("Sounds")
                let url = try ProbeClipMath.write(samples: samples, format: format, seconds: length, directory: dir)
                let info = ProbeClipMath.inspect(url)
                log.add(String(format: "clip %@ format=%@ requested=%ds actual=%.2fs size=%d B", url.lastPathComponent, format.label, length, info.seconds, info.bytes))

                let center = UNUserNotificationCenter.current()
                let granted = try await center.requestAuthorization(options: [.alert, .sound])
                let s = await center.notificationSettings()
                log.add("authorization granted=\(granted) status=\(s.authorizationStatus.rawValue) sound=\(s.soundSetting.rawValue) alert=\(s.alertSetting.rawValue) lockScreen=\(s.lockScreenSetting.rawValue)")
                guard granted else { return }

                let content = UNMutableNotificationContent()
                content.title = "Проверка голоса"
                content.body = url.lastPathComponent
                content.sound = UNNotificationSound(named: UNNotificationSoundName(url.lastPathComponent))
                let id = "probe-\(UUID().uuidString.prefix(8))"
                try await center.add(UNNotificationRequest(identifier: id, content: content, trigger: UNTimeIntervalNotificationTrigger(timeInterval: 15, repeats: false)))
                let fire = Date().addingTimeInterval(15)
                log.add("scheduled \(id) file=\(url.lastPathComponent) fires in 15 s. Откройте Reels")
                countdown = 15
                while let c = countdown, c > 0 {
                    try? await Task.sleep(nanoseconds: 1_000_000_000)
                    countdown = max(0, Int(fire.timeIntervalSinceNow.rounded(.up)))
                }
                countdown = nil
                try? await Task.sleep(nanoseconds: 2_000_000_000)
                let delivered = await center.deliveredNotifications()
                let pending = await center.pendingNotificationRequests()
                log.add("after trigger: delivered=\(delivered.map { $0.request.identifier }) pending=\(pending.count) \(state)")
            } catch {
                countdown = nil
                let e = error as NSError
                log.add("probe failed: \(e.domain) \(e.code) \(e.localizedDescription)")
            }
        }
    }

    // MARK: - Live voice

    func setLive(_ on: Bool) {
        if on {
            guard !liveOn else { return }
            if player.wantsPlaying { log.add("radio was playing, stopping it for live voice"); player.stop() }
            guard api() != nil else { log.add("live voice: not signed in"); return }
            liveOn = true
            log.add("live voice ON, \(state)")
            configureSession(duck: false)
            startSilentLoop()
            if directMusic { startTwoChannel() } else { startHistoryPoll() }
        } else {
            guard liveOn else { return }
            stopHistoryPoll()
            stopTwoChannel()
            synth.stopSpeaking(at: .immediate)
            speechPlayer?.stop()
            silent?.stop()
            silent = nil
            liveOn = false
            MPRemoteCommandCenter.shared().nextTrackCommand.isEnabled = false
            MPRemoteCommandCenter.shared().previousTrackCommand.isEnabled = false
            do { try AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation) } catch { logSession("setActive(false)", error) }
            log.add("live voice OFF, \(state)")
        }
    }

    /// the old mode: the radio stream or the /app/history poll
    private func startHistoryPoll() {
        MPRemoteCommandCenter.shared().nextTrackCommand.isEnabled = true
        seen = []
        lastPoll = nil
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                await self.pollOnce()
                try? await Task.sleep(nanoseconds: 5_000_000_000)
            }
        }
    }

    private func stopHistoryPoll() {
        pollTask?.cancel()
        pollTask = nil
    }

    /// two channels: music from /queue straight on the device, voice from the /voice/next long poll; /stream and the history poll are not used
    private func startTwoChannel() {
        guard musicChannel == nil else { return }
        let remote = MPRemoteCommandCenter.shared()
        remote.nextTrackCommand.isEnabled = false
        remote.previousTrackCommand.isEnabled = false
        let transport: () -> VoiceTransport? = { [weak self] in self?.api() }
        let logLine: (String) -> Void = { [weak self] in self?.log.add($0) }

        let music = MusicChannel(transport: transport, log: logLine)
        music.onKind = { has in
            remote.nextTrackCommand.isEnabled = has
            remote.previousTrackCommand.isEnabled = has
        }
        music.onNote = { [weak self] in self?.musicNote = $0 }
        musicChannel = music

        let playback = ProbeVoicePlayback(transport: transport, log: logLine)
        playback.willSpeak = { [weak self] in
            guard let self else { return }
            self.speaking = true
            self.configureSession(duck: true)
            self.musicChannel?.setVolume(Self.duckVolume)
            self.log.add("music ducked to \(Self.duckVolume)")
        }
        playback.didSpeak = { [weak self] in
            guard let self else { return }
            self.speaking = false
            self.endDuck()
        }
        voicePlayback = playback

        let voice = VoiceChannel(deviceId: ProbeDevice.id(), transport: transport, playback: playback, log: logLine)
        voiceChannel = voice
        RadioPlayer.remoteSuppressed = true
        music.start()
        voice.start()
        configureSession(duck: false)
        // pause our music while another app plays its own (Reels): the system hints that secondary audio should be silent
        otherAudioTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self, let m = self.musicChannel else { return }
                let other = AVAudioSession.sharedInstance().secondaryAudioShouldBeSilencedHint
                if other != m.yielded { self.log.add("other app audio \(other ? "started" : "stopped")"); m.yieldToOtherAudio(other); if !self.speaking { self.configureSession(duck: false) } }
                try? await Task.sleep(nanoseconds: 1_000_000_000)
            }
        }
    }

    private func stopTwoChannel() {
        guard musicChannel != nil else { return }
        otherAudioTask?.cancel()
        otherAudioTask = nil
        RadioPlayer.remoteSuppressed = false
        voiceChannel?.stop()
        voiceChannel = nil
        voicePlayback = nil
        musicChannel?.stop()
        musicChannel = nil
        speaking = false
        log.add("two-channel mode stopped")
    }

    func setDirectMusic(_ on: Bool) {
        directMusic = on
        guard liveOn else { return }
        if on { stopHistoryPoll(); startTwoChannel() } else { stopTwoChannel(); startHistoryPoll() }
    }

    /// the station's source or music switch changed (see observeSource)
    func sourceChanged() { musicChannel?.sourceChanged() }

    func observeSource(_ changes: AnyPublisher<String?, Never>) {
        changes.removeDuplicates().dropFirst().sink { [weak self] _ in self?.sourceChanged() }.store(in: &cancellables)
    }

    private func logSession(_ what: String, _ error: Error) {
        let e = error as NSError
        log.add("\(what) error code=\(e.code) domain=\(e.domain) \(e.localizedDescription)")
    }

    private func configureSession(duck: Bool) {
        let s = AVAudioSession.sharedInstance()
        do {
            // our own music playing: be the main (non-mixable) audio so the headset buttons and Now Playing come to us
            if let m = musicChannel, !m.yielded {
                try s.setCategory(.playback, mode: .default, options: [])
                try s.setActive(true)
                log.add("session .playback exclusive (own music) active")
                return
            }
            try s.setCategory(.playback, mode: .default, options: duck ? [.mixWithOthers, .duckOthers] : [.mixWithOthers])
            try s.setActive(true)
            log.add("session .playback \(duck ? "mixWithOthers+duckOthers" : "mixWithOthers") active")
        } catch { logSession("session config", error) }
    }

    /// keeps the app alive in the background so it can poll; plays zeros, so nothing is audible
    private func startSilentLoop() {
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
            log.add("silent mixWithOthers loop is used to keep the app alive in the background")
        } catch { logSession("silent loop", error) }
    }

    private func pollOnce() async {
        guard let api = api() else { log.add("poll: not signed in"); return }
        let inBg = backgroundSince != nil
        let gap = lastPoll.map { String(format: "gap=%.1fs", Date().timeIntervalSince($0)) } ?? "gap=-"
        lastPoll = Date()
        do {
            let messages = try await api.history().messages
            let fresh = messages.filter { !seen.contains($0.id) }
            let first = seen.isEmpty
            messages.forEach { seen.insert($0.id) }
            if inBg || !fresh.isEmpty { log.add("poll ok n=\(messages.count) new=\(first ? 0 : fresh.count) \(gap) \(state)") }
            if !first { for m in fresh.reversed() where liveOn { await speak(m, api) } }
        } catch {
            log.add("poll FAILED \(error) \(gap) \(state)")
        }
    }

    private func speak(_ m: RadioInfo.Message, _ api: Api) async {
        speaking = true
        defer { speaking = false }
        log.add("speak \(m.id.prefix(8)) \(state)")
        configureSession(duck: true)
        if let data = await serverClip(api, m.id), let p = try? AVAudioPlayer(data: data) {
            p.delegate = self
            speechPlayer = p
            log.add("playing server TTS \(String(format: "%.1f", p.duration)) s")
            await wait { p.play() }
            speechPlayer = nil
        } else {
            let u = AVSpeechUtterance(string: m.text)
            u.voice = AVSpeechSynthesisVoice(language: Locale.preferredLanguages.first ?? "en-US")
            log.add("playing FALLBACK on-device speech")
            await wait { synth.speak(u); return true }
        }
        endDuck()
    }

    /// gives the music (ours or other apps') its volume back after a phrase
    private func endDuck() {
        if let music = musicChannel, music.isPlaying {
            // our own music: duck by volume, keep the session active so it keeps playing
            music.setVolume(1)
            log.add("music volume back to 1")
            if liveOn { configureSession(duck: false) }
            return
        }
        musicChannel?.setVolume(1)
        // give the other audio its volume back
        silent?.pause()
        do { try AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation) } catch { logSession("setActive(false) after speech", error) }
        if liveOn { configureSession(duck: false); silent?.play() }
    }

    private func wait(_ start: () -> Bool) async {
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
            finish = c
            if !start() { finish = nil; c.resume() }
        }
    }

    private func finished() { finish?.resume(); finish = nil }

    // MARK: - Logging hooks

    private func registerObservers() {
        func observe(_ name: Notification.Name, _ handler: @escaping @MainActor (Notification) -> Void) {
            observers.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { n in Task { @MainActor in handler(n) } })
        }
        observe(UIApplication.didEnterBackgroundNotification) { [weak self] _ in
            guard let self else { return }
            backgroundSince = Date()
            log.add("entered background, \(state)")
        }
        observe(UIApplication.willEnterForegroundNotification) { [weak self] _ in
            guard let self else { return }
            log.add("entering foreground, \(state)")
            backgroundSince = nil
        }
        observe(AVAudioSession.interruptionNotification) { [weak self] n in
            guard let self, liveOn else { return }
            let t = (n.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt) ?? 99
            let reason = (n.userInfo?[AVAudioSessionInterruptionReasonKey] as? UInt).map(String.init) ?? "none"
            let opts = (n.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt).map(String.init) ?? "none"
            log.add("interruption \(t == 1 ? "began" : t == 0 ? "ended" : "type \(t)") reason=\(reason) options=\(opts) \(state)")
            if t == 1, let m = musicChannel {
                // another app took the audio (Reels): our music yields, voice goes on over it as a mixable session
                m.yieldToOtherAudio(true)
                configureSession(duck: false)
            }
            if t == 0, liveOn { configureSession(duck: speaking); silent?.play() }
        }
        observe(AVAudioSession.routeChangeNotification) { [weak self] n in
            guard let self, liveOn else { return }
            let reason = (n.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt).map(String.init) ?? "?"
            let outs = AVAudioSession.sharedInstance().currentRoute.outputs.map { $0.portType.rawValue }
            log.add("route change reason=\(reason) outputs=\(outs)")
        }
    }

    private func registerRemoteCommands() {
        let c = MPRemoteCommandCenter.shared()
        let list: [(String, MPRemoteCommand)] = [("play", c.playCommand), ("pause", c.pauseCommand), ("togglePlayPause", c.togglePlayPauseCommand), ("nextTrack", c.nextTrackCommand), ("previousTrack", c.previousTrackCommand)]
        for (name, command) in list {
            command.addTarget { [weak self] _ in
                Task { @MainActor in
                    guard let self, self.liveOn else { return }
                    self.log.add("remote command \(name) received \(self.state)")
                    if name == "nextTrack" { self.musicChannel?.next() }
                    if let m = self.musicChannel {
                        if name == "play" { m.setUserPaused(false) }
                        // the system may keep sending pause for the headset press; pause while paused means resume
                        if name == "pause" { m.setUserPaused(!m.userPaused) }
                        if name == "togglePlayPause" { m.setUserPaused(!m.userPaused) }
                    }
                    if name == "previousTrack" { self.musicChannel?.previous() }
                }
                return .success
            }
        }
    }
}

extension VoiceProbeController: UNUserNotificationCenterDelegate {
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        await MainActor.run { log.add("willPresent \(notification.request.identifier) (app in foreground)") }
        return [.banner, .sound, .list]
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        await MainActor.run { log.add("didReceive \(response.notification.request.identifier) action=\(response.actionIdentifier)") }
    }
}

extension VoiceProbeController: AVAudioPlayerDelegate, AVSpeechSynthesizerDelegate {
    nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        Task { @MainActor in self.finished() }
    }
    nonisolated func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: Error?) {
        Task { @MainActor in self.log.add("player decode error \(error.map { "\(($0 as NSError).code)" } ?? "?")"); self.finished() }
    }
    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        Task { @MainActor in self.finished() }
    }
    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        Task { @MainActor in self.finished() }
    }
}

struct VoiceProbeView: View {
    @EnvironmentObject private var probe: VoiceProbeController
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        List {
            Section("Звук уведомления") {
                Picker("Длина", selection: $probe.length) { ForEach(ProbeClipMath.lengths, id: \.self) { Text("\($0) с").tag($0) } }
                    .pickerStyle(.segmented)
                Picker("Формат", selection: $probe.format) { ForEach(ProbeClipFormat.allCases) { Text($0.label).tag($0) } }
                Button { probe.scheduleNotification() } label: {
                    HStack {
                        Text("Запланировать через 15 с")
                        if probe.busy { Spacer(); ProgressView() }
                    }
                }.disabled(probe.busy)
                if let c = probe.countdown {
                    Text("Сработает через \(c) с. Откройте Reels").font(.headline)
                }
            }
            Section("Живой голос") {
                Toggle("Живой голос", isOn: Binding(get: { probe.liveOn }, set: { probe.setLive($0) }))
                Toggle("Музыка напрямую (2 канала)", isOn: Binding(get: { probe.directMusic }, set: { probe.setDirectMusic($0) }))
                if let n = probe.musicNote { Text(verbatim: n).font(.caption).foregroundStyle(.secondary) }
                if probe.speaking { Text("Говорит…").foregroundStyle(.secondary) }
            }
            Section("Журнал") {
                ForEach(Array(probe.log.lines.enumerated().reversed()), id: \.offset) { _, line in
                    Text(verbatim: line).font(.system(.caption2, design: .monospaced))
                }
            }
        }
        .navigationTitle(Text(verbatim: "Проверка голоса"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarLeading) { Button("Копировать") { UIPasteboard.general.string = probe.log.text } }
            ToolbarItem(placement: .topBarTrailing) { Button("Готово") { dismiss() } }
        }
    }
}
#endif
