import SwiftUI
#if VOICE_PROBE
import Combine
#endif

@main
struct AgentRadioApp: App {
    @StateObject private var radio: RadioPlayer
    @StateObject private var store: RemoteStore
    @StateObject private var reply: VoiceReplyController
    #if VOICE_PROBE
    @StateObject private var probe: VoiceProbeController
    #endif

    init() {
        let player = RadioPlayer()
        _radio = StateObject(wrappedValue: player)
        let store = RemoteStore(player: player)
        _store = StateObject(wrappedValue: store)
        let vr = VoiceReplyController()
        Api.trace = { [weak player] in player?.log.add($0) }
        vr.api = { [weak store] in store?.currentApi }
        vr.pauseRadio = { [weak player] in
            guard let player, player.wantsPlaying else { return false }
            player.stop(); return true
        }
        vr.resumeRadio = { [weak player] in player?.play() }
        _reply = StateObject(wrappedValue: vr)
        #if VOICE_PROBE
        let probe = VoiceProbeController(player: player, api: { [weak store] in store?.currentApi })
        probe.observeSource(store.$radio.map { r in r.map { "\($0.station.source)|\($0.station.musicOn.map(String.init) ?? "-")" } }.eraseToAnyPublisher())
        _probe = StateObject(wrappedValue: probe)
        #endif
        // player diagnostics to the server, like the web player: every 15 s, what the in-app log gained
        Task { @MainActor [weak player, weak store] in
            while true {
                try? await Task.sleep(nanoseconds: 15_000_000_000)
                guard let player, let api = store?.currentApi else { continue }
                let batch = player.log.takePending()
                if batch.isEmpty { continue }
                do { try await api.diag(batch) } catch { player.log.putBack(batch) }
            }
        }
    }

    var body: some Scene {
        WindowGroup {
            RemoteView()
                .environmentObject(radio)
                .environmentObject(store)
                .environmentObject(reply)
                #if VOICE_PROBE
                .environmentObject(probe)
                #endif
        }
    }
}
