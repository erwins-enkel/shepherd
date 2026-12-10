import Foundation
import ShepherdKit
import Testing
@testable import ShepherdAppCore

extension CoreSeamTests {
/// The create payload matrix is independent of the later POST /api/shape integration.
@MainActor @Suite struct ComposeShapeTests {

    private func encodedRequest(_ model: ComposeModel) throws -> [String: Any] {
        let request = try #require(model.createRequest(baseBranch: "main"))
        return try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(request)) as? [String: Any])
    }

    @Test(arguments: ComposeMode.allCases, [false, true])
    func eachModeSerializesEveryFlagAndGuard(_ mode: ComposeMode, touched: Bool) throws {
        let m = ComposeModelTests.composer()
        defer { m.teardown() }
        m.repoPath = "/repo"; m.prompt = "Do the task"
        m.planGateEnabled = true; m.autopilotEnabled = true
        m.planGateTouched = touched; m.autopilotTouched = touched
        m.setMode(mode)
        let request = try #require(m.createRequest(baseBranch: "main"))
        #expect(request.research == (mode == .research))
        #expect(request.epicAuthoring == (mode == .epic))
        #expect(request.plain == (mode == .plain))
        let guardValue: Bool? = mode == .code ? (touched ? true : nil) : false
        #expect(request.planGateEnabled == guardValue)
        #expect(request.autopilotEnabled == guardValue)
        #expect(request.sandboxProfile == nil)
        #expect(m.shapingOffered == (mode == .code || mode == .epic))
        let json = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(request)) as? [String: Any])
        #expect(json["research"] as? Bool == (mode == .research))
        #expect(json["epicAuthoring"] as? Bool == (mode == .epic))
        #expect(json["plain"] as? Bool == (mode == .plain))
        #expect(json["planGateEnabled"] as? Bool == guardValue)
        #expect(json["autopilotEnabled"] as? Bool == guardValue)
    }

    @Test(arguments: ComposeMode.allCases)
    func sandboxMatrixPreservesEveryAllowedProfile(_ mode: ComposeMode) throws {
        let profiles: [Components.Schemas.SandboxProfile?] = [nil, .trusted, .standard, .autonomous]
        for profile in profiles {
            let m = ComposeModelTests.composer()
            defer { m.teardown() }
            m.repoPath = "/repo"; m.prompt = "Do the task"
            m.sandboxProfile = profile
            m.setMode(mode)
            let expected = (mode == .research || mode == .epic) && profile == .autonomous ? nil : profile
            #expect(m.sandboxProfile == expected)
            let request = try #require(m.createRequest(baseBranch: "main"))
            #expect(request.sandboxProfile == expected)
        }
    }

    @Test func codeGuardsCarryIndependentTouchedValuesIncludingExplicitFalse() throws {
        let m = ComposeModelTests.composer()
        defer { m.teardown() }
        m.repoPath = "/repo"; m.prompt = "Do the task"
        for planTouched in [false, true] {
            for autoTouched in [false, true] {
                for value in [false, true] {
                    m.planGateTouched = planTouched; m.autopilotTouched = autoTouched
                    m.planGateEnabled = value; m.autopilotEnabled = !value
                    let request = try #require(m.createRequest(baseBranch: "main"))
                    #expect(request.planGateEnabled == (planTouched ? value : nil))
                    #expect(request.autopilotEnabled == (autoTouched ? !value : nil))
                }
            }
        }
    }

    @Test func designPreselectionDisablesWireGuardsWithoutLosingCodePreferences() throws {
        let m = ComposeModelTests.composer()
        defer { m.teardown() }
        m.repoPath = "/repo"; m.prompt = "/design layout"
        m.planGateEnabled = true; m.autopilotEnabled = true
        m.planGateTouched = true
        let plain = try #require(m.createRequest(baseBranch: "main"))
        #expect(plain.plain == true && plain.research == false && plain.epicAuthoring == false)
        #expect(plain.planGateEnabled == false && plain.autopilotEnabled == false)
        #expect(!m.autopilotTouched && m.planGateEnabled && m.autopilotEnabled)
        m.prompt = "implement the layout"
        let code = try #require(m.createRequest(baseBranch: "main"))
        #expect(code.plain == false && code.research == false && code.epicAuthoring == false)
        #expect(code.planGateEnabled == true && code.autopilotEnabled == nil)
    }
}
}

