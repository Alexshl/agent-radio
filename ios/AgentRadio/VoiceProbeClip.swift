#if VOICE_PROBE
import AVFoundation

/// Container and codec of the notification-sound clip under test.
enum ProbeClipFormat: String, CaseIterable, Identifiable {
    case cafPCM, cafIMA4, wav
    var id: String { rawValue }

    var label: String {
        switch self {
        case .cafPCM: return "caf Linear PCM"
        case .cafIMA4: return "caf IMA4"
        case .wav: return "wav 16-bit PCM"
        }
    }
    var fileExtension: String { self == .wav ? "wav" : "caf" }
    /// short codec tag used in the file name
    var tag: String {
        switch self {
        case .cafPCM: return "pcm"
        case .cafIMA4: return "ima4"
        case .wav: return "wav16"
        }
    }
    var formatID: AudioFormatID { self == .cafIMA4 ? kAudioFormatAppleIMA4 : kAudioFormatLinearPCM }

    func settings(sampleRate: Double) -> [String: Any] {
        var s: [String: Any] = [
            AVFormatIDKey: formatID,
            AVSampleRateKey: sampleRate,
            AVNumberOfChannelsKey: 1,
        ]
        if self != .cafIMA4 {
            s[AVLinearPCMBitDepthKey] = 16
            s[AVLinearPCMIsFloatKey] = false
            s[AVLinearPCMIsBigEndianKey] = false
            s[AVLinearPCMIsNonInterleaved] = false
        }
        return s
    }
}

/// Pure length / name math, plus the decode and write steps of the clip.
enum ProbeClipMath {
    static let sampleRate = 44100.0
    static let lengths = [8, 25, 29]

    static func frameCount(seconds: Int, rate: Double = sampleRate) -> Int { Int((Double(seconds) * rate).rounded()) }

    /// Repeats `samples` to fill exactly `frames`, or trims them; empty input stays empty.
    static func fit(_ samples: [Float], toFrames frames: Int) -> [Float] {
        guard !samples.isEmpty, frames > 0 else { return [] }
        if samples.count >= frames { return Array(samples.prefix(frames)) }
        var out = [Float]()
        out.reserveCapacity(frames)
        while out.count < frames { out.append(contentsOf: samples.prefix(frames - out.count)) }
        return out
    }

    static func fileName(format: ProbeClipFormat, seconds: Int) -> String { "probe-\(seconds)s-\(format.tag).\(format.fileExtension)" }

    static let monoFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: sampleRate, channels: 1, interleaved: false)!

    /// any PCM buffer to mono Float32 at 44.1 kHz
    static func mono44k(_ buffer: AVAudioPCMBuffer) throws -> [Float] {
        guard buffer.frameLength > 0 else { return [] }
        guard let conv = AVAudioConverter(from: buffer.format, to: monoFormat) else { throw ProbeError.convert("no converter for \(buffer.format)") }
        let cap = AVAudioFrameCount(Double(buffer.frameLength) * sampleRate / buffer.format.sampleRate) + 4096
        guard let out = AVAudioPCMBuffer(pcmFormat: monoFormat, frameCapacity: cap) else { throw ProbeError.convert("no output buffer") }
        var fed = false
        var error: NSError?
        let status = conv.convert(to: out, error: &error) { _, st in
            if fed { st.pointee = .endOfStream; return nil }
            fed = true
            st.pointee = .haveData
            return buffer
        }
        if status == .error { throw ProbeError.convert(error?.localizedDescription ?? "convert failed") }
        return Array(UnsafeBufferPointer(start: out.floatChannelData![0], count: Int(out.frameLength)))
    }

    /// decodes a downloaded clip (mp3 from the server) to mono 44.1 kHz samples
    static func decode(_ data: Data, hintExtension: String = "mp3") throws -> [Float] {
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("probe-in-\(UUID().uuidString).\(hintExtension)")
        try data.write(to: tmp)
        defer { try? FileManager.default.removeItem(at: tmp) }
        let file = try AVAudioFile(forReading: tmp)
        guard let buf = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)) else { throw ProbeError.convert("no read buffer") }
        try file.read(into: buf)
        return try mono44k(buf)
    }

    /// fits the samples to the exact length and writes them in the chosen format
    @discardableResult
    static func write(samples: [Float], format: ProbeClipFormat, seconds: Int, directory: URL) throws -> URL {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let url = directory.appendingPathComponent(fileName(format: format, seconds: seconds))
        try? FileManager.default.removeItem(at: url)
        let frames = frameCount(seconds: seconds)
        let fitted = fit(samples, toFrames: frames)
        guard fitted.count == frames else { throw ProbeError.convert("no speech samples") }
        guard let buf = AVAudioPCMBuffer(pcmFormat: monoFormat, frameCapacity: AVAudioFrameCount(frames)) else { throw ProbeError.convert("no write buffer") }
        buf.frameLength = AVAudioFrameCount(frames)
        fitted.withUnsafeBufferPointer { buf.floatChannelData![0].update(from: $0.baseAddress!, count: frames) }
        var file: AVAudioFile? = try AVAudioFile(forWriting: url, settings: format.settings(sampleRate: sampleRate))
        try file?.write(from: buf)
        file = nil  // closes and finalizes the file
        return url
    }

    /// duration in seconds and size in bytes of a written clip
    static func inspect(_ url: URL) -> (seconds: Double, bytes: Int) {
        let bytes = (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? Int) ?? 0
        guard let f = try? AVAudioFile(forReading: url) else { return (0, bytes) }
        return (Double(f.length) / f.fileFormat.sampleRate, bytes)
    }
}

enum ProbeError: Error, LocalizedError {
    case convert(String), noMessages, notSignedIn
    var errorDescription: String? {
        switch self {
        case let .convert(m): return m
        case .noMessages: return "no server messages"
        case .notSignedIn: return "not signed in"
        }
    }
}
#endif
