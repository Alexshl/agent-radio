import Foundation
import Network
import UIKit

// MARK: - State snapshot

/// One "state:" line, compact key=value. `volatile` fields (ages, seconds) are in the line but do not count as a change.
struct StateSnapshot {
    private var fields: [(key: String, value: String, volatile: Bool)] = []

    mutating func add(_ key: String, _ value: Any, volatile: Bool = false) {
        fields.append((key, "\(value)", volatile))
    }

    var line: String { "state: " + fields.map { "\($0.key)=\($0.value)" }.joined(separator: " ") }
    var signature: String { fields.filter { !$0.volatile }.map { "\($0.key)=\($0.value)" }.joined(separator: " ") }
}

/// Decides when a snapshot is logged: at once on a change (also uploaded), every 30 s otherwise (local file only).
@MainActor
final class StateReporter {
    static let every: TimeInterval = 30
    private var last: (signature: String, at: Date)?

    /// nil: nothing plays, the next snapshot is logged at once
    func tick(_ snapshot: StateSnapshot?, now: Date = Date(), log: (String, Bool) -> Void) {
        guard let snapshot else { last = nil; return }
        let sig = snapshot.signature
        if let l = last {
            if l.signature != sig { log(snapshot.line, true); last = (sig, now) }
            else if now.timeIntervalSince(l.at) >= Self.every { log(snapshot.line, false); last = (sig, now) }
        } else {
            log(snapshot.line, true)
            last = (sig, now)
        }
    }
}

// MARK: - HTTP

enum HTTPNote {
    static let slow: TimeInterval = 3

    /// ids and other long segments are cut to 8 characters
    static func cleanPath(_ path: String) -> String {
        path.split(separator: "/", omittingEmptySubsequences: false).map { $0.count > 8 ? "\($0.prefix(8))…" : String($0) }.joined(separator: "/")
    }

    /// a line for a failed request or a slow one (the long poll is slow by design); nil for a normal one
    static func line(method: String, path: String, status: Int?, error: String?, seconds: TimeInterval, longPoll: Bool) -> String? {
        let ms = Int(seconds * 1000)
        let failed = error != nil || status.map { !(200..<300).contains($0) } ?? false
        guard failed || (seconds > slow && !longPoll) else { return nil }
        let result = error.map { "error=\($0)" } ?? status.map { "status=\($0)" } ?? "status=?"
        return "http: \(failed ? "FAIL" : "slow") \(method) /\(cleanPath(path)) \(result) \(ms) ms"
    }
}

// MARK: - Network

@MainActor
final class NetworkMonitor {
    static let shared = NetworkMonitor()
    private let monitor = NWPathMonitor()
    private(set) var online = true
    private(set) var summary = "unknown"
    var onChange: ((String) -> Void)?

    func start() {
        monitor.pathUpdateHandler = { [weak self] path in
            let kinds = [(NWInterface.InterfaceType.wifi, "wifi"), (.cellular, "cellular"), (.wiredEthernet, "wired")]
                .filter { path.usesInterfaceType($0.0) }.map { $0.1 }
            let text = "status=\(path.status) interfaces=\(kinds.joined(separator: "+")) expensive=\(path.isExpensive) constrained=\(path.isConstrained)"
            Task { @MainActor in
                guard let self else { return }
                self.online = path.status == .satisfied
                if text != self.summary { self.summary = text; self.onChange?(text) }
            }
        }
        monitor.start(queue: .main)
    }
}

// MARK: - System events

/// Scene, memory, thermal, power and network events go to the log.
@MainActor
final class DiagMonitor {
    private let log: EventLog
    private var tokens: [NSObjectProtocol] = []

    init(log: EventLog) { self.log = log }

    static var appState: String {
        switch UIApplication.shared.applicationState {
        case .active: return "foreground"
        case .inactive: return "inactive"
        case .background: return "background"
        @unknown default: return "?"
        }
    }

    func start() {
        log.add(LaunchInfo.line())
        let nc = NotificationCenter.default
        func watch(_ name: Notification.Name, _ text: @escaping () -> String, flush: Bool = false) {
            tokens.append(nc.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated {
                    guard let self else { return }
                    self.log.add(text())
                    if flush { self.log.flushFile() }
                }
            })
        }
        watch(UIApplication.didBecomeActiveNotification, { "app: active" })
        watch(UIApplication.willResignActiveNotification, { "app: inactive" })
        watch(UIApplication.willEnterForegroundNotification, { "app: will enter foreground" })
        watch(UIApplication.didEnterBackgroundNotification, { "app: background" }, flush: true)
        watch(UIApplication.willTerminateNotification, { "app: will terminate" }, flush: true)
        watch(UIApplication.didReceiveMemoryWarningNotification, { "app: MEMORY WARNING" })
        watch(ProcessInfo.thermalStateDidChangeNotification, { "thermal: state=\(Self.thermal(ProcessInfo.processInfo.thermalState))" })
        watch(Notification.Name.NSProcessInfoPowerStateDidChange, { "power: lowPower=\(ProcessInfo.processInfo.isLowPowerModeEnabled)" })
        log.add("thermal: state=\(Self.thermal(ProcessInfo.processInfo.thermalState)) lowPower=\(ProcessInfo.processInfo.isLowPowerModeEnabled)")
        NetworkMonitor.shared.onChange = { [weak self] in self?.log.add("net: \($0)") }
        NetworkMonitor.shared.start()
    }

    static func thermal(_ s: ProcessInfo.ThermalState) -> String {
        switch s {
        case .nominal: return "nominal"
        case .fair: return "fair"
        case .serious: return "serious"
        case .critical: return "critical"
        @unknown default: return "?"
        }
    }
}
