import XCTest
@testable import AgentRadio

// MARK: - Watchdog

final class WatchdogTests: XCTestCase {
    private let t0 = Date(timeIntervalSince1970: 1_000_000)
    private func at(_ s: Double) -> Date { t0.addingTimeInterval(s) }

    /// runs a stuck player second by second and returns the (second, action) pairs
    private func stuckRun(_ w: inout PlaybackWatchdog, from: Int, to: Int) -> [(Int, PlaybackWatchdog.Action)] {
        var out: [(Int, PlaybackWatchdog.Action)] = []
        for s in from...to {
            let a = w.tick(wants: true, position: 10, status: .waiting, now: at(Double(s)))
            if a != .none { out.append((s, a)) }
        }
        return out
    }

    func testReopenAfter15ThenRestartAfter20MoreThenBackOff() {
        var w = PlaybackWatchdog()
        let run = stuckRun(&w, from: 0, to: 400)
        XCTAssertEqual(run.map { $0.1 }, [.reopen, .restart, .reopen, .restart, .reopen, .restart])
        XCTAssertEqual(Array(run.map { $0.0 }.prefix(6)), [15, 35, 95, 115, 235, 255])
    }

    func testBackOffSteps() {
        var w = PlaybackWatchdog()
        let run = stuckRun(&w, from: 0, to: 1000)
        let restarts = run.filter { $0.1 == .restart }.map { $0.0 }
        // gaps between restarts: reopen needs the stuck time already passed, the block is 60, 120, 300, 300 after the restart
        XCTAssertEqual(restarts.prefix(1), [35])
        let gaps = zip(restarts.dropFirst(), restarts).map { $0 - $1 }
        XCTAssertEqual(gaps.prefix(4), [80, 140, 320, 320])
    }

    func testProgressResetsAfter10Seconds() {
        var w = PlaybackWatchdog()
        _ = stuckRun(&w, from: 0, to: 40)           // reopen at 15, restart at 35: back-off 60 s is set
        // real progress for 10 s clears the back-off
        for s in 41...55 { _ = w.tick(wants: true, position: Double(s), status: .playing, now: at(Double(s))) }
        // stuck again at 55: a reopen comes 15 s later although the 60 s block has not passed
        var seen: [PlaybackWatchdog.Action] = []
        for s in 56...80 { seen.append(w.tick(wants: true, position: 55, status: .waiting, now: at(Double(s)))) }
        XCTAssertTrue(seen.contains(.reopen))
    }

    func testMovingPositionNeverTriggers() {
        var w = PlaybackWatchdog()
        for s in 0...200 { XCTAssertEqual(w.tick(wants: true, position: Double(s), status: .playing, now: at(Double(s))), .none) }
        XCTAssertLessThan(w.stuckSeconds(at: at(200)), 1)
    }

    func testNotWantedNeverTriggersAndHoldOffWaits() {
        var w = PlaybackWatchdog()
        for s in 0...100 { XCTAssertEqual(w.tick(wants: false, position: nil, status: .paused, now: at(Double(s))), .none) }
        for s in 101...200 { XCTAssertEqual(w.tick(wants: true, position: 5, status: .waiting, now: at(Double(s)), holdOff: true), .none) }
        // the hold-off ends: the stuck timer starts from there
        XCTAssertEqual(w.tick(wants: true, position: 5, status: .waiting, now: at(210)), .none)
    }

    func testNoItemYetCountsAsStuckToo() {
        var w = PlaybackWatchdog()
        var first: Int?
        for s in 0...30 where first == nil { if w.tick(wants: true, position: nil, status: .paused, now: at(Double(s))) == .reopen { first = s } }
        XCTAssertEqual(first, 15)
    }
}

// MARK: - Interruption without an end

@MainActor
final class StaleInterruptionTests: XCTestCase {
    private let t0 = Date(timeIntervalSince1970: 2_000_000)

