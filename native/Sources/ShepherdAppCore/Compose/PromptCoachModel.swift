import Foundation
import Observation
import ShepherdKit

/// Passive, fail-open coaching. Only the iOS composer drives updates; it never edits the prompt.
@Observable @MainActor
public final class PromptCoachModel {
    public struct Input: Equatable {
        public let prompt: String
        public let applies: Bool
    }

    private var current = Input(prompt: "", applies: false)
    /// A settled trimmed prompt is judged at most once during this presentation, including failures.
    private var answers: [String: Bool] = [:]
    private var sequence: UInt64 = 0
    private var stopped = false
    @ObservationIgnored private var task: Task<Void, Never>?
    @ObservationIgnored private let hint: (String) async -> Bool
    @ObservationIgnored private let sleep: (Duration) async throws -> Void

    init(hint: @escaping (String) async -> Bool,
         sleep: @escaping (Duration) async throws -> Void = { try await Task.sleep(for: $0) }) {
        self.hint = hint
        self.sleep = sleep
    }

    convenience init(client: ShepherdClient) {
        self.init(hint: { await client.shapeHint(prompt: $0) })
    }

    public var visible: Bool { !stopped && current.applies && answers[current.prompt] == true }

    public func update(prompt: String, applies: Bool) {
        guard !stopped else { return }
        let text = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        let input = Input(prompt: text, applies: applies && text.count >= 40)
        guard current != input else { return }
        current = input
        sequence += 1
        task?.cancel()
        task = nil
        guard input.applies, answers[text] == nil else { return }
        let mine = sequence
        let sleep = sleep, hint = hint
        task = Task { [weak self] in
            do { try await sleep(.milliseconds(1500)) } catch { return }
            guard !Task.isCancelled, let self, self.sequence == mine, !self.stopped else { return }
            // Record the attempt before suspending so cancellation or a failed answer cannot retry it.
            self.answers[text] = false
            let answer = await hint(text)
            // Keyed by its own text, an answer cannot go stale: keep it even after an edit, so
            // returning to this prompt shows it without asking again.
            guard !self.stopped else { return }
            self.answers[text] = answer
            if self.sequence == mine { self.task = nil }
        }
    }

    public func teardown() {
        stopped = true
        sequence += 1
        task?.cancel()
        task = nil
    }

    public static var explanation: RemoteExplanation {
        RemoteExplanation(title: L.t("newtask_coach_tip_title"), summary: L.t("newtask_coach_tip_summary"), sections: [
            .init(label: L.t("newtask_coach_tip_why_label"), text: L.t("newtask_coach_tip_why")),
            .init(label: L.t("newtask_coach_tip_shape_label"), text: L.t("newtask_coach_tip_shape")),
            .init(label: L.t("newtask_coach_tip_cost_label"), text: L.t("newtask_coach_tip_cost")),
        ])
    }
}
