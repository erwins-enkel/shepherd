import Foundation
import Observation
import ShepherdKit
import SwiftUI

public struct PlanTabWriter: Sendable {
    var review: @MainActor @Sendable (String) async throws -> PlanReviewResult
    /// Go with the refusal cause: session, hash of the shown plan (#4814), `skipEffortSwitch` (#3434).
    var go: @MainActor @Sendable (String, String, Bool) async throws -> PlanGoResult
    var quota: @MainActor @Sendable (String, Bool) async throws -> PlanQuotaResult

    init(review: @escaping @MainActor @Sendable (String) async throws -> PlanReviewResult,
         go: @escaping @MainActor @Sendable (String, String, Bool) async throws -> PlanGoResult,
         quota: @escaping @MainActor @Sendable (String, Bool) async throws -> PlanQuotaResult) {
        self.review = review; self.go = go; self.quota = quota
    }

    /// A writer whose Go only reports started / refused, with no effort-switch cause.
    init(review: @escaping @MainActor @Sendable (String) async throws -> PlanReviewResult,
         release: @escaping @MainActor @Sendable (String) async throws -> Bool,
         quota: @escaping @MainActor @Sendable (String, Bool) async throws -> PlanQuotaResult) {
        self.init(review: review, go: { id, _, _ in try await release(id) ? .started : .refused(nil) }, quota: quota)
    }

    /// Started-or-not view of `go`, for writers that know no cause. Read back, it names no plan, and
    /// the server refuses an empty hash.
    var release: @MainActor @Sendable (String) async throws -> Bool {
        get { { [go] id in try await go(id, "", false) == .started } }
        set { go = { id, _, _ in try await newValue(id) ? .started : .refused(nil) } }
    }

    var plan: (@MainActor @Sendable (String) async throws -> PlanSnapshot?)?

    public static func live(_ client: ShepherdClient, host: String? = nil) -> Self {
        var writer = Self(review: { id in
            try await ShepherdClient.$expectedHost.withValue(host) { try await client.reviewPlan(sessionID: id) }
        }, go: { id, planHash, skip in
            try await ShepherdClient.$expectedHost.withValue(host) {
                try await client.goPlanGate(sessionID: id, planHash: planHash, skipEffortSwitch: skip)
            }
        }, quota: { id, resume in
            try await ShepherdClient.$expectedHost.withValue(host) {
                if resume { return try await client.resumePlanQuota(sessionID: id) }
                return try await client.dismissPlanQuota(sessionID: id)
            }
        })
        writer.plan = { id in
            try await ShepherdClient.$expectedHost.withValue(host) { try await client.sessionPlan(sessionID: id) }
        }
        return writer
    }
}

/// UI request state, scoped to one session and activation. Timers are cancellable;
/// generations also reject a late HTTP result after the tab disappears.
@Observable @MainActor
public final class PlanTabActions {
    public var session: Session {
        didSet { if session != oldValue { cancelConfirmation() } }
    }
    public let model: PlanModel
    private(set) var busy = false
    private(set) var awaitingReview = false
    public private(set) var outcome: StaticString?
    public private(set) var planUnavailable = false
    public private(set) var heldAtCap = false
    public private(set) var quotaBusy: Bool?
    public private(set) var quotaOutcome: StaticString?
    public private(set) var releaseNote: StaticString?
    /// The server refused Go because the live plan is not the one that was shown (#4814).
    private var planChanged = false
    /// A Go the server withheld (#3434): its 409 code bridges until the gate update carrying the
    /// same `effortSwitchError` arrives.
    public private(set) var goRefusal: PlanGoRefusal?
    public var confirming = false
    private var pendingGate: PlanGate?
    private var pendingHash: String?
    private var pendingSkipsEffortSwitch = false
    /// The plan the last Go was confirmed for. A retry needs no new question only for this one.
    private var confirmedHash: String?
    /// The plan the operator has in front of them: the first one shown, then each one they opened
    /// through the notice (`readCurrent`).
    private var readHash: String?
    private let writer: PlanTabWriter
    private let isCurrent: @MainActor () -> Bool
    private let sleep: @MainActor (Duration) async throws -> Void
    private var generation = 0
    #if os(iOS)
    private var presentationGeneration = 0

