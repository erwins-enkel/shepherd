import Foundation
import Observation
import ShepherdKit

/// A Claude AskUserQuestion dialog (#3165) or a Codex question request (#3566) as a question form,
/// mirroring ui/src/lib/askForm.ts. The block id is the tool_use / call id and each question id its
/// stable `id` (its index on older servers) — what `answer-ask` resolves against.
public enum AskForm {
    /// Every open request on a block: `asks`, or the single `ask` an older server sends.
    public static func requests(_ reason: BlockReason?) -> [PendingAsk] {
        guard let reason else { return [] }
        return reason.asks ?? reason.ask.map { [$0] } ?? []
    }

    public static func questionID(_ question: AskQuestion, at index: Int) -> String {
        question.id ?? String(index)
    }

    /// The question's own `kind`, else `multiSelect` (Claude). A future kind stays unknown, so the
    /// form never sends an invented answer for it.
    static func kind(_ question: AskQuestion) -> QuestionKind {
        guard let kind = question.kind else { return .init(known: question.multiSelect ? .multi : .single) }
        return QuestionKindKnown(rawValue: kind.rawValue).map { .init(known: $0) } ?? .init(unknown: kind.rawValue)
    }

    /// Questions with an "Other…" answer: never a freeform one, else unless `allowOther` is false.
    public static func otherQuestionIDs(_ ask: PendingAsk) -> Set<String> {
        Set(ask.questions.enumerated().compactMap { index, question in
            kind(question).known == .freeform || question.allowOther == false ? nil : questionID(question, at: index)
        })
    }

    public static func block(_ ask: PendingAsk) -> VisualBlockQuestionForm {
        .init(_type: .questionForm, id: ask.toolUseId, questions: ask.questions.enumerated().map { index, question in
            .init(id: questionID(question, at: index), prompt: question.question, kind: kind(question),
                  options: question.options.map(\.label))
        })
    }
}

public enum AskAnswerVerdict: Equatable, Sendable {
    case verified, mismatch, unverified
}

/// The generated client is the only wire boundary. Tests supply a fake writer.
public struct AskAnswerWriter: Sendable {
    var send: @MainActor @Sendable (_ sessionID: String, _ toolUseID: String, [RawAnswer]) async throws -> AskAnswerVerdict

    public static func live(client: ShepherdClient) -> Self {
        Self(send: { id, toolUseID, answers in
            // An unknown future verdict reads as "unverified", like the web.
            switch try await client.answerAsk(sessionID: id, toolUseID: toolUseID, answers: answers).result.value1 {
            case .verified: .verified
            case .mismatch: .mismatch
            case .unverified, nil: .unverified
            }
        })
    }
}

/// One session view's question state across its open requests: the sheet opens once per request
/// (closing it is a decision a re-emitted block must not undo) and closes as soon as its request
/// leaves the block. The answer outlives the sheet, so its progress and verdict live here.
@Observable @MainActor
public final class AskAnswerFlow {
    public enum Phase: Equatable, Sendable {
        case sending, verified, mismatch, unverified, failed
    }

    public struct Status: Equatable, Sendable {
        public let sessionID: String
        public let toolUseID: String
        public let phase: Phase

        public init(sessionID: String, toolUseID: String, phase: Phase) {
            self.sessionID = sessionID
            self.toolUseID = toolUseID
            self.phase = phase
        }
    }

    public private(set) var presentedID: String?
    public private(set) var status: Status?
    private var seen: Set<String> = []
    /// Requests whose answer was confirmed: hidden at once, like the web, even while a slower
    /// block update still lists them. Unconfirmed ones stay answerable after a terminal check.
    private var verified: Set<String> = []
    /// Per request, so a second request's answer never unlocks or hides the first one's.
    private var sending: Set<String> = []
    private var outcomes: [String: Phase] = [:]
    private var forms: [String: QuestionFormModel] = [:]

    public init() {}

    /// Older single-request callers.
    public func sync(ask: PendingAsk?) { sync(asks: ask.map { [$0] } ?? []) }