extension CoreSeamTests {
@MainActor @Suite struct ComposeShapingRoundTests {
    static func round(_ problem: String = "Problem") -> ShapeRound {
        .init(draft: .init(problem: problem, outcome: "Outcome", constraints: ["Keep API"], nonGoals: ["Rewrite"]),
              block: .init(_type: .questionForm, id: "shape-questions", questions: [
                .init(id: "single", prompt: "Scope?", kind: .init(known: .single), options: ["A", "B"]),
                .init(id: "multi", prompt: "Checks?", kind: .init(known: .multi), options: ["X", "Y"]),
                .init(id: "text", prompt: "Detail?", kind: .init(known: .freeform))
              ]))
    }
    static let request = ShapeRequest(repoPath: "/repo", prompt: "Rough", provider: .claude)

    @Test func blockersHaveTheRequiredPrecedence() {
        #expect(ShapeRoundModel.blocker(running: true, mode: .epic, repoPath: "", prompt: "") == "running")
        for mode in [ComposeMode.research, .plain] {
            #expect(ShapeRoundModel.blocker(running: false, mode: mode, repoPath: "", prompt: "") == "wrong_mode")
        }
        #expect(ShapeRoundModel.blocker(running: false, mode: .code, repoPath: "", prompt: "") == "no_repo")
        #expect(ShapeRoundModel.blocker(running: false, mode: .code, repoPath: "/repo", prompt: " \n") == "empty_prompt")
        #expect(ShapeRoundModel.blocker(running: false, mode: .code, repoPath: "/repo", prompt: "go") == nil)
        #expect(ShapeRoundModel.blocker(running: false, mode: .epic, repoPath: "", prompt: "") == "no_repo")
        #expect(ShapeRoundModel.blocker(running: false, mode: .epic, repoPath: "/repo", prompt: "go") == nil)
    }