    private func input(_ trigger: InterruptionRecovery.Trigger, age: Double, hfpSeen: Bool = false, hfpNow: Bool = false, inCall: Bool = false,
                       recording: Bool = false, active: Bool = true, hint: Bool = false, other: Bool = false, recovering: Bool = false,
                       lastProbe: Double? = nil) -> InterruptionRecovery.Input {
        InterruptionRecovery.Input(trigger: trigger, micTaken: true, since: t0, hfpSeen: hfpSeen, hfpNow: hfpNow, inCall: inCall, recording: recording,
                                   appActive: active, hint: hint, otherAudioPlaying: other, recovering: recovering,
                                   lastProbe: lastProbe.map { t0.addingTimeInterval($0) }, now: t0.addingTimeInterval(age))
    }

    func testNeverDuringACallOrOwnRecordingOrMedia() {
        for trigger in [InterruptionRecovery.Trigger.foreground, .timer, .route] {
            XCTAssertFalse(InterruptionRecovery.shouldRecover(input(trigger, age: 100, hfpSeen: true, inCall: true)))
            XCTAssertFalse(InterruptionRecovery.shouldRecover(input(trigger, age: 100, hfpSeen: true, recording: true)))
            XCTAssertFalse(InterruptionRecovery.shouldRecover(input(trigger, age: 100, hfpSeen: true, hint: true)))
            XCTAssertFalse(InterruptionRecovery.shouldRecover(input(trigger, age: 100, hfpSeen: true, recovering: true)))
        }
    }

    func testTimerNeedsForegroundAge30sQuietAudioAndNoHfp() {
        XCTAssertTrue(InterruptionRecovery.shouldRecover(input(.timer, age: 31)))
        XCTAssertFalse(InterruptionRecovery.shouldRecover(input(.timer, age: 20)))
        XCTAssertFalse(InterruptionRecovery.shouldRecover(input(.timer, age: 60, active: false)))
        XCTAssertFalse(InterruptionRecovery.shouldRecover(input(.timer, age: 60, other: true)))
        XCTAssertFalse(InterruptionRecovery.shouldRecover(input(.timer, age: 60, hfpSeen: true, hfpNow: true)), "dictation may be going on")
        XCTAssertFalse(InterruptionRecovery.shouldRecover(input(.timer, age: 60, lastProbe: 40)), "at most every 30 s")
        XCTAssertTrue(InterruptionRecovery.shouldRecover(input(.timer, age: 80, lastProbe: 40)))
    }

    func testForegroundAndRouteTriggers() {
        XCTAssertTrue(InterruptionRecovery.shouldRecover(input(.foreground, age: 300)))
        XCTAssertFalse(InterruptionRecovery.shouldRecover(input(.foreground, age: 300, hfpNow: true)))
        XCTAssertFalse(InterruptionRecovery.shouldRecover(input(.foreground, age: 300, active: false)))
        XCTAssertTrue(InterruptionRecovery.shouldRecover(input(.route, age: 1, hfpSeen: true, hfpNow: false, active: false)), "leaving HFP works in the background")
        XCTAssertFalse(InterruptionRecovery.shouldRecover(input(.route, age: 1, hfpSeen: false)))
        XCTAssertFalse(InterruptionRecovery.shouldRecover(input(.route, age: 1, hfpSeen: true, hfpNow: true)))
    }

    func testActivationRetryDelays() {
        XCTAssertEqual((0..<24).map { ActivationRetry.delay(attempt: $0) }, [0.3, 0.5] + Array(repeating: 0.7, count: 16) + [2, 4, 8, 30, 30, 30])
        let toTwelve = (0..<18).reduce(0.0) { $0 + ActivationRetry.delay(attempt: $1) }
        XCTAssertEqual(toTwelve, 12, accuracy: 0.001, "the fast phase lasts about 12 s")
        XCTAssertTrue(ActivationRetry.logsFailure(retry: 5))
        XCTAssertTrue(ActivationRetry.logsFailure(retry: 10))
        XCTAssertFalse(ActivationRetry.logsFailure(retry: 1))
        XCTAssertFalse(ActivationRetry.logsFailure(retry: 4))
    }

