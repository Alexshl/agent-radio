import AVFoundation

/// Loudness boost for server voice clips (normalised to about -16 LUFS): speech EQ, fixed gain, then a look-ahead peak limiter
enum VoiceBoost {
    static let gainDb: Float = 12
    /// -1 dBFS
    static let ceiling: Float = 0.891
    static let lookAheadSeconds = 0.005
    static let releaseSeconds = 0.08

    struct Failure: Error { let reason: String }

    /// any clip the system can decode in, 16-bit PCM WAV out; same length
    static func wav(from clip: Data) throws -> Data {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("voice-boost-\(UUID().uuidString).\(fileExtension(clip))")
        try clip.write(to: url, options: .atomic)
        defer { try? FileManager.default.removeItem(at: url) }
        let file = try AVAudioFile(forReading: url)
        let format = file.processingFormat
        let nch = Int(format.channelCount)
        guard nch > 0, let buf = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 32768) else {
            throw Failure(reason: "no channels")
        }
        var channels = [[Float]](repeating: [], count: nch)
        for c in 0..<nch { channels[c].reserveCapacity(Int(max(0, file.length))) }
        // a read at the very end can throw, so stop by position; a short or empty read ends the loop too
        while file.framePosition < file.length {
            // the length of an mp3 can be an estimate: what was read so far is the clip
            do { try file.read(into: buf) } catch { if channels[0].isEmpty { throw error }; break }
            let n = Int(buf.frameLength)
            if n == 0 { break }
            guard let data = buf.floatChannelData else { throw Failure(reason: "not float PCM") }
            for c in 0..<nch { channels[c].append(contentsOf: UnsafeBufferPointer(start: data[c], count: n)) }
        }
        let out = process(channels.map { speechEQ($0, sampleRate: format.sampleRate) }, sampleRate: format.sampleRate)
        return encodeWav(out, sampleRate: Int(format.sampleRate.rounded()))
    }

    /// the decoder trusts the extension, so guess it from the magic bytes
    static func fileExtension(_ d: Data) -> String {
        let h = [UInt8](d.prefix(12))
        func has(_ s: String, at o: Int = 0) -> Bool { h.count >= o + s.utf8.count && Array(h[o..<o + s.utf8.count]) == Array(s.utf8) }
        if has("RIFF") { return "wav" }
        if has("OggS") { return "ogg" }
        if has("fLaC") { return "flac" }
        if has("ftyp", at: 4) { return "m4a" }
        if has("FORM") { return "aiff" }
        return "mp3"
    }

    /// Clearer in a noisy car: the rumble below 120 Hz only eats headroom, +4 dB around 3 kHz carries the consonants.
    static func speechEQ(_ x: [Float], sampleRate: Double) -> [Float] {
        guard sampleRate > 8000 else { return x }
        var y = x
        let hp = 2 * Double.pi * 120 / sampleRate, ha = sin(hp) / (2 * 0.7071)
        biquad(&y, b: ((1 + cos(hp)) / 2, -(1 + cos(hp)), (1 + cos(hp)) / 2), a: (1 + ha, -2 * cos(hp), 1 - ha))
        let pk = 2 * Double.pi * 3000 / sampleRate, pa = sin(pk) / (2 * 0.8), g = pow(10, 4.0 / 40)
        biquad(&y, b: (1 + pa * g, -2 * cos(pk), 1 - pa * g), a: (1 + pa / g, -2 * cos(pk), 1 - pa / g))
        return y
    }

    /// in place, transposed direct form II
    private static func biquad(_ x: inout [Float], b: (Double, Double, Double), a: (Double, Double, Double)) {
        let b0 = b.0 / a.0, b1 = b.1 / a.0, b2 = b.2 / a.0, a1 = a.1 / a.0, a2 = a.2 / a.0
        var z1 = 0.0, z2 = 0.0
        x.withUnsafeMutableBufferPointer { p in
            for i in 0..<p.count {
                let v = Double(p[i]), o = b0 * v + z1
                z1 = b1 * v - a1 * o + z2
                z2 = b2 * v - a2 * o
                p[i] = Float(o)
            }
        }
    }

    /// +gainDb, then the limiter. Gain per frame is shared by all channels; the output never exceeds `ceiling`.
    static func process(_ channels: [[Float]], sampleRate: Double) -> [[Float]] {
        guard let first = channels.first else { return channels }
        let n = first.count
        guard n > 0, channels.allSatisfy({ $0.count == n }) else { return channels }
        let boost = powf(10, gainDb / 20)
        let look = max(1, Int((lookAheadSeconds * sampleRate).rounded(.up)))
        let rel = Float(exp(-1 / (releaseSeconds * sampleRate)))
        let ceil = ceiling

        // target[i]: the gain that puts frame i exactly on the ceiling (1 when it is below)
        var target = [Float](repeating: 1, count: n)
        target.withUnsafeMutableBufferPointer { t in
            for ch in channels {
                ch.withUnsafeBufferPointer { x in
                    for i in 0..<n {
                        let p = abs(x[i]) * boost
                        if p > ceil { t[i] = min(t[i], ceil / p) }
                    }
                }
            }
        }

        // gmin[j] = min target[j...j+look] (monotonic deque, indices ascending, values ascending)
        var gmin = [Float](repeating: 1, count: n)
        var deque = [Int32](repeating: 0, count: n)
        target.withUnsafeBufferPointer { t in
            gmin.withUnsafeMutableBufferPointer { g in
                deque.withUnsafeMutableBufferPointer { dq in
                    var head = 0, tail = 0
                    // the window for j ends at min(n-1, j+look); push frames as it grows
                    var next = 0
                    for j in 0..<n {
                        let end = min(n - 1, j + look)
                        while next <= end {
                            while tail > head, t[Int(dq[tail - 1])] >= t[next] { tail -= 1 }
                            dq[tail] = Int32(next); tail += 1
                            next += 1
                        }
                        while Int(dq[head]) < j { head += 1 }
                        g[j] = t[Int(dq[head])]
                    }
                }
            }
        }

        // attack: average of gmin over the look frames up to i (each covers frame i, so the mean is <= target[i]);
        // release: the gain rises back no faster than the one-pole curve
        var gain = [Float](repeating: 1, count: n)
        gmin.withUnsafeBufferPointer { m in
            gain.withUnsafeMutableBufferPointer { g in
                var sum = 0.0
                var prev: Float = 1
                for i in 0..<n {
                    sum += Double(m[i])
                    let lo = i - look
                    if lo > 0 { sum -= Double(m[lo - 1]) }
                    let count = i - max(0, lo) + 1
                    let s = Float(sum / Double(count))
                    let v = min(s, prev * rel + (1 - rel))
                    g[i] = v
                    prev = v
                }
            }
        }

        return channels.map { ch in
            var out = [Float](repeating: 0, count: n)
            ch.withUnsafeBufferPointer { x in
                gain.withUnsafeBufferPointer { g in
                    out.withUnsafeMutableBufferPointer { o in
                        for i in 0..<n {
                            o[i] = min(ceil, max(-ceil, x[i] * boost * g[i]))
                        }
                    }
                }
            }
            return out
        }
    }

    static func encodeWav(_ channels: [[Float]], sampleRate: Int) -> Data {
        let nch = channels.count
        let n = channels.first?.count ?? 0
        let dataBytes = n * nch * 2
        var d = Data(capacity: 44 + dataBytes)
        func u32(_ v: Int) { var x = UInt32(truncatingIfNeeded: v).littleEndian; withUnsafeBytes(of: &x) { d.append(contentsOf: $0) } }
        func u16(_ v: Int) { var x = UInt16(truncatingIfNeeded: v).littleEndian; withUnsafeBytes(of: &x) { d.append(contentsOf: $0) } }
        d.append(contentsOf: Array("RIFF".utf8)); u32(36 + dataBytes)
        d.append(contentsOf: Array("WAVEfmt ".utf8)); u32(16)
        u16(1); u16(nch); u32(sampleRate); u32(sampleRate * nch * 2); u16(nch * 2); u16(16)
        d.append(contentsOf: Array("data".utf8)); u32(dataBytes)
        var pcm = [Int16](repeating: 0, count: n * nch)
        pcm.withUnsafeMutableBufferPointer { p in
            for (c, ch) in channels.enumerated() {
                ch.withUnsafeBufferPointer { x in
                    for i in 0..<n {
                        let v = (x[i] * 32767).rounded()
                        p[i * nch + c] = Int16(littleEndian: Int16(max(-32767, min(32767, v))))
                    }
                }
            }
        }
        pcm.withUnsafeBytes { d.append(contentsOf: $0) }
        return d
    }
}
