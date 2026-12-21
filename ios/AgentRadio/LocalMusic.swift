import AVFoundation
import Combine
import SwiftUI
import UniformTypeIdentifiers

// MARK: - Files

enum LocalAudio {
    static let extensions: Set<String> = ["mp3", "m4a", "aac", "wav", "flac", "aif", "aiff"]

    static func isAudio(_ url: URL) -> Bool { extensions.contains(url.pathExtension.lowercased()) }

    /// the file name without the extension, the title when the tags are empty
    static func title(_ url: URL) -> String { url.deletingPathExtension().lastPathComponent }

    /// audio files under `root`, recursively; hidden files (and iCloud placeholders) are skipped
    static func scan(_ root: URL) -> [URL] {
        let keys: [URLResourceKey] = [.isRegularFileKey]
        guard let e = FileManager.default.enumerator(at: root, includingPropertiesForKeys: keys, options: [.skipsHiddenFiles, .skipsPackageDescendants]) else { return [] }
        var out: [URL] = []
        for case let u as URL in e where isAudio(u) {
            if (try? u.resourceValues(forKeys: Set(keys)).isRegularFile) == true { out.append(u) }
        }
        return sorted(out, root: root)
    }

    /// the sequential order: by path under the folder, numbers compared as numbers ("2" before "10")
    static func sorted(_ urls: [URL], root: URL) -> [URL] {
        let skip = root.pathComponents.count
        func rel(_ u: URL) -> String { u.pathComponents.dropFirst(skip).joined(separator: "/") }
        return urls.sorted { rel($0).localizedStandardCompare(rel($1)) == .orderedAscending }
    }
}

struct LocalTrackMeta {
    var title: String?
    var artist: String?
    var duration: Double?
}

enum LocalMeta {
    static func load(_ url: URL) async -> LocalTrackMeta {
        let asset = AVURLAsset(url: url)
        var m = LocalTrackMeta()
        if let d = try? await asset.load(.duration).seconds, d.isFinite, d > 0 { m.duration = d }
        let items = (try? await asset.load(.commonMetadata)) ?? []
        func text(_ id: AVMetadataIdentifier) async -> String? {
            guard let item = AVMetadataItem.metadataItems(from: items, filteredByIdentifier: id).first,
                  let s = try? await item.load(.stringValue) else { return nil }
            let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
            return t.isEmpty ? nil : t
        }
        m.title = await text(.commonIdentifierTitle)
        m.artist = await text(.commonIdentifierArtist)
        return m
    }
}

// MARK: - Resume positions

/// audio longer than 20 minutes (audiobooks, mixes) continues where it stopped; the position is kept per file
struct ResumeStore {
    static let minDuration: Double = 20 * 60
    static let key = "local-resume"
    /// a position this close to the end counts as finished
    static let endMargin: Double = 15

    let defaults: UserDefaults
    init(defaults: UserDefaults = .standard) { self.defaults = defaults }

    private var all: [String: Double] { defaults.dictionary(forKey: Self.key) as? [String: Double] ?? [:] }

    /// where to start: 0 for short audio, an unknown file or a finished one
    func position(for file: String, duration: Double) -> Double {
        guard duration > Self.minDuration, let p = all[file], p > 0, p < duration - Self.endMargin else { return 0 }
        return p
    }

    func save(position: Double, duration: Double, for file: String) {
        guard duration > Self.minDuration else { return }
        var d = all
        if position > 5, position < duration - Self.endMargin { d[file] = position } else { d.removeValue(forKey: file) }
        defaults.set(d, forKey: Self.key)
    }
}

// MARK: - Library of folders

struct LocalFolder: Codable, Identifiable, Equatable {
    let id: String
    var name: String
    var bookmark: Data
}

/// the folders picked on the phone (security-scoped bookmarks in UserDefaults) and which one plays
@MainActor
final class LocalLibrary: ObservableObject {
    @Published private(set) var folders: [LocalFolder] = []
    @Published private(set) var counts: [String: Int] = [:]
    @Published private(set) var selectedId: String?
    /// shuffle by default, like the server playlists
    @Published var shuffle: Bool { didSet { defaults.set(shuffle, forKey: Self.shuffleKey) } }