    // MARK: the trace of the owner's iPad

    private final class Playback: VoicePlayback {
        var events: [String] = []
        func play(_ m: VoiceMessage, started: @escaping @MainActor () -> Void) async -> Bool {
            events.append("play \(m.id)"); started(); return true
        }
        func cancel() {}
    }

    private final class Transport: VoiceTransport, @unchecked Sendable {
        var queueCalls = 0
        func queue() async throws -> QueueInfo { queueCalls += 1; return .relay(url: "https://example.invalid/live") }
        func voiceNext(device: String, wait: Int) async throws -> VoiceNextResponse { VoiceNextResponse(messages: []) }
    func voiceClaim(device: String) async throws {}
        func voiceState(id: String, device: String, state: String) async throws {}
        func voiceDeviceGone(device: String) async throws {}
        func voiceAudio(path: String) async throws -> Data { Data() }
    }

    private func message(_ id: String) -> VoiceMessage { VoiceMessage(id: id, session: nil, text: "x", durationSec: 1, createdAt: nil, audioUrl: nil) }

    /// 20:49:47.619 began (voice held, music yielded); .759 route -> HFP; no .ended; suspended; 20:55:08 foreground, route -> A2DP
    func testTraceHeldThenReleasedOnForegroundWithA2dpRoute() async {
        let t = Transport()
        let playback = Playback()
        let voice = VoiceChannel(deviceId: "dev", transport: { t }, playback: playback, log: { _ in }, sleep: { _ in })
        let music = MusicChannel(transport: { t }, log: { _ in })
        await music.refresh()
        var tracker = InterruptionTracker()
        let began = t0
        tracker.began(now: began, hfp: false)
        voice.hold("interruption", "began")
        music.yieldToOtherAudio(true)
        voice.ingest([message("m1"), message("m2")])
        await voice.settle()
        XCTAssertEqual(playback.events, [], "held")
        XCTAssertFalse(tracker.routeChanged(hfp: true))
        func decide(_ trigger: InterruptionRecovery.Trigger, _ s: Double, hfpNow: Bool, active: Bool) -> Bool {
            InterruptionRecovery.shouldRecover(.init(trigger: trigger, micTaken: tracker.micTaken, since: tracker.since, hfpSeen: tracker.hfpSeen, hfpNow: hfpNow,
                                                     inCall: false, recording: false, appActive: active, hint: false, otherAudioPlaying: false,
                                                     recovering: false, lastProbe: nil, now: began.addingTimeInterval(s)))
        }
        XCTAssertFalse(decide(.timer, 120, hfpNow: true, active: true), "HFP is still the route: held")
        XCTAssertFalse(decide(.foreground, 200, hfpNow: true, active: true))
        // 328 s later: foreground, the route is A2DP again
        XCTAssertTrue(decide(.foreground, 321, hfpNow: false, active: true))
        // recovery: the hold is released, the music un-yielded
        tracker.clear()
        voice.release("interruption", "stale")
        music.yieldToOtherAudio(false)
        await voice.settle()
        XCTAssertEqual(playback.events, ["play m1", "play m2"], "both queued messages played once")
        for _ in 0..<500 where t.queueCalls < 2 { await Task.yield() }
        XCTAssertGreaterThanOrEqual(t.queueCalls, 2, "the relay is reopened")
        XCTAssertFalse(music.yielded)
        music.stop()
        // nothing plays twice
        voice.ingest([message("m1")])
        await voice.settle()
        XCTAssertEqual(playback.events.count, 2)
    }

