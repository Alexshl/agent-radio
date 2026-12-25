import SwiftUI

/// Native remote: player, levels, replay and sources on one screen.
struct RemoteView: View {
    @EnvironmentObject private var radio: RadioPlayer
    @EnvironmentObject private var store: RemoteStore
    @Environment(\.scenePhase) private var phase
    @EnvironmentObject private var reply: VoiceReplyController
    @EnvironmentObject private var twoChannel: TwoChannelPlayer
    @State private var showLog = false
    #if VOICE_PROBE
    @State private var showProbe = false
    @EnvironmentObject private var probe: VoiceProbeController
    #endif

    var body: some View {
        NavigationStack {
            Group {
                if store.signedIn { remote } else { SignInView() }
            }
            .navigationTitle(Text("remote.title"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) { if store.signedIn { StatusPill() } }
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Button { radio.log.add("ui: log opened"); showLog = true } label: { Label("log.title", systemImage: "list.bullet.rectangle") }
                        #if VOICE_PROBE
                        Button { showProbe = true } label: { Label("Проверка голоса", systemImage: "waveform.badge.mic") }
                        #endif
                        if store.signedIn {
                            Button(role: .destructive) { radio.log.add("ui: sign out"); store.signOut() } label: {
                                Label("menu.signout", systemImage: "rectangle.portrait.and.arrow.right")
                            }
                        }
                    } label: { Image(systemName: "ellipsis.circle") }
                }
            }
            .sheet(isPresented: $showLog) { NavigationStack { LogView(log: radio.log) } }
            #if VOICE_PROBE
            .sheet(isPresented: $showProbe) { NavigationStack { VoiceProbeView().environmentObject(probe) } }
            #endif
            .sheet(isPresented: $reply.sheetOpen, onDismiss: { reply.close() }) { VoiceReplySheet().environmentObject(reply) }
        }
        .onAppear { store.start() }
        .onChange(of: phase) { _, p in
            radio.log.add("scene: \(p)")
            if p == .active { store.start(); Task { await store.refresh() } } else if p == .background { store.stop() }
        }
        .alert(Text(verbatim: store.notice ?? ""), isPresented: Binding(get: { store.notice != nil }, set: { if !$0 { store.notice = nil } })) {
            Button("OK", role: .cancel) {}
        }
    }

    @Environment(\.horizontalSizeClass) private var sizeClass

    @ViewBuilder
    private var remote: some View {
        Group {
            if sizeClass == .regular {
                // iPad / wide window: player, levels and replay on the left, sources on the right
                HStack(alignment: .top, spacing: 0) {
                    List {
                        NowSection()
                        LevelsSection()
                        ReplaySection()
                    }
                    .frame(maxWidth: 520)
                    List { SourcesSection() }
                }
            } else {
                List {
                    NowSection()
                    LevelsSection()
                    ReplaySection()
                    SourcesSection()
                }
            }
        }
        .listStyle(.insetGrouped)
        .refreshable { await store.refresh() }
        .overlay { if store.radio == nil { ProgressView() } }
    }
}

// MARK: - Sign in

private struct SignInView: View {
    @EnvironmentObject private var store: RemoteStore
    @State private var server = UserDefaults.standard.string(forKey: "server-host")
        .flatMap(URL.init(string:))?.host ?? ""

    var body: some View {
        Form {
            Section {
                TextField(text: $server) { Text("server.placeholder") }
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .keyboardType(.URL)
                    .textContentType(.URL)
            } header: {
                Text("server.title")
            } footer: {
                Text("signin.footer")
            }
            Section {
                Button {
                    store.signIn(server: server)
                } label: {
                    HStack {
                        Spacer()
                        if store.signingIn { ProgressView() } else { Text("signin.button").bold() }
                        Spacer()
                    }
                }
                .disabled(RemoteStore.parseOrigin(server) == nil || store.signingIn)
            }
        }
        .frame(maxWidth: 560)
        .frame(maxWidth: .infinity)
    }
}

// MARK: - Now playing

private struct StatusPill: View {
    @EnvironmentObject private var store: RemoteStore

    var body: some View {
        let up = store.live?.up == true
        let n = store.live?.listeners ?? 0
        HStack(spacing: 6) {
            Circle().fill(up && n > 0 ? Color.green : Color.secondary).frame(width: 8, height: 8)
            Text(verbatim: !up ? tr("status.offline") : n == 0 ? tr("status.nobody") : tr("status.onAirCount", n))
                .font(.footnote.weight(.medium))
                .monospacedDigit()
        }
        .fixedSize()
    }
}

