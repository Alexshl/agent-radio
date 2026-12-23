import AVFoundation
import AudioToolbox
import SwiftUI
import UIKit

/// Shared flag for RadioPlayer: while true the session stays in the recording category.
enum ReplyAudio {
    @MainActor static var recording = false
}

/// Strings of the reply block; same wording as remote.reply.* in the web locales.
struct ReplyText {
    let reply, done, sendFailed, recording, stop, limit, cancel, transcribing, waiting, waitHint, dontSend, send, rerecord,
        delivered, sttError, sttErrorHint, retry, micDenied, draftHint, rateLimited: String

    static let current: ReplyText = {
        let lang = Locale.preferredLanguages.first.map { String($0.prefix(2)) } ?? "uk"
        return all[lang] ?? all["en"]!
    }()

    static let all: [String: ReplyText] = [
        "uk": .init(reply: "Відповісти голосом", done: "Готово", sendFailed: "Не вдалося надіслати, спробуйте ще раз", recording: "Іде запис · натисніть, щоб закінчити", stop: "Закінчити запис", limit: "до 2:00 · радіо на паузі", cancel: "Скасувати", transcribing: "Розпізнаю…", waiting: "Чекає на сесію", waitHint: "Можна виправити текст, поки агент не забрав відповідь", dontSend: "Не надсилати", send: "Надіслати", rerecord: "Перезаписати", delivered: "Доставлено", sttError: "Не вдалося розпізнати мовлення", sttErrorHint: "Запис збережено, можна повторити розпізнавання", retry: "Повторити", micDenied: "Немає доступу до мікрофона — дозвольте в Параметрах", draftHint: "Перевірте текст і натисніть «Надіслати»", rateLimited: "Забагато запитів, спробуйте через хвилину"),
        "ru": .init(reply: "Ответить голосом", done: "Готово", sendFailed: "Не удалось отправить, попробуйте ещё раз", recording: "Идёт запись · нажмите, чтобы закончить", stop: "Закончить запись", limit: "до 2:00 · радио на паузе", cancel: "Отмена", transcribing: "Распознаю…", waiting: "Ждёт сессию", waitHint: "Можно поправить текст, пока агент не взял ответ", dontSend: "Не отправлять", send: "Отправить", rerecord: "Перезаписать", delivered: "Доставлено", sttError: "Не удалось распознать речь", sttErrorHint: "Запись сохранена, можно повторить распознавание", retry: "Повторить", micDenied: "Нет доступа к микрофону — разрешите в Настройках", draftHint: "Проверьте текст и нажмите «Отправить»", rateLimited: "Слишком часто, попробуйте через минуту"),
        "en": .init(reply: "Reply by voice", done: "Done", sendFailed: "Couldn’t send, try again", recording: "Recording · tap to finish", stop: "Stop recording", limit: "up to 2:00 · radio paused", cancel: "Cancel", transcribing: "Transcribing…", waiting: "Waiting for session", waitHint: "You can edit the text until the agent picks it up", dontSend: "Don't send", send: "Send", rerecord: "Record again", delivered: "Delivered", sttError: "Couldn’t recognise speech", sttErrorHint: "Recording kept, you can try again", retry: "Try again", micDenied: "No microphone access — allow it in Settings", draftHint: "Check the text and press Send", rateLimited: "Too often, try again in a minute"),
        "de": .init(reply: "Per Sprache antworten", done: "Fertig", sendFailed: "Senden fehlgeschlagen, bitte erneut versuchen", recording: "Aufnahme läuft · zum Beenden tippen", stop: "Aufnahme beenden", limit: "bis 2:00 · Radio pausiert", cancel: "Abbrechen", transcribing: "Wird erkannt…", waiting: "Wartet auf die Sitzung", waitHint: "Der Text lässt sich ändern, bis der Agent die Antwort abholt", dontSend: "Nicht senden", send: "Senden", rerecord: "Neu aufnehmen", delivered: "Zugestellt", sttError: "Sprache nicht erkannt", sttErrorHint: "Aufnahme gespeichert, die Erkennung lässt sich wiederholen", retry: "Erneut versuchen", micDenied: "Kein Zugriff auf das Mikrofon — in den Einstellungen erlauben", draftHint: "Text prüfen und auf Senden tippen", rateLimited: "Zu oft, bitte in einer Minute erneut versuchen"),
        "sv": .init(reply: "Svara med röst", done: "Klar", sendFailed: "Kunde inte skicka, försök igen", recording: "Spelar in · tryck för att avsluta", stop: "Avsluta inspelningen", limit: "upp till 2:00 · radion pausad", cancel: "Avbryt", transcribing: "Tolkar…", waiting: "Väntar på sessionen", waitHint: "Du kan ändra texten tills agenten har hämtat svaret", dontSend: "Skicka inte", send: "Skicka", rerecord: "Spela in igen", delivered: "Levererat", sttError: "Kunde inte tolka talet", sttErrorHint: "Inspelningen är sparad, du kan försöka igen", retry: "Försök igen", micDenied: "Ingen åtkomst till mikrofonen — tillåt i Inställningar", draftHint: "Kontrollera texten och tryck på Skicka", rateLimited: "För ofta, försök igen om en minut"),
        "lv": .init(reply: "Atbildēt ar balsi", done: "Gatavs", sendFailed: "Neizdevās nosūtīt, mēģiniet vēlreiz", recording: "Notiek ieraksts · pieskarieties, lai beigtu", stop: "Beigt ierakstu", limit: "līdz 2:00 · radio pauzēts", cancel: "Atcelt", transcribing: "Atpazīstu…", waiting: "Gaida sesiju", waitHint: "Tekstu var labot, kamēr aģents nav paņēmis atbildi", dontSend: "Nesūtīt", send: "Sūtīt", rerecord: "Ierakstīt vēlreiz", delivered: "Piegādāts", sttError: "Neizdevās atpazīt runu", sttErrorHint: "Ieraksts saglabāts, atpazīšanu var atkārtot", retry: "Mēģināt vēlreiz", micDenied: "Nav piekļuves mikrofonam — atļaujiet Iestatījumos", draftHint: "Pārbaudiet tekstu un nospiediet «Sūtīt»", rateLimited: "Pārāk bieži, mēģiniet pēc minūtes"),
        "lt": .init(reply: "Atsakyti balsu", done: "Baigta", sendFailed: "Nepavyko išsiųsti, bandykite dar kartą", recording: "Vyksta įrašymas · bakstelėkite, kad baigtumėte", stop: "Baigti įrašymą", limit: "iki 2:00 · radijas pristabdytas", cancel: "Atšaukti", transcribing: "Atpažįstu…", waiting: "Laukia sesijos", waitHint: "Tekstą galima taisyti, kol agentas neperėmė atsakymo", dontSend: "Nesiųsti", send: "Siųsti", rerecord: "Įrašyti iš naujo", delivered: "Pristatyta", sttError: "Nepavyko atpažinti kalbos", sttErrorHint: "Įrašas išsaugotas, atpažinimą galima kartoti", retry: "Bandyti dar kartą", micDenied: "Nėra prieigos prie mikrofono — leiskite Nustatymuose", draftHint: "Patikrinkite tekstą ir paspauskite „Siųsti“", rateLimited: "Per dažnai, bandykite po minutės"),
        "et": .init(reply: "Vasta häälega", done: "Valmis", sendFailed: "Saatmine ebaõnnestus, proovi uuesti", recording: "Salvestan · lõpetamiseks puuduta", stop: "Lõpeta salvestus", limit: "kuni 2:00 · raadio on pausil", cancel: "Tühista", transcribing: "Tuvastan…", waiting: "Ootab sessiooni", waitHint: "Teksti saab parandada, kuni agent pole vastust võtnud", dontSend: "Ära saada", send: "Saada", rerecord: "Salvesta uuesti", delivered: "Kohale jõudnud", sttError: "Kõnet ei õnnestunud tuvastada", sttErrorHint: "Salvestus on alles, tuvastamist saab korrata", retry: "Proovi uuesti", micDenied: "Mikrofonile ei ole juurdepääsu — luba see Seadetes", draftHint: "Kontrolli teksti ja vajuta «Saada»", rateLimited: "Liiga tihti, proovi minuti pärast uuesti"),
    ]
}