    func testTraceOnlyTheRouteChangeArrives() {
        var tracker = InterruptionTracker()
        tracker.began(now: t0, hfp: false)
        XCTAssertFalse(tracker.routeChanged(hfp: true))
        XCTAssertTrue(tracker.routeChanged(hfp: false), "left HFP")
        XCTAssertTrue(InterruptionRecovery.shouldRecover(input(.route, age: 321, hfpSeen: tracker.hfpSeen, hfpNow: false, active: false)))
        // a route change without any HFP before never counts
        var other = InterruptionTracker()
        other.began(now: t0, hfp: false)
        XCTAssertFalse(other.routeChanged(hfp: false))
        // no interruption: no signal
        var none = InterruptionTracker()
        XCTAssertFalse(none.routeChanged(hfp: false))
    }
}

// MARK: - Holds, loop, voice stall, status

final class HoldAndLoopTests: XCTestCase {
    func testStaleHoldsAreFoundAndValidOnesKept() {
        // valid: call during a call, interruption while the mic is taken, route while on the speaker
        XCTAssertEqual(HoldReconcile.stale(holds: ["call", "interruption", "route"], inCall: true, micTaken: true, musicProgressing: false, routeExternal: false), [:])
        // stale: no call, no interruption, output is back
        let s = HoldReconcile.stale(holds: ["call", "interruption", "route"], inCall: false, micTaken: false, musicProgressing: false, routeExternal: true)
        XCTAssertEqual(Set(s.keys), ["call", "interruption", "route"])
        // our music audibly progresses: an interruption hold is stale by definition (but not during a call)
        XCTAssertEqual(Set(HoldReconcile.stale(holds: ["interruption"], inCall: false, micTaken: true, musicProgressing: true, routeExternal: false).keys), ["interruption"])
        XCTAssertEqual(HoldReconcile.stale(holds: ["interruption"], inCall: true, micTaken: true, musicProgressing: true, routeExternal: false), [:])
    }

    func testMusicOffWithADeadLoopRecoversAndAHealthyOneDoesNothing() {
        XCTAssertEqual(LoopHealth.decide(keepAlive: true, loopPlaying: false, sessionActive: true, blocked: false), .restartLoop)
        XCTAssertEqual(LoopHealth.decide(keepAlive: true, loopPlaying: false, sessionActive: false, blocked: false), .reactivateSession)
        XCTAssertEqual(LoopHealth.decide(keepAlive: true, loopPlaying: true, sessionActive: true, blocked: false), .none)
        XCTAssertEqual(LoopHealth.decide(keepAlive: true, loopPlaying: false, sessionActive: false, blocked: true), .none, "a call or a dictation: leave it")
        XCTAssertEqual(LoopHealth.decide(keepAlive: false, loopPlaying: false, sessionActive: false, blocked: false), .none, "no keep-alive in this build")
    }

    func testVoiceStall() {
        let t0 = Date(timeIntervalSince1970: 5_000_000)
        XCTAssertTrue(VoiceStall.stalled(fifo: 2, held: false, waitingSince: t0, lastPlayed: nil, now: t0.addingTimeInterval(31)))
        XCTAssertFalse(VoiceStall.stalled(fifo: 2, held: true, waitingSince: t0, lastPlayed: nil, now: t0.addingTimeInterval(300)), "a valid hold")
        XCTAssertFalse(VoiceStall.stalled(fifo: 0, held: false, waitingSince: nil, lastPlayed: nil, now: t0.addingTimeInterval(300)))
        XCTAssertFalse(VoiceStall.stalled(fifo: 2, held: false, waitingSince: t0, lastPlayed: t0.addingTimeInterval(20), now: t0.addingTimeInterval(31)), "spoke 11 s ago")
    }

