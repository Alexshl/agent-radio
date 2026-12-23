import XCTest
@testable import AgentRadio

// MARK: - Diagnostics batches

@MainActor
final class DiagBatchTests: XCTestCase {
    private func events(_ n: Int, text: String) -> [DiagEvent] { (0..<n).map { (Double($0), "\($0) " + text) } }

    func testBatchFitsTheServerLimitsEvenWithCyrillic() {
        let long = String(repeating: "Привіт, світе. ", count: 40)   // cut to 300 characters by the body
        let all = events(150, text: long)
        let n = DiagBatch.fit(all)
        XCTAssertGreaterThan(n, 0)
        XCTAssertLessThanOrEqual(n, 100)
        XCTAssertLessThanOrEqual(DiagBatch.size(Array(all.prefix(n))), 8 * 1024)
        XCTAssertLessThanOrEqual(DiagBatch.size(Array(all.prefix(n))), DiagBatch.maxBytes)
        // and one more event would not have fit
        if n < 100 { XCTAssertGreaterThan(DiagBatch.size(Array(all.prefix(n + 1))), DiagBatch.maxBytes) }
    }

    func testShortEventsAreCappedAt100() {
        XCTAssertEqual(DiagBatch.fit(events(150, text: "x")), 100)
        XCTAssertEqual(DiagBatch.fit([]), 0)
    }

    func testTakePendingRespectsTheSize() {
        let log = EventLog()
        for i in 0..<60 { log.add("\(i) " + String(repeating: "Ж", count: 300)) }
        let batch = log.takePending()
        XCTAssertLessThanOrEqual(DiagBatch.size(batch), DiagBatch.maxBytes)
        XCTAssertEqual(log.pending.count, 60 - batch.count)
    }

    func testPutBackKeepsTheLimitAndDropsTheOldest() {
        let log = EventLog()
        for i in 0..<(EventLog.pendingLimit - 10) { log.add("new \(i)") }
        log.putBack((0..<30).map { (Double($0), "old \($0)") })
        XCTAssertEqual(log.pending.count, EventLog.pendingLimit)
        XCTAssertEqual(log.pending.first?.msg, "old 20")
        XCTAssertEqual(log.pending.last?.msg, "new \(EventLog.pendingLimit - 11)")
        XCTAssertFalse(log.pending.contains { $0.msg == "old 19" })
    }

    func testA413HalvesTheBatchUntilItFits() async {
        let all = events(40, text: "x")
        var sizes: [Int] = []
        let back = await DiagBatch.deliver(all) { b in
            sizes.append(b.count)
            if b.count > 10 { throw ApiError.http(413) }
        }
        XCTAssertTrue(back.isEmpty)
        XCTAssertEqual(sizes, [40, 20, 10, 10, 20, 10, 10])
        XCTAssertEqual(sizes.first, 40)
        XCTAssertEqual(sizes.filter { $0 <= 10 }.reduce(0, +), 40, "all events were delivered")
    }

    func testASingleEventThatGets413IsDropped() async {
        let all = events(3, text: "x")
        var sent: [String] = []
        let back = await DiagBatch.deliver(all) { b in
            if b.contains(where: { $0.msg.hasPrefix("1 ") }) { throw ApiError.http(413) }
            sent += b.map { $0.msg }
        }
        XCTAssertTrue(back.isEmpty)
        XCTAssertEqual(sent, ["0 x", "2 x"])
    }

    func test400DropsTheBatchAndOtherErrorsPutItBack() async {
        let all = events(5, text: "x")
        let dropped = await DiagBatch.deliver(all) { _ in throw ApiError.http(400) }
        XCTAssertTrue(dropped.isEmpty)
        let kept = await DiagBatch.deliver(all) { _ in throw ApiError.http(500) }
        XCTAssertEqual(kept.count, 5)
        // the first half failed softly: everything unsent goes back, in order
        var calls = 0
        let partial = await DiagBatch.deliver(all) { b in
            calls += 1
            if b.count > 2 { throw ApiError.http(413) }
            if calls == 2 { throw URLError(.notConnectedToInternet) }
        }
        XCTAssertEqual(partial.map { $0.msg }, all.map { $0.msg })
    }

    func testFlushPutsBackOnlyWhatFailed() async {
        let log = EventLog()
        for i in 0..<5 { log.add("e\(i)") }
        await DiagBatch.flush(log) { _ in throw URLError(.timedOut) }
        XCTAssertEqual(log.pending.count, 5)
        await DiagBatch.flush(log) { _ in }
        XCTAssertTrue(log.pending.isEmpty)
    }
}

