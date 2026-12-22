import Foundation
import Security

/// Parsing and display helpers for the personal stream URL.
enum StreamLink {
    /// Accepts any http(s) URL with a host; returns nil otherwise.
    static func parse(_ raw: String) -> URL? {
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: text),
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = url.host, !host.isEmpty else { return nil }
        return url
    }

    /// Host plus the `k` token with all but the first two characters hidden.
    static func masked(_ url: URL) -> (host: String, token: String?) {
        let host = url.host ?? ""
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems
        guard let token = items?.first(where: { $0.name == "k" })?.value, !token.isEmpty else {
            return (host, nil)
        }
        return (host, String(token.prefix(2)) + String(repeating: "•", count: 8))
    }

    /// Same URL with a cache-busting `_` query item so no proxy or cache serves old data.
    /// one random id per install, sent as pid= on every stream request so the server can tell this player's connections apart
    static let playerId: String = {
        let key = "player-id"
        if let id = UserDefaults.standard.string(forKey: key) { return id }
        let id = String(UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased().prefix(12))
        UserDefaults.standard.set(id, forKey: key)
        return id
    }()

    static func fresh(_ url: URL, now: Date = Date()) -> URL {
        guard var comps = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return url }
        var items = (comps.queryItems ?? []).filter { $0.name != "_" && $0.name != "pid" }
        items.append(URLQueryItem(name: "pid", value: playerId))
        items.append(URLQueryItem(name: "_", value: String(Int(now.timeIntervalSince1970 * 1000))))
        comps.queryItems = items
        return comps.url ?? url
    }
}

/// Minimal Keychain wrapper; the stream URL contains the listen token.
enum Keychain {
    private static let service = "agent-radio"

    private static func baseQuery(_ account: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: service,
         kSecAttrAccount as String: account]
    }

    /// Readable after the first unlock so playback can restart with the screen locked; never leaves this device (no backup, no sync).
    private static let accessible = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly

    /// updates the item in place (the old value stays if that fails), adds it when there is none
    @discardableResult
    static func save(_ value: String, account: String) -> Bool {
        let data = Data(value.utf8)
        let attrs: [String: Any] = [kSecValueData as String: data, kSecAttrAccessible as String: accessible]
        let updated = SecItemUpdate(baseQuery(account) as CFDictionary, attrs as CFDictionary)
        if updated == errSecSuccess { return true }
        guard updated == errSecItemNotFound else { return false }
        var query = baseQuery(account)
        query.merge(attrs) { $1 }
        return SecItemAdd(query as CFDictionary, nil) == errSecSuccess
    }

    /// the value and the Keychain status of reading it (errSecItemNotFound: there is none)
    static func read(account: String) -> (value: String?, status: OSStatus) {
        var query = baseQuery(account)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        guard status == errSecSuccess, let data = result as? Data else { return (nil, status) }
        return (String(data: data, encoding: .utf8), status)
    }

    static func load(account: String) -> String? { read(account: account).value }

    static func delete(account: String) {
        SecItemDelete(baseQuery(account) as CFDictionary)
    }

    static let migratedKey = "keychain-this-device-only"

    /// Once per install: items saved by earlier builds (AfterFirstUnlock, which backups carry to another phone) get the
    /// ThisDeviceOnly class. An item is re-saved only after it was read, in place, so the value is never lost.
    /// The flag is set only when every account was read or is absent; a locked Keychain tries again next launch.
    static func migrateOnce(accounts: [String], defaults: UserDefaults = .standard) {
        guard !defaults.bool(forKey: migratedKey) else { return }
        var done = true
        for account in accounts {
            let r = read(account: account)
            if let v = r.value { if !save(v, account: account) { done = false } }
            else if r.status != errSecItemNotFound { done = false }
        }
        if done { defaults.set(true, forKey: migratedKey) }
    }
}