    func testStatusPriority() {
        func s(inCall: Bool = false, held: Bool = false, musicOn: Bool = true, silence: Bool = false, wants: Bool = true, stuck: Double = 0,
               failing: Bool = false, voice: Bool = false, loop: Bool = false) -> TwoChannelStatus {
            .compute(inCall: inCall, held: held, musicOn: musicOn, sourceSilence: silence, wants: wants, stuckSeconds: stuck, pollsFailing: failing, voiceProblem: voice, loopProblem: loop)
        }
        XCTAssertEqual(s(), .playing)
        XCTAssertEqual(s(musicOn: false), .voiceOnly)
        XCTAssertEqual(s(silence: true), .voiceOnly)
        XCTAssertEqual(s(stuck: 3), .recovering)
        XCTAssertEqual(s(stuck: 2), .playing)
        XCTAssertEqual(s(held: true), .paused)
        XCTAssertEqual(s(inCall: true, held: true), .onCall)
        XCTAssertEqual(s(failing: true), .noServer)
        XCTAssertEqual(s(musicOn: false, loop: true), .problem, "music off and the loop is dead")
        XCTAssertEqual(s(musicOn: false, voice: true), .problem)
    }
}

// MARK: - Voice that hangs

@MainActor
final class VoiceHangTests: XCTestCase {
    private final class Hanging: VoicePlayback {
        var played: [String] = []
        var cancels = 0
        var gate: CheckedContinuation<Void, Never>?
        func play(_ m: VoiceMessage, started: @escaping @MainActor () -> Void) async -> Bool {
            if m.id == "hang" {
                // the delegate callback never comes
                await withCheckedContinuation { gate = $0 }
                return false
            }
            started()
            played.append(m.id)
            return true
        }
        func cancel() { cancels += 1 }
    }

    private func message(_ id: String) -> VoiceMessage { VoiceMessage(id: id, session: nil, text: "x", durationSec: 1, createdAt: nil, audioUrl: nil) }

    func testAPlaybackThatNeverReturnsDoesNotBlockTheQueue() async {
        let p = Hanging()
        var lines: [String] = []
        let voice = VoiceChannel(deviceId: "d", transport: { nil }, playback: p, log: { lines.append($0) }, sleep: { _ in },
                                 deadlineSleep: { _ in try? await Task.sleep(nanoseconds: 30_000_000) }, playDeadline: { _ in 0.03 })
        voice.ingest([message("hang"), message("next")])
        await voice.settle()
        XCTAssertEqual(p.played, ["next"])
        XCTAssertEqual(p.cancels, 1)
        XCTAssertEqual(voice.fifoCount, 0)
        XCTAssertFalse(voice.drainRunning)
        XCTAssertTrue(lines.contains { $0.contains("playback hung") })
        p.gate?.resume()
    }

    func testPollLivenessIsLoggedAndASilentQueueIsKicked() async {
        let p = Hanging()
        var lines: [String] = []
        let voice = VoiceChannel(deviceId: "d", transport: { nil }, playback: p, log: { lines.append($0) }, sleep: { _ in })
        XCTAssertGreaterThan(voice.pollAge(Date().addingTimeInterval(100)), 99)
        voice.supervise(now: Date())   // not started: nothing happens
        XCTAssertTrue(lines.isEmpty)
    }
}

// MARK: - User play wins

@MainActor
final class UserPlayTests: XCTestCase {
    private final class Transport: VoiceTransport, @unchecked Sendable {
        func queue() async throws -> QueueInfo { .silence }
        func voiceNext(device: String, wait: Int) async throws -> VoiceNextResponse { VoiceNextResponse(messages: []) }
    func voiceClaim(device: String) async throws {}
        func voiceState(id: String, device: String, state: String) async throws {}
        func voiceDeviceGone(device: String) async throws {}
        func voiceAudio(path: String) async throws -> Data { Data() }
    }