// MARK: - Server address and Keychain

@MainActor
final class ServerAddressTests: XCTestCase {
    func testOnlyHttpsIsAccepted() {
        XCTAssertEqual(RemoteStore.parseOrigin("radio.example.com")?.absoluteString, "https://radio.example.com")
        XCTAssertEqual(RemoteStore.parseOrigin(" https://radio.example.com:8443/path ")?.absoluteString, "https://radio.example.com:8443")
        XCTAssertEqual(RemoteStore.parseOrigin("HTTPS://Radio.Example.com")?.scheme, "https")
        XCTAssertNil(RemoteStore.parseOrigin("http://radio.example.com"))
        XCTAssertNil(RemoteStore.parseOrigin("HTTP://radio.example.com"))
        XCTAssertNil(RemoteStore.parseOrigin("ftp://radio.example.com"))
        XCTAssertNil(RemoteStore.parseOrigin("localhost"))
        XCTAssertNil(RemoteStore.parseOrigin(""))
    }

    func testSavedHttpOriginCountsAsSignedOut() throws {
        let name = "server-address-test"
        let d = try XCTUnwrap(UserDefaults(suiteName: name)); d.removePersistentDomain(forName: name)
        d.set("http://radio.example.com", forKey: "server-host")
        XCTAssertNil(RemoteStore.savedOrigin(d))
        d.set("https://radio.example.com", forKey: "server-host")
        XCTAssertEqual(RemoteStore.savedOrigin(d)?.host, "radio.example.com")
        d.removePersistentDomain(forName: name)
    }

    func testStreamLinksStayHttpOrHttps() {
        XCTAssertNotNil(StreamLink.parse("http://example.com/stream/a.mp3?k=1"))
        XCTAssertNotNil(StreamLink.parse("https://example.com/stream/a.mp3?k=1"))
    }

    func testKeychainMigrationKeepsTheValueAndRunsOnce() throws {
        let name = "keychain-migration-test"
        let d = try XCTUnwrap(UserDefaults(suiteName: name)); d.removePersistentDomain(forName: name)
        let a = "test-migrate-\(UUID().uuidString)", missing = "test-missing-\(UUID().uuidString)"
        defer { Keychain.delete(account: a); d.removePersistentDomain(forName: name) }
        XCTAssertTrue(Keychain.save("secret-1", account: a))
        Keychain.migrateOnce(accounts: [a, missing], defaults: d)
        XCTAssertEqual(Keychain.load(account: a), "secret-1")
        XCTAssertTrue(d.bool(forKey: Keychain.migratedKey))
        // a later change is not touched by the flag, and save() replaces the value in place
        XCTAssertTrue(Keychain.save("secret-2", account: a))
        Keychain.migrateOnce(accounts: [a], defaults: d)
        XCTAssertEqual(Keychain.load(account: a), "secret-2")
        Keychain.delete(account: a)
        XCTAssertNil(Keychain.load(account: a))
    }
}

// MARK: - Auto quality

final class AutoQualityTests: XCTestCase {
    private let t0 = Date(timeIntervalSince1970: 1_000_000)

    func testTwoDropsWithinAMinuteGoLight() {
        var a = AutoQuality()
        XCTAssertFalse(a.registerDrop(at: t0, canGoLight: true))
        XCTAssertTrue(a.registerDrop(at: t0.addingTimeInterval(59), canGoLight: true))
        XCTAssertTrue(a.light)
    }

    func testDropsFarApartDoNotCount() {
        var a = AutoQuality()
        XCTAssertFalse(a.registerDrop(at: t0, canGoLight: true))
        XCTAssertFalse(a.registerDrop(at: t0.addingTimeInterval(61), canGoLight: true))
        XCTAssertFalse(a.light)
    }

    func testNoLightStreamNoSwitch() {
        var a = AutoQuality()
        XCTAssertFalse(a.registerDrop(at: t0, canGoLight: false))
        XCTAssertFalse(a.registerDrop(at: t0.addingTimeInterval(1), canGoLight: false))
        XCTAssertFalse(a.light)
    }

