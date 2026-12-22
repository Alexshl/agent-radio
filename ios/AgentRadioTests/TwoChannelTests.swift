import XCTest
@testable import AgentRadio

private final class MockTransport: VoiceTransport, @unchecked Sendable {
    var reports: [(id: String, state: String)] = []
    var failReports = 0
    func queue() async throws -> QueueInfo { .silence }
    func voiceNext(device: String, wait: Int) async throws -> [VoiceMessage] { [] }
    func voiceState(id: String, device: String, state: String) async throws {
        if failReports > 0 { failReports -= 1; throw ApiError.http(500) }
        reports.append((id, state))
    }
    func voiceDeviceGone(device: String) async throws {}
    func voiceAudio(path: String) async throws -> Data { Data() }
}

@MainActor
private final class MockPlayback: VoicePlayback {
    var events: [String] = []
    var ok = true
    func play(_ m: VoiceMessage, started: @escaping @MainActor () -> Void) async -> Bool {
        events.append("play \(m.id)")
        started()
        events.append("end \(m.id)")
        return ok
    }
    func cancel() {}
}

@MainActor
final class TwoChannelTests: XCTestCase {
    private func decode<T: Decodable>(_ json: String) throws -> T { try JSONDecoder().decode(T.self, from: Data(json.utf8)) }

