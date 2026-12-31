import XCTest
@testable import AgentRadio

// MARK: - Remote command gate

final class RemoteCommandGateTests: XCTestCase {
    private let t0 = Date(timeIntervalSince1970: 1_000_000)

    func testMicTakenIgnoresPauseAndToggleOnly() {
        let g = RemoteCommandGate()
        XCTAssertNotNil(g.ignoreReason(command: "pause", heldFor: 20, hfpNow: true, now: t0))
        XCTAssertNotNil(g.ignoreReason(command: "togglePlayPause", heldFor: 20, hfpNow: true, now: t0))
        for c in ["play", "nextTrack", "previousTrack"] {
            XCTAssertNil(g.ignoreReason(command: c, heldFor: 20, hfpNow: true, now: t0), c)
        }
    }

    func testWindowAfterTheAudioCameBack() {
        var g = RemoteCommandGate()
        g.audioReturned(at: t0)
        XCTAssertNotNil(g.ignoreReason(command: "pause", heldFor: nil, hfpNow: false, now: t0))
        XCTAssertNotNil(g.ignoreReason(command: "pause", heldFor: nil, hfpNow: false, now: t0.addingTimeInterval(1.9)))
        XCTAssertNotNil(g.ignoreReason(command: "togglePlayPause", heldFor: nil, hfpNow: false, now: t0.addingTimeInterval(2.99)))
        XCTAssertNil(g.ignoreReason(command: "pause", heldFor: nil, hfpNow: false, now: t0.addingTimeInterval(3)), "edge: 3 s is a real press")
        XCTAssertNil(g.ignoreReason(command: "pause", heldFor: nil, hfpNow: false, now: t0.addingTimeInterval(10)))
        XCTAssertNil(g.ignoreReason(command: "play", heldFor: nil, hfpNow: false, now: t0.addingTimeInterval(0.5)), "play is never ignored")
        XCTAssertNil(g.ignoreReason(command: "nextTrack", heldFor: nil, hfpNow: false, now: t0.addingTimeInterval(0.5)))
    }

    func testWindowAfterAnHfpRouteChange() {
        var g = RemoteCommandGate()
        g.hfpRouteChanged(at: t0)
        let r = g.ignoreReason(command: "pause", heldFor: nil, hfpNow: false, now: t0.addingTimeInterval(1.4))
        XCTAssertNotNil(r)
        XCTAssertEqual(r?.age ?? 0, 1.4, accuracy: 0.001)
        XCTAssertNil(g.ignoreReason(command: "pause", heldFor: nil, hfpNow: false, now: t0.addingTimeInterval(3.01)))
        XCTAssertNil(g.ignoreReason(command: "previousTrack", heldFor: nil, hfpNow: false, now: t0.addingTimeInterval(1)))
    }

    func testAStuckHoldLetsThePressThrough() {
        let g = RemoteCommandGate()
        XCTAssertNotNil(g.ignoreReason(command: "pause", heldFor: 1.4, hfpNow: false, now: t0), "the mic route may come a moment later")
        XCTAssertNil(g.ignoreReason(command: "pause", heldFor: 3870, hfpNow: false, now: t0), "no headset mic: the user frees a stuck radio")
        XCTAssertTrue(InterruptionRecovery.isRouteLoss(reason: 4))
        XCTAssertFalse(InterruptionRecovery.isRouteLoss(reason: 0))
        XCTAssertFalse(InterruptionRecovery.isRouteLoss(reason: nil))
    }

    func testRealPressOutsideEveryWindow() {
        var g = RemoteCommandGate()
        XCTAssertNil(g.ignoreReason(command: "pause", heldFor: nil, hfpNow: false, now: t0), "nothing happened before")
        g.audioReturned(at: t0)
        g.hfpRouteChanged(at: t0.addingTimeInterval(5))
        XCTAssertNil(g.ignoreReason(command: "pause", heldFor: nil, hfpNow: false, now: t0.addingTimeInterval(9)))
        XCTAssertNotNil(g.ignoreReason(command: "pause", heldFor: nil, hfpNow: false, now: t0.addingTimeInterval(6)), "the later window counts")
    }
}