    /// Call when the detail view appears and whenever the block's requests change.
    public func sync(asks: [PendingAsk]) {
        let ids = Set(asks.map(\.toolUseId))
        forms = forms.filter { ids.contains($0.key) }
        verified.formIntersection(ids)
        outcomes = outcomes.filter { ids.contains($0.key) }
        let fresh = asks.map(\.toolUseId).filter { seen.insert($0).inserted }
        if let presentedID, !ids.contains(presentedID) { self.presentedID = nil }
        guard let first = fresh.first else { return }
        // A new question makes the verdict of an answered, departed request stale.
        if let status, !ids.contains(status.toolUseID), status.phase != .sending { self.status = nil }
        // Never swap the request the operator is answering.
        if presentedID == nil { presentedID = first }
    }

    /// The requests the strip offers: confirmed and in-flight answers are not offered again.
    public func openAsks(_ asks: [PendingAsk]) -> [PendingAsk] {
        asks.filter { !verified.contains($0.toolUseId) && !isSending($0.toolUseId) }
    }

    public func reopen(_ ask: PendingAsk) {
        guard !isSending(ask.toolUseId), !verified.contains(ask.toolUseId) else { return }
        presentedID = ask.toolUseId
    }

    public func dismiss() { presentedID = nil }

    /// The last answer's warning for this request, shown before the operator sends it again.
    public func warning(for toolUseID: String) -> Phase? {
        outcomes[toolUseID].flatMap { $0.isWarning ? $0 : nil }
    }

    /// Kept per request, so closing and reopening the sheet keeps the draft.
    public func form(sessionID: String, ask: PendingAsk) -> QuestionFormModel {
        if let form = forms[ask.toolUseId] { return form }
        let form = QuestionFormModel(block: AskForm.block(ask),
            answerContext: QuestionAnswerContext(sessionID: sessionID, locked: false, isNativeAsk: true), writer: nil,
            otherQuestionIDs: AskForm.otherQuestionIDs(ask), requiresMultiChoice: true)
        forms[ask.toolUseId] = form
        return form
    }

    public func isSending(_ toolUseID: String) -> Bool { sending.contains(toolUseID) }

    public func submit(sessionID: String, ask: PendingAsk, writer: AskAnswerWriter) async {
        let toolUseID = ask.toolUseId
        guard let form = forms[toolUseID], form.answersComplete, !isSending(toolUseID),
              !verified.contains(toolUseID) else { return }
        let answers = form.buildAnswers()
        presentedID = nil
        sending.insert(toolUseID)
        outcomes[toolUseID] = nil
        status = Status(sessionID: sessionID, toolUseID: toolUseID, phase: .sending)
        let phase: Phase
        do {
            phase = switch try await writer.send(sessionID, toolUseID, answers) {
            case .verified: .verified
            case .mismatch: .mismatch
            case .unverified: .unverified
            }
        } catch { phase = .failed }
        sending.remove(toolUseID)
        outcomes[toolUseID] = phase
        if phase == .verified { verified.insert(toolUseID) }
        // A confirmed delivery yields the line to an answer still being typed; a warning does not.
        if phase == .verified, let other = sending.sorted().first {
            status = Status(sessionID: sessionID, toolUseID: other, phase: .sending)
        } else {
            status = Status(sessionID: sessionID, toolUseID: toolUseID, phase: phase)
        }
    }

    public func clearStatus(toolUseID: String) {
        if status?.toolUseID == toolUseID, status?.phase != .sending { status = nil }
    }
}

extension AskAnswerFlow.Phase {
    public var message: String {
        switch self {
        case .sending: L.t("ask_result_sending")
        case .verified: L.t("ask_result_verified")
        case .mismatch: L.t("ask_result_mismatch")
        case .unverified: L.t("ask_result_unverified")
        case .failed: L.t("ask_result_failed")
        }
    }

    /// Everything but a confirmed delivery asks the operator to check the terminal.
    public var isWarning: Bool { self != .sending && self != .verified }
}