    func testMainStreamIsDueAfterFiveQuietMinutes() {
        var a = AutoQuality()
        _ = a.registerDrop(at: t0, canGoLight: true)
        _ = a.registerDrop(at: t0.addingTimeInterval(10), canGoLight: true)
        XCTAssertFalse(a.recoverDue(at: t0.addingTimeInterval(10 + 299)))
        XCTAssertTrue(a.recoverDue(at: t0.addingTimeInterval(10 + 300)))
        XCTAssertEqual(a.recoverDelay(at: t0.addingTimeInterval(110)), 200, accuracy: 0.001)
    }

    func testADropOnTheLightStreamPostponesTheWayBack() {
        var a = AutoQuality()
        _ = a.registerDrop(at: t0, canGoLight: true)
        _ = a.registerDrop(at: t0.addingTimeInterval(5), canGoLight: true)
        _ = a.registerDrop(at: t0.addingTimeInterval(200), canGoLight: true)
        XCTAssertTrue(a.light)
        XCTAssertFalse(a.recoverDue(at: t0.addingTimeInterval(499)))
        XCTAssertTrue(a.recoverDue(at: t0.addingTimeInterval(500)))
    }

    func testDelayHasAFloorAndClearGoesBackToMain() {
        var a = AutoQuality()
        _ = a.registerDrop(at: t0, canGoLight: true)
        _ = a.registerDrop(at: t0.addingTimeInterval(1), canGoLight: true)
        XCTAssertEqual(a.recoverDelay(at: t0.addingTimeInterval(1000)), 1)
        a.clear()
        XCTAssertFalse(a.light)
        XCTAssertFalse(a.recoverDue(at: t0.addingTimeInterval(1000)))
    }
}

// MARK: - Voice reply

@MainActor
final class VoiceReplyTextTests: XCTestCase {
    func testEveryLanguageHasTheRateLimitText() {
        XCTAssertEqual(ReplyText.all.count, 8)
        for (lang, t) in ReplyText.all { XCTAssertFalse(t.rateLimited.isEmpty, lang) }
    }

    func testPhaseKnowsItsReply() {
        typealias P = VoiceReplyController.Phase
        XCTAssertEqual(P.draft(id: "a", text: "").replyId, "a")
        XCTAssertEqual(P.waiting(id: "b", text: "x").replyId, "b")
        XCTAssertEqual(P.failed(id: "c", error: "").replyId, "c")
        XCTAssertNil(P.failed(id: nil, error: "").replyId)
        XCTAssertNil(P.idle.replyId)
        XCTAssertNil(P.delivered(text: "").replyId)
    }
}

// MARK: - Localization

final class LocalizationTests: XCTestCase {
    private func table(_ name: String, _ lang: String, ext: String = "strings") throws -> [String: Any] {
        let path = try XCTUnwrap(Bundle.main.path(forResource: name, ofType: ext, inDirectory: nil, forLocalization: lang), "\(name).\(ext) \(lang)")
        return try XCTUnwrap(NSDictionary(contentsOfFile: path) as? [String: Any])
    }

    func testBothLanguagesHaveTheSameKeys() throws {
        for (name, ext) in [("Localizable", "strings"), ("Localizable", "stringsdict"), ("InfoPlist", "strings")] {
            let uk = Set(try table(name, "uk", ext: ext).keys), en = Set(try table(name, "en", ext: ext).keys)
            XCTAssertEqual(uk.subtracting(en), [], "only in uk: \(name).\(ext)")
            XCTAssertEqual(en.subtracting(uk), [], "only in en: \(name).\(ext)")
            XCTAssertFalse(uk.isEmpty)
        }
    }

    func testValuesAreFilledAndKeepTheirPlaceholders() throws {
        let uk = try table("Localizable", "uk"), en = try table("Localizable", "en")
        func placeholders(_ s: String) -> [String] {
            (try! NSRegularExpression(pattern: "%[0-9$+.]*(lld|@|f)")).matches(in: s, range: NSRange(s.startIndex..., in: s)).map { String(s[Range($0.range, in: s)!]) }
        }
        for (k, v) in uk {
            let u = try XCTUnwrap(v as? String), e = try XCTUnwrap(en[k] as? String)
            XCTAssertFalse(u.isEmpty, k); XCTAssertFalse(e.isEmpty, k)
            XCTAssertEqual(placeholders(u), placeholders(e), k)
        }
    }