    static let foldersKey = "local-folders"
    static let selectedKey = "local-selected"
    static let shuffleKey = "local-shuffle"
    private let defaults: UserDefaults

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        shuffle = defaults.object(forKey: Self.shuffleKey) as? Bool ?? true
        if let data = defaults.data(forKey: Self.foldersKey), let list = try? JSONDecoder().decode([LocalFolder].self, from: data) { folders = list }
        let sel = defaults.string(forKey: Self.selectedKey)
        selectedId = folders.contains { $0.id == sel } ? sel : nil
    }

    private func persist() {
        defaults.set(try? JSONEncoder().encode(folders), forKey: Self.foldersKey)
        defaults.set(selectedId, forKey: Self.selectedKey)
    }

    func select(_ id: String?) {
        guard id == nil || folders.contains(where: { $0.id == id }) else { return }
        selectedId = id
        persist()
    }

    func add(_ urls: [URL]) {
        for url in urls {
            let access = url.startAccessingSecurityScopedResource()
            defer { if access { url.stopAccessingSecurityScopedResource() } }
            guard let data = try? url.bookmarkData() else { continue }
            let name = url.lastPathComponent
            // the same folder picked twice stays one row
            if folders.contains(where: { resolve($0)?.url.standardizedFileURL.path == url.standardizedFileURL.path }) { continue }
            folders.append(LocalFolder(id: UUID().uuidString, name: name, bookmark: data))
        }
        persist()
        Task { await rescan() }
    }

    func remove(_ id: String) {
        folders.removeAll { $0.id == id }
        counts[id] = nil
        if selectedId == id { selectedId = nil }
        persist()
    }

    private func resolve(_ f: LocalFolder) -> (url: URL, stale: Bool)? {
        var stale = false
        guard let url = try? URL(resolvingBookmarkData: f.bookmark, options: [], relativeTo: nil, bookmarkDataIsStale: &stale) else { return nil }
        return (url, stale)
    }

    /// track counts of every folder
    func rescan() async {
        for f in folders {
            let n = await open(f.id, keepAccess: false)?.files.count
            if folders.contains(where: { $0.id == f.id }) { counts[f.id] = n ?? 0 }
        }
    }

    struct Opened {
        let files: [URL]
        /// ends the access to the folder
        let release: () -> Void
    }

    /// resolves the bookmark, starts the access and lists the files; with `keepAccess` the caller releases
    func open(_ id: String, keepAccess: Bool = true) async -> Opened? {
        guard let f = folders.first(where: { $0.id == id }), let r = resolve(f) else { return nil }
        let url = r.url
        let access = url.startAccessingSecurityScopedResource()
        if r.stale, let data = try? url.bookmarkData(), let i = folders.firstIndex(where: { $0.id == id }) {
            folders[i].bookmark = data
            persist()
        }
        let release: () -> Void = { if access { url.stopAccessingSecurityScopedResource() } }
        let files = await Task.detached { LocalAudio.scan(url) }.value
        if !keepAccess { release() }
        return Opened(files: files, release: keepAccess ? release : {})
    }
}

// MARK: - Folder picker

struct FolderPicker: UIViewControllerRepresentable {
    let onPick: ([URL]) -> Void

    func makeUIViewController(context: Context) -> UIDocumentPickerViewController {
        let p = UIDocumentPickerViewController(forOpeningContentTypes: [.folder], asCopy: false)
        p.allowsMultipleSelection = true
        p.delegate = context.coordinator
        return p
    }

    func updateUIViewController(_ vc: UIDocumentPickerViewController, context: Context) {}
    func makeCoordinator() -> Coordinator { Coordinator(onPick) }

    final class Coordinator: NSObject, UIDocumentPickerDelegate {
        let onPick: ([URL]) -> Void
        init(_ onPick: @escaping ([URL]) -> Void) { self.onPick = onPick }
        func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) { onPick(urls) }
    }
}