/// Green when playing, yellow while the stream is a few seconds late, red when it is not coming back or the station is off air.
private struct LiveState: View {
    @EnvironmentObject private var radio: RadioPlayer
    @EnvironmentObject private var store: RemoteStore
    @EnvironmentObject private var twoChannel: TwoChannelPlayer
    @State private var waitingSince: Date?

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { ctx in
            let (text, color) = state(at: ctx.date)
            Text(verbatim: text).font(.caption.weight(.medium)).monospacedDigit().foregroundStyle(color)
                .lineLimit(1).minimumScaleFactor(0.8)
        }
        .onAppear { sync() }
        .onChange(of: radio.isPlaying) { _ in sync() }
        .onChange(of: radio.wantsPlaying) { _ in sync() }
    }

    private func sync() {
        if radio.wantsPlaying && !radio.isPlaying { if waitingSince == nil { waitingSince = Date() } } else { waitingSince = nil }
    }

    private func state(at now: Date) -> (String, Color) {
        // no /stream is open in two-channel mode, so there is no stream state to show
        if twoChannel.isActive {
            switch twoChannel.status {
            case .playing: return (tr("live.twoChannels"), .green)
            case .voiceOnly: return (tr("live.voiceOnly"), .green)
            case .recovering: return (tr("live.recovering"), .yellow)
            case .paused: return (tr("live.paused"), .secondary)
            case .onCall: return (tr("live.onCall"), .secondary)
            case .noServer: return (tr("live.noServer"), .red)
            case .problem: return (tr("live.problem"), .orange)
            }
        }
        if !radio.wantsPlaying { return (tr("live.notListening"), .secondary) }
        if store.live?.up == false { return (tr("live.unavailable"), .red) }
        if radio.isPlaying { return (tr("live.live"), .green) }
        let s = Int(now.timeIntervalSince(waitingSince ?? now))
        if s < 3 { return (tr("status.connecting"), .secondary) }
        if s < 20 { return (tr("live.delay", s), .yellow) }
        return (tr("live.noConnection"), .red)
    }
}

private struct NowSection: View {
    @EnvironmentObject private var radio: RadioPlayer
    @EnvironmentObject private var store: RemoteStore
    @EnvironmentObject private var twoChannel: TwoChannelPlayer

    private var twoChannels: Bool { twoChannel.mode == .twoChannels }
    private var playing: Bool { twoChannels ? twoChannel.isActive : radio.wantsPlaying }