    func testUserPlayClearsAStaleYield() async {
        let m = MusicChannel(transport: { Transport() }, log: { _ in })
        await m.refresh()
        m.setUserPaused(true)
        m.yieldToOtherAudio(true)
        XCTAssertTrue(m.yielded)
        // setting the switch on alone does not play while yielded
        m.setUserPaused(false)
        XCTAssertTrue(m.yielded)
        m.yieldToOtherAudio(true)
        m.userPlay()
        XCTAssertFalse(m.yielded)
        XCTAssertFalse(m.userPaused)
        m.stop()
    }
}

// MARK: - Log file, redaction, state line, http

final class LogFileTests: XCTestCase {
    private func tmp() -> URL {
        let d = FileManager.default.temporaryDirectory.appendingPathComponent("logtest-\(UUID().uuidString)")
        addTeardownBlock { try? FileManager.default.removeItem(at: d) }
        return d
    }

    func testLinesAreWrittenAndFlushedByTheTimer() throws {
        let f = LogFile(directory: tmp(), flushEvery: 0.05)
        f.append("one")
        f.append("two")
        let deadline = Date().addingTimeInterval(3)
        while Date() < deadline, (try? String(contentsOf: f.url(0), encoding: .utf8)) != "one\ntwo\n" { Thread.sleep(forTimeInterval: 0.05) }
        XCTAssertEqual(try String(contentsOf: f.url(0), encoding: .utf8), "one\ntwo\n")
    }

    func testRotationKeepsFourFilesAndTheOrder() throws {
        let f = LogFile(directory: tmp(), maxBytes: 100, keep: 4, flushEvery: 60)
        for i in 0..<40 {
            f.append(String(format: "line %03d ", i) + String(repeating: "x", count: 30))
            f.flush()
        }
        for n in 0...4 { XCTAssertTrue(FileManager.default.fileExists(atPath: f.url(n).path), "radio.\(n)") }
        XCTAssertFalse(FileManager.default.fileExists(atPath: f.url(5).path))
        for n in 0...4 { XCTAssertLessThanOrEqual(try Data(contentsOf: f.url(n)).count, 100) }
        let lines = f.allText().split(separator: "\n").map(String.init)
        XCTAssertEqual(lines.last?.prefix(8), "line 039")
        // oldest first, consecutive
        let nums = lines.compactMap { Int($0.dropFirst(5).prefix(3)) }
        XCTAssertEqual(nums, Array(nums.first!...39))
    }

    func testFileIsProtectedUntilFirstUnlock() throws {
        let f = LogFile(directory: tmp(), flushEvery: 60)
        f.append("x"); f.flush()
        let attrs = try FileManager.default.attributesOfItem(atPath: f.url(0).path)
        #if targetEnvironment(simulator)
        XCTAssertNotNil(attrs[.size])
        #else
        XCTAssertEqual(attrs[.protectionKey] as? FileProtectionType, .completeUntilFirstUserAuthentication)
        #endif
    }

    func testExportJoinsAllFiles() throws {
        let f = LogFile(directory: tmp(), maxBytes: 20, keep: 4, flushEvery: 60)
        for i in 0..<5 { f.append("l\(i)aaaaaaaaaaaaa"); f.flush() }
        let out = try f.exportFile()
        let text = try String(contentsOf: out, encoding: .utf8)
        XCTAssertTrue(text.hasPrefix("l0"))
        XCTAssertTrue(text.hasSuffix("l4aaaaaaaaaaaaa\n"))
    }

    @MainActor
    func testEventLogWritesRedactedLinesAndKeepsRoutineLocal() {
        let f = LogFile(directory: tmp(), flushEvery: 60)
        let log = EventLog(file: f)
        log.add("open https://example.invalid/a/b.mp3?sig=SECRET&x=1 failed")
        log.add("stream k=TOPSECRET host=h")
        log.add("voice: poll ok n=0 gap=1.0s")
        log.add("state: x=1", upload: false)
        let text = f.allText()
        XCTAssertFalse(text.contains("SECRET"))
        XCTAssertTrue(text.contains("poll ok"))
        XCTAssertEqual(log.pending.map(\.msg), ["open https://example.invalid/a/b.mp3?… failed", "stream k=… host=h"])
        XCTAssertEqual(log.entries.count, 4)
    }

