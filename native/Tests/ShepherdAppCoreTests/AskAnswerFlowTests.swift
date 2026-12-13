import Foundation
import ShepherdKit
import Testing

@testable import ShepherdAppCore

extension CoreSeamTests {
@Suite(.serialized)
@MainActor
struct AskAnswerFlowTests {
    private func ask(_ id: String = "tu1") -> PendingAsk {
        .init(toolUseId: id, questions: [
            .init(question: "Pick one", header: "Mode", multiSelect: false,
                  options: [.init(label: "Fast", description: "Quick"), .init(label: "Safe", description: "Careful")]),
            .init(question: "Pick any", header: "Parts", multiSelect: true,
                  options: [.init(label: "A", description: ""), .init(label: "B", description: ""), .init(label: "C", description: "")]),
            .init(question: "Name it", header: "Name", multiSelect: false,
                  options: [.init(label: "Foo", description: ""), .init(label: "Bar", description: "")]),
        ])
    }

    private func writer(_ verdict: AskAnswerVerdict? = .verified,
                        calls: @escaping @MainActor ([RawAnswer]) -> Void = { _ in }) -> AskAnswerWriter {
        AskAnswerWriter(send: { _, _, answers in
            calls(answers)
            guard let verdict else { throw ShepherdError.conflict(code: nil, message: "ask_not_open") }
            return verdict
        })
    }

    @Test func mapsTheAskToAFormKeyedByToolUseIDAndQuestionIndex() {
        let block = AskForm.block(ask())
        #expect(block.id == "tu1")
        #expect(block.questions.map(\.id) == ["0", "1", "2"])
        #expect(block.questions.map(\.kind.known) == [.single, .multi, .single])
        #expect(block.questions[0].options == ["Fast", "Safe"])
    }

    @Test func opensOncePerToolUseIDAndClosesWhenTheAskLeaves() {
        let flow = AskAnswerFlow()
        flow.sync(ask: ask())
        #expect(flow.presentedID == "tu1")
        flow.dismiss()
        flow.sync(ask: ask())
        #expect(flow.presentedID == nil, "a re-emitted block must not reopen a closed sheet")
        flow.reopen(ask())
        #expect(flow.presentedID == "tu1")
        flow.sync(ask: nil)
        #expect(flow.presentedID == nil)
        flow.sync(ask: ask("tu2"))
        #expect(flow.presentedID == "tu2")
    }

    @Test func keepsTheDraftAcrossReopenButNotAcrossAsks() {
        let flow = AskAnswerFlow()
        flow.sync(ask: ask())
        let form = flow.form(sessionID: "s1", ask: ask())
        form.single["0"] = 1
        #expect(flow.form(sessionID: "s1", ask: ask()) === form)
        flow.sync(ask: ask("tu2"))
        #expect(flow.form(sessionID: "s1", ask: ask("tu2")) !== form)
    }