    func testQueueDecoding() throws {
        let relay: QueueInfo = try decode(#"{"type":"relay","url":"https://example.invalid/live"}"#)
        XCTAssertEqual(relay, .relay(url: "https://example.invalid/live"))

        let tracks: QueueInfo = try decode(#"{"type":"tracks","order":"shuffle","tracks":[{"id":"a","title":"A","artist":"X","durationSec":61.5,"url":"https://example.invalid/a?sig=1"},{"id":"b","title":"B","artist":null,"durationSec":null,"url":"https://example.invalid/b"}]}"#)
        guard case let .tracks(shuffle, list) = tracks else { return XCTFail("not tracks") }
        XCTAssertTrue(shuffle)
        XCTAssertEqual(list.map { $0.id }, ["a", "b"])
        XCTAssertEqual(list[0].durationSec, 61.5)
        XCTAssertNil(list[1].artist)

        let seq: QueueInfo = try decode(#"{"type":"tracks","order":"sequential","tracks":[]}"#)
        XCTAssertEqual(seq, .tracks(shuffle: false, tracks: []))

        let silence: QueueInfo = try decode(#"{"type":"silence"}"#)
        XCTAssertEqual(silence, .silence)
    }

    func testSignatureIgnoresSignedUrls() throws {
        let a: QueueInfo = try decode(#"{"type":"tracks","order":"shuffle","tracks":[{"id":"a","title":"A","artist":"X","durationSec":1,"url":"https://example.invalid/a?sig=1"}]}"#)
        let b: QueueInfo = try decode(#"{"type":"tracks","order":"shuffle","tracks":[{"id":"a","title":"A","artist":"X","durationSec":1,"url":"https://example.invalid/a?sig=2"}]}"#)
        let c: QueueInfo = try decode(#"{"type":"tracks","order":"sequential","tracks":[{"id":"a","title":"A","artist":"X","durationSec":1,"url":"https://example.invalid/a?sig=2"}]}"#)
        XCTAssertEqual(a.signature, b.signature)
        XCTAssertNotEqual(a.signature, c.signature)
    }

    func testVoiceNextDecodingWithNullDuration() throws {
        let r: VoiceNextResponse = try decode(#"{"messages":[{"id":"m1","session":"s","text":"hi","durationSec":null,"createdAt":"2026-01-01T00:00:00Z","audioUrl":"/api/app/history/m1/audio"},{"id":"m2","session":"s","text":"yo","durationSec":3.5,"createdAt":"2026-01-01T00:00:01Z","audioUrl":"/api/app/history/m2/audio"}]}"#)
        XCTAssertEqual(r.messages.count, 2)
        XCTAssertNil(r.messages[0].durationSec)
        XCTAssertEqual(r.messages[1].durationSec, 3.5)
        XCTAssertEqual(r.messages[0].audioUrl, "/api/app/history/m1/audio")
        let empty: VoiceNextResponse = try decode(#"{"messages":[]}"#)
        XCTAssertTrue(empty.messages.isEmpty)
    }

    private func message(_ id: String) -> VoiceMessage {
        VoiceMessage(id: id, session: "s", text: "t", durationSec: nil, createdAt: nil, audioUrl: "/api/app/history/\(id)/audio")
    }

    private func channel(_ t: MockTransport, _ p: MockPlayback) -> VoiceChannel {
        VoiceChannel(deviceId: "dev", transport: { t }, playback: p, log: { _ in }, sleep: { _ in })
    }

    func testStateReportOrderStartedThenPlayed() async {
        let t = MockTransport(), p = MockPlayback()
        let c = channel(t, p)
        c.ingest([message("m1"), message("m2")])
        await c.settle()
        XCTAssertEqual(p.events, ["play m1", "end m1", "play m2", "end m2"])
        XCTAssertEqual(t.reports.map { "\($0.id):\($0.state)" }, ["m1:started", "m1:played", "m2:started", "m2:played"])
    }

    func testFailedPlaybackReportsFailed() async {
        let t = MockTransport(), p = MockPlayback()
        p.ok = false
        let c = channel(t, p)
        c.ingest([message("m1")])
        await c.settle()
        XCTAssertEqual(t.reports.map { $0.state }, ["started", "failed"])
    }

    func testDedupeResendsLastState() async {
        let t = MockTransport(), p = MockPlayback()
        let c = channel(t, p)
        c.ingest([message("m1")])
        await c.settle()
        c.ingest([message("m1")])
        await c.settle()
        XCTAssertEqual(p.events, ["play m1", "end m1"], "played once")
        XCTAssertEqual(t.reports.map { $0.state }, ["started", "played", "played"])
    }

    func testReportIsRetried() async {
        let t = MockTransport(), p = MockPlayback()
        t.failReports = 2
        let c = channel(t, p)
        c.ingest([message("m1")])
        await c.settle()
        XCTAssertEqual(t.reports.map { $0.state }, ["started", "played"])
    }

    func testBackoffSequence() {
        var b = VoiceBackoff()
        XCTAssertEqual((0..<5).map { _ in b.next() }, [0, 1, 2, 5, 5])
        b.reset()
        XCTAssertEqual(b.next(), 0)
    }

    func testShuffleCoversEveryTrackOncePerPass() {
        var rng = SystemRandomNumberGenerator()
        for _ in 0..<50 {
            let pass = TrackOrder.pass(count: 12, shuffle: true, using: &rng)
            XCTAssertEqual(pass.count, 12)
            XCTAssertEqual(Set(pass), Set(0..<12))
        }
        XCTAssertEqual(TrackOrder.pass(count: 4, shuffle: false, using: &rng), [0, 1, 2, 3])
        for _ in 0..<50 { XCTAssertNotEqual(TrackOrder.pass(count: 3, shuffle: true, avoidFirst: 1, using: &rng).first, 1) }
    }

    func testDeviceIdIsStable() {
        let d = UserDefaults(suiteName: "two-channel-test-\(UUID().uuidString)")!
        let a = PlayerDevice.id(d)
        XCTAssertNotNil(UUID(uuidString: a))
        XCTAssertEqual(PlayerDevice.id(d), a)
    }

    func testPlaybackModeDefaultAndPersistence() {
        let d = UserDefaults(suiteName: "two-channel-test-\(UUID().uuidString)")!
        XCTAssertEqual(PlaybackMode.load(d), .stream)
        PlaybackMode.twoChannels.save(d)
        XCTAssertEqual(d.string(forKey: "playback-mode"), "twoChannels")
        XCTAssertEqual(PlaybackMode.load(d), .twoChannels)
        d.set("garbage", forKey: "playback-mode")
        XCTAssertEqual(PlaybackMode.load(d), .stream)
    }

    @MainActor func testLevelBasesKeepTheLouderAtOne() {
        let flat = TwoChannelPlayer.bases(musicDb: 0, voiceDb: 0)
        XCTAssertEqual(flat.music, 1, accuracy: 0.001); XCTAssertEqual(flat.voice, 1, accuracy: 0.001)
        let quiet = TwoChannelPlayer.bases(musicDb: -20, voiceDb: 0)
        XCTAssertEqual(quiet.music, 0.1, accuracy: 0.001); XCTAssertEqual(quiet.voice, 1, accuracy: 0.001)
        let loudVoice = TwoChannelPlayer.bases(musicDb: 0, voiceDb: 6)
        XCTAssertEqual(loudVoice.voice, 1, accuracy: 0.001); XCTAssertEqual(loudVoice.music, 0.501, accuracy: 0.01)
    }

    @MainActor private func devicePlayer(_ d: UserDefaults) -> TwoChannelPlayer {
        TwoChannelPlayer(radio: RadioPlayer(), api: { nil }, defaults: d)
    }

    @MainActor func testMusicSwitchAndLevelsAreKeptOnTheDevice() throws {
        let name = "two-channel-levels-test"
        let d = try XCTUnwrap(UserDefaults(suiteName: name)); d.removePersistentDomain(forName: name)
        let p = devicePlayer(d)
        XCTAssertTrue(p.musicOn)
        p.setMusicOn(false, "test"); p.setMusicLevel(0.4); p.setVoiceLevel(2)
        let again = devicePlayer(d)
        XCTAssertFalse(again.musicOn)
        XCTAssertEqual(again.musicLevel, 0.4, accuracy: 0.001)
        XCTAssertEqual(again.voiceLevel, 1, accuracy: 0.001)
    }

    @MainActor func testStationLevelsAreOnlyTheFirstValue() throws {
        let name = "two-channel-adopt-test"
        let d = try XCTUnwrap(UserDefaults(suiteName: name)); d.removePersistentDomain(forName: name)
        let p = devicePlayer(d)
        p.adoptStationLevels(musicDb: -20, voiceDb: 0)
        XCTAssertEqual(TwoChannelPlayer.gain(p.musicLevel), 0.1, accuracy: 0.001)
        p.adoptStationLevels(musicDb: 0, voiceDb: 0)
        XCTAssertEqual(TwoChannelPlayer.gain(p.musicLevel), 0.1, accuracy: 0.001)
    }
}