    var body: some View {
        Section {
            HStack(spacing: 16) {
                Button {
                    if twoChannels { twoChannel.toggle() } else { radio.log.add("ui: \(radio.wantsPlaying ? "stop" : "play") pressed mode=stream"); radio.toggle() }
                    Task { await store.refresh() }
                } label: {
                    ZStack {
                        Circle().fill(Color.accentColor)
                        if !twoChannels && radio.wantsPlaying && !radio.isPlaying {
                            ProgressView().tint(.white)
                        } else {
                            Image(systemName: playing ? "pause.fill" : "play.fill")
                                .font(.system(size: 26, weight: .semibold))
                                .foregroundStyle(.white)
                                .offset(x: playing ? 0 : 2)
                        }
                    }
                    .frame(width: 64, height: 64)
                }
                .buttonStyle(.plain)
                .disabled(!twoChannels && radio.streamURL == nil)
                .accessibilityLabel(Text(LocalizedStringKey(playing ? "stop" : "play")))

                VStack(alignment: .leading, spacing: 4) {
                    Text(verbatim: sourceName)
                        .font(.footnote).foregroundStyle(.secondary).lineLimit(1)
                    Text(verbatim: (twoChannel.isActive ? twoChannel.note : nil) ?? store.live?.title ?? radio.trackTitle ?? "—")
                        .font(.headline).lineLimit(2)
                    LiveState()
                    if twoChannel.takenOver, !twoChannel.isActive {
                        Text(tr("now.takenOver"))
                            .font(.caption).foregroundStyle(.orange)
                    }
                    if twoChannel.isActive, !twoChannel.musicOn, twoChannel.status == .voiceOnly {
                        Text("now.musicOff")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                    if !TwoChannelPlayer.keepAlive, twoChannel.isActive, !twoChannel.musicAudible {
                        Text("now.noBackground")
                            .font(.caption).foregroundStyle(.orange)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.vertical, 6)
        }
    }

    private var sourceName: String {
        guard let r = store.radio else { return " " }
        switch r.station.source {
        case .silence: return tr("source.silence")
        case let .relay(url, name): return name ?? URL(string: url)?.host ?? url
        case let .playlist(dir, _): return dir.isEmpty ? tr("source.library") : (dir as NSString).lastPathComponent
        case let .userPlaylist(id): return r.playlists.first { $0.id == id }?.name ?? tr("source.playlist")
        }
    }
}

// MARK: - Levels

private struct LevelsSection: View {
    @EnvironmentObject private var radio: RadioPlayer
    @EnvironmentObject private var store: RemoteStore
    @EnvironmentObject private var twoChannel: TwoChannelPlayer
    @State private var music: Double = 0
    @State private var voice: Double = 0
    @State private var loadedFor: String?

    var body: some View {
        Section {
            if twoChannel.mode == .twoChannels {
                deviceLevel("levels.voice", icon: "person.wave.2", value: Binding(get: { twoChannel.voiceLevel }, set: { twoChannel.setVoiceLevel($0) }))
                deviceLevel("levels.music", icon: "music.note", value: Binding(get: { twoChannel.musicLevel }, set: { twoChannel.setMusicLevel($0) }),
                            on: Binding(get: { twoChannel.musicOn }, set: { twoChannel.ui("music switch \($0 ? "on" : "off")"); twoChannel.setMusicOn($0, "switch") }))
                Text("levels.deviceNote")
                    .font(.caption).foregroundStyle(.secondary)
                VStack(alignment: .leading, spacing: 2) {
                    Picker(selection: $twoChannel.voiceEar) {
                        Text("ear.both").tag(VoiceEar.both)
                        Text("ear.left").tag(VoiceEar.left)
                        Text("ear.right").tag(VoiceEar.right)
                    } label: {
                        Label { Text("ear.title") } icon: { Image(systemName: "ear") }
                    }
                    Text("ear.hint")
                        .font(.caption).foregroundStyle(.secondary)
                }
            } else {
                level("levels.voice", icon: "person.wave.2", value: $voice, range: -12...12) { store.setLevels(voice: voice) }
                level("levels.music", icon: "music.note", value: $music, range: -30...6, on: store.radio?.station.musicOn.map { on in
                    Binding(get: { store.musicOn ?? on }, set: { store.setMusic($0) })
                }) { store.setLevels(music: music) }
                if let on = store.radio?.station.musicOn, store.musicOn ?? on, store.radio?.station.source == .silence {
                    Text("levels.pickSource")
                        .font(.caption).foregroundStyle(.secondary)
                }
            }
            // the quality applies to /stream only
            if store.radio?.station.listenLoUrl != nil, twoChannel.mode == .stream {
                Picker(selection: $radio.quality) {
                    Text(verbatim: radio.quality == .auto ? (radio.playingLight ? tr("quality.autoLight") : tr("quality.autoMain")) : tr("quality.auto")).tag(RadioPlayer.Quality.auto)
                    Text(verbatim: "192k").tag(RadioPlayer.Quality.high)
                    Text(verbatim: "64k").tag(RadioPlayer.Quality.low)
                } label: {
                    Label { Text("quality.title") } icon: { Image(systemName: "antenna.radiowaves.left.and.right") }
                }
            }
            Picker(selection: $twoChannel.mode) {
                Text("mode.stream").tag(PlaybackMode.stream)
                Text("mode.twoChannels").tag(PlaybackMode.twoChannels)
            } label: {
                Label { Text("mode.title") } icon: { Image(systemName: "waveform") }
            }
            if let on = store.radio?.settings?.waitVoiceReply {
                VStack(alignment: .leading, spacing: 2) {
                    Toggle(isOn: Binding(get: { store.waitVoice ?? on }, set: { store.setWaitVoice($0) })) {
                        Label { Text("wait.title") } icon: { Image(systemName: "mic.badge.plus") }
                    }
                    Text("wait.hint")
                        .font(.caption).foregroundStyle(.secondary)
                }
            }
        } header: {
            Text("levels.header")
        }
        .onReceive(store.$radio) { r in
            guard let r, loadedFor != r.station.id else { return }
            loadedFor = r.station.id
            music = r.station.musicGainDb
            voice = r.station.voiceGainDb
        }
    }

    /// two-channel mode: the volume on this phone, heard while dragging
    private func deviceLevel(_ title: String, icon: String, value: Binding<Double>, on: Binding<Bool>? = nil) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            let label = Label { Text(LocalizedStringKey(title)) } icon: { Image(systemName: icon) }
            if let on { Toggle(isOn: on) { label } } else { label }
            Slider(value: value, in: 0...1)
                .disabled(on?.wrappedValue == false)
                .accessibilityLabel(Text(verbatim: tr("levels.volume", tr(title))))
            Text(verbatim: "\(Int((value.wrappedValue * 100).rounded()))%")
                .font(.caption).monospacedDigit().foregroundStyle(.secondary)
        }
    }

    private func level(_ title: String, icon: String, value: Binding<Double>, range: ClosedRange<Double>,
                       on: Binding<Bool>? = nil, save: @escaping () -> Void) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            let label = Label { Text(LocalizedStringKey(title)) } icon: { Image(systemName: icon) }
            if let on { Toggle(isOn: on) { label } } else { label }
            Slider(value: value, in: range, step: 1) { editing in
                if !editing {
                    radio.log.add("ui: slider \(title) = \(Int(value.wrappedValue)) dB")
                    save()
                }
            }
                .disabled(on?.wrappedValue == false)
            Text(verbatim: tr("levels.db", value.wrappedValue))
                .font(.caption).monospacedDigit().foregroundStyle(.secondary)
        }
    }
}