    @Test func answersThreeMixedQuestionsAndReportsTheVerdict() async {
        let flow = AskAnswerFlow()
        flow.sync(ask: ask())
        let form = flow.form(sessionID: "s1", ask: ask())
        form.single["0"] = 1
        form.multi["1"] = [2, 0]
        form.single["2"] = .some(QuestionFormModel.otherIndex)
        form.otherText["2"] = " Baz "
        var sent: [RawAnswer] = []
        await flow.submit(sessionID: "s1", ask: ask(), writer: writer(.mismatch) { sent = $0 })
        #expect(sent == [
            .init(blockId: "tu1", questionId: "0", optionIndices: [1]),
            .init(blockId: "tu1", questionId: "1", optionIndices: [0, 2]),
            .init(blockId: "tu1", questionId: "2", optionIndices: [], text: "Baz"),
        ])
        #expect(flow.presentedID == nil, "the sheet closes on submit")
        #expect(flow.status == .init(sessionID: "s1", toolUseID: "tu1", phase: .mismatch))
        #expect(flow.status?.phase.isWarning == true)
        flow.clearStatus(toolUseID: "tu1")
        #expect(flow.status == nil)
    }

    @Test func aPreviewQuestionDropsOtherButEveryMultiStaysRequired() {
        let previewAsk = PendingAsk(toolUseId: "tu3", questions: [
            .init(allowOther: false, question: "Draft?", header: "Draft", multiSelect: false,
                  options: [.init(label: "Use", description: ""), .init(label: "Skip", description: "")]),
            .init(question: "Pick any", header: "Parts", multiSelect: true,
                  options: [.init(label: "A", description: ""), .init(label: "B", description: "")]),
        ])
        let flow = AskAnswerFlow()
        let form = flow.form(sessionID: "s1", ask: previewAsk)
        #expect(form.otherQuestionIDs == ["1"], "only the preview question drops Other")
        #expect(flow.form(sessionID: "s1", ask: ask()).otherQuestionIDs == ["0", "1", "2"])
        form.single["0"] = 0
        #expect(form.answersComplete == false, "the server rejects an empty multi")
        form.multi["1"] = [1]
        #expect(form.answersComplete == true)
    }

    @Test func refusesAnIncompleteFormAndReportsAFailedWrite() async {
        let flow = AskAnswerFlow()
        flow.sync(ask: ask())
        let form = flow.form(sessionID: "s1", ask: ask())
        var calls = 0
        await flow.submit(sessionID: "s1", ask: ask(), writer: writer { _ in calls += 1 })
        #expect(calls == 0 && flow.status == nil && flow.presentedID == "tu1")
        form.single["0"] = 0
        form.multi["1"] = [1]
        form.single["2"] = 0
        await flow.submit(sessionID: "s1", ask: ask(), writer: writer(nil) { _ in calls += 1 })
        #expect(calls == 1 && flow.status?.phase == .failed)
        flow.sync(ask: ask("tu2"))
        #expect(flow.status == nil, "a new question clears the stale verdict")
    }

    private func codexAsk(_ id: String = "call_1") -> PendingAsk {
        .init(toolUseId: id, questions: [
            .init(id: "mode", kind: .init(known: .single), allowOther: false, question: "Which mode?", header: "Mode",
                  multiSelect: false, options: [.init(label: "Fast", description: ""), .init(label: "Safe", description: "")]),
            .init(id: "parts", kind: .init(known: .multi), allowOther: true, question: "Which parts?", header: "Parts",
                  multiSelect: true, options: [.init(label: "API", description: ""), .init(label: "UI", description: "")]),
            .init(id: "why", kind: .init(known: .freeform), question: "Why?", header: "Reason",
                  multiSelect: false, options: []),
        ])
    }

    @Test func mapsCodexQuestionsWithStableIDsKindsAndOtherPerQuestion() async {
        let block = AskForm.block(codexAsk())
        #expect(block.questions.map(\.id) == ["mode", "parts", "why"])
        #expect(block.questions.map(\.kind.known) == [.single, .multi, .freeform])
        #expect(AskForm.otherQuestionIDs(codexAsk()) == ["parts"])
        let future = PendingAsk(toolUseId: "call_2", questions: [
            .init(kind: .init(unknown: "rank"), question: "Rank", header: "", multiSelect: false, options: []),
        ])
        #expect(AskForm.block(future).questions[0].kind.rawValue == "rank")

        let flow = AskAnswerFlow()
        flow.sync(asks: [codexAsk()])
        let form = flow.form(sessionID: "s1", ask: codexAsk())
        form.single["mode"] = 1
        form.otherChecked["parts"] = true
        form.otherText["parts"] = "Docs"
        #expect(form.answersComplete == false, "the freeform answer is still empty")
        form.freeform["why"] = "Because"
        var sent: [RawAnswer] = []
        await flow.submit(sessionID: "s1", ask: codexAsk(), writer: writer(.verified) { sent = $0 })
        #expect(sent == [
            .init(blockId: "call_1", questionId: "mode", optionIndices: [1]),
            .init(blockId: "call_1", questionId: "parts", optionIndices: [], text: "Docs"),
            .init(blockId: "call_1", questionId: "why", text: "Because"),
        ])
    }

    @Test func readsEveryRequestAndFallsBackToTheOlderSingleAsk() {
        var reason = BlockReason(shape: .init(value1: .menu), options: [], tail: [])
        #expect(AskForm.requests(nil).isEmpty && AskForm.requests(reason).isEmpty)
        reason.ask = ask("tu1")
        #expect(AskForm.requests(reason).map(\.toolUseId) == ["tu1"])
        reason.asks = [ask("tu1"), codexAsk("call_1")]
        #expect(AskForm.requests(reason).map(\.toolUseId) == ["tu1", "call_1"])
    }

    @Test func answersSeveralRequestsAndOffersOnlyUnconfirmedOnesAgain() async {
        let flow = AskAnswerFlow()
        let asks = [ask("tu1"), codexAsk("call_1")]
        flow.sync(asks: asks)
        #expect(flow.presentedID == "tu1", "the first new request opens")
        flow.sync(asks: asks + [ask("tu3")])
        #expect(flow.presentedID == "tu1", "a later request never swaps the open sheet")
        flow.dismiss()
        flow.reopen(codexAsk("call_1"))
        #expect(flow.presentedID == "call_1")

        let codex = flow.form(sessionID: "s1", ask: codexAsk("call_1"))
        codex.single["mode"] = 0
        codex.multi["parts"] = [0]
        codex.freeform["why"] = "x"
        await flow.submit(sessionID: "s1", ask: codexAsk("call_1"), writer: writer(.verified))
        #expect(flow.openAsks(asks).map(\.toolUseId) == ["tu1"], "a confirmed request is hidden at once")
        flow.reopen(codexAsk("call_1"))
        #expect(flow.presentedID == nil)

        let claude = flow.form(sessionID: "s1", ask: ask("tu1"))
        claude.single["0"] = 0
        claude.multi["1"] = [1]
        claude.single["2"] = 1
        await flow.submit(sessionID: "s1", ask: ask("tu1"), writer: writer(.unverified))
        #expect(flow.status == .init(sessionID: "s1", toolUseID: "tu1", phase: .unverified))
        #expect(flow.openAsks(asks).map(\.toolUseId) == ["tu1"], "an unconfirmed answer stays answerable")
        #expect(flow.warning(for: "tu1") == .unverified, "the sheet warns before a second send")
        flow.sync(asks: asks)
        #expect(flow.status?.phase == .unverified, "the warning survives while its request is open")
        flow.reopen(ask("tu1"))
        #expect(flow.form(sessionID: "s1", ask: ask("tu1")) === claude, "the draft survives for a retry")
    }

    @Test func aSecondAnswerNeitherUnlocksNorDropsTheFirstOnesDelivery() async {
        let flow = AskAnswerFlow()
        let asks = [ask("tu1"), codexAsk("call_1")]
        flow.sync(asks: asks)
        let claude = flow.form(sessionID: "s1", ask: ask("tu1"))
        claude.single["0"] = 0
        claude.multi["1"] = [1]
        claude.single["2"] = 1
        let codex = flow.form(sessionID: "s1", ask: codexAsk("call_1"))
        codex.single["mode"] = 0
        codex.multi["parts"] = [0]
        codex.freeform["why"] = "x"
        var release: CheckedContinuation<Void, Never>?
        let held = AskAnswerWriter(send: { _, _, _ in
            await withCheckedContinuation { release = $0 }
            return .unverified
        })
        let first = Task { await flow.submit(sessionID: "s1", ask: ask("tu1"), writer: held) }
        while release == nil { await Task.yield() }
        await flow.submit(sessionID: "s1", ask: codexAsk("call_1"), writer: writer(.verified))
        #expect(flow.isSending("tu1"), "the first answer is still being typed")
        #expect(flow.openAsks(asks).isEmpty, "neither request is offered again")
        #expect(flow.status?.toolUseID == "tu1" && flow.status?.phase == .sending)
        release?.resume()
        await first.value
        #expect(flow.status == .init(sessionID: "s1", toolUseID: "tu1", phase: .unverified))
        #expect(flow.warning(for: "tu1") == .unverified && flow.warning(for: "call_1") == nil)
        #expect(flow.openAsks(asks).map(\.toolUseId) == ["tu1"])
    }
}
}
