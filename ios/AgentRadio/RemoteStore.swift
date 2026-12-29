import AuthenticationServices
import CryptoKit
import Security
import Foundation
import UIKit

/// Server address, the app's session, and the remote's data. Audio itself stays in `RadioPlayer`.
@MainActor
final class RemoteStore: NSObject, ObservableObject {
    @Published private(set) var origin: URL?
    @Published private(set) var signedIn = false
    @Published private(set) var radio: RadioInfo?
    @Published private(set) var live: LiveInfo?
    @Published var notice: String?
    @Published private(set) var busy: String?
    @Published private(set) var signingIn = false
    /// optimistic value of the music switch while the server catches up
    @Published private(set) var musicOn: Bool?
    @Published private(set) var waitVoice: Bool?

    private static let originKey = "server-host"
    static let tokenAccount = "app-session"
    private var pollTask: Task<Void, Never>?
    private weak var player: RadioPlayer?
    private var authSession: ASWebAuthenticationSession?
    private var verifier: String?
    /// bumped by every sign-out: answers of requests that began before it are dropped
    private var epoch = 0
    /// set by the app: ends the local side of the session (voice reply, two-channel mode, playback, the stream link);
    /// returns the task that sends DELETE voice/device, which the logout call waits for
    var onSignOut: (() -> Task<Void, Never>?)?

    /// the server voices; nil until loaded, the voice row stays hidden then
    @Published private(set) var voices: VoicesInfo?
    private var voicesLang: String?
    /// the voice picked in the menu until the server confirms it
    @Published private(set) var pickedVoice: String?

    init(player: RadioPlayer) {
        self.player = player
        super.init()
        origin = Self.savedOrigin(UserDefaults.standard)
        signedIn = origin != nil && Keychain.load(account: Self.tokenAccount) != nil
    }

    /// the saved server address; an http one (from an older build) counts as signed out: its token is dropped
    static func savedOrigin(_ defaults: UserDefaults) -> URL? {
        guard let url = defaults.string(forKey: originKey).flatMap(URL.init(string:)) else { return nil }
        guard url.scheme?.lowercased() == "https" else {
            Keychain.delete(account: tokenAccount)
            return nil
        }
        return url
    }

    var currentApi: Api? { api }

    private var api: Api? {
        guard let origin, let token = Keychain.load(account: Self.tokenAccount) else { return nil }
        return Api(origin: origin, token: token)
    }

    // MARK: - Server and sign-in

    /// Accepts "music.example.com" or an https:// URL; returns the origin. http:// is refused: the session token must not travel in clear.
    static func parseOrigin(_ raw: String) -> URL? {
        var text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.isEmpty { return nil }
        if !text.contains("://") { text = "https://" + text }
        guard let url = URL(string: text), let host = url.host, host.contains("."),
              url.scheme?.lowercased() == "https" else { return nil }
        var c = URLComponents()
        c.scheme = "https"
        c.host = host
        c.port = url.port
        return c.url
    }

    /// Opens the site in the system browser sheet: password and passkey sign-in both work there.
    func signIn(server raw: String) {
        guard let url = Self.parseOrigin(raw) else { notice = tr("server.invalid"); return }
        origin = url
        UserDefaults.standard.set(url.absoluteString, forKey: Self.originKey)
        // PKCE: only this app, holding the verifier, can trade the code the site returns
        var bytes = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else { return }
        let v = Self.base64url(Data(bytes))
        verifier = v
        let cc = Self.base64url(Data(SHA256.hash(data: Data(v.utf8))))
        var comps = URLComponents(url: url.appendingPathComponent("login"), resolvingAgainstBaseURL: false)!
        comps.queryItems = [URLQueryItem(name: "app", value: "1"), URLQueryItem(name: "cc", value: cc)]
        let start = comps.url!
        let session = ASWebAuthenticationSession(url: start, callbackURLScheme: "agentradio") { [weak self] callback, error in
            Task { @MainActor in self?.finishSignIn(callback, error) }
        }
        session.presentationContextProvider = self
        session.prefersEphemeralWebBrowserSession = false
        authSession = session
        signingIn = true
        if !session.start() { signingIn = false; notice = tr("signin.openFailed") }
    }

    private func finishSignIn(_ callback: URL?, _ error: Error?) {
        authSession = nil
        if let error = error as? ASWebAuthenticationSessionError, error.code == .canceledLogin { signingIn = false; return }
        guard let callback, let origin, let verifier,
              let code = URLComponents(url: callback, resolvingAgainstBaseURL: false)?
                .queryItems?.first(where: { $0.name == "code" })?.value, !code.isEmpty else {
            signingIn = false
            notice = tr("signin.failed")
            return
        }
        self.verifier = nil
        Task {
            defer { signingIn = false }
            do {
                let token = try await Api.exchange(origin: origin, code: code, verifier: verifier)
                Keychain.save(token, account: Self.tokenAccount)
                signedIn = true
                player?.log.add("signed in, host=\(origin.host ?? "?")")
                start()
            } catch {
                notice = tr("signin.failed")
            }
        }
    }

