import Foundation

/// Inputs to the playback decision logic (no AVFoundation types, so it is unit-testable).
enum PlaybackEvent: Equatable {
    case userPlay
    case userStop
    case interruptionBegan
    case interruptionEnded(shouldResume: Bool)
    case routeOldDeviceUnavailable
    case mediaServicesReset
    case enteredForeground(isPlaying: Bool)
    case stalled
    case failed
}

enum PlaybackAction: Equatable {
    case none
    /// Pause the current item but keep it and the audio session (interruption began).
    case stopItem
    /// Drop the item and deactivate the session.
    case stopAll
    /// Open a brand new item at the live edge.
    case startFresh
    /// Rebuild the AVPlayer itself, then start fresh.
    case rebuildAndStart
}

struct PlaybackPolicy {
    /// What to do for `event`, given the flag as it was before the event.
    static func decide(_ event: PlaybackEvent, wantsPlaying: Bool) -> PlaybackAction {
        switch event {
        case .userPlay:
            return .startFresh
        case .userStop, .routeOldDeviceUnavailable:
            return .stopAll
        case .interruptionBegan:
            return .stopItem
        case .interruptionEnded:
            // Resume always means reconnect, regardless of .shouldResume.
            return wantsPlaying ? .startFresh : .none
        case .mediaServicesReset:
            return wantsPlaying ? .rebuildAndStart : .none
        case .enteredForeground(let isPlaying):
            return wantsPlaying && !isPlaying ? .startFresh : .none
        case .stalled, .failed:
            return wantsPlaying ? .startFresh : .none
        }
    }

    /// The new value of `wantsPlaying` after `event`.
    static func wantsPlaying(after event: PlaybackEvent, current: Bool) -> Bool {
        switch event {
        case .userPlay: return true
        case .userStop, .routeOldDeviceUnavailable: return false
        default: return current
        }
    }

    /// Reconnect delay for the given attempt: 0.5, 1, 2, 4 ... capped at 60 s.
    static func backoff(attempt: Int) -> TimeInterval {
        let n = max(0, min(attempt, 10))
        return min(60, 0.5 * pow(2, Double(n)))
    }
}

/// The auto rule of the stream quality, as in the web player (docs/stream-quality.md, src/client/lib/stream-quality.ts):
/// 2 drops within 60 s go light; on the light stream 5 minutes without a drop bring the main one back.
struct AutoQuality: Equatable {
    static let troubleCount = 2
    static let troubleWindow: TimeInterval = 60
    static let recover: TimeInterval = 300

    private(set) var light = false
    private var drops: [Date] = []
    /// the latest drop, also while the main stream plays
    private(set) var lastDrop: Date?

    /// a drop (the start of a reconnect episode); true when it moves auto to the light stream
    mutating func registerDrop(at now: Date, canGoLight: Bool) -> Bool {
        lastDrop = now
        guard canGoLight, !light else { return false }
        drops = drops.filter { now.timeIntervalSince($0) < Self.troubleWindow } + [now]
        guard drops.count >= Self.troubleCount else { return false }
        light = true
        drops = []
        return true
    }

    /// the light stream was quiet long enough
    func recoverDue(at now: Date) -> Bool {
        guard light, let last = lastDrop else { return light }
        return now.timeIntervalSince(last) >= Self.recover
    }

    /// how long until the main stream is tried again (at least 1 s)
    func recoverDelay(at now: Date) -> TimeInterval {
        guard let last = lastDrop else { return Self.recover }
        return max(1, Self.recover - now.timeIntervalSince(last))
    }

    /// back to the main stream (quiet time over, or the quality setting changed)
    mutating func clear() {
        light = false
        drops = []
    }
}