    /// Hide presentation feedback without releasing an outstanding HTTP request's lock.
    public func invalidatePresentationForIOS() {
        presentationGeneration &+= 1
        bridgeTask?.cancel()
        outcomeTask?.cancel()
        bridgeTask = nil
        outcomeTask = nil
        outcome = nil
        awaitingReview = false
        quotaOutcome = nil
        releaseNote = nil
        planChanged = false
        cancelConfirmation()
    }
    #endif
    private var bridgeTask: Task<Void, Never>?
    private var outcomeTask: Task<Void, Never>?

    public init(session: Session, model: PlanModel, writer: PlanTabWriter,
         isCurrent: @escaping @MainActor () -> Bool = { true },
         sleep: (@MainActor (Duration) async throws -> Void)? = nil) {
        self.session = session
        self.model = model
        self.writer = writer
        self.isCurrent = isCurrent
        // Not a default argument: an async closure there is compiled into every client too, and the
        // linker can pair one copy with another's frame size. That aborts with "freed pointer was not
        // the last allocation" (swiftlang/swift#92017).
        if let sleep {
            self.sleep = sleep
        } else {
            self.sleep = { try await Task.sleep(for: $0) }
        }
    }

    private var read: PlanVersion.Read?
    private var readSequence = 0

    /// What the views show and Go releases are one value, so Go can never start unread text.
    public var shown: PlanVersion {
        // A writer that can't read the live plan leaves nothing to wait for.
        let latest = writer.plan == nil ? PlanVersion.Read(gateHash: gate?.planHash, result: .missing) : read
        return .shown(session: effectiveSession, gate: gate, read: latest)
    }

    /// Another text arrived in the open tab. Go waits until it is read (#4814).
    public var unread: Bool {
        guard canRelease, let hash = shown.hash, let readHash else { return false }
        return hash != readHash
    }
    /// Go has no text the operator has read.
    public var holdsGo: Bool { unread || shown.hash == nil }

    /// The tab opens: nobody is reading an earlier text, so the next one shown counts as the first.
    public func opened() {
        read = nil
        readHash = nil
    }

    public func readCurrent() {
        guard let hash = shown.hash else { return }
        readHash = hash
        planChanged = false
    }

    /// Changes whenever the live plan has to be read again.
    public struct ReadKey: Hashable { let reads: Bool, gateHash: String?, liveHash: String? }
    public var readKey: ReadKey {
        .init(reads: PlanVersion.readsLive(session: effectiveSession, gate: gate),
              gateHash: gate?.planHash, liveHash: gate?.livePlanHash)
    }

    /// Reads the live plan. The last read stays on screen until the newest one is in.
    public func loadPlan() async {
        guard readKey.reads, let fetch = writer.plan else { return }
        readSequence &+= 1
        let mine = readSequence
        let gateHash = gate?.planHash
        let result: PlanVersion.Read.Result
        do {
            if let plan = try await fetch(session.id) { result = .loaded(plan) } else { result = .missing }
        } catch { result = .failed }
        guard mine == readSequence, !Task.isCancelled else { return }
        read = .init(gateHash: gateHash, result: result)
        reconcile()
    }

    /// What to say when there is no text to show.
    public var emptyPlanKey: StaticString {
        guard readKey.reads, gate == nil || shown.live == .loading else { return "planpanel_empty" }
        switch shown.live {
        case .loading: return "planpanel_draft_loading"
        case .failed: return "planpanel_draft_load_failed"
        case .missing, .loaded: return "planpanel_empty"
        }
    }

    /// The gate, with `livePlanHash` as fresh as the read.
    private var freshGate: PlanGate? {
        guard var value = gate else { return nil }
        if shown.live == .loaded { value.livePlanHash = shown.hash }
        return value
    }
    /// The plan was edited after its approval, whether or not its current text could be read.
    public var edited: Bool { PlanGateChip.edited(freshGate) }
    /// What to say about a plan that is not the one the operator read.
    public var planNote: StaticString? {
        let changed = planChanged || unread
        if shown.live == .failed, edited || changed { return "planpanel_current_failed" }
        return changed ? "planpanel_plan_changed" : nil
    }

