import XCTest
import AVFoundation
@testable import AgentRadio

final class VoiceBoostTests: XCTestCase {
    private let sr = 44100.0

    private func rms(_ x: [Float]) -> Double {
        sqrt(x.reduce(0.0) { $0 + Double($1) * Double($1) } / Double(max(1, x.count)))
    }
    private func db(_ r: Double) -> Double { 20 * log10(r) }

    private func sine(_ n: Int, amp: Float, hz: Double = 440) -> [Float] {
        (0..<n).map { amp * Float(sin(2 * .pi * hz * Double($0) / sr)) }
    }

    /// bursts of noisy sine with a slow envelope, a few sharp peaks reaching -1.5 dBFS
    private func speechLike(_ n: Int, seed: UInt64 = 1) -> [Float] {
        var rng = seed
        func rnd() -> Float {
            rng = rng &* 6364136223846793005 &+ 1442695040888963407
            return Float(rng >> 40) / Float(1 << 24) * 2 - 1
        }
        var x = [Float](repeating: 0, count: n)
        for i in 0..<n {
            let t = Double(i) / sr
            let env = Float(max(0, sin(2 * .pi * 3 * t))) // syllables
            x[i] = env * (0.1 * Float(sin(2 * .pi * 180 * t)) + 0.05 * rnd())
        }
        let peak = Float(pow(10, -1.5 / 20))
        for k in stride(from: 5000, to: n - 5, by: 20000) { x[k] = peak; x[k + 1] = -peak * 0.9 }
        return x
    }

    func testQuietSineGetsSevenDb() {
        let x = sine(44100, amp: 0.05)
        let y = VoiceBoost.process([x], sampleRate: sr)[0]
        XCTAssertEqual(db(rms(y)) - db(rms(x)), Double(VoiceBoost.gainDb), accuracy: 0.1)
    }

    func testSpeechLikeStaysUnderCeilingAndGetsLouder() {
        let l = speechLike(sr.toInt * 10), r = speechLike(sr.toInt * 10, seed: 2)
        let out = VoiceBoost.process([l, r], sampleRate: sr)
        for ch in out { XCTAssertLessThanOrEqual(ch.map { abs($0) }.max() ?? 0, VoiceBoost.ceiling + 1e-6) }
        XCTAssertGreaterThan(db(rms(out[0])) - db(rms(l)), 5)
        XCTAssertEqual(out[0].count, l.count)
    }

    func testSpeechEQCutsRumbleAndLiftsPresence() {
        func change(_ hz: Double) -> Double {
            let x = (0..<44100).map { Float(0.1 * sin(2 * .pi * hz * Double($0) / 44100)) }
            let y = VoiceBoost.speechEQ(x, sampleRate: 44100)
            func power(_ v: [Float]) -> Double { v.dropFirst(4410).reduce(0) { $0 + Double($1 * $1) } }
            return 10 * log10(power(y) / power(x))
        }
        XCTAssertLessThan(change(50), -12)
        XCTAssertEqual(change(500), 0, accuracy: 0.6)
        XCTAssertEqual(change(3000), 4, accuracy: 0.2)
    }

    func testVoiceEarOnlyWithoutMusicAndNotOnSpeaker() {
        XCTAssertEqual(VoiceEar.left.pan(musicPlaying: false, onSpeaker: false), -1)
        XCTAssertEqual(VoiceEar.right.pan(musicPlaying: false, onSpeaker: false), 1)
        XCTAssertEqual(VoiceEar.both.pan(musicPlaying: false, onSpeaker: false), 0)
        XCTAssertEqual(VoiceEar.left.pan(musicPlaying: true, onSpeaker: false), 0)
        XCTAssertEqual(VoiceEar.right.pan(musicPlaying: false, onSpeaker: true), 0)
    }

    func testEmptyAndTinyInput() {
        XCTAssertEqual(VoiceBoost.process([], sampleRate: sr).count, 0)
        XCTAssertEqual(VoiceBoost.process([[]], sampleRate: sr)[0].count, 0)
        let one = VoiceBoost.process([[0.9]], sampleRate: sr)
        XCTAssertEqual(one[0].count, 1)
        XCTAssertLessThanOrEqual(abs(one[0][0]), VoiceBoost.ceiling)
        let two = VoiceBoost.process([[0.1, -0.9]], sampleRate: sr)
        XCTAssertEqual(two[0].count, 2)
    }

    func testWavRoundTrip() throws {
        let n = 44100 * 2
        let wav = VoiceBoost.encodeWav([sine(n, amp: 0.1), sine(n, amp: 0.1, hz: 660)], sampleRate: 44100)
        let boosted = try VoiceBoost.wav(from: wav)
        let a = try AVAudioPlayer(data: wav), b = try AVAudioPlayer(data: boosted)
        XCTAssertEqual(a.duration, b.duration, accuracy: 0.001)
        XCTAssertEqual(b.numberOfChannels, 2)
    }

    func testTimingOfSixtySecondStereo() throws {
        let n = sr.toInt * 60
        let wav = VoiceBoost.encodeWav([speechLike(n), speechLike(n, seed: 2)], sampleRate: 44100)
        let t0 = Date()
        _ = try VoiceBoost.wav(from: wav)
        print("VoiceBoost 60 s stereo: \(Int(Date().timeIntervalSince(t0) * 1000)) ms")
    }
}

private extension Double { var toInt: Int { Int(self) } }