    @Test func answersAreGeneratedAndDraftOnlyRoundsCanBeUsed() async throws {
        let model = ShapeRoundModel(shape: { _ in Self.round() }, brief: { _ in "Brief" })
        await model.start(Self.request)
        #expect(!model.canUseBrief)
        model.single["single"] = 1
        model.freeform["text"] = "Keep latency"
        #expect(model.canUseBrief)
        #expect(model.answers == [
            RawAnswer(blockId: "shape-questions", questionId: "single", optionIndices: [1]),
            RawAnswer(blockId: "shape-questions", questionId: "multi", optionIndices: []),
            RawAnswer(blockId: "shape-questions", questionId: "text", text: "Keep latency")
        ])
        model.multi["multi"] = [1, 0]
        #expect(model.answers[1].optionIndices == [0, 1])
        model.single["single"] = 99
        #expect(!model.canUseBrief)
        var futureRound = Self.round()
        futureRound.block.questions[0].kind = .init(unknown: "future-kind")
        let future = ShapeRoundModel(shape: { _ in futureRound }, brief: { _ in "Brief" })
        await future.start(Self.request)
        #expect(!future.canUseBrief)
        #expect(!future.answers.contains { $0.questionId == "single" })
        var round = Self.round()
        round.block.questions = []
        let draftOnly = ShapeRoundModel(shape: { _ in round }, brief: { _ in "Brief" })
        await draftOnly.start(Self.request)
        #expect(draftOnly.canUseBrief)
        #expect(await draftOnly.useBrief([]) == "Brief")
    }

    @Test func supersededRoundAndLateFailureCannotReplaceTheCurrentRound() async throws {
        var pending: [CheckedContinuation<ShapeRound, any Error>] = []
        let model = ShapeRoundModel(shape: { _ in
            try await withCheckedThrowingContinuation { pending.append($0) }
        }, brief: { _ in "Brief" })
        let first = Task { await model.start(Self.request) }
        try await eventually { pending.count == 1 }
        model.discard()
        let second = Task { await model.start(Self.request) }
        try await eventually { pending.count == 2 }
        pending[1].resume(returning: Self.round("New"))
        await second.value
        pending[0].resume(throwing: ComposeShapeError.failed("timeout"))
        await first.value
        #expect(model.round?.draft.problem == "New")
        #expect(model.errorKey == nil)
        #expect(!model.running)
    }

    @Test func discardAndTeardownDropBufferedResults() async throws {
        for teardown in [false, true] {
            var pending: CheckedContinuation<ShapeRound, any Error>?
            let model = ShapeRoundModel(shape: { _ in
                try await withCheckedThrowingContinuation { pending = $0 }
            }, brief: { _ in "Brief" })
            let task = Task { await model.start(Self.request) }
            try await eventually { pending != nil }
            if teardown { model.teardown() } else { model.discard() }
            pending?.resume(returning: Self.round())
            await task.value
            #expect(model.round == nil)
            #expect(!model.running)
        }
    }

    @Test func allErrorSlugsUseExistingCopyAndComposeFailuresKeepTheRound() async {
        for slug in ["empty-prompt", "spawn-failed", "timeout", "unavailable", "future-slug"] {
            let model = ShapeRoundModel(shape: { _ in throw ComposeShapeError.failed(slug) }, brief: { _ in "" })
            await model.start(Self.request)
            let expected = slug == "future-slug" ? "timeout" : slug.replacingOccurrences(of: "-", with: "_")
            #expect(model.errorKey == "shape_err_\(expected)")
        }
        let model = ShapeRoundModel(shape: { _ in Self.round() }, brief: { _ in throw ShepherdError.badRequest("invalid round") })
        await model.start(Self.request)
        #expect(await model.useBrief([]) == nil)
        #expect(model.errorKey == "shape_err_compose")
        #expect(model.round != nil)
    }

    @Test func useBriefReplacesWholePromptAndContextChangesInvalidatePendingWork() async throws {
        var pending: CheckedContinuation<String, any Error>?
        var captured: ShapeRequest?
        let shape = ShapeRoundModel(shape: { request in captured = request; return Self.round() }, brief: { _ in
            try await withCheckedThrowingContinuation { pending = $0 }
        })
        let composer = ComposeModelTests.composer(shaping: shape)
        composer.repoPath = "/repo"; composer.prompt = "Rough prompt"
        await composer.startShaping()
        #expect(captured?.model == nil)
        let first = Task { await composer.useBrief([]) }
        try await eventually { pending != nil }
        pending?.resume(returning: "Whole brief")
        await first.value
        #expect(composer.prompt == "Whole brief")
        #expect(shape.round == nil)
        await composer.startShaping()
        pending = nil
        let stale = Task { await composer.useBrief([]) }
        try await eventually { pending != nil }
        composer.prompt = "New operator edit"
        pending?.resume(returning: "Stale brief")
        await stale.value
        #expect(composer.prompt == "New operator edit")
        for change in [{ composer.repoPath = "/other" }, { composer.provider = .codex },
                       { composer.model = "gpt-6-astra" },
                       { composer.setMode(.research) }] {
            await composer.startShaping()
            change()
            #expect(shape.round == nil)
        }
        composer.teardown()
    }

    /// #4226 (web #4224): an epic prompt is shaped too; the brief lands in the epic prompt and
    /// the mode stays Epic. Switching to Code drops the epic round like any mode change.
    @Test func epicModeShapesAndKeepsEpicWhenTheBriefLands() async throws {
        var captured: ShapeRequest?
        let shape = ShapeRoundModel(shape: { request in captured = request; return Self.round() },
                                    brief: { _ in "Epic brief" })
        let composer = ComposeModelTests.composer(shaping: shape)
        defer { composer.teardown() }
        composer.repoPath = "/repo"; composer.prompt = "Rough epic"
        composer.setMode(.epic)
        #expect(composer.shapingOffered && composer.shapeBlocker == nil)
        await composer.startShaping()
        #expect(captured?.prompt == "Rough epic" && shape.round != nil)
        await composer.useBrief([])
        #expect(composer.prompt == "Epic brief" && composer.mode == .epic && composer.epicAuthoring)
        await composer.startShaping()
        composer.setMode(.code)
        #expect(shape.round == nil)
    }

    @Test func waitPhasesCountTowardTheServerDeadlineWithoutInventingProgress() {
        #expect(ShapeProgress.wait(0) == .reading)
        #expect(ShapeProgress.wait(44.9) == .reading)
        #expect(ShapeProgress.wait(45) == .long)
        #expect(ShapeProgress.wait(149.9) == .long)
        #expect(ShapeProgress.wait(150) == .closing)
        #expect(ShapeProgress.wait(400) == .closing)
        #expect(ShapeProgress.remaining(170) == 10)
        #expect(ShapeProgress.remaining(400) == 0)
        #expect(ShapeProgress.minuteSecond(65.7) == "1:05")
        #expect(ShapeProgress.clock(65) == "1:05")
        #expect(ShapeProgress.clock(155) == L.t("shape_clock_remaining", "0:25"))
        #expect(Set([ShapeWait.reading, .long, .closing].map(ShapeProgress.waitCopy)).count == 3)
    }

    @Test func tipsAdvanceEverySevenSecondsAndPageBothWays() {
        #expect(ShapeProgress.tipIndex(0, offset: 0) == 0)
        #expect(ShapeProgress.tipIndex(6.9, offset: 0) == 0)
        #expect(ShapeProgress.tipIndex(7, offset: 0) == 1)
        #expect(ShapeProgress.tipIndex(28, offset: 0) == 0)
        #expect(ShapeProgress.tipIndex(0, offset: -1) == 3)
        #expect(ShapeProgress.tipIndex(0, offset: -9) == 3)
        #expect(ShapeProgress.tipIndex(7, offset: 2) == 3)
        #expect(Set((0..<ShapeProgress.tipCount).map(ShapeProgress.tip)).count == ShapeProgress.tipCount)
        #expect(ShapeProgress.tip(3).contains("3"))
    }

    @Test func roundKeepsItsStartEngineAndClockUntilDiscarded() async throws {
        var pending: CheckedContinuation<ShapeRound, any Error>?
        let shape = ShapeRoundModel(shape: { _ in try await withCheckedThrowingContinuation { pending = $0 } },
                                    brief: { _ in "Brief" })
        let composer = ComposeModelTests.composer(shaping: shape)
        defer { composer.teardown() }
        composer.repoPath = "/repo"; composer.prompt = "Rough prompt"
        composer.provider = .codex; composer.model = "codex-latest-sol"
        let label = ShapeProgress.engineLabel(provider: .codex, model: "codex-latest-sol")
        #expect(label == "\(L.t("agent_provider_codex")) · \(L.t("model_configured_codex_sol_latest"))")
        let task = Task { await composer.startShaping() }
        try await eventually { pending != nil }
        #expect(shape.running)
        #expect(shape.startedAt != nil)
        #expect(shape.engineLabel == label)
        pending?.resume(returning: Self.round())
        await task.value
        #expect(shape.startedAt == nil)
        #expect(shape.engineLabel == label)
        // A picker change ends the round; nothing keeps ticking or claims the old engine.
        composer.model = "codex-latest-luna"
        #expect(!shape.visible)
        #expect(shape.engineLabel.isEmpty)
        #expect(shape.startedAt == nil)
        let explanation = ShapeProgress.engineExplanation(label)
        #expect(explanation.summary.contains(label))
        #expect(explanation.sections.count == 4)
    }

    @Test func onlyRoundsThatNeverCameBackOfferRetryAndPlainStart() async {
        for (slug, recoverable) in [("timeout", true), ("spawn-failed", true), ("future-slug", true),
                                    ("unavailable", false), ("empty-prompt", false)] {
            let model = ShapeRoundModel(shape: { _ in throw ComposeShapeError.failed(slug) }, brief: { _ in "" })
            await model.start(Self.request, engine: "Claude Code · default")
            #expect(model.errorRecoverable == recoverable)
            #expect(model.engineLabel == "Claude Code · default")
            #expect(!model.running && model.startedAt == nil)
        }
        let compose = ShapeRoundModel(shape: { _ in Self.round() }, brief: { _ in throw ShepherdError.badRequest("x") })
        await compose.start(Self.request)
        _ = await compose.useBrief([])
        #expect(!compose.errorRecoverable)
    }

    private func eventually(_ condition: () -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(10)
        while ContinuousClock.now < deadline {
            if condition() { return }
            try await Task.sleep(for: .milliseconds(5))
        }
        #expect(condition())
    }
}
}
