import Foundation
import Observation
import ShepherdAppCore
import ShepherdKit

/// iOS-only feed and draft. The visible view owns the polling task; cancellation
/// and selection checks fence every response, including noncooperative loaders.
@MainActor
@Observable
final class IOSChatModel {
    /// Each session's chat for the app's lifetime (#4321): an unsent draft and a send
    /// already under way survive switching to another session and back.
    private static var models: [String: IOSChatModel] = [:]

    static func key(profile: String?, host: String?, session: String) -> String {
        "\(profile ?? ""):\(host ?? ""):\(session)"
    }

    static func model(for key: String) -> IOSChatModel {
        if let model = models[key] { return model }
        let model = IOSChatModel()
        models[key] = model
        return model
    }

    /// Leaving a session: a chat with nothing to keep frees its feed.
    static func release(_ key: String) {
        guard let model = models[key], model.draft.isEmpty, !model.sending, !model.sendFailed,
              model.steersInFlight == 0, !model.steerFailed else { return }
        models[key] = nil
    }

    var data: SessionMessages?
    var loadFailed = false
    var draft = ""
    private(set) var sending = false
    private(set) var sendFailed = false
    /// Saved steers still on their way; the chat model outlives a session switch meanwhile.
    private(set) var steersInFlight = 0
    /// The last saved steer did not go out; its echo is gone again.
    private(set) var steerFailed = false
    private(set) var pending: [ChatTimeline.Pending] = []
    private var pollGeneration = 0
    var dictation: IOSDictationSession?
    var attachments: AttachmentModel?
    var asks: [PendingAsk] = []
    let askFlow = AskAnswerFlow()

    var entries: [ChatTimeline.Entry] { ChatTimeline.entries(data?.messages ?? []) }
    var rows: [ChatTimeline.Row] { ChatTimeline.rows(entries, tools: data?.tools ?? []) }
    var waiting: [ChatTimeline.Pending] { pending.filter { $0.echoTS == nil } }
    var canSend: Bool {
        !sending && dictation?.voice.active != true && attachments?.hasOutstandingUploads != true
            && (!draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || attachments?.rows.isEmpty == false)
    }

    static func pollSeconds(running: Bool) -> Int { running ? 2 : 8 }

    // MARK: - Show in Chat (#3879)

    /// The tool row to scroll to, expanded and with the call highlighted.
    struct RevealTarget: Equatable {
        let rowID: String
        let toolUseID: String
        let request: Int
    }
    /// A call waiting for a load; `request` tells repeated taps on the same call apart.
    private var pendingReveal: (toolUseID: String, request: Int)?
    private var revealRequests = 0
    private(set) var revealTarget: RevealTarget?
    /// The call is not in the loaded window (or the artifact has none): the Chat says so.
    private(set) var revealMissing = false
    /// Tool rows the operator or a reveal opened.
    var expandedRows: Set<String> = []

    /// "Show in Chat": the call that published the artifact. Found in the loaded rows, it is
    /// the target at once; otherwise the next load decides, and a call still missing then gets
    /// the hint — like the web's one fresh load.
    func requestReveal(_ toolUseID: String?) {
        revealRequests += 1
        revealTarget = nil; revealMissing = false; pendingReveal = nil
        guard let toolUseID, !toolUseID.isEmpty else { revealMissing = true; return }
        pendingReveal = (toolUseID, revealRequests)
        if data != nil { resolveReveal(afterLoad: false) }
    }

    /// The reveal ends with the Chat or with the operator's next message.
    func clearReveal() {
        pendingReveal = nil; revealTarget = nil; revealMissing = false
    }

    private func resolveReveal(afterLoad: Bool) {
        guard let pending = pendingReveal else { return }
        if let row = rows.first(where: { $0.calls.contains { $0.toolUseId == pending.toolUseID } }) {
            pendingReveal = nil
            expandedRows.insert(row.id)
            revealTarget = .init(rowID: row.id, toolUseID: pending.toolUseID, request: pending.request)
        } else if afterLoad {
            pendingReveal = nil
            revealMissing = true
        }
    }

    func poll(fetch: () async throws -> SessionMessages, running: () -> Bool,
              isCurrent: () -> Bool, fetchAsks: (() async throws -> [PendingAsk])? = nil,
              wait: (Int) async throws -> Void = { try await Task.sleep(for: .seconds($0)) }) async {
        pollGeneration += 1
        let generation = pollGeneration
        defer { if generation == pollGeneration { pollGeneration += 1 } }
        while !Task.isCancelled && isCurrent() && generation == pollGeneration {
            do {
                let result = try await fetch()
                guard !Task.isCancelled, isCurrent(), generation == pollGeneration else { return }
                if let fetchAsks {
                    let questions = try await fetchAsks()
                    guard !Task.isCancelled, isCurrent(), generation == pollGeneration else { return }
                    asks = questions
                }
                data = result
                pending = ChatTimeline.settle(pending, entries: entries)
                loadFailed = false
                resolveReveal(afterLoad: true)
            } catch {
                guard !Task.isCancelled, isCurrent(), generation == pollGeneration else { return }
                loadFailed = true
            }
            do { try await wait(Self.pollSeconds(running: running())) }
            catch { return }
        }
    }

    /// What the operator saw when sending: the answer will be stamped later than this.
    /// nil while no transcript has loaded (#4068).
    private var transcriptAnchor: Int? { data == nil ? nil : max(0, rows.map(\.ts).max() ?? 0) }

    /// `isCurrent` gates the start only. The reply belongs to this session, so a late
    /// result lands here even after the operator moved on: success clears just the text
    /// it sent (#4321), failure keeps the draft and shows the error in this chat.
    func send(isCurrent: () -> Bool, reply: (String) async throws -> Void,
              now: () -> Int = { Int(Date().timeIntervalSince1970 * 1000) }) async {
        guard isCurrent(), canSend else { return }
        let rows = attachments?.rows ?? []
        let sentDraft = draft
        let text = IOSAttachmentPaste.reply(paths: rows.compactMap(\.path), draft: sentDraft)
        let at = now()
        let after = transcriptAnchor
        sending = true; sendFailed = false; steerFailed = false
        defer { sending = false }
        do {
            try await reply(text)
            pending.append(.init(text: text, at: at, after: after))
            pending = ChatTimeline.settle(pending, entries: entries)
            if draft == sentDraft { draft = "" }
            clearReveal()
            for row in rows { attachments?.remove(row.id) }
        } catch {
            sendFailed = true
        }
    }

    /// A saved steer (#4337) shows at once as waiting, like web's `echo`, and leaves again
    /// when `sent` fails. Whatever sends it (chat or terminal chips, the panel) owns the
    /// permission checks; the draft and attachments stay untouched.
    func echoSteer(_ text: String, now: () -> Int = { Int(Date().timeIntervalSince1970 * 1000) },
                   sent: () async -> Bool) async -> Bool {
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        let echo = ChatTimeline.Pending(text: text, at: now(), after: transcriptAnchor)
        pending.append(echo)
        steerFailed = false
        steersInFlight += 1
        defer { steersInFlight -= 1 }
        guard await sent() else {
            pending.removeAll { $0.id == echo.id }
            steerFailed = true
            return false
        }
        pending = ChatTimeline.settle(pending, entries: entries)
        clearReveal()
        return true
    }

    func stopDictation() {
        dictation?.engine.stopWhisperProbe()
        dictation?.voice.teardown()
        dictation = nil
    }
}
