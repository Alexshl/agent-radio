import Foundation

// Pure decision logic of the self-recovery of two-channel mode (no AVFoundation, unit-tested).

// MARK: - Playback watchdog

/// Fed once per second. No position progress for 15 s: reopen the item; still nothing 20 s later: rebuild the mode;
/// then back off (60 s, 120 s, max 300 s). 10 s of real progress resets everything.
struct PlaybackWatchdog {
    enum Status: String { case paused, waiting, playing }
    enum Action: Equatable { case none, reopen, restart }

    static let reopenAfter: TimeInterval = 15
    static let restartAfter: TimeInterval = 20
    static let resetAfter: TimeInterval = 10
    static let backoff: [TimeInterval] = [60, 120, 300]

    private var lastPos: Double?
    private var lastProgress: Date?
    private var reopenedAt: Date?
    private var progressSince: Date?
    private var backoffIndex = 0
    private var blockedUntil: Date?
    private(set) var status: Status = .paused

    /// seconds without progress while playback is wanted (0 when not tracking)
    func stuckSeconds(at now: Date) -> TimeInterval {
        guard let p = lastProgress else { return 0 }
        return max(0, now.timeIntervalSince(p))
    }

    /// a user action: everything starts over
    mutating func reset() {
        clearTracking()
        backoffIndex = 0
        blockedUntil = nil
    }

    /// the mode was rebuilt: tracking starts over, the back-off stays
    mutating func clearTracking() {
        lastPos = nil
        lastProgress = nil
        reopenedAt = nil
        progressSince = nil
    }

    /// `holdOff`: something else is already retrying (the relay retry) or there is no network: the stuck timer waits
    mutating func tick(wants: Bool, position: Double?, status: Status, now: Date, holdOff: Bool = false) -> Action {
        self.status = status
        guard wants else { clearTracking(); return .none }
        if lastProgress == nil { lastProgress = now }
        if holdOff { lastProgress = now; reopenedAt = nil; progressSince = nil; return .none }
        if let p = position, lastPos == nil || abs(p - lastPos!) > 0.05 {
            lastPos = p
            lastProgress = now
            reopenedAt = nil
            if progressSince == nil { progressSince = now }
            if now.timeIntervalSince(progressSince!) >= Self.resetAfter { backoffIndex = 0; blockedUntil = nil }
            return .none
        }
        progressSince = nil
        if let b = blockedUntil, now < b { return .none }
        if let r = reopenedAt {
            guard now.timeIntervalSince(r) >= Self.restartAfter else { return .none }
            reopenedAt = nil
            lastProgress = now
            lastPos = nil
            blockedUntil = now.addingTimeInterval(Self.backoff[min(backoffIndex, Self.backoff.count - 1)])
            backoffIndex += 1
            return .restart
        }
        if now.timeIntervalSince(lastProgress!) >= Self.reopenAfter {
            reopenedAt = now
            return .reopen
        }
        return .none
    }
}

// MARK: - Interruptions without an end

/// What the app knows about an interruption that took the audio (call excluded: it has its own flag).
struct InterruptionTracker {
    private(set) var micTaken = false
    private(set) var since: Date?
    /// the headset mic route (bluetoothHFP) was seen while held: dictation or a recorder opened it
    private(set) var hfpSeen = false

    mutating func began(now: Date, hfp: Bool) {
        if !micTaken { since = now; hfpSeen = false }
        micTaken = true
        if hfp { hfpSeen = true }
    }

    /// the route changed while held; true when the HFP route was left (the mic looks free)
    mutating func routeChanged(hfp: Bool) -> Bool {
        guard micTaken else { return false }
        if hfp { hfpSeen = true; return false }
        return hfpSeen
    }

    mutating func clear() {
        micTaken = false
        since = nil
        hfpSeen = false
    }
}

enum InterruptionRecovery {
    enum Trigger: String { case foreground, timer, route }

    struct Input {
        var trigger: Trigger
        var micTaken: Bool
        var since: Date?
        var hfpSeen: Bool
        var hfpNow: Bool
        var inCall: Bool
        var recording: Bool
        var appActive: Bool
        var hint: Bool
        var otherAudioPlaying: Bool
        /// a recovery (activation retries) is running already
        var recovering: Bool
        var lastProbe: Date?
        var now: Date
    }

    static let timerAge: TimeInterval = 30
    static let foregroundAge: TimeInterval = 5
    static let probeEvery: TimeInterval = 30

