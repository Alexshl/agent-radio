import Foundation

// MARK: - Models (subset of src/client/api/types.ts)

enum Source: Codable, Equatable {
    case relay(url: String, name: String?)
    case playlist(dir: String, order: String?)
    case userPlaylist(id: String)
    case silence

    private enum K: String, CodingKey { case type, url, name, dir, order, playlistId }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: K.self)
        switch try c.decode(String.self, forKey: .type) {
        case "relay": self = .relay(url: try c.decode(String.self, forKey: .url), name: try c.decodeIfPresent(String.self, forKey: .name))
        case "playlist": self = .playlist(dir: try c.decode(String.self, forKey: .dir), order: try c.decodeIfPresent(String.self, forKey: .order))
        case "userplaylist": self = .userPlaylist(id: try c.decode(String.self, forKey: .playlistId))
        default: self = .silence
        }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: K.self)
        switch self {
        case let .relay(url, name):
            try c.encode("relay", forKey: .type); try c.encode(url, forKey: .url); try c.encodeIfPresent(name, forKey: .name)
        case let .playlist(dir, order):
            try c.encode("playlist", forKey: .type); try c.encode(dir, forKey: .dir); try c.encodeIfPresent(order, forKey: .order)
        case let .userPlaylist(id):
            try c.encode("userplaylist", forKey: .type); try c.encode(id, forKey: .playlistId)
        case .silence:
            try c.encode("silence", forKey: .type)
        }
    }
}

struct RadioInfo: Decodable {
    struct Station: Decodable {
        let id: String
        let source: Source
        let musicGainDb: Double
        let voiceGainDb: Double
        let listenUrl: String
        /// the light 64k AAC stream; nil on an older server
        let listenLoUrl: String?
        /// nil until the server knows the music switch; the toggle stays hidden then
        let musicOn: Bool?
    }
    struct Preset: Decodable, Identifiable { let id, name, description, url: String }
    struct Message: Decodable, Identifiable {
        let id, session, text, createdAt: String
        let host: String?
        let canReply: Bool?
    }
    struct Settings: Decodable {
        let waitVoiceReply: Bool?
        /// the language of the spoken summaries ("ru", "uk")
        var lang: String? = nil
        /// the key of a server voice, "device" (every device reads by itself, no clips) or nil (the server default)
        var voice: String? = nil
    }
    let station: Station
    let settings: Settings?
    let presets: [Preset]
    let messages: [Message]
}

/// GET app/voices
struct VoicesInfo: Decodable {
    /// lang "multi" speaks any language
    struct Voice: Decodable, Equatable { let key, label, lang: String }
    let voices: [Voice]
    /// what speaks when no voice is chosen, for the summary language of the account
    let defaultVoice: String?
}

struct LiveInfo: Decodable {
    let up: Bool
    let listeners: Int
    let title: String?
}



struct ReplayResult: Decodable { let status: String; let ids: [String] }

struct Empty: Decodable {}

/// rateLimited: HTTP 429 (rate_limited), try again in a minute
enum ApiError: Error { case unauthorized, rateLimited, http(Int), bad }

/// the body of POST /api/app/diag; the server takes at most 8 KiB and 100 events
struct DiagBody: Encodable {
    private struct E: Encodable { let t: Double; let type: String; let data: [String: String] }
    private let events: [E]
    init(events: [(t: Double, msg: String)]) {
        self.events = events.map { E(t: $0.t, type: "ios", data: ["msg": String($0.msg.prefix(300))]) }
    }
}

// MARK: - Client

/// Talks to /api/app/* with the session token the site handed to the app (see /api/auth/app-handoff).
struct Api {
    /// set by the app: diagnostic lines go to the in-app log (… → Журнал)
    @MainActor static var trace: ((String) -> Void)?
    let origin: URL
    let token: String

    private static let session: URLSession = {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.httpShouldSetCookies = false
        cfg.httpCookieAcceptPolicy = .never
        cfg.timeoutIntervalForRequest = 15
        return URLSession(configuration: cfg)
    }()

