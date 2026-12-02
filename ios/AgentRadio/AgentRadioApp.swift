import SwiftUI

@main
struct AgentRadioApp: App {
    @StateObject private var radio: RadioPlayer
    @StateObject private var store: RemoteStore
    @StateObject private var reply: VoiceReplyController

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
    }

    var body: some Scene {
        WindowGroup {
            RemoteView()
                .environmentObject(radio)
                .environmentObject(store)
                .environmentObject(reply)
        }
    }
}