    /// whether to try to take the audio back. Never during a call or our own recording, never while another app plays media
    /// (the hint), never by timer or on foreground while the headset mic route is still up (dictation may be going on).
    static func shouldRecover(_ i: Input) -> Bool {
        guard i.micTaken, !i.inCall, !i.recording, !i.hint, !i.recovering else { return false }
        let age = i.since.map { i.now.timeIntervalSince($0) } ?? 0
        switch i.trigger {
        case .route:
            // leaving the HFP route is the strong signal, the app may be in the background
            return i.hfpSeen && !i.hfpNow
        case .foreground:
            return i.appActive && !i.hfpNow && age >= foregroundAge
        case .timer:
            if let l = i.lastProbe, i.now.timeIntervalSince(l) < probeEvery { return false }
            return i.appActive && !i.hfpNow && age > timerAge && !i.otherAudioPlaying
        }
    }
}

// MARK: - Session activation retry

enum ActivationRetry {
    /// 0.5, 1, 2, 4, 8 s, then every 30 s
    static func delay(attempt: Int) -> TimeInterval {
        let steps: [TimeInterval] = [0.5, 1, 2, 4, 8]
        return attempt < steps.count ? steps[attempt] : 30
    }
}

// MARK: - Holds of the voice that outlived their reason

enum HoldReconcile {
    /// key -> why it is stale. "call" only while in a call, "interruption" only while the mic is taken (and not when our music
    /// audibly progresses: then nothing holds the audio), "route" only until a new output (headphones) is there
    static func stale(holds: [String], inCall: Bool, micTaken: Bool, musicProgressing: Bool, routeExternal: Bool) -> [String: String] {
        var out: [String: String] = [:]
        for h in holds {
            switch h {
            case "call" where !inCall: out[h] = "no call"
            case "interruption" where !micTaken: out[h] = "no interruption"
            case "interruption" where musicProgressing && !inCall: out[h] = "music progresses"
            case "route" where routeExternal: out[h] = "output is back"
            default: break
            }
        }
        return out
    }
}

// MARK: - Keep-alive loop and the session

enum LoopHealth {
    enum Action: Equatable { case none, restartLoop, reactivateSession }

    /// the near-silent loop keeps the app alive while the music is off; it and the session must stay up
    static func decide(keepAlive: Bool, loopPlaying: Bool, sessionActive: Bool, blocked: Bool) -> Action {
        guard keepAlive, !blocked else { return .none }
        if !sessionActive { return .reactivateSession }
        if !loopPlaying { return .restartLoop }
        return .none
    }
}

// MARK: - Voice that waits without a valid reason

enum VoiceStall {
    /// messages wait, nothing holds them and nothing was spoken for 30 s
    static func stalled(fifo: Int, held: Bool, waitingSince: Date?, lastPlayed: Date?, now: Date) -> Bool {
        guard fifo > 0, !held, let w = waitingSince else { return false }
        let ref = max(w, lastPlayed ?? .distantPast)
        return now.timeIntervalSince(ref) > 30
    }
}

// MARK: - What the remote shows

enum TwoChannelStatus: Equatable {
    case playing, voiceOnly, recovering, paused, onCall, noServer, problem

    static func compute(inCall: Bool, held: Bool, musicOn: Bool, sourceSilence: Bool, wants: Bool, stuckSeconds: Double,
                        pollsFailing: Bool, voiceProblem: Bool, loopProblem: Bool) -> TwoChannelStatus {
        if inCall { return .onCall }
        if held { return .paused }
        if pollsFailing { return .noServer }
        if voiceProblem || loopProblem { return .problem }
        if !musicOn || sourceSilence { return .voiceOnly }
        if wants && stuckSeconds >= 3 { return .recovering }
        return .playing
    }
}

// MARK: - Deadline

private final class RaceBox {
    var work: Task<Void, Never>?
    var timer: Task<Void, Never>?
    var done = false
}

/// Runs `op`; nil when it did not finish within `seconds` (it is cancelled, and abandoned when it ignores that).
@MainActor
func withDeadline<T>(_ seconds: TimeInterval,
                     sleep: @escaping (TimeInterval) async -> Void = { try? await Task.sleep(nanoseconds: UInt64($0 * 1_000_000_000)) },
                     _ op: @escaping @MainActor () async -> T) async -> T? {
    let box = RaceBox()
    return await withTaskCancellationHandler {
        await withCheckedContinuation { (c: CheckedContinuation<T?, Never>) in
            box.work = Task { @MainActor in
                let v = await op()
                if !box.done { box.done = true; box.timer?.cancel(); c.resume(returning: v) }
            }
            box.timer = Task { @MainActor in
                await sleep(seconds)
                if !box.done, !Task.isCancelled {
                    box.done = true
                    box.work?.cancel()
                    c.resume(returning: nil)
                }
            }
        }
    } onCancel: {
        Task { @MainActor in box.work?.cancel() }
    }
}
