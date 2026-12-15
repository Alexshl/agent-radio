#if VOICE_PROBE
import AVFoundation
import XCTest
@testable import AgentRadio

final class VoiceProbeTests: XCTestCase {
    func testFrameCount() {
        XCTAssertEqual(ProbeClipMath.frameCount(seconds: 8), 352_800)
        XCTAssertEqual(ProbeClipMath.frameCount(seconds: 29), 1_278_900)
    }

    func testFitTrimsAndRepeats() {
        XCTAssertEqual(ProbeClipMath.fit([1, 2, 3, 4, 5], toFrames: 3), [1, 2, 3])
        XCTAssertEqual(ProbeClipMath.fit([1, 2, 3], toFrames: 8), [1, 2, 3, 1, 2, 3, 1, 2])
        XCTAssertEqual(ProbeClipMath.fit([1, 2], toFrames: 2), [1, 2])
        XCTAssertEqual(ProbeClipMath.fit([], toFrames: 5), [])
    }

    func testFileNameAndFormatMapping() {
        XCTAssertEqual(ProbeClipMath.fileName(format: .cafPCM, seconds: 25), "probe-25s-pcm.caf")
        XCTAssertEqual(ProbeClipMath.fileName(format: .cafIMA4, seconds: 8), "probe-8s-ima4.caf")
        XCTAssertEqual(ProbeClipMath.fileName(format: .wav, seconds: 29), "probe-29s-wav16.wav")
        XCTAssertEqual(ProbeClipFormat.cafIMA4.formatID, kAudioFormatAppleIMA4)
        XCTAssertEqual(ProbeClipFormat.wav.formatID, kAudioFormatLinearPCM)
        XCTAssertEqual(ProbeClipFormat.cafPCM.settings(sampleRate: 44100)[AVLinearPCMBitDepthKey] as? Int, 16)
        XCTAssertNil(ProbeClipFormat.cafIMA4.settings(sampleRate: 44100)[AVLinearPCMBitDepthKey])
    }

    func testWrittenClipsHaveRequestedLength() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("probe-test-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: dir) }
        let tone = (0..<20_000).map { Float(sin(Double($0) * 0.05)) * 0.5 }
        for format in ProbeClipFormat.allCases {
            let url = try ProbeClipMath.write(samples: tone, format: format, seconds: 8, directory: dir)
            XCTAssertEqual(url.pathExtension, format.fileExtension)
            let info = ProbeClipMath.inspect(url)
            XCTAssertEqual(info.seconds, 8, accuracy: 0.05, "\(format)")
            XCTAssertGreaterThan(info.bytes, 0)
        }
    }

    func testEmptySamplesThrow() {
        XCTAssertThrowsError(try ProbeClipMath.write(samples: [], format: .wav, seconds: 8, directory: FileManager.default.temporaryDirectory))
    }
}
#endif