struct ReplyAnswer: Decodable { let id: String; let status: String; let text: String?; let error: String? }
private struct ReplyRow: Decodable { let id, status: String; let text: String?; let deliveredAt: String? }
private struct ReplyList: Decodable { let replies: [ReplyRow] }

/// One voice reply at a time, for whichever message started it.
@MainActor
final class VoiceReplyController: ObservableObject {
    enum Phase: Equatable {
        case idle, denied, recording, transcribing
        case draft(id: String, text: String)
        case waiting(id: String, text: String)
        case delivered(text: String)
        case failed(id: String?, error: String)
    }

    static let maxSec: TimeInterval = 120

    /// a recording that failed to upload is still in the file: Retry sends it again
    @Published private(set) var canReupload = false
    /// the last text the server has (sent or patched), so an unchanged text is not patched twice
    private var savedEdit: (id: String, text: String)?

    @Published private(set) var messageId: String?
    @Published private(set) var message: RadioInfo.Message?
    @Published var sheetOpen = false
    @Published var notice: String?
    @Published var phase: Phase = .idle
    @Published private(set) var elapsed: TimeInterval = 0
    @Published private(set) var level: Float = 0

    var api: () -> Api? = { nil }
    /// the radio pauses while the owner speaks and comes back live afterwards
    var pauseRadio: () -> Bool = { false }
    var resumeRadio: () -> Void = {}
    private var radioWasOn = false
    private var recorder: AVAudioRecorder?
    private var timer: Timer?
    private var run = 0
    private var pollTask: Task<Void, Never>?
    private let file = FileManager.default.temporaryDirectory.appendingPathComponent("reply.m4a")
    private let T = ReplyText.current