    private func request(_ method: String, _ path: String, body: Encodable? = nil, query: [URLQueryItem] = [], timeout: TimeInterval? = nil,
                         bearer: Bool = false) async throws -> Data {
        var url = origin.appendingPathComponent("api").appendingPathComponent(path)
        if !query.isEmpty, var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) {
            parts.queryItems = query
            url = parts.url ?? url
        }
        var req = URLRequest(url: url)
        req.httpMethod = method
        if let timeout { req.timeoutInterval = timeout }
        if bearer {
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        } else {
            let cookie = origin.scheme == "https" ? "__Host-ar_session" : "ar_session"
            req.setValue("\(cookie)=\(token)", forHTTPHeaderField: "Cookie")
        }
        // the server's CSRF check accepts its own origin
        req.setValue(origin.absoluteString, forHTTPHeaderField: "Origin")
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONEncoder().encode(body)
        }
        let began = Date()
        let data: Data, resp: URLResponse
        do { (data, resp) = try await Self.session.data(for: req) } catch {
            await Self.note(method, path, status: nil, error: error, since: began)
            throw error
        }
        let status = (resp as? HTTPURLResponse)?.statusCode
        await Self.note(method, path, status: status, error: nil, since: began)
        guard let http = resp as? HTTPURLResponse else { throw ApiError.bad }
        if http.statusCode == 401 { throw ApiError.unauthorized }
        if http.statusCode == 429 { throw ApiError.rateLimited }
        guard (200..<300).contains(http.statusCode) else { throw ApiError.http(http.statusCode) }
        return data
    }

    /// one log line for a failed or slow request (the long poll may be slow; the diagnostics upload itself is not logged)
    private static func note(_ method: String, _ path: String, status: Int?, error: Error?, since: Date) async {
        guard path != "app/diag" else { return }
        let text = error.map { ($0 as? URLError).map { "URLError \($0.code.rawValue)" } ?? "\(type(of: $0))" }
        guard let line = HTTPNote.line(method: method, path: path, status: status, error: text, seconds: Date().timeIntervalSince(since), longPoll: path == "app/voice/next") else { return }
        await MainActor.run { Api.trace?(line) }
    }

    /// Any JSON call; `raw` sends a ready body (multipart) instead of encoding one.
    func call<T: Decodable>(_ method: String, _ path: String, body: Encodable? = nil, raw: (Data, String)? = nil) async throws -> T {
        if let raw {
            var req = URLRequest(url: origin.appendingPathComponent("api").appendingPathComponent(path))
            req.httpMethod = method
            req.timeoutInterval = 120
            let cookie = origin.scheme == "https" ? "__Host-ar_session" : "ar_session"
            req.setValue("\(cookie)=\(token)", forHTTPHeaderField: "Cookie")
            req.setValue(origin.absoluteString, forHTTPHeaderField: "Origin")
            req.setValue(raw.1, forHTTPHeaderField: "Content-Type")
            req.httpBody = raw.0
            let (data, resp) = try await Self.session.data(for: req)
            guard let http = resp as? HTTPURLResponse else { throw ApiError.bad }
            if http.statusCode == 401 { throw ApiError.unauthorized }
            // before the JSON body is tried as T: a 429 body is an error, whatever it decodes to
            if http.statusCode == 429 { throw ApiError.rateLimited }
            await MainActor.run { Api.trace?("upload \(HTTPNote.cleanPath(path)): \(raw.0.count) B → HTTP \(http.statusCode)") }
            // the reply endpoint answers {status:'failed', error} with a 2xx or an error code with a JSON body
            if !(200..<300).contains(http.statusCode), (try? JSONDecoder().decode(T.self, from: data)) == nil { throw ApiError.http(http.statusCode) }
            return try JSONDecoder().decode(T.self, from: data)
        }
        let data = try await request(method, path, body: body)
        if T.self == Empty.self { return Empty() as! T }
        return try JSONDecoder().decode(T.self, from: data)
    }

    private func get<T: Decodable>(_ path: String) async throws -> T {
        try JSONDecoder().decode(T.self, from: try await request("GET", path))
    }

    /// Trades the one-time sign-in code + PKCE verifier for a session token.
    static func exchange(origin: URL, code: String, verifier: String) async throws -> String {
        struct B: Encodable { let code: String; let verifier: String }
        struct R: Decodable { let token: String }
        var req = URLRequest(url: origin.appendingPathComponent("api/auth/app-token"))
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue(origin.absoluteString, forHTTPHeaderField: "Origin")
        req.httpBody = try JSONEncoder().encode(B(code: code, verifier: verifier))
        let (data, resp) = try await session.data(for: req)
        guard (resp as? HTTPURLResponse)?.statusCode == 200 else { throw ApiError.unauthorized }
        return try JSONDecoder().decode(R.self, from: data).token
    }

    struct History: Decodable { let messages: [RadioInfo.Message] }
    func history() async throws -> History { try await get("app/history") }

    func radio() async throws -> RadioInfo { try await get("app/radio") }
    func voices() async throws -> VoicesInfo { try await get("app/voices") }
    func live() async throws -> LiveInfo { try await get("app/live") }

    func setSource(_ s: Source) async throws { _ = try await request("PUT", "app/station/source", body: s) }

    func setWaitVoice(_ on: Bool) async throws {
        struct B: Encodable { let waitVoiceReply: Bool }
        _ = try await request("PATCH", "app/settings", body: B(waitVoiceReply: on))
    }

    func setVoice(_ key: String) async throws {
        struct B: Encodable { let voice: String }
        _ = try await request("PATCH", "app/settings", body: B(voice: key))
    }

    func setLang(_ lang: String, voice: String?) async throws {
        struct B: Encodable { let lang: String; let voice: String? }
        _ = try await request("PATCH", "app/settings", body: B(lang: lang, voice: voice))
    }

    func diag(_ events: [(t: Double, msg: String)]) async throws {
        _ = try await request("POST", "app/diag", body: DiagBody(events: events))
    }

    /// POST /api/auth/logout: ends the session on the server; best effort, the caller ignores errors
    func logout() async throws {
        _ = try await request("POST", "auth/logout")
    }

    /// A one-time address (it lives a minute) that opens the page signed in: asked for at the tap, never logged.
    func siteLink(page: SitePage) async throws -> URL {
        struct B: Encodable { let path: String }
        struct R: Decodable { let url: String }
        let data = try await request("POST", "auth/site-link", body: B(path: "/\(page.rawValue)"), timeout: 3, bearer: true)
        guard let url = SitePage.trusted(try JSONDecoder().decode(R.self, from: data).url, origin: origin) else { throw ApiError.bad }
        return url
    }

    func replay(count: Int) async throws -> ReplayResult {
        struct B: Encodable { let count: Int }
        return try JSONDecoder().decode(ReplayResult.self, from: try await request("POST", "app/history/replay", body: B(count: count)))
    }

    func replay(id: String) async throws -> ReplayResult {
        struct B: Encodable { let id: String }
        return try JSONDecoder().decode(ReplayResult.self, from: try await request("POST", "app/history/replay", body: B(id: id)))
    }
}