// MARK: - Replay

private struct ReplaySection: View {
    @EnvironmentObject private var store: RemoteStore
    @EnvironmentObject private var vr: VoiceReplyController
    @State private var more: [RadioInfo.Message]?
    @State private var loadingMore = false

    /// the latest message of every other session from the last 10 minutes that can still be answered
    private func loadMore(skipping shown: [RadioInfo.Message]) {
        guard let api = store.currentApi else { return }
        loadingMore = true
        Task {
            defer { loadingMore = false }
            guard let h = try? await api.history() else { return }
            let since = Date().addingTimeInterval(-10 * 60)
            var seen = Set(shown.map(\.session))
            more = h.messages.filter { m in
                guard m.canReply == true, let d = Self.date(m.createdAt), d >= since, !seen.contains(m.session) else { return false }
                seen.insert(m.session)
                return true
            }
        }
    }

    private static func date(_ s: String) -> Date? { iso.date(from: s) ?? ISO8601DateFormatter().date(from: s) }

    var body: some View {
        let messages = store.radio?.messages ?? []
        Section {
            HStack(spacing: 10) {
                ForEach([1, 2, 3], id: \.self) { n in
                    Button { store.replay(count: n) } label: {
                        VStack(spacing: 4) {
                            if store.busy == "n\(n)" { ProgressView() } else { Image(systemName: "arrow.counterclockwise") }
                            Text(verbatim: n == 1 ? tr("replay.last") : tr("replay.lastN", n)).font(.caption)
                        }
                        .frame(maxWidth: .infinity, minHeight: 52)
                    }
                    .buttonStyle(.bordered)
                    .disabled(store.busy != nil || messages.isEmpty)
                }
            }
            .listRowInsets(EdgeInsets(top: 10, leading: 12, bottom: 10, trailing: 12))

            if messages.isEmpty {
                Text("replay.empty").foregroundStyle(.secondary)
            }
            ForEach(more == nil ? Array(messages.prefix(3)) : messages + (more ?? [])) { m in
              VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .top, spacing: 12) {
                    VStack(alignment: .leading, spacing: 3) {
                        HStack {
                            Text(verbatim: m.host.map { "\(m.session) · \($0)" } ?? m.session)
                                .font(.caption.weight(.semibold)).lineLimit(1)
                            Spacer()
                            Text(verbatim: Self.time(m.createdAt)).font(.caption).monospacedDigit().foregroundStyle(.secondary)
                        }
                        Text(verbatim: m.text).font(.subheadline).lineLimit(3)
                    }
                    Button { store.replay(id: m.id) } label: {
                        if store.busy == m.id { ProgressView() } else { Image(systemName: "play.circle.fill").font(.title2) }
                    }
                    .buttonStyle(.borderless)
                    .disabled(store.busy != nil)
                    .frame(width: 32)
                }
                if m.canReply == true { VoiceReplyView(message: m) }
              }
              .padding(.vertical, 2)
              // one full-width line between messages, none between a message and its reply button
              .alignmentGuide(.listRowSeparatorLeading) { _ in 0 }
            }
            // three by default; "show more" opens the last ten plus the other sessions of the last 10 minutes
            if more == nil {
                if messages.count > 3 || messages.contains(where: { $0.canReply == true }) {
                    Button { loadMore(skipping: messages) } label: {
                        HStack { Text("replay.more"); Spacer(); if loadingMore { ProgressView() } }
                    }
                }
            } else {
                Button { more = nil } label: { Text("collapse") }
            }
        } header: {
            Text("replay.header")
        }
    }

    private static let iso: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    static func time(_ s: String) -> String {
        guard let d = iso.date(from: s) ?? ISO8601DateFormatter().date(from: s) else { return "" }
        let f = DateFormatter()
        f.dateFormat = "HH:mm"
        return f.string(from: d)
    }
}