    var busy: Bool {
        // only a live recording or an upload blocks the other messages; a draft left on a message that scrolled out of the list must not lock them
        switch phase { case .recording, .transcribing: return true; default: return false }
    }

    /// the mic on a message: opens the reply sheet and starts recording at once
    func open(_ m: RadioInfo.Message) {
        Api.trace?("ui: reply open session=\(m.session.prefix(8)) id=\(m.id.prefix(8))")
        message = m
        sheetOpen = true
        start(for: m.id)
    }

    /// the ✕ of the sheet: drops a recording or an unsent draft; a sent reply keeps waiting for the session
    func close() {
        Api.trace?("ui: reply sheet closed")
        switch phase {
        case let .draft(id, _): discard(id); cancel()
        case .waiting, .delivered: break
        default: cancel()
        }
        sheetOpen = false
    }

    /// sign-out: drops whatever is going on, closes the sheet, no radio comes back
    func abort() {
        radioWasOn = false
        pollTask?.cancel()
        pollTask = nil
        cancel()
        sheetOpen = false
        notice = nil
    }

    func start(for id: String) {
        if messageId != id { pollTask?.cancel(); phase = .idle }
        canReupload = false
        notice = nil
        messageId = id
        run += 1
        let my = run
        AVAudioApplication.requestRecordPermission { ok in
            Task { @MainActor in
                guard my == self.run else { return }
                ok ? self.begin(my) : (self.phase = .denied)
            }
        }
    }

