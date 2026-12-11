import Foundation
import ShepherdKit

/// `ui/src/lib/components/viewport/pr-action-row.ts` and `pr-next-step.ts`: the merge row's
/// state, lock reason, fact line and next step. The iOS merge card (#3542) renders these; the
/// server stays the merge gate.
public enum MergeRowRules {
    /// Every kind but `ready` locks Merge and names its reason.
    public enum Kind: String, Sendable {
        case merging, draft, conflict, behind, ciFailed, ciRunning, noChecks, protected, reviewing, reviewFailed, ready, merged
    }

    public enum Tone: String, Sendable { case ok, pending, fail }

    public struct Fact: Equatable, Sendable {
        public enum ID: String, Sendable { case ci, critic, base, conflicts }
        public let id: ID
        public let tone: Tone
        public let text: String
        /// `FACT_GLYPH`: the text carries the meaning, the glyph only reinforces it.
        public var glyph: String {
            switch tone { case .ok: "✓"; case .pending: "◌"; case .fail: "✗" }
        }
    }

    /// The row exists while the PR is open, or merged and the session still stands (#3718:
    /// its one action is Stilllegen).
    public static func visible(_ git: GitState?) -> Bool {
        (git?.state.known == .open || git?.state.known == .merged) && git?.number != nil
    }

    /// `prRowStatus`: merging wins, then draft/conflict/behind, then CI, then branch protection,
    /// then a running critic and a critic that failed technically on this head (#4324,
    /// `criticFailed`: that head is unreviewed, so it never reads as ready).
    /// Stricter than the merge gate elsewhere: any failing or pending check locks Merge here.
    public static func kind(_ git: GitState, merging: Bool, reviewing: Bool = false, criticFailed: Bool = false) -> Kind {
        if git.state.known == .merged { return .merged }
        if merging || git.inMergeQueue == true { return .merging }
        let block = HerdClassifier.prReadinessBlock(git)
        switch block {
        case .draft: return .draft
        case .conflict: return .conflict
        case .behind: return .behind
        case .blocked, nil: break
        }
        if git.checks.known == .failure { return .ciFailed }
        if git.checks.known == .pending { return .ciRunning }
        if awaitsChecks(git) { return .noChecks }
        if block == .blocked { return .protected }
        if reviewing { return .reviewing }
        return criticFailed ? .reviewFailed : .ready
    }

    /// `criticRetry` (#4049): a technically failed critic's automatic same-head retry, as the
    /// server scheduled it. `at` is the next attempt (nil = none scheduled); `attempt`/`cap` are
    /// the failures so far and the budget. The client never schedules a retry itself.
    public struct CriticRetry: Equatable, Sendable {
        public let at: Date?
        public let attempt: Int
        public let cap: Int
    }

    /// The retry state of a technical critic failure on the current head, or nil when there is
    /// none — an error on another head does not count. Older servers send neither `errorRound`
    /// nor `autoRetryAt`: the failure still counts, with no retry known.
    public static func criticRetry(_ verdict: ReviewVerdict?, headSha: String?) -> CriticRetry? {
        guard let verdict, verdict.decision.known == .error, let headSha, !headSha.isEmpty,
              verdict.headSha == headSha else { return nil }
        return .init(at: verdict.autoRetryAt.map { Date(timeIntervalSince1970: Double($0) / 1000) },
                     attempt: verdict.errorRound ?? 0, cap: verdict.addressCap)
    }

    /// `awaitsChecks` (#3831): a GitHub PR in a repo with PR CI that reports no checks at all —
    /// CI has not started, skipped this PR, or failed before creating a job. Not ready: the merge
    /// train holds it too. A repo without PR CI (`noCi`), Gitea and local forges keep `none` as
    /// "no CI".
    public static func awaitsChecks(_ git: GitState) -> Bool {
        git.checks.known == ChecksStateKnown.none && git.kind?.known == .github && git.noCi != true
    }

    /// `mergeBlockedText`: why Merge is locked, or nil when it is free.
    public static func blockedText(_ kind: Kind) -> String? {
        switch kind {
        case .merging: L.t("gitrail_merge_blocked_busy")
        case .draft: L.t("gitrail_merge_blocked_draft")
        case .conflict: L.t("gitrail_merge_blocked_conflict")
        case .behind: L.t("gitrail_merge_blocked_behind")
        case .ciFailed: L.t("gitrail_merge_blocked_checks")
        case .ciRunning: L.t("gitrail_merge_blocked_pending")
        case .noChecks: L.t("gitrail_merge_blocked_no_checks")
        case .protected: L.t("gitrail_merge_blocked_protected")
        case .reviewing: L.t("gitrail_merge_blocked_reviewing")
        case .reviewFailed: L.t("gitrail_merge_blocked_review_failed")
        case .ready, .merged: nil
        }
    }