    @MainActor
    func testLimits() {
        XCTAssertEqual(EventLog.limit, 1000)
        XCTAssertEqual(EventLog.pendingLimit, 600)
        let log = EventLog()
        for i in 0..<1100 { log.add("e\(i)") }
        XCTAssertEqual(log.entries.count, 1000)
        XCTAssertEqual(log.pending.count, 600)
    }

    func testRedaction() {
        XCTAssertEqual(LogRedact.clean("GET https://h.example/x/y?k=abc&t=1 -> 403"), "GET https://h.example/x/y?… -> 403")
        XCTAssertEqual(LogRedact.clean("link https://h.example/stream/id.mp3?k=SECRET"), "link https://h.example/stream/id.mp3?…")
        XCTAssertEqual(LogRedact.clean("k=SECRET other"), "k=… other")
        XCTAssertEqual(LogRedact.clean("token=abc.def sig=zzz"), "token=… sig=…")
        XCTAssertEqual(LogRedact.clean("Cookie: __Host-ar_session=ABC123"), "Cookie: __Host-ar_session …")
        XCTAssertEqual(LogRedact.clean("error code=561015905 domain=NSOSStatusErrorDomain"), "error code=561015905 domain=NSOSStatusErrorDomain")
        XCTAssertEqual(LogRedact.clean("plain line"), "plain line")
    }

    func testHttpLines() {
        XCTAssertNil(HTTPNote.line(method: "GET", path: "app/radio", status: 200, error: nil, seconds: 0.2, longPoll: false))
        XCTAssertNil(HTTPNote.line(method: "GET", path: "app/voice/next", status: 200, error: nil, seconds: 25, longPoll: true))
        XCTAssertEqual(HTTPNote.line(method: "GET", path: "app/radio", status: 200, error: nil, seconds: 3.5, longPoll: false), "http: slow GET /app/radio status=200 3500 ms")
        XCTAssertEqual(HTTPNote.line(method: "POST", path: "app/voice/1234567890abcdef/state", status: 500, error: nil, seconds: 0.1, longPoll: false),
                       "http: FAIL POST /app/voice/12345678…/state status=500 100 ms")
        XCTAssertEqual(HTTPNote.line(method: "GET", path: "app/queue", status: nil, error: "URLError -1009", seconds: 0.05, longPoll: false), "http: FAIL GET /app/queue error=URLError -1009 50 ms")
    }

    @MainActor
    func testStateReporter() {
        let r = StateReporter()
        var out: [(String, Bool)] = []
        func snap(_ v: Int, age: Int) -> StateSnapshot { var s = StateSnapshot(); s.add("a", v); s.add("age", age, volatile: true); return s }
        let t0 = Date(timeIntervalSince1970: 9_000_000)
        r.tick(snap(1, age: 0), now: t0) { out.append(($0, $1)) }
        r.tick(snap(1, age: 5), now: t0.addingTimeInterval(5)) { out.append(($0, $1)) }      // volatile only: nothing
        r.tick(snap(2, age: 6), now: t0.addingTimeInterval(6)) { out.append(($0, $1)) }      // change: uploaded
        r.tick(snap(2, age: 40), now: t0.addingTimeInterval(36)) { out.append(($0, $1)) }    // 30 s: local only
        XCTAssertEqual(out.map { $0.1 }, [true, true, false])
        XCTAssertEqual(out[0].0, "state: a=1 age=0")
        r.tick(nil, now: t0.addingTimeInterval(40)) { out.append(($0, $1)) }
        r.tick(snap(2, age: 0), now: t0.addingTimeInterval(41)) { out.append(($0, $1)) }
        XCTAssertEqual(out.last?.1, true)
    }
}