#if VOICE_PROBE
extension Api {
    /// the stored TTS clip of a history message (404 while none is stored)
    func historyAudio(id: String) async throws -> Data { try await request("GET", "app/history/\(id)/audio") }
    /// asks the server to synthesize the clip of a message that has none yet
    func synthesize(id: String) async throws { _ = try await request("POST", "app/history/\(id)/synthesize") }
}
#endif

// MARK: - Two-channel mode (see TwoChannel.swift)

extension Api: VoiceTransport {
    /// ignoreSwitch: the music switch of the station is for /stream, this device has its own
    func queue() async throws -> QueueInfo {
        try JSONDecoder().decode(QueueInfo.self, from: try await request("GET", "app/queue", query: [URLQueryItem(name: "ignoreSwitch", value: "1")]))
    }

    /// claim=1 on every poll: only such polls get the immediate takenOver answer (an old server ignores it)
    static func voiceNextQuery(device: String, wait: Int) -> [URLQueryItem] {
        [URLQueryItem(name: "device", value: device), URLQueryItem(name: "wait", value: String(wait)), URLQueryItem(name: "claim", value: "1")]
    }

    func voiceNext(device: String, wait: Int) async throws -> VoiceNextResponse {
        // the server holds the request for up to `wait` s, so the 15 s idle timeout would cut it
        let data = try await request("GET", "app/voice/next", query: Self.voiceNextQuery(device: device, wait: wait), timeout: TimeInterval(wait) + 15)
        return try JSONDecoder().decode(VoiceNextResponse.self, from: data)
    }

    func voiceClaim(device: String) async throws {
        struct B: Encodable { let device: String }
        _ = try await request("POST", "app/voice/claim", body: B(device: device))
    }

    func voiceState(id: String, device: String, state: String) async throws {
        struct B: Encodable { let device: String; let state: String }
        _ = try await request("POST", "app/voice/\(id)/state", body: B(device: device, state: state))
    }

    func voiceDeviceGone(device: String) async throws {
        _ = try await request("DELETE", "app/voice/device", query: [URLQueryItem(name: "device", value: device)])
    }

    /// `path` is the server-relative audioUrl, e.g. /api/app/history/<id>/audio
    func voiceAudio(path: String) async throws -> Data {
        var p = path
        if p.hasPrefix("/api/") { p.removeFirst(5) } else if p.hasPrefix("/") { p.removeFirst() }
        return try await request("GET", p)
    }
}