    static func base64url(_ d: Data) -> String {
        d.base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    /// `logout`: also ends the session on the server (a sign-out by the user); an expired session (401) only cleans up here
    func signOut(logout: Bool = true) {
        // the session as it is now: the logout must carry this token, whatever is signed in by the time it goes out
        let ended = logout ? api : nil
        epoch += 1
        stop()
        // before the token is deleted: the two-channel stop reads it for DELETE voice/device
        let departure = onSignOut?()
        Keychain.delete(account: Self.tokenAccount)
        signedIn = false
        radio = nil
        live = nil
        voices = nil
        player?.log.add("signed out")
        guard let ended else { return }
        Task {
            await departure?.value
            do { try await ended.logout() } catch { await MainActor.run { player?.log.add("logout request failed (ignored)") } }
        }
    }

    // MARK: - Data

    func start() {
        guard pollTask == nil, signedIn else { return }
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                // the whole state every 5 s: a switch flipped on another device shows up here quickly
                await self.refresh()
                try? await Task.sleep(nanoseconds: 5_000_000_000)
            }
        }
    }

    func stop() {
        pollTask?.cancel()
        pollTask = nil
    }

    func refresh() async {
        guard let api else { return }
        let ep = epoch
        do {
            let r = try await api.radio()
            // signed out while it was loading: nothing is written back (the stream link least of all)
            guard ep == epoch else { return }
            radio = r
            player?.loURL = r.station.listenLoUrl.flatMap(StreamLink.parse)
            if let url = StreamLink.parse(r.station.listenUrl), player?.streamURL != url {
                player?.saveURL(url.absoluteString)
            }
            await refreshLive()
            await refreshVoices(lang: r.settings?.lang)
        } catch { handle(error, epoch: ep) }
    }

    /// the voice list changes with the summary language (the default voice does); a failure is tried again on the next refresh
    private func refreshVoices(lang: String?) async {
        guard let api, let lang, voices == nil || voicesLang != lang else { return }
        let ep = epoch
        let v = try? await api.voices()
        guard ep == epoch, let v else { return }
        voices = v
        voicesLang = lang
    }

    private func refreshLive() async {
        guard let api else { return }
        let ep = epoch
        do {
            let l = try await api.live()
            guard ep == epoch else { return }
            live = l
        } catch { handle(error, epoch: ep) }
    }

    /// `epoch`: the sign-out count when the request began; an answer to an older session does not end the new one
    private func handle(_ error: Error, epoch ep: Int? = nil) {
        guard ep == nil || ep == epoch else { return }
        if case ApiError.unauthorized = error {
            signOut(logout: false)
            notice = tr("session.expired")
        }
    }

    // MARK: - Actions

    func setSource(_ s: Source, key: String) {
        guard let api, busy == nil else { return }
        busy = key
        let kind: String
        switch s {
        case .relay: kind = "station"
        case .playlist: kind = "folder"
        case .userPlaylist: kind = "playlist"
        case .silence: kind = "silence"
        }
        player?.log.add("ui: source \(kind) key=\(key.prefix(8))")
        Task {
            do { try await api.setSource(s) } catch { handle(error); notice = tr("notice.switchFailed") }
            await refresh()
            busy = nil
        }
    }

    func setWaitVoice(_ on: Bool) {
        guard let api else { return }
        player?.log.add("ui: wait-voice switch \(on ? "on" : "off")")
        waitVoice = on
        Task {
            do { try await api.setWaitVoice(on) } catch { handle(error); notice = tr("notice.settingFailed") }
            await refresh()
            waitVoice = nil
        }
    }

    /// a row of the voice menu: a server voice, or a voice of this device (kept here; the server only learns "device")
    func pickVoice(_ id: String, lang: String) {
        guard let api, !id.isEmpty else { return }
        player?.log.add("ui: voice \(id) for \(lang)")
        var key = id
        if id.hasPrefix(VoiceMenu.devicePrefix) {
            PhoneVoice.choose(String(id.dropFirst(VoiceMenu.devicePrefix.count)), lang: lang)
            key = VoiceMenu.device
        }
        pickedVoice = id
        Task {
            if key != radio?.settings?.voice {
                do { try await api.setVoice(key) } catch { handle(error); notice = tr("notice.settingFailed") }
                await refresh()
            }
            if pickedVoice == id { pickedVoice = nil }
        }
    }

    func setMusic(_ on: Bool) {
        guard let api else { return }
        player?.log.add("ui: station music switch \(on ? "on" : "off")")
        musicOn = on
        Task {
            do { try await api.setMusic(on) } catch { handle(error); notice = tr("notice.musicFailed") }
            await refresh()
            musicOn = nil
        }
    }

    func setLevels(music: Double? = nil, voice: Double? = nil) {
        guard let api else { return }
        player?.log.add("ui: station levels music=\(music.map { String(format: "%.0f", $0) } ?? "-") voice=\(voice.map { String(format: "%.0f", $0) } ?? "-") dB")
        Task {
            do { try await api.setLevels(music: music, voice: voice) } catch { handle(error); notice = tr("notice.saveFailed") }
        }
    }

    func replay(count: Int? = nil, id: String? = nil) {
        guard let api, busy == nil else { return }
        player?.log.add("ui: replay \(id.map { "id=\($0.prefix(8))" } ?? "count=\(count ?? 1)")")
        busy = id ?? "n\(count ?? 1)"
        Task {
            do {
                let r = id != nil ? try await api.replay(id: id!) : try await api.replay(count: count ?? 1)
                switch r.status {
                case "skipped": notice = tr("replay.skipped")
                case "waiting": notice = tr("replay.waiting")
                default: notice = tr("replay.onAir")
                }
            } catch {
                handle(error)
                if case ApiError.rateLimited = error { notice = tr("replay.rateLimited") } else { notice = tr("replay.failed") }
            }
            busy = nil
        }
    }
}

extension RemoteStore: ASWebAuthenticationPresentationContextProviding {
    nonisolated func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        MainActor.assumeIsolated {
            UIApplication.shared.connectedScenes
                .compactMap { ($0 as? UIWindowScene)?.keyWindow }
                .first ?? ASPresentationAnchor()
        }
    }
}