// MARK: - Sources

private enum SourceTab: String, CaseIterable, Identifiable {
    case playlists, folders, stations, phone
    var id: String { rawValue }
    var title: LocalizedStringKey {
        switch self {
        case .playlists: return "sources.playlists"
        case .folders: return "sources.folders"
        case .stations: return "sources.stations"
        case .phone: return "sources.phone"
        }
    }
}

private struct SourcesSection: View {
    @EnvironmentObject private var store: RemoteStore
    @EnvironmentObject private var library: LocalLibrary
    @State private var tab: SourceTab = .stations
    @State private var tabSet = false

    private struct Row: Identifiable {
        let id, name, meta, icon: String
        let active: Bool
        let source: Source
        var depth = 0
        var path: String? = nil
        var hasChildren = false
    }
    @State private var expanded: Set<String> = []

    var body: some View {
        Section {
            Picker(selection: $tab) {
                ForEach(SourceTab.allCases) { Text($0.title).tag($0) }
            } label: { EmptyView() }
            .pickerStyle(.segmented)
            .listRowInsets(EdgeInsets(top: 10, leading: 12, bottom: 10, trailing: 12))

            if tab == .phone {
                PhoneFolders()
            }
            let items = rows
            if items.isEmpty && tab != .phone {
                Text("sources.empty").foregroundStyle(.secondary)
            }
            ForEach(items) { it in
                HStack(spacing: 12) {
                    if it.hasChildren, let path = it.path, store.busy != it.id {
                        let open = expanded.contains(path)
                        Button {
                            withAnimation(.snappy) { if open { expanded.remove(path) } else { expanded.insert(path) } }
                        } label: {
                            HStack(spacing: 2) {
                                Image(systemName: "chevron.right").font(.caption2.weight(.bold))
                                    .rotationEffect(.degrees(open ? 90 : 0))
                                Image(systemName: open ? "folder.fill" : "folder")
                            }
                            .frame(width: 40, height: 36)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.borderless)
                        .foregroundStyle(it.active ? Color.accentColor : Color.secondary)
                        .accessibilityLabel(Text(LocalizedStringKey(open ? "collapse" : "expand")))
                    } else {
                        Group {
                            if store.busy == it.id { ProgressView() } else { Image(systemName: it.icon) }
                        }
                        .frame(width: it.path == nil ? 24 : 40, alignment: it.path == nil ? .center : .trailing)
                        .foregroundStyle(it.active ? Color.accentColor : Color.secondary)
                    }
                Button { if !it.active { library.select(nil); store.setSource(it.source, key: it.id) } } label: {
                    HStack(spacing: 12) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(verbatim: it.name).foregroundStyle(.primary).lineLimit(1)
                            if !it.meta.isEmpty {
                                Text(verbatim: it.meta).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                            }
                        }
                        Spacer()
                        if it.active { Image(systemName: "checkmark").foregroundStyle(Color.accentColor).fontWeight(.semibold) }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
                .disabled(store.busy != nil && store.busy != it.id)
                }
                .padding(.leading, CGFloat(it.depth) * 20)
            }
        } header: {
            Text("sources.header")
        }
        .onReceive(store.$radio) { r in
            guard let r, !tabSet else { return }
            tabSet = true
            switch r.station.source {
            case .silence where library.selectedId != nil: tab = .phone
            case .silence, .userPlaylist: tab = .playlists
            case let .playlist(d, _):
                tab = .folders
                // open the branch that holds the playing folder
                var p = d
                while let i = p.lastIndex(of: "/") { p = String(p[..<i]); expanded.insert(p) }
            case .relay: tab = .stations
            }
        }
    }

    private static func tracks(_ n: Int) -> String { tr("tracks.count", n) }