    /// `prRowLabel`. `base` names the branch a `behind` PR trails.
    public static func label(_ kind: Kind, base: String) -> String {
        switch kind {
        case .merging: L.t("prrow_merging")
        case .draft: L.t("prrow_state_draft")
        case .conflict: L.t("prrow_state_conflict")
        case .behind: L.t("prrow_state_behind", base)
        case .ciFailed: L.t("prrow_state_ci_failed")
        case .ciRunning: L.t("prrow_state_ci_running")
        case .noChecks: L.t("prrow_state_no_checks")
        case .protected: L.t("prrow_state_protected")
        case .reviewing: L.t("prrow_state_reviewing")
        case .reviewFailed: L.t("prrow_state_review_failed")
        case .ready: L.t("gitrail_ready_to_merge")
        case .merged: L.t("prrow_state_merged")
        }
    }

    /// `prRowFacts`, in reading order: CI · critic · base · conflicts. A fact the host did not
    /// measure is left out rather than guessed. Without a verdict or a running review the
    /// critic fact is left out too: iOS does not know whether the repo runs the critic.
    public static func facts(_ git: GitState, verdict: ReviewVerdict?, reviewing: Bool, base: String) -> [Fact] {
        if git.state.known == .merged { return [] }
        let retry = criticRetry(verdict, headSha: git.headSha)
        return [ciFact(git), criticFact(verdict, reviewing: reviewing, retry: retry), baseFact(git, base: base), conflictFact(git)]
            .compactMap { $0 }
    }

    /// `checksCleared` (src/checks-gate.ts): CI green, or no CI to wait on.
    public static func checksCleared(_ git: GitState) -> Bool {
        git.checks.known == .success || (git.noCi == true && git.checks.known == ChecksStateKnown.none)
    }

    // MARK: Next step (#3718, web #3541)

    /// The one action the card offers in its main slot.
    public enum NextAction: String, Sendable { case merge, fixCI, rebase, decommission }

    /// `button` is live; `locked` keeps the button with a reason; `passive` is a hint instead
    /// of a button (autopilot owns the step).
    public enum NextMode: String, Sendable { case button, locked, passive }

    public struct NextStep: Equatable, Sendable {
        public let action: NextAction
        public let mode: NextMode
        /// Why the step is locked, or the passive hint's text. Nil for a live button.
        public let reason: String?
    }

    /// `prNextStep`. `autopilot` is the session's effective autopilot (it already owns red CI
    /// and rebases); `criticReviewing` holds the CI steer, whose failure the critic's findings
    /// steer may carry (#3426).
    public static func nextStep(_ kind: Kind, autopilot: Bool, criticReviewing: Bool, live: Bool) -> NextStep {
        switch kind {
        case .merged: return .init(action: .decommission, mode: .button, reason: nil)
        case .ciFailed:
            if autopilot { return .init(action: .fixCI, mode: .passive, reason: L.t("prrow_passive_ci")) }
            if criticReviewing { return .init(action: .fixCI, mode: .locked, reason: L.t("prrow_locked_critic")) }
            if !live { return .init(action: .fixCI, mode: .locked, reason: L.t("prrow_locked_not_live")) }
            return .init(action: .fixCI, mode: .button, reason: nil)
        case .behind, .conflict:
            if autopilot { return .init(action: .rebase, mode: .passive, reason: L.t("prrow_passive_rebase")) }
            if !live { return .init(action: .rebase, mode: .locked, reason: L.t("prrow_locked_not_live")) }
            return .init(action: .rebase, mode: .button, reason: nil)
        default: return .init(action: .merge, mode: .button, reason: nil)
        }
    }

    /// `agentLive`: a steerable agent is a non-terminal session whose agent runs. `alive` is the
    /// herd's swept liveness; unknown counts as live, a swept husk or strand does not. `done`
    /// means "turn finished", not "agent gone" (#3854): it counts only with confirmed liveness.
    /// Resuming a dead agent stays on the Resume path; a steer never revives it.
    public static func agentLive(_ session: Session, alive: Bool?) -> Bool {
        guard session.terminal != true, alive != false else { return false }
        switch session.status.known {
        case .running, .idle, .blocked: return true
        case .done: return alive == true
        default: return false
        }
    }

    /// The text the main-slot steer sends, or nil for actions that send nothing. Typed into the
    /// PTY, so fixed English like the server's CI steers.
    public static func steer(_ action: NextAction, git: GitState, base: String) -> String? {
        switch action {
        case .fixCI: ciFixSteer(git)
        case .rebase: rebaseSteer(base: base, conflict: isConflicting(git))
        case .merge, .decommission: nil
        }
    }