    private func begin(_ my: Int) {
        let session = AVAudioSession.sharedInstance()
        do {
            radioWasOn = pauseRadio()
            ReplyAudio.recording = true
            try session.setCategory(.playAndRecord, mode: .default, options: [.defaultToSpeaker, .allowBluetoothA2DP])
            try session.setActive(true)
            let r = try AVAudioRecorder(url: file, settings: [
                AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: 22050, AVNumberOfChannelsKey: 1,
                AVEncoderAudioQualityKey: AVAudioQuality.medium.rawValue,
            ])
            r.isMeteringEnabled = true
            guard r.record(forDuration: Self.maxSec) else { throw ApiError.bad }
            recorder = r
        } catch {
            restoreSession()
            phase = .denied
            return
        }
        cue(start: true)
        elapsed = 0
        phase = .recording
        let t0 = Date()
        timer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in
            Task { @MainActor in
                guard let self, let r = self.recorder else { return }
                r.updateMeters()
                self.level = max(0, (r.averagePower(forChannel: 0) + 50) / 50)
                self.elapsed = Date().timeIntervalSince(t0)
                if self.elapsed >= Self.maxSec { self.stop() }
            }
        }
    }

    private func cue(start: Bool) {
        AudioServicesPlaySystemSound(start ? 1113 : 1114)
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
    }

    private func endRecording() {
        timer?.invalidate()
        timer = nil
        recorder?.stop()
        recorder = nil
        restoreSession()
    }

    private func restoreSession() {
        ReplyAudio.recording = false
        let session = AVAudioSession.sharedInstance()
        try? session.setCategory(.playback, mode: .default, policy: .longFormAudio, options: [])
        try? session.setActive(true)
        if radioWasOn { radioWasOn = false; resumeRadio() }
    }

    func stop() {
        Api.trace?("ui: reply stop recording")
        guard recorder != nil else { return }
        let secs = recorder?.currentTime ?? 0
        endRecording()
        Api.trace?(String(format: "reply recorded %.1fs, %d B", secs, (try? Data(contentsOf: file).count) ?? -1))
        cue(start: false)
        upload()
    }

    func cancel() {
        Api.trace?("ui: reply cancel")
        run += 1
        if recorder != nil { endRecording() }
        if case let .failed(id?, _) = phase { discard(id) }
        canReupload = false
        savedEdit = nil
        phase = .idle
        messageId = nil
    }

    /// uploads the kept recording again (after a failed upload)
    func reupload() { Api.trace?("ui: reply reupload"); upload() }

    private func upload() {
        guard let api = api(), let mid = messageId, let audio = try? Data(contentsOf: file) else {
            canReupload = false
            phase = .failed(id: nil, error: T.sttError); return
        }
        run += 1
        let my = run
        canReupload = false
        phase = .transcribing
        let boundary = "ar-\(UUID().uuidString)"
        var body = Data()
        body.append("--\(boundary)\r\nContent-Disposition: form-data; name=\"audio\"; filename=\"reply.m4a\"\r\nContent-Type: audio/mp4\r\n\r\n".data(using: .utf8)!)
        body.append(audio)
        body.append("\r\n--\(boundary)--\r\n".data(using: .utf8)!)
        Task {
            do {
                let a: ReplyAnswer = try await api.call("POST", "app/messages/\(mid)/reply", raw: (body, "multipart/form-data; boundary=\(boundary)"))
                if my == run { phase = from(a) }
            } catch {
                Api.trace?("reply upload error: \(error)")
                // the recording stays in the file; the Retry button sends it again
                if my == run { canReupload = true; phase = .failed(id: nil, error: Self.isRateLimited(error) ? T.rateLimited : T.sttError) }
            }
        }
    }

    private static func isRateLimited(_ error: Error) -> Bool {
        if case ApiError.rateLimited = error { return true }
        return false
    }

    private func from(_ a: ReplyAnswer) -> Phase {
        a.status == "draft" ? .draft(id: a.id, text: a.text ?? "") : .failed(id: a.id, error: a.error ?? T.sttError)
    }

    func retry(_ id: String) {
        Api.trace?("ui: reply retry id=\(id.prefix(8))")
        guard let api = api() else { return }
        run += 1
        let my = run
        phase = .transcribing
        Task {
            do {
                let a: ReplyAnswer = try await api.call("POST", "app/replies/\(id)/retry")
                if my == run { phase = from(a) }
            } catch { if my == run { phase = .failed(id: id, error: Self.isRateLimited(error) ? T.rateLimited : T.sttError) } }
        }
    }

    /// the reply `id` of message `mid` is still the one the controller shows (the user did not begin another since)
    private func owns(_ id: String, _ mid: String) -> Bool { messageId == mid && phase.replyId == id }

    func send(_ id: String, _ text: String) {
        Api.trace?("ui: reply send id=\(id.prefix(8)) chars=\(text.count)")
        guard let api = api(), let mid = messageId else { return }
        notice = nil
        struct B: Encodable { let text: String }
        // close at once; the state shows next to the message (waiting first, so closing does not drop the draft)
        phase = .waiting(id: id, text: text)
        savedEdit = (id, text)
        sheetOpen = false
        Task {
            do {
                let _: Empty = try await api.call("POST", "app/replies/\(id)/send", body: B(text: text))
                guard owns(id, mid) else { return }   // another reply began meanwhile: its state is not touched
                poll(id, mid)
            } catch {
                // closing the sheet keeps the reply, so only a newer reply makes this stale
                guard owns(id, mid), case let .waiting(_, current) = phase else { return }
                phase = .draft(id: id, text: current)
                notice = Self.isRateLimited(error) ? T.rateLimited : T.sendFailed
                sheetOpen = true
            }
        }
    }

    func saveEdit(_ id: String, _ text: String) {
        guard let api = api(), let mid = messageId, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        // onSubmit and onDisappear both come here: the same text is patched once
        guard savedEdit?.id != id || savedEdit?.text != text else { return }
        let before = savedEdit
        savedEdit = (id, text)
        struct B: Encodable { let text: String }
        Task {
            do {
                let _: Empty = try await api.call("PATCH", "app/replies/\(id)", body: B(text: text))
                if owns(id, mid) { notice = nil }
            } catch {
                // taken by the session already (404/409): the poll shows how it ended
                if case ApiError.http(let code) = error, code == 404 || code == 409 { return }
                guard owns(id, mid), case .waiting = phase else { return }
                savedEdit = before
                // reopened once to show the error; closing it again offline must not bring it back forever
                if notice == nil { sheetOpen = true }
                notice = Self.isRateLimited(error) ? T.rateLimited : T.sendFailed
            }
        }
    }

    func withdraw(_ id: String) {
        Api.trace?("ui: reply withdraw id=\(id.prefix(8))")
        guard let api = api(), let mid = messageId else { return }
        Task {
            do {
                let _: Empty = try await api.call("DELETE", "app/replies/\(id)")
                guard owns(id, mid) else { return }
                pollTask?.cancel()
                phase = .idle
                messageId = nil
            } catch {} // already taken by the session: the poll shows it delivered
        }
    }

    private func discard(_ id: String) {
        guard let api = api() else { return }
        Task { let _: Empty? = try? await api.call("DELETE", "app/replies/\(id)") }
    }

    func rerecord(_ id: String?) {
        Api.trace?("ui: reply rerecord")
        pollTask?.cancel()
        if let id { discard(id) }
        if let m = messageId { start(for: m) }
    }

    /// polls the reply `id` of message `mid`; it stops as soon as the controller shows something else
    private func poll(_ id: String, _ mid: String) {
        pollTask?.cancel()
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 5_000_000_000)
                guard let self, self.owns(id, mid), let api = self.api() else { return }
                guard let list: ReplyList = try? await api.call("GET", "app/messages/\(mid)/replies"),
                      let row = list.replies.first(where: { $0.id == id }) else { continue }
                guard self.owns(id, mid) else { return }
                if row.status == "delivered" {
                    self.phase = .delivered(text: row.text ?? ""); return
                }
                if row.status == "cancelled" || row.status == "expired" { self.phase = .idle; self.messageId = nil; return }
            }
        }
    }
}