    public var gate: PlanGate? { model.gates[session.id] }
    public var reviewing: Bool { model.reviewing.contains(session.id) }
    var effectiveSession: Session {
        var value = session
        if model.releasedGates.contains(session.id) { value.planPhase = .init(known: .executing) }
        return value
    }
    public var inFlight: Bool { busy || reviewing || awaitingReview }
    public var chip: PlanGateChip { .chip(session: effectiveSession, gate: gate, reviewing: reviewing) }
    public var canReview: Bool { PlanGateChip.canOfferPlanReview(session: effectiveSession, gate: gate) }
    public var reviewBlock: PlanReviewBlockReason? {
        PlanGateChip.canTriggerPlanReview(session: effectiveSession, gate: freshGate, reviewing: inFlight)
    }
    public var canRelease: Bool { model.canRelease(session) }
    public var stalled: Bool {
        PlanGateChip.canShowPlanStallActions(session: effectiveSession, gate: gate, reviewing: inFlight)
    }
    public var answerContext: QuestionAnswerContext? {
        effectiveSession.planPhase?.known == .planning
            ? .init(sessionID: session.id, locked: inFlight || quotaBusy != nil) : nil
    }
    public var confirmationMessage: String { L.t("planpanel_native_go_confirm", session.name) }
    /// The effort-switch notice to show, if any (#3434).
    public var effortSwitch: EffortSwitchState? {
        EffortSwitchState.resolve(session: effectiveSession, gate: gate, localCode: goRefusal)
    }

    public func reconcile() {
        if reviewing {
            bridgeTask?.cancel()
            awaitingReview = false
            setOutcome(nil)
            planUnavailable = false
            quotaOutcome = nil
        }
        if gate != nil || !canReview { planUnavailable = false }
        if gate?.approved != false || (gate?.round ?? 0) < (gate?.cap ?? 0) { heldAtCap = false }
        if readHash == nil { readHash = shown.hash }
        // An open question is about the text that was on screen when it was asked.
        if !canRelease || pendingGate != gate || pendingHash != shown.hash { cancelConfirmation() }
    }

    public func review() async {
        guard isCurrent(), canReview, reviewBlock == nil, !inFlight, quotaBusy == nil else { return }
        let mine = generation
        #if os(iOS)
        let presentation = presentationGeneration
        #endif
        busy = true
        setOutcome(nil)
        planUnavailable = false
        defer { if mine == generation { busy = false } }
        do {
            let result = try await writer.review(session.id)
            #if os(iOS)
            guard presentation == presentationGeneration else { return }
            #endif
            guard valid(mine) else { return }
            switch result.status.known {
            case .started, .startedAtCap:
                heldAtCap = result.status.known == .startedAtCap
                if !reviewing { startBridge() }
            case .planUnavailable: if !reviewing { planUnavailable = true }
            case .skipped: if !reviewing { setOutcome("planpanel_review_nothing_to_review") }
            case .errorWorktree: setOutcome("planpanel_review_failed_worktree")
            case .errorAuth: setOutcome("planpanel_review_failed_auth")
            case .errorSpawn, nil: setOutcome("planpanel_review_failed_spawn")
            }
            reconcile()
        } catch {
            #if os(iOS)
            guard presentation == presentationGeneration else { return }
            #endif
            guard valid(mine) else { return }
            setOutcome("planpanel_review_failed_spawn")
            reconcile()
        }
    }

    public func requestConfirmation() { requestConfirmation(skipEffortSwitch: false) }

    private func requestConfirmation(skipEffortSwitch: Bool) {
        guard isCurrent(), canRelease, !holdsGo, !inFlight, quotaBusy == nil else { return }
        pendingGate = gate
        pendingHash = shown.hash
        pendingSkipsEffortSwitch = skipEffortSwitch
        confirming = true
    }

    public func cancelConfirmation() { confirming = false; pendingGate = nil; pendingHash = nil }

    public func release() async {
        let consent = pendingGate
        let planHash = pendingHash
        let skipEffortSwitch = pendingSkipsEffortSwitch
        cancelConfirmation()
        guard isCurrent(), let consent, consent == gate, let planHash, planHash == shown.hash, canRelease,
              !inFlight, quotaBusy == nil else { return }
        confirmedHash = planHash
        await go(planHash: planHash, skipEffortSwitch: skipEffortSwitch)
    }

    /// The withheld notice's two ways out (#3434): Retry Go, or Go at planning effort via
    /// `skipEffortSwitch`. No second confirmation for the plan the original Go was confirmed for; any
    /// other text, once read, or a Go confirmed elsewhere, is asked about first (#4814).
    public func retryWithheldGo(skipEffortSwitch: Bool) async {
        guard isCurrent(), effortSwitch?.isWithheld == true, canRelease, !unread, let planHash = shown.hash,
              !inFlight, quotaBusy == nil else { return }
        guard planHash == confirmedHash else {
            requestConfirmation(skipEffortSwitch: skipEffortSwitch)
            return
        }
        await go(planHash: planHash, skipEffortSwitch: skipEffortSwitch)
    }