    /// `ciFixSteer`. The native contract carries no per-job data, so the failing checks are
    /// always `failingChecks`' pointer to `gh pr checks`, as on the web without jobs.
    public static func ciFixSteer(_ git: GitState) -> String {
        let pr = git.number.map { " \($0)" } ?? ""
        let head = "PR #\(git.number.map(String.init) ?? "?") (head \(String((git.headSha ?? "").prefix(7))))"
        return "Shepherd: CI is failing on \(head): run `gh pr checks\(pr)` once for the failing checks. Read the logs with "
            + "`gh run view <run-id> --log-failed`, fix the root cause, rebase onto your PR's base and push. "
            + "Don't watch the new run — Shepherd steers you when it finishes."
    }

    /// `rebaseSteer`; a conflict also names the resolution.
    public static func rebaseSteer(base: String, conflict: Bool) -> String {
        "Shepherd: your PR is \(conflict ? "in conflict with" : "behind") \(base). Fetch origin and "
            + "rebase your branch onto origin/\(base) (never merge it in)"
            + "\(conflict ? ", resolve the conflicts" : "") and push with --force-with-lease."
    }

    /// `logsHref`: the first failing job's link — for a CI run that failed before any job
    /// (`startupFailure`, #3831) that is the run itself — else the PR's checks tab.
    public static func logsURL(_ git: GitState) -> URL? {
        if let job = (git.jobs ?? []).first(where: { $0.state.known == .failure && safeURL($0.url) != nil }) {
            return safeURL(job.url)
        }
        guard let url = safeURL(git.url) else { return nil }
        var path = url.absoluteString
        while path.hasSuffix("/") { path.removeLast() }
        return URL(string: path + "/checks")
    }

    private static func safeURL(_ raw: String?) -> URL? {
        guard let raw, let url = URL(string: raw), url.scheme == "https" || url.scheme == "http" else { return nil }
        return url
    }

    /// pr-conflict.ts `isConflicting`: dirty, or mergeable:false on a non-draft.
    private static func isConflicting(_ git: GitState) -> Bool {
        git.mergeStateStatus?.known == .dirty || (git.mergeable == false && git.isDraft != true)
    }

    private static func measuredClean(_ git: GitState) -> Bool {
        switch git.mergeStateStatus?.known {
        case .clean, .unstable, .hasHooks: true
        default: false
        }
    }

    private static func ciFact(_ git: GitState) -> Fact {
        switch git.checks.known {
        case .success: .init(id: .ci, tone: .ok, text: L.t("prrow_fact_ci_passing"))
        case .failure: .init(id: .ci, tone: .fail, text: L.t("prrow_fact_ci_failed"))
        case .pending: .init(id: .ci, tone: .pending, text: L.t("prrow_fact_ci_running"))
        default: .init(id: .ci, tone: .pending,
                       text: L.t(awaitsChecks(git) ? "prrow_fact_ci_no_checks" : "prrow_fact_ci_none"))
        }
    }

    private static func criticFact(_ verdict: ReviewVerdict?, reviewing: Bool, retry: CriticRetry?) -> Fact? {
        if reviewing { return .init(id: .critic, tone: .pending, text: L.t("prrow_fact_critic_reviewing")) }
        guard let verdict else { return nil }
        switch verdict.decision.known {
        case .commented: return .init(id: .critic, tone: .ok, text: L.t("prrow_fact_critic_reviewed"))
        case .changesRequested: return .init(id: .critic, tone: .fail, text: L.t("prrow_fact_critic_changes"))
        default: return .init(id: .critic, tone: .fail, text: criticErrorText(retry))
        }
    }

    /// `criticErrorText`: a scheduled retry names its time and attempt; a spent budget says so.
    static func criticErrorText(_ retry: CriticRetry?) -> String {
        if let retry, let at = retry.at {
            return L.t("prrow_fact_critic_error_retry", at.formatted(date: .omitted, time: .shortened),
                       String(retry.attempt), String(retry.cap))
        }
        if let retry, retry.attempt >= retry.cap { return L.t("prrow_fact_critic_error_exhausted") }
        return L.t("prrow_fact_critic_error")
    }

    private static func baseFact(_ git: GitState, base: String) -> Fact? {
        if git.mergeStateStatus?.known == .behind {
            return .init(id: .base, tone: .fail, text: L.t("prrow_fact_base_behind", base))
        }
        return measuredClean(git) ? .init(id: .base, tone: .ok, text: L.t("prrow_fact_base_current", base)) : nil
    }

    private static func conflictFact(_ git: GitState) -> Fact? {
        if isConflicting(git) {
            return .init(id: .conflicts, tone: .fail, text: L.t("prrow_fact_conflicts"))
        }
        return git.mergeable == true || measuredClean(git)
            ? .init(id: .conflicts, tone: .ok, text: L.t("prrow_fact_no_conflicts")) : nil
    }
}
