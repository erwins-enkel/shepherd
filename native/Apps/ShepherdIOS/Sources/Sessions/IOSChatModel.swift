import Foundation
import Observation
import ShepherdAppCore
import ShepherdKit

/// iOS-only feed and draft. The visible view owns the polling task; cancellation
/// and selection checks fence every response, including noncooperative loaders.
@MainActor
@Observable
final class IOSChatModel {
    var data: SessionMessages?
    var loadFailed = false
    var draft = ""
    private(set) var sending = false
    private(set) var sendFailed = false
    private(set) var pending: [ChatTimeline.Pending] = []
    private var pollGeneration = 0
    var dictation: IOSDictationSession?
    var attachments: AttachmentModel?
    var ask: PendingAsk?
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
              isCurrent: () -> Bool, fetchAsk: (() async throws -> PendingAsk?)? = nil,
              wait: (Int) async throws -> Void = { try await Task.sleep(for: .seconds($0)) }) async {
        pollGeneration += 1
        let generation = pollGeneration
        defer { if generation == pollGeneration { pollGeneration += 1 } }
        while !Task.isCancelled && isCurrent() && generation == pollGeneration {
            do {
                let result = try await fetch()
                guard !Task.isCancelled, isCurrent(), generation == pollGeneration else { return }
                if let fetchAsk {
                    let question = try await fetchAsk()
                    guard !Task.isCancelled, isCurrent(), generation == pollGeneration else { return }
                    ask = question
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

    func send(isCurrent: () -> Bool, reply: (String) async throws -> Void,
              now: () -> Int = { Int(Date().timeIntervalSince1970 * 1000) }) async {
        guard isCurrent(), canSend else { return }
        let text = IOSAttachmentPaste.reply(paths: attachments?.rows.compactMap(\.path) ?? [], draft: draft)
        let at = now()
        // What the operator saw when sending: its answer will be stamped later than this.
        let after = data == nil ? nil : max(0, rows.map(\.ts).max() ?? 0)
        sending = true; sendFailed = false
        defer { sending = false }
        do {
            try await reply(text)
            guard !Task.isCancelled, isCurrent() else { return }
            pending.append(.init(text: text, at: at, after: after))
            pending = ChatTimeline.settle(pending, entries: entries)
            draft = ""
            clearReveal()
            for row in attachments?.rows ?? [] { attachments?.remove(row.id) }
        } catch {
            guard !Task.isCancelled, isCurrent() else { return }
            sendFailed = true
        }
    }

    func stopDictation() {
        dictation?.engine.stopWhisperProbe()
        dictation?.voice.teardown()
        dictation = nil
    }
}