    private func go(planHash: String, skipEffortSwitch: Bool) async {
        let mine = generation
        #if os(iOS)
        let presentation = presentationGeneration
        #endif
        busy = true
        releaseNote = nil
        planChanged = false
        goRefusal = nil
        defer { if mine == generation { busy = false } }
        do {
            let result = try await writer.go(session.id, planHash, skipEffortSwitch)
            #if os(iOS)
            guard presentation == presentationGeneration else { return }
            #endif
            guard valid(mine) else { return }
            switch result {
            case .started: model.markReleased(session.id)
            case .planChanged:
                planChanged = true
                await loadPlan()
            case .refused(let code):
                goRefusal = code
                releaseNote = "planpanel_native_not_releasable"
            }
        } catch {
            #if os(iOS)
            guard presentation == presentationGeneration else { return }
            #endif
            guard valid(mine) else { return }
            releaseNote = "planpanel_native_go_failed"
        }
    }

    public func quota(resume: Bool) async {
        guard isCurrent(), stalled, !inFlight, quotaBusy == nil else { return }
        let mine = generation
        #if os(iOS)
        let presentation = presentationGeneration
        #endif
        quotaBusy = resume
        quotaOutcome = nil
        defer { if mine == generation { quotaBusy = nil } }
        do {
            let result = try await writer.quota(session.id, resume)
            #if os(iOS)
            guard presentation == presentationGeneration else { return }
            #endif
            guard valid(mine) else { return }
            switch result.status.known {
            case .resumed where resume, .dismissed where !resume:
                model.requestRefresh()
            case .unreachable: quotaOutcome = "planpanel_quota_unreachable"
            case .notStalled: quotaOutcome = "planpanel_quota_not_stalled"
            default: quotaOutcome = "planpanel_quota_failed"
            }
            reconcile()
        } catch {
            #if os(iOS)
            guard presentation == presentationGeneration else { return }
            #endif
            guard valid(mine) else { return }
            quotaOutcome = "planpanel_quota_failed"
            reconcile()
        }
    }

    public func teardown() {
        generation &+= 1
        readSequence &+= 1
        bridgeTask?.cancel()
        outcomeTask?.cancel()
        bridgeTask = nil
        outcomeTask = nil
        outcome = nil
        awaitingReview = false
        busy = false
        quotaBusy = nil
        cancelConfirmation()
    }

    private func valid(_ mine: Int) -> Bool { mine == generation && isCurrent() && !Task.isCancelled }

    private func startBridge() {
        bridgeTask?.cancel()
        awaitingReview = true
        let mine = generation
        bridgeTask = Task { [weak self, sleep] in
            do { try await sleep(.milliseconds(4_000)) } catch { return }
            guard let self, self.valid(mine) else { return }
            self.awaitingReview = false
        }
    }

    private func setOutcome(_ key: StaticString?) {
        outcomeTask?.cancel()
        outcome = key
        guard key != nil else { return }
        let mine = generation
        outcomeTask = Task { [weak self, sleep] in
            do { try await sleep(.milliseconds(6_000)) } catch { return }
            guard let self, self.valid(mine) else { return }
            self.outcome = nil
        }
    }
}

/// A live triple is authoritative only when its provider resolved to a CLI.
public enum PlanEnvironment {
    public static func reviewer(live: ReviewerEnv?, gate: PlanGate?) -> String {
        if let provider = live?.provider {
            return label(provider: provider.rawValue, model: live?.model, effort: live?.effort)
        }
        return label(provider: gate?.reviewerProvider?.rawValue, model: gate?.reviewerModel, effort: gate?.reviewerEffort)
    }

    public static func label(provider: String?, model: String?, effort: String?) -> String {
        guard let provider else {
            return [L.t("planpanel_env_unavailable"), model, effort].compactMap { $0 }.joined(separator: " · ")
        }
        let cli: String
        switch provider {
        case "claude": cli = L.t("agent_provider_claude")
        case "codex": cli = L.t("agent_provider_codex")
        default: cli = provider
        }
        return [cli, model ?? L.t("newtask_model_default"), effort ?? L.t("effort_default")].joined(separator: " · ")
    }
}
