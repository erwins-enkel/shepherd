import Foundation
import ShepherdKit
import Testing
@testable import ShepherdAppCore

extension CoreSeamTests {
@MainActor @Suite struct PromptCoachTests {
    private let text = "Change the cache function to use Redis for every request"

    @MainActor private final class Gate {
        var waits: [CheckedContinuation<Void, Never>] = []
        func wait() async { await withCheckedContinuation { waits.append($0) } }
        func release() { let pending = waits; waits = []; for waiter in pending { waiter.resume() } }
    }

    private func until(_ condition: () -> Bool) async throws {
        let deadline = ContinuousClock.now.advanced(by: .seconds(10))
        while !condition(), ContinuousClock.now < deadline { await Task.yield() }
        try #require(condition())
    }

    @Test func verdictRecognizesStylesAndCanonicalMissingWithoutInventingCompleteness() throws {
        func verdict(_ style: String, _ missing: [String]) throws -> Components.Schemas.ShapeVerdict {
            let data = try JSONSerialization.data(withJSONObject: ["style": style, "missing": missing])
            return try JSONDecoder().decode(Components.Schemas.ShapeVerdict.self, from: data)
        }
        #expect(ShapeVerdictCopy.style(nil) == nil)
        #expect(ShapeVerdictCopy.missingLine(nil) == nil)
        #expect(ShapeVerdictCopy.style(try verdict("future", [])) == nil)
        #expect(ShapeVerdictCopy.style(try verdict("prescribing", [])) == .prescribing)
        #expect(ShapeVerdictCopy.style(try verdict("describing", [])) == .describing)
        let mixed = try verdict("prescribing", ["acceptance", "future", "symptom", "outcome", "symptom"])
        #expect(ShapeVerdictCopy.missing(mixed) == [.symptom, .outcome, .acceptance])
        #expect(ShapeVerdictCopy.missingLine(mixed) == L.t("shape_verdict_missing", [L.t("shape_verdict_missing_symptom"), L.t("shape_verdict_missing_outcome"), L.t("shape_verdict_missing_acceptance")].joined(separator: " · ")))
        #expect(ShapeVerdictCopy.missingLine(try verdict("describing", [])) == L.t("shape_verdict_complete"))
        #expect(ShapeVerdictCopy.missingLine(try verdict("describing", ["future"])) == nil)
        #expect(ShapeVerdictCopy.explanation.sections.count == 3)
        #expect(PromptCoachModel.explanation.sections.count == 3)
    }

    @Test func debounceCoalescesEditsAndCachesSettledTrimmedText() async throws {
        let gate = Gate()
        var requests: [String] = []
        let coach = PromptCoachModel(hint: { requests.append($0); return true }, sleep: { duration in
            #expect(duration == .milliseconds(1500)); await gate.wait()
        })
        defer { coach.teardown(); gate.release() }
        coach.update(prompt: " \n" + String(repeating: "x", count: 39) + " ", applies: true)
        #expect(gate.waits.isEmpty && requests.isEmpty)
        coach.update(prompt: text, applies: true)
        try await until { gate.waits.count == 1 }
        coach.update(prompt: text + " now", applies: true)
        try await until { gate.waits.count == 2 }
        gate.release()
        try await until { coach.visible }
        #expect(requests == [text + " now"])
        coach.update(prompt: "  " + text + " now\n", applies: true)
        #expect(coach.visible)
        #expect(requests.count == 1)
        #expect(gate.waits.isEmpty)
    }

    @Test func staleAnswersAndTeardownCannotRestoreAHint() async throws {
        let response = Gate()
        var calls = 0, completions = 0
        let coach = PromptCoachModel(hint: { _ in calls += 1; await response.wait(); completions += 1; return true }, sleep: { _ in })
        defer { coach.teardown(); response.release() }
        coach.update(prompt: text, applies: true)
        try await until { calls == 1 }
        coach.update(prompt: "short", applies: true)
        response.release()
        try await until { completions == 1 }
        // The answer belongs to the short-lived text, not to what the field holds now…
        #expect(!coach.visible)
        // …and returning to that text shows it without asking again.
        coach.update(prompt: text, applies: true)
        #expect(coach.visible && calls == 1)
        coach.update(prompt: text + " again", applies: true)
        try await until { calls == 2 }
        coach.teardown()
        response.release()
        try await until { completions == 2 }
        #expect(!coach.visible)
    }

    @Test func availabilityHidesHintsAndFalseAnswersAreCached() async throws {
        var requests = 0
        let coach = PromptCoachModel(hint: { _ in requests += 1; return true }, sleep: { _ in })
        defer { coach.teardown() }
        coach.update(prompt: text, applies: false)
        #expect(requests == 0 && !coach.visible)
        coach.update(prompt: text, applies: true)
        try await until { coach.visible }
        coach.update(prompt: text, applies: false)
        #expect(!coach.visible)
        coach.update(prompt: text, applies: true)
        #expect(coach.visible && requests == 1)
        let negative = PromptCoachModel(hint: { _ in requests += 1; return false }, sleep: { _ in })
        defer { negative.teardown() }
        negative.update(prompt: text, applies: true)
        try await until { requests == 2 }
        await Task.yield()
        negative.update(prompt: text, applies: false)
        negative.update(prompt: text, applies: true)
        #expect(!negative.visible && requests == 2)
    }

    @Test func composeAvailabilityFollowsShapeRulesAndNeverChangesPrompt() async throws {
        let coach = PromptCoachModel(hint: { _ in true }, sleep: { _ in })
        let round = ShapeRoundModel(shape: { _ in
            try JSONDecoder().decode(ShapeRound.self, from: Data(#"{"draft":{"problem":"p","outcome":"o","constraints":[],"nonGoals":[]},"block":{"type":"question-form","id":"q","questions":[]}}"#.utf8))
        }, brief: { _ in "brief" })
        let model = ComposeModelTests.composer(shaping: round, coaching: coach)
        defer { model.teardown() }
        model.prompt = text
        model.promptCoachChanged()
        #expect(!model.promptCoachKey.applies && !coach.visible)
        model.repoPath = "/repo"
        model.promptCoachChanged()
        try await until { coach.visible }
        for mode in [ComposeMode.research, .plain] {
            model.setMode(mode)
            model.promptCoachChanged()
            #expect(!model.promptCoachKey.applies && !coach.visible)
        }
        // Epic mode offers Shape (#4226), so the hint that points at it applies there too.
        model.setMode(.epic)
        model.promptCoachChanged()
        #expect(model.promptCoachKey.applies && coach.visible)
        model.setMode(.code)
        model.promptCoachChanged()
        #expect(coach.visible)
        model.repoPath = ""
        model.promptCoachChanged()
        #expect(!coach.visible)
        model.repoPath = "/repo"
        model.promptCoachChanged()
        #expect(coach.visible)
        await model.startShaping()
        model.promptCoachChanged()
        #expect(model.shaping.visible && !model.promptCoachKey.applies && !coach.visible)
        model.shaping.discard()
        model.promptCoachChanged()
        #expect(coach.visible)
        #expect(model.prompt == text)
        model.teardown()
        model.promptCoachChanged()
        #expect(!coach.visible)
        let inactive = ComposeModelTests.composer()
        defer { inactive.teardown() }
        inactive.repoPath = "/repo"; inactive.prompt = text
        inactive.promptCoachChanged()
        #expect(!inactive.coaching.visible)
    }
}
}