    private var rows: [Row] {
        guard let r = store.radio else { return [] }
        let src = r.station.source
        switch tab {
        case .playlists:
            return r.playlists.map { p in
                Row(id: p.id, name: p.name, meta: Self.tracks(p.count), icon: "music.note.list",
                    active: src == .userPlaylist(id: p.id), source: .userPlaylist(id: p.id))
            }
        case .folders:
            var dir: String?
            var order = "shuffle"
            if case let .playlist(d, o) = src { dir = d; order = o ?? "shuffle" }
            let all = Row(id: "dir:", name: tr("source.library"), meta: Self.tracks(store.folders?.total ?? 0), icon: "music.note",
                          active: dir == "", source: .playlist(dir: "", order: order))
            let fs = store.folders?.folders ?? []
            let parents = Set(fs.compactMap { f in f.path.contains("/") ? String(f.path[..<f.path.lastIndex(of: "/")!]) : nil })
            // a folder shows only when every folder above it is expanded
            let visible = fs.filter { f in
                var p = f.path
                while let i = p.lastIndex(of: "/") { p = String(p[..<i]); if !expanded.contains(p) { return false } }
                return true
            }
            return [all] + visible.map { f in
                Row(id: "dir:\(f.path)", name: f.name, meta: Self.tracks(f.count), icon: "folder",
                    active: dir == f.path, source: .playlist(dir: f.path, order: order),
                    depth: f.path.split(separator: "/").count - 1, path: f.path, hasChildren: parents.contains(f.path))
            }
        case .phone:
            return []
        case .stations:
            var rows = r.presets.map { p -> Row in
                var on = false
                if case let .relay(u, _) = src { on = u == p.url }
                return Row(id: p.id, name: p.name, meta: p.description, icon: "dot.radiowaves.left.and.right",
                           active: on, source: .relay(url: p.url, name: p.name))
            }
            if case let .relay(u, name) = src, !r.presets.contains(where: { $0.url == u }) {
                let host = URL(string: u)?.host ?? u
                rows.append(Row(id: "own", name: name ?? host, meta: host, icon: "dot.radiowaves.left.and.right", active: true, source: src))
            }
            return rows
        }
    }
}

// MARK: - Phone folders

/// «На телефоні»: music from folders on this device, two-channel mode only; the server source is set to silence
private struct PhoneFolders: View {
    @EnvironmentObject private var store: RemoteStore
    @EnvironmentObject private var library: LocalLibrary
    @EnvironmentObject private var twoChannel: TwoChannelPlayer
    @EnvironmentObject private var radio: RadioPlayer
    @State private var picking = false

    var body: some View {
        content
            .sheet(isPresented: $picking) { FolderPicker { urls in picking = false; library.add(urls) }.ignoresSafeArea() }
            .task { await library.rescan() }
    }

    @ViewBuilder
    private var content: some View {
        if twoChannel.mode != .twoChannels {
            Text("phone.needsTwoChannels")
                .font(.footnote).foregroundStyle(.secondary)
        } else {
            ForEach(library.folders) { f in
                let on = library.selectedId == f.id
                Button {
                    guard !on else { return }
                    radio.log.add("ui: phone folder select id=\(f.id.prefix(8))")
                    library.select(f.id)
                    store.setSource(.silence, key: "local:\(f.id)")
                } label: {
                    HStack(spacing: 12) {
                        Image(systemName: "folder").frame(width: 24).foregroundStyle(on ? Color.accentColor : Color.secondary)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(verbatim: f.name).foregroundStyle(.primary).lineLimit(1)
                            if let n = library.counts[f.id] {
                                Text(verbatim: Self.tracks(n)).font(.caption).foregroundStyle(.secondary)
                            }
                        }
                        Spacer()
                        if on { Image(systemName: "checkmark").foregroundStyle(Color.accentColor).fontWeight(.semibold) }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
                .swipeActions {
                    Button(role: .destructive) { radio.log.add("ui: phone folder remove id=\(f.id.prefix(8))"); library.remove(f.id) } label: { Label("phone.remove", systemImage: "trash") }
                }
            }
            Button { radio.log.add("ui: phone folder add"); picking = true } label: { Label("phone.add", systemImage: "folder.badge.plus") }
                .buttonStyle(.borderless)
            Toggle(isOn: $library.shuffle) { Text("phone.shuffle") }
                .onChange(of: library.shuffle) { _, on in radio.log.add("ui: phone shuffle \(on ? "on" : "off")") }
        }
    }

    private static func tracks(_ n: Int) -> String { tr("tracks.count", n) }
}