// MARK: - takenOver decoding

final class TakenOverDecodingTests: XCTestCase {
    func testDecodesWithAndWithoutTakenOver() throws {
        let old = try JSONDecoder().decode(VoiceNextResponse.self, from: Data(#"{"messages":[]}"#.utf8))
        XCTAssertNil(old.takenOver)
        XCTAssertTrue(old.messages.isEmpty)
        let on = try JSONDecoder().decode(VoiceNextResponse.self, from: Data(#"{"messages":[],"takenOver":true}"#.utf8))
        XCTAssertEqual(on.takenOver, true)
        let off = try JSONDecoder().decode(VoiceNextResponse.self, from: Data(#"{"messages":[{"id":"a","text":"x"}],"takenOver":false}"#.utf8))
        XCTAssertEqual(off.takenOver, false)
        XCTAssertEqual(off.messages.count, 1)
    }
}

final class PhoneVoiceTests: XCTestCase {
    private let voices = [PhoneVoice.Voice(id: "en", language: "en-US", quality: 3), .init(id: "ru1", language: "ru-RU", quality: 1),
                          .init(id: "ru2", language: "ru-RU", quality: 2)]

    func testTheBestVoiceOfTheLanguageIsPicked() {
        XCTAssertEqual(PhoneVoice.pick(lang: "ru", from: voices)?.id, "ru2")
        XCTAssertEqual(PhoneVoice.pick(lang: "ru-RU", from: voices)?.id, "ru2")
        XCTAssertNil(PhoneVoice.pick(lang: "uk", from: voices))
        XCTAssertEqual(PhoneVoice.summary(voices), "ru=ru2 q2 uk=NONE")
    }

    func testFallbackReadsTheSpokenText() throws {
        func m(_ extra: String) throws -> VoiceMessage {
            try JSONDecoder().decode(VoiceMessage.self, from: Data("{\"id\":\"a\",\"text\":\"orig\"\(extra)}".utf8))
        }
        XCTAssertEqual(try m(",\"spokenText\":\"translated\"").fallbackText, "translated")
        XCTAssertEqual(try m(",\"spokenText\":null").fallbackText, "orig")
        XCTAssertEqual(try m("").fallbackText, "orig")
    }

    func testSettingsLanguageIsOptional() throws {
        XCTAssertEqual(try JSONDecoder().decode(RadioInfo.Settings.self, from: Data(#"{"lang":"ru"}"#.utf8)).lang, "ru")
        XCTAssertNil(try JSONDecoder().decode(RadioInfo.Settings.self, from: Data("{}".utf8)).lang)
    }
}

final class VoiceMenuTests: XCTestCase {
    private let server = [VoicesInfo.Voice(key: "s:ru", label: "Nikita", lang: "ru"), .init(key: "s:uk", label: "Mykyta", lang: "uk"),
                          .init(key: "s:any", label: "Any", lang: "multi")]
    private let phone = [PhoneVoice.Voice(id: "lesya", language: "uk-UA", quality: 1, name: "Lesya"),
                         .init(id: "lesya2", language: "uk-UA", quality: 2, name: "Lesya"),
                         .init(id: "milena", language: "ru-RU", quality: 1, name: "Milena")]

    private func menu(voice: String?, lang: String = "uk", chosen: String? = nil) -> VoiceMenu? {
        VoiceMenu(server: server, defaultVoice: "s:uk", voice: voice, lang: lang, installed: phone, chosen: chosen)
    }

    func testOnlyVoicesOfTheLanguageAndTheDefaultIsSelected() {
        let m = menu(voice: nil)
        XCTAssertEqual(m?.server.map(\.id), ["s:uk", "s:any"])
        XCTAssertEqual(m?.phone.map(\.id), ["device:lesya2", "device:lesya"])
        XCTAssertEqual(m?.phone.map(\.enhanced), [true, false])
        XCTAssertEqual(m?.selected, "s:uk")
    }

    func testDeviceVoiceIsTheChosenOneOrTheBest() {
        XCTAssertEqual(menu(voice: "device", chosen: "lesya")?.selected, "device:lesya")
        XCTAssertEqual(menu(voice: "device")?.selected, "device:lesya2")
        // chosen but removed from the device
        XCTAssertEqual(menu(voice: "device", chosen: "gone")?.selected, "device:lesya2")
        XCTAssertEqual(menu(voice: "device", lang: "lt")?.selected, "")
    }

    func testTheVoiceInUseStaysInTheList() {
        XCTAssertEqual(menu(voice: "s:ru")?.server.map(\.id), ["s:ru", "s:uk", "s:any"])
        XCTAssertEqual(menu(voice: "s:removed")?.selected, "")
    }

    func testNoMenuWithoutVoices() {
        XCTAssertNil(VoiceMenu(server: nil, defaultVoice: nil, voice: nil, lang: "uk", installed: phone, chosen: nil))
        XCTAssertNil(VoiceMenu(server: [], defaultVoice: nil, voice: nil, lang: "lt", installed: phone, chosen: nil))
    }

    func testOnlyLanguagesSomebodyCanReadAreOffered() {
        let ru = [VoicesInfo.Voice(key: "a", label: "A", lang: "ru")]
        XCTAssertEqual(SummaryLang.offered(server: ru, installed: phone, current: "ru"), ["uk", "ru"])
        XCTAssertEqual(SummaryLang.offered(server: ru, installed: [], current: "lt"), ["ru", "lt"])
        XCTAssertEqual(SummaryLang.offered(server: server, installed: [], current: "uk").count, 8, "a multi voice reads every language")
        XCTAssertFalse(SummaryLang.hasServerVoice("uk", in: ru))
        XCTAssertEqual(["ru", "en", "lv", "de"].map(SummaryLang.name), ["Русский", "English", "Latviešu", "Deutsch"])
    }

    func testVoicesAnswerDecodes() throws {
        let j = #"{"voices":[{"key":"local:silero-uk/mykyta","provider":"local","id":"silero-uk/mykyta","label":"Mykyta","lang":"uk"}],"defaultVoice":null,"settings":{"voice":"device","speechRate":1.1}}"#
        let v = try JSONDecoder().decode(VoicesInfo.self, from: Data(j.utf8))
        XCTAssertEqual(v.voices.map(\.label), ["Mykyta"])
        XCTAssertNil(v.defaultVoice)
    }

    func testTheChoiceIsKeptPerLanguage() throws {
        let name = "voice-menu-tests"
        let d = try XCTUnwrap(UserDefaults(suiteName: name))
        defer { d.removePersistentDomain(forName: name) }
        PhoneVoice.choose("lesya", lang: "uk", defaults: d)
        XCTAssertEqual(PhoneVoice.chosen(lang: "uk-UA", defaults: d), "lesya")
        XCTAssertNil(PhoneVoice.chosen(lang: "ru", defaults: d))
    }
}

final class SitePageTests: XCTestCase {
    func testOnlyALinkToTheSameServerIsOpened() throws {
        let o = try XCTUnwrap(URL(string: "https://radio.example"))
        XCTAssertNotNil(SitePage.trusted("https://radio.example/api/auth/site?code=x&to=/invites", origin: o))
        for bad in ["http://radio.example/a", "https://evil.example/a", "https://radio.example.evil.example/a", "https://radio.example:8443/a",
                    "https://radio.example@evil.example/a", "https://u:p@radio.example/a", "/api/auth/site?code=x", ""] {
            XCTAssertNil(SitePage.trusted(bad, origin: o), bad)
        }
    }

    func testALateOrFailedLinkGivesNil() async throws {
        let u = try XCTUnwrap(URL(string: "https://radio.example/x"))
        let ok = await SitePage.withinLimit(1) { u }
        XCTAssertEqual(ok, u)
        let failed = await SitePage.withinLimit(1) { throw ApiError.bad }
        XCTAssertNil(failed)
        let began = Date()
        let late = await SitePage.withinLimit(0.1) { try await Task.sleep(nanoseconds: 5_000_000_000); return u }
        XCTAssertNil(late)
        XCTAssertLessThan(Date().timeIntervalSince(began), 2)
    }

    func testAddressesAreBuiltFromTheServer() throws {
        for o in ["https://radio.example", "https://radio.example/"] {
            let origin = try XCTUnwrap(URL(string: o))
            XCTAssertEqual(SitePage.allCases.map { $0.url(origin).absoluteString },
                           ["connect", "history", "download", "invites"].map { "https://radio.example/\($0)" })
        }
    }
}

final class PollQueryTests: XCTestCase {
    func testPollCarriesClaimOne() {
        let q = Api.voiceNextQuery(device: "d", wait: 25)
        XCTAssertEqual(q.map { "\($0.name)=\($0.value ?? "")" }, ["device=d", "wait=25", "claim=1"])
        var c = URLComponents(string: "https://example.invalid/api/app/voice/next")!
        c.queryItems = q
        XCTAssertTrue(c.url!.absoluteString.contains("claim=1"))
    }
}

// MARK: - claim and takenOver in the voice channel

@MainActor
final class ClaimTests: XCTestCase {
    private enum Claim { case ok, notFound, fail, never }

    private final class Transport: VoiceTransport, @unchecked Sendable {
        private let lock = NSLock()
        private var _calls: [String] = []
        /// claim and poll run on different threads
        var calls: [String] { lock.lock(); defer { lock.unlock() }; return _calls }
        private func record(_ c: String) { lock.lock(); _calls.append(c); lock.unlock() }
        private func nextClaim() -> Claim {
            lock.lock(); defer { lock.unlock() }
            return claims.count > 1 ? claims.removeFirst() : (claims.first ?? .ok)
        }
        var claims: [Claim] = [.ok]
        var takenOverAnswers = false
        var reports: [String] = []
        func queue() async throws -> QueueInfo { .silence }
        func voiceNext(device: String, wait: Int) async throws -> VoiceNextResponse {
            record("next")
            try? await Task.sleep(nanoseconds: 5_000_000)
            return VoiceNextResponse(messages: [], takenOver: takenOverAnswers ? true : nil)
        }
        func voiceClaim(device: String) async throws {
            record("claim")
            switch nextClaim() {
            case .ok: return
            case .notFound: throw ApiError.http(404)
            case .fail: throw URLError(.notConnectedToInternet)
            case .never: try await Task.sleep(nanoseconds: 60_000_000_000)
            }
        }
        func voiceState(id: String, device: String, state: String) async throws { reports.append("\(id) \(state)") }
        func voiceDeviceGone(device: String) async throws {}
        func voiceAudio(path: String) async throws -> Data { Data() }
    }

    private final class Playback: VoicePlayback {
        func play(_ m: VoiceMessage, started: @escaping @MainActor () -> Void) async -> Bool { true }
        func cancel() {}
    }

    private func channel(_ t: Transport, deadline: @escaping (TimeInterval) async -> Void = { _ in try? await Task.sleep(nanoseconds: 3_000_000_000) }) -> VoiceChannel {
        VoiceChannel(deviceId: "dev", transport: { t }, playback: Playback(), log: { _ in },
                     sleep: { _ in try? await Task.sleep(nanoseconds: 10_000_000) }, deadlineSleep: deadline)
    }

    private func waitFor(_ limit: Double = 3, _ cond: () -> Bool) async {
        let end = Date().addingTimeInterval(limit)
        while !cond(), Date() < end { try? await Task.sleep(nanoseconds: 5_000_000) }
    }

    func testClaimOkPrecedesThePollAndTakenOverStopsOnce() async {
        let t = Transport()
        t.takenOverAnswers = true
        let v = channel(t)
        var stops = 0
        v.onTakenOver = { stops += 1 }
        v.start(claim: true)
        await waitFor { stops > 0 }
        try? await Task.sleep(nanoseconds: 100_000_000)
        XCTAssertEqual(stops, 1, "stops once")
        XCTAssertEqual(t.calls.first, "claim", "the claim goes before the first poll")
        XCTAssertEqual(t.calls.filter { $0 == "next" }.count, 1, "the poll ends after takenOver")
        XCTAssertEqual(v.claimState, .settled)
        XCTAssertEqual(t.calls.filter { $0 == "claim" }.count, 1, "no second claim")
        XCTAssertTrue(t.reports.isEmpty)
        v.stop()
    }

    func testClaim404WorksAsBeforeAndTakenOverStops() async {
        let t = Transport()
        t.claims = [.notFound]
        t.takenOverAnswers = true
        let v = channel(t)
        var stops = 0
        v.onTakenOver = { stops += 1 }
        v.start(claim: true)
        await waitFor { stops > 0 }
        XCTAssertEqual(stops, 1)
        XCTAssertEqual(v.claimState, .settled)
        XCTAssertEqual(t.calls.filter { $0 == "claim" }.count, 1, "404 is not retried")
        v.stop()
    }

    func testNetworkFailureRetriesWhilePollGoesOnAndTakenOverWaitsForTheClaim() async {
        let t = Transport()
        t.claims = [.fail, .fail, .fail, .ok]
        t.takenOverAnswers = true
        let v = channel(t, deadline: { _ in })   // the 3 s wait for the claim is over at once
        var stops = 0
        v.onTakenOver = { stops += 1 }
        v.start(claim: true)
        await waitFor { t.calls.contains("next") }
        XCTAssertTrue(t.calls.contains("next"), "the poll is not blocked by the claim")
        XCTAssertEqual(stops, 0, "claim not confirmed: takenOver is ignored")
        XCTAssertEqual(v.claimState, .pending)
        await waitFor { stops > 0 }
        XCTAssertEqual(stops, 1, "after the claim is confirmed takenOver stops it")
        XCTAssertEqual(v.claimState, .settled)
        XCTAssertGreaterThanOrEqual(t.calls.filter { $0 == "claim" }.count, 4)
        v.stop()
    }

    func testPendingClaimNeverStops() async {
        let t = Transport()
        t.claims = [.never]
        t.takenOverAnswers = true
        let v = channel(t, deadline: { _ in })
        var stops = 0
        v.onTakenOver = { stops += 1 }
        v.start(claim: true)
        try? await Task.sleep(nanoseconds: 300_000_000)
        XCTAssertEqual(stops, 0)
        XCTAssertEqual(v.claimState, .pending)
        XCTAssertGreaterThan(t.calls.filter { $0 == "next" }.count, 1, "keeps polling with a pause")
        v.stop()
        XCTAssertEqual(v.claimState, .settled)
    }

    func testRebuildDoesNotClaimAndTakenOverStops() async {
        let t = Transport()
        t.takenOverAnswers = true
        let v = channel(t)
        var stops = 0
        v.onTakenOver = { stops += 1 }
        v.start()   // a rebuild or a resume: claim is off
        await waitFor { stops > 0 }
        XCTAssertEqual(stops, 1)
        XCTAssertFalse(t.calls.contains("claim"))
        XCTAssertEqual(v.claimState, .settled)
        v.stop()
    }

    func testNormalPollWithoutTakenOverKeepsGoing() async {
        let t = Transport()
        let v = channel(t)
        var stops = 0
        v.onTakenOver = { stops += 1 }
        v.start(claim: true)
        try? await Task.sleep(nanoseconds: 100_000_000)
        XCTAssertEqual(stops, 0)
        XCTAssertGreaterThan(t.calls.filter { $0 == "next" }.count, 2)
        v.stop()
    }
}