extension VoiceReplyController.Phase {
    /// the server id of the reply this state belongs to
    var replyId: String? {
        switch self {
        case let .draft(id, _), let .waiting(id, _): return id
        case let .failed(id, _): return id
        default: return nil
        }
    }
}

/// The mic under a message; a sent reply shows its state here once the sheet is closed.
struct VoiceReplyView: View {
    let message: RadioInfo.Message
    @EnvironmentObject private var vr: VoiceReplyController
    private let T = ReplyText.current

    var body: some View {
        HStack(spacing: 10) {
            Button { vr.open(message) } label: {
                Label { Text(verbatim: T.reply) } icon: { Image(systemName: "mic.fill") }
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.bordered)
            .disabled(vr.busy)
            if vr.messageId == message.id {
                switch vr.phase {
                case .waiting: Button { vr.sheetOpen = true } label: { ReplyBadge(text: T.waiting, color: .orange) }.buttonStyle(.plain)
                case .delivered: ReplyBadge(text: T.delivered, color: .green)
                default: EmptyView()
                }
            }
        }
    }
}

struct ReplyBadge: View {
    let text: String
    let color: Color
    var body: some View {
        Text(verbatim: text).font(.caption.weight(.semibold)).foregroundStyle(color)
            .padding(.horizontal, 10).padding(.vertical, 4)
            .background(color.opacity(0.14), in: Capsule())
    }
}

/// The reply popup: channel, the message, then recording → recognised text → send.
struct VoiceReplySheet: View {
    @EnvironmentObject private var vr: VoiceReplyController
    private let T = ReplyText.current