    private func sourceFiles() throws -> [URL] {
        let dir = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("AgentRadio")
        let files = try FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil).filter { $0.pathExtension == "swift" }
        try XCTSkipIf(files.isEmpty, "sources are not next to the tests")
        return files
    }

    func testEveryKeyUsedInCodeExists() throws {
        let known = Set(try table("Localizable", "uk").keys).union(try table("Localizable", "uk", ext: "stringsdict").keys)
        let patterns = [
            #"\btr\("([A-Za-z0-9.]+)""#,
            #"\b(?:Text|Label|Button|Section|NavigationLink|LabeledContent|Toggle|TextField)\("([a-z][A-Za-z0-9]*(?:\.[A-Za-z0-9]+)*)""#,
            #"\bdeviceLevel\("([a-z][A-Za-z0-9.]+)""#,
            #"\blevel\("([a-z][A-Za-z0-9.]+)""#,
            #"return "([a-z]+\.[A-Za-z]+)""#,
        ]
        var used = Set<String>()
        for f in try sourceFiles() {
            let text = try String(contentsOf: f, encoding: .utf8)
            for p in patterns {
                let re = try NSRegularExpression(pattern: p)
                for m in re.matches(in: text, range: NSRange(text.startIndex..., in: text)) {
                    used.insert(String(text[Range(m.range(at: 1), in: text)!]))
                }
            }
            // keys picked by a condition: LocalizedStringKey(cond ? "a" : "b")
            let re = try NSRegularExpression(pattern: #"LocalizedStringKey\(([^)]*)\)"#)
            for m in re.matches(in: text, range: NSRange(text.startIndex..., in: text)) {
                let inner = String(text[Range(m.range(at: 1), in: text)!])
                for q in try NSRegularExpression(pattern: #""([^"]+)""#).matches(in: inner, range: NSRange(inner.startIndex..., in: inner)) {
                    used.insert(String(inner[Range(q.range(at: 1), in: inner)!]))
                }
            }
        }
        XCTAssertGreaterThan(used.count, 30, "the scan found the keys")
        XCTAssertEqual(used.subtracting(known), [], "keys used in code but missing from Localizable.strings")
    }

    func testTheUiOfTheRemoteHasNoHardcodedUkrainianLeft() throws {
        let cyrillic = try NSRegularExpression(pattern: #"^[^/\n]*"[^"\n]*[А-Яа-яІіЇїЄє][^"\n]*""#, options: .anchorsMatchLines)
        for name in ["RemoteView", "RemoteStore", "TwoChannel", "TwoChannelPlayer", "LocalMusic"] {
            let dir = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("AgentRadio")
            let text = try String(contentsOf: dir.appendingPathComponent("\(name).swift"), encoding: .utf8)
            let hits = cyrillic.matches(in: text, range: NSRange(text.startIndex..., in: text))
                .map { String(text[Range($0.range, in: text)!]) }
                .filter { !$0.contains("VOICE_PROBE") && !$0.contains("Проверка голоса") }
            XCTAssertEqual(hits, [], name)
        }
    }

    func testUkrainianPluralsOfTracks() throws {
        let uk = try XCTUnwrap(Bundle(path: try XCTUnwrap(Bundle.main.path(forResource: "uk", ofType: "lproj"))))
        let loc = Locale(identifier: "uk")
        XCTAssertEqual(tr("tracks.count", 1, bundle: uk, locale: loc), "1 трек")
        XCTAssertEqual(tr("tracks.count", 3, bundle: uk, locale: loc), "3 треки")
        XCTAssertEqual(tr("tracks.count", 5, bundle: uk, locale: loc), "5 треків")
        XCTAssertEqual(tr("tracks.count", 11, bundle: uk, locale: loc), "11 треків")
        XCTAssertEqual(tr("tracks.count", 21, bundle: uk, locale: loc), "21 трек")
        XCTAssertEqual(tr("tracks.count", 112, bundle: uk, locale: loc), "112 треків")
    }

    func testEnglishPluralsAndAFormattedText() throws {
        let en = try XCTUnwrap(Bundle(path: try XCTUnwrap(Bundle.main.path(forResource: "en", ofType: "lproj"))))
        let loc = Locale(identifier: "en")
        XCTAssertEqual(tr("tracks.count", 1, bundle: en, locale: loc), "1 track")
        XCTAssertEqual(tr("tracks.count", 2, bundle: en, locale: loc), "2 tracks")
        XCTAssertEqual(tr("live.delay", 7, bundle: en, locale: loc), "● Delay 7 s")
        XCTAssertEqual(tr("levels.db", 3.0, bundle: en, locale: loc), "+3 dB")
    }
}
