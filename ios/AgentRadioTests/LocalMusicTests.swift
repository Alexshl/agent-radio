import XCTest
@testable import AgentRadio

final class LocalMusicTests: XCTestCase {
    private var root: URL!

    override func setUpWithError() throws {
        root = FileManager.default.temporaryDirectory.appendingPathComponent("local-music-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws { try? FileManager.default.removeItem(at: root) }

    private func touch(_ path: String) throws {
        let u = root.appendingPathComponent(path)
        try FileManager.default.createDirectory(at: u.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data([0]).write(to: u)
    }

    private func defaults() -> UserDefaults {
        let name = "local-music-tests-\(UUID().uuidString)"
        let d = UserDefaults(suiteName: name)!
        addTeardownBlock { d.removePersistentDomain(forName: name) }
        return d
    }

    func testScanFindsAudioRecursivelyAndSkipsTheRest() throws {
        for f in ["a.mp3", "B.M4A", "sub/c.flac", "sub/deep/d.wav", "sub/e.aac", "f.aif", "notes.txt", "cover.jpg", ".hidden.mp3", "sub/.x/g.mp3"] { try touch(f) }
        let names = LocalAudio.scan(root).map { $0.lastPathComponent }
        XCTAssertEqual(Set(names), ["a.mp3", "B.M4A", "c.flac", "d.wav", "e.aac", "f.aif"])
    }

    func testScanOfEmptyOrMissingFolder() throws {
        XCTAssertEqual(LocalAudio.scan(root), [])
        XCTAssertEqual(LocalAudio.scan(root.appendingPathComponent("nope")), [])
    }

    func testSequentialOrderIsByPathWithNumbersAsNumbers() throws {
        for f in ["10 ten.mp3", "2 two.mp3", "1 one.mp3", "b/1.mp3", "a/2.mp3"] { try touch(f) }
        let rel = LocalAudio.scan(root).map { $0.pathComponents.suffix($0.pathComponents.count - root.pathComponents.count).joined(separator: "/") }
        XCTAssertEqual(rel, ["1 one.mp3", "2 two.mp3", "10 ten.mp3", "a/2.mp3", "b/1.mp3"])
    }

    func testTitleFallbackIsTheFileNameWithoutExtension() {
        XCTAssertEqual(LocalAudio.title(URL(fileURLWithPath: "/x/My Song.v2.mp3")), "My Song.v2")
    }

    func testShuffledPassIsAPermutationAndSequentialIsNot() {
        var rng = SystemRandomNumberGenerator()
        let sh = TrackOrder.pass(count: 20, shuffle: true, using: &rng)
        XCTAssertEqual(sh.sorted(), Array(0..<20))
        XCTAssertEqual(TrackOrder.pass(count: 5, shuffle: false, using: &rng), [0, 1, 2, 3, 4])
    }

    func testResumeOnlyForLongAudio() {
        let r = ResumeStore(defaults: defaults())
        r.save(position: 300, duration: 600, for: "short")
        XCTAssertEqual(r.position(for: "short", duration: 600), 0)
        r.save(position: 1500, duration: 3600, for: "long")
        XCTAssertEqual(r.position(for: "long", duration: 3600), 1500)
        XCTAssertEqual(r.position(for: "long", duration: 1000), 0)   // the file changed and is short now
        XCTAssertEqual(r.position(for: "other", duration: 3600), 0)
    }

    func testResumeIsPerFileAndClearedAtTheEnd() {
        let r = ResumeStore(defaults: defaults())
        r.save(position: 100, duration: 3600, for: "a")
        r.save(position: 2000, duration: 5000, for: "b")
        XCTAssertEqual(r.position(for: "a", duration: 3600), 100)
        XCTAssertEqual(r.position(for: "b", duration: 5000), 2000)
        r.save(position: 3595, duration: 3600, for: "a")   // finished: the next play starts over
        XCTAssertEqual(r.position(for: "a", duration: 3600), 0)
        XCTAssertEqual(r.position(for: "b", duration: 5000), 2000)
    }

    func testResumeIgnoresTheVeryStart() {
        let r = ResumeStore(defaults: defaults())
        r.save(position: 2, duration: 3600, for: "a")
        XCTAssertEqual(r.position(for: "a", duration: 3600), 0)
    }

    @MainActor
    func testLibrarySelectionAndShufflePersist() throws {
        let d = defaults()
        let lib = LocalLibrary(defaults: d)
        XCTAssertTrue(lib.shuffle)
        XCTAssertNil(lib.selectedId)
        lib.add([root])
        XCTAssertEqual(lib.folders.count, 1)
        lib.add([root])   // the same folder twice stays one row
        XCTAssertEqual(lib.folders.count, 1)
        let id = lib.folders[0].id
        lib.select(id)
        lib.shuffle = false
        let again = LocalLibrary(defaults: d)
        XCTAssertEqual(again.folders.map { $0.id }, [id])
        XCTAssertEqual(again.selectedId, id)
        XCTAssertFalse(again.shuffle)
        again.remove(id)
        XCTAssertNil(again.selectedId)
        XCTAssertEqual(LocalLibrary(defaults: d).folders.count, 0)
    }

    @MainActor
    func testOpenListsFilesOfTheFolder() async throws {
        try touch("a.mp3"); try touch("x/b.m4a")
        let lib = LocalLibrary(defaults: defaults())
        lib.add([root])
        let opened = await lib.open(lib.folders[0].id)
        XCTAssertEqual(opened?.files.count, 2)
        opened?.release()
    }
}