    private static func clock(_ s: TimeInterval) -> String { String(format: "%d:%02d", Int(s) / 60, Int(s) % 60) }

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 20) {
                if let m = vr.message {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(verbatim: m.host.map { "\(m.session) · \($0)" } ?? m.session)
                            .font(.title2.weight(.bold)).lineLimit(2)
                        ScrollView {
                            Text(verbatim: m.text).font(.body).foregroundStyle(.secondary)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .frame(maxHeight: 160)
                        .fixedSize(horizontal: false, vertical: true)
                    }
                }
                Divider()
                content
                Spacer(minLength: 0)
            }
            .padding(20)
            .frame(maxWidth: 640)
            .frame(maxWidth: .infinity)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { vr.close() } label: { Image(systemName: "xmark").fontWeight(.semibold) }
                        .accessibilityLabel(Text(verbatim: T.cancel))
                }
            }
        }
        .interactiveDismissDisabled(vr.busy)
    }

    @ViewBuilder private var content: some View {
        switch vr.phase {
        case .idle:
            ProgressView().frame(maxWidth: .infinity)
        case .denied:
            ReplyBadge(text: T.micDenied, color: .red)
            big(T.retry, .accentColor) { vr.rerecord(nil) }
        case .recording:
            VStack(spacing: 14) {
                Text(verbatim: "\(Self.clock(vr.elapsed)) / \(Self.clock(VoiceReplyController.maxSec))")
                    .font(.system(size: 44, weight: .semibold)).monospacedDigit()
                GeometryReader { g in
                    Capsule().fill(Color.red.opacity(0.2))
                        .overlay(alignment: .leading) { Capsule().fill(Color.red).frame(width: g.size.width * CGFloat(vr.level)) }
                }
                .frame(height: 8)
                Label { Text(verbatim: T.limit) } icon: { Image(systemName: "record.circle").foregroundStyle(.red) }
                    .font(.subheadline).foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity)
            big(T.done, .green) { vr.stop() }
        case .transcribing:
            HStack(spacing: 10) { ProgressView(); Text(verbatim: T.transcribing).font(.title3) }
                .frame(maxWidth: .infinity)
        case let .draft(id, text):
            if let n = vr.notice { ReplyBadge(text: n, color: .red) }
            editor(text) { vr.phase = .draft(id: id, text: $0) }
            HStack(spacing: 12) {
                Button { vr.rerecord(id) } label: { Label(T.rerecord, systemImage: "mic").frame(maxWidth: .infinity, minHeight: 44) }
                    .buttonStyle(.bordered)
                Button { vr.send(id, text) } label: { Label(T.send, systemImage: "paperplane.fill").frame(maxWidth: .infinity, minHeight: 44) }
                    .buttonStyle(.borderedProminent)
                    .disabled(text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            .font(.headline)
        case let .waiting(id, text):
            ReplyBadge(text: T.waiting, color: .orange)
            if let n = vr.notice { ReplyBadge(text: n, color: .red) }
            editor(text) { vr.phase = .waiting(id: id, text: $0) } onDone: { vr.saveEdit(id, text) }
            Text(verbatim: T.waitHint).font(.footnote).foregroundStyle(.secondary)
            HStack(spacing: 12) {
                Button { vr.rerecord(id) } label: { Label(T.rerecord, systemImage: "mic").frame(maxWidth: .infinity, minHeight: 44) }
                    .buttonStyle(.bordered)
                Button(role: .destructive) { vr.withdraw(id); vr.sheetOpen = false } label: { Text(verbatim: T.dontSend).frame(maxWidth: .infinity, minHeight: 44) }
                    .buttonStyle(.bordered)
            }
            .font(.headline)
        case let .delivered(text):
            ReplyBadge(text: T.delivered, color: .green)
            Text(verbatim: text).font(.title3)
        case let .failed(id, error):
            ReplyBadge(text: error, color: .red)
            if id != nil { Text(verbatim: T.sttErrorHint).font(.footnote).foregroundStyle(.secondary) }
            HStack(spacing: 12) {
                Button { vr.rerecord(id) } label: { Label(T.rerecord, systemImage: "mic").frame(maxWidth: .infinity, minHeight: 44) }
                    .buttonStyle(.bordered)
                if let id {
                    Button { vr.retry(id) } label: { Label(T.retry, systemImage: "arrow.counterclockwise").frame(maxWidth: .infinity, minHeight: 44) }
                        .buttonStyle(.borderedProminent)
                } else if vr.canReupload {
                    // the recording is still on the device: upload the same file again
                    Button { vr.reupload() } label: { Label(T.retry, systemImage: "arrow.counterclockwise").frame(maxWidth: .infinity, minHeight: 44) }
                        .buttonStyle(.borderedProminent)
                }
            }
            .font(.headline)
        }
    }

    private func big(_ title: String, _ color: Color, _ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(verbatim: title).font(.title3.weight(.semibold)).frame(maxWidth: .infinity, minHeight: 54)
        }
        .buttonStyle(.borderedProminent)
        .tint(color)
    }

    private func editor(_ text: String, set: @escaping (String) -> Void, onDone: @escaping () -> Void = {}) -> some View {
        TextField("", text: Binding(get: { text }, set: set), axis: .vertical)
            .font(.title3)
            .lineLimit(3...10)
            .padding(12)
            .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 12))
            .onSubmit(onDone)
            .onDisappear(perform: onDone)
    }
}
