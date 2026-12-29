import Combine
import SwiftUI

@main
struct AgentRadioApp: App {
    @StateObject private var radio: RadioPlayer
    @StateObject private var store: RemoteStore
    @StateObject private var reply: VoiceReplyController
    @StateObject private var twoChannel: TwoChannelPlayer
    #if VOICE_PROBE
    @StateObject private var probe: VoiceProbeController
    #endif
    private let monitor: DiagMonitor
    private let reporter = StateReporter()

    init() {
        Keychain.migrateOnce(accounts: [RadioPlayer.keychainAccount, RemoteStore.tokenAccount])
        let player = RadioPlayer()
        monitor = DiagMonitor(log: player.log)
        monitor.start()
        _radio = StateObject(wrappedValue: player)
        let store = RemoteStore(player: player)
        _store = StateObject(wrappedValue: store)
        let vr = VoiceReplyController()
        Api.trace = { [weak player] in player?.log.add($0) }
        vr.api = { [weak store] in store?.currentApi }
        let two = TwoChannelPlayer(radio: player, api: { [weak store] in store?.currentApi })
        two.observeSource(store.$radio.map { r in r.map { "\($0.station.source)|\($0.station.musicOn.map(String.init) ?? "-")" } }.eraseToAnyPublisher())
        two.summaryLang = { [weak store] in store?.radio?.settings?.lang }
        // which voices the phone has for messages without a clip (the list is slow to load, not on the main thread)
        Task { @MainActor [weak player] in
            let line = await Task.detached { PhoneVoice.summary(PhoneVoice.installed()) }.value
            player?.log.add("voice: phone voices \(line)")
        }
        // two-channel mode has its own switch and sliders; the station's balance is only their first value
        store.$radio.compactMap { $0?.station }.sink { [weak two] s in two?.adoptStationLevels(musicDb: s.musicGainDb, voiceDb: s.voiceGainDb) }.store(in: &two.cancellablesForApp)
        // the station changed to a real source elsewhere (web, another device): the phone folder is dropped
        store.$radio.compactMap { $0?.station.source }.removeDuplicates().sink { [weak store, weak two] src in
            guard let two, store?.busy == nil, src != .silence else { return }
            two.library.select(nil)
        }.store(in: &two.cancellablesForApp)
        _twoChannel = StateObject(wrappedValue: two)
        // recording a voice reply pauses whatever plays (the stream or the two channels) and resumes it after
        vr.pauseRadio = { [weak player, weak two] in
            if let two, two.isActive { two.stop(); return true }
            guard let player, player.wantsPlaying else { return false }
            player.stop(); return true
        }
        vr.resumeRadio = { [weak player, weak two] in
            if let two, two.mode == .twoChannels { two.start() } else { player?.play() }
        }
        _reply = StateObject(wrappedValue: vr)
        // sign-out and an expired session: the voice reply, two-channel mode, playback and the stream link end here
        store.onSignOut = { [weak player, weak two, weak vr] in
            vr?.abort()
            two?.stop()
            player?.clearURL()
            return two?.departure
        }
        #if VOICE_PROBE
        let probe = VoiceProbeController(player: player, api: { [weak store] in store?.currentApi })
        _probe = StateObject(wrappedValue: probe)
        #endif
        // the "state:" line: at once on a change, every 30 s while something plays
        let reporter = reporter
        Task { @MainActor [weak player, weak two] in
            while true {
                try? await Task.sleep(nanoseconds: 1_000_000_000)
                guard let player, let two else { return }
                let snap: StateSnapshot? = two.isActive ? two.snapshot() : player.wantsPlaying ? player.snapshot() : nil
                reporter.tick(snap) { line, upload in player.log.add(line, upload: upload) }
            }
        }
        // player diagnostics to the server, like the web player: every 15 s, what the in-app log gained
        Task { @MainActor [weak player, weak store] in
            while true {
                try? await Task.sleep(nanoseconds: 15_000_000_000)
                guard let player, let api = store?.currentApi else { continue }
                await DiagBatch.flush(player.log) { try await api.diag($0) }
            }
        }
    }

    var body: some Scene {
        WindowGroup {
            RemoteView()
                .environmentObject(radio)
                .environmentObject(store)
                .environmentObject(reply)
                .environmentObject(twoChannel)
                .environmentObject(twoChannel.library)
                #if VOICE_PROBE
                .environmentObject(probe)
                #endif
        }
    }
}
