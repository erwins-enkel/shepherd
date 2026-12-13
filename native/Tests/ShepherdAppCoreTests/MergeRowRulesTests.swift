import Foundation
import Testing
import ShepherdKit
@testable import ShepherdAppCore
extension CoreSeamTests {
/// Mirrors ui/src/lib/components/viewport/pr-action-row.test.ts.
struct MergeRowRulesTests {
    func git(_ extra: [String: Any] = [:]) throws -> GitState {
        var payload: [String: Any] = ["state": "open", "checks": "success", "deployConfigured": false, "number": 7]
        payload.merge(extra) { $1 }
        return try JSONDecoder().decode(GitState.self, from: JSONSerialization.data(withJSONObject: payload))
    }
    func verdict(_ decision: String) throws -> ReviewVerdict {
        try JSONDecoder().decode(ReviewVerdict.self, from: JSONSerialization.data(withJSONObject:
            ["sessionId": "a", "headSha": "h", "decision": decision, "summary": "", "body": "", "findings": [],
             "addressRound": 0, "addressCap": 0, "finalRoundPending": false, "finalRoundTimeoutMs": 0, "updatedAt": 1]))
    }

    @Test func visibleOnlyForAnOpenNumberedPR() throws {
        #expect(MergeRowRules.visible(try git()))
        #expect(MergeRowRules.visible(try git(["state": "merged"])))
        #expect(!MergeRowRules.visible(try git(["state": "closed"])))
        #expect(!MergeRowRules.visible(try git(["number": NSNull()])))
        #expect(!MergeRowRules.visible(nil))
    }

    @Test func statePrecedenceMatchesTheWeb() throws {
        #expect(MergeRowRules.kind(try git(), merging: false) == .ready)
        #expect(MergeRowRules.kind(try git(["state": "merged", "checks": "failure"]), merging: true) == .merged)
        #expect(MergeRowRules.kind(try git(["checks": "failure", "isDraft": true]), merging: true) == .merging)
        #expect(MergeRowRules.kind(try git(["inMergeQueue": true]), merging: false) == .merging)
        #expect(MergeRowRules.kind(try git(["checks": "failure", "isDraft": true]), merging: false) == .draft)
        #expect(MergeRowRules.kind(try git(["checks": "failure", "mergeStateStatus": "dirty"]), merging: false) == .conflict)
        #expect(MergeRowRules.kind(try git(["checks": "pending", "mergeStateStatus": "behind"]), merging: false) == .behind)
        #expect(MergeRowRules.kind(try git(["checks": "failure", "mergeStateStatus": "blocked"]), merging: false) == .ciFailed)
        #expect(MergeRowRules.kind(try git(["checks": "pending", "mergeStateStatus": "blocked"]), merging: false) == .ciRunning)
        #expect(MergeRowRules.kind(try git(["mergeStateStatus": "blocked"]), merging: false) == .protected)
        // Strict lock: a failing non-required check GitHub reports as `unstable` still locks.
        #expect(MergeRowRules.kind(try git(["checks": "failure", "mergeStateStatus": "unstable"]), merging: false) == .ciFailed)
    }

    @Test func onlyReadyIsUnlockedAndEveryLockNamesItsReason() {
        let kinds: [MergeRowRules.Kind] = [.merging, .draft, .conflict, .behind, .ciFailed, .ciRunning, .protected]
        for kind in kinds {
            let text = MergeRowRules.blockedText(kind)
            #expect(text != nil && text?.hasPrefix("gitrail_") == false)
        }
        #expect(MergeRowRules.blockedText(.ready) == nil)
        #expect(MergeRowRules.blockedText(.merged) == nil)
        #expect(MergeRowRules.label(.merged, base: "main") == L.t("prrow_state_merged"))
        #expect(MergeRowRules.facts(try! git(["state": "merged"]), verdict: nil, reviewing: false, base: "main").isEmpty)
        #expect(MergeRowRules.blockedText(.ciRunning) == L.t("gitrail_merge_blocked_pending"))
        #expect(MergeRowRules.label(.behind, base: "main").contains("main"))
        #expect(MergeRowRules.label(.ready, base: "main") == L.t("gitrail_ready_to_merge"))
    }

    @Test func factsLeaveOutWhatWasNotMeasured() throws {
        let clean = MergeRowRules.facts(try git(["mergeStateStatus": "clean"]), verdict: try verdict("commented"),
            reviewing: false, base: "main")
        #expect(clean.map(\.id) == [.ci, .critic, .base, .conflicts])
        #expect(clean.allSatisfy { $0.tone == .ok })
        #expect(clean[2].text.contains("main"))
        let unknown = MergeRowRules.facts(try git(["checks": "none", "mergeStateStatus": "unknown"]), verdict: nil,
            reviewing: false, base: "main")
        #expect(unknown.map(\.id) == [.ci])
        #expect(unknown[0].tone == .pending)
        let behind = MergeRowRules.facts(try git(["mergeStateStatus": "behind", "mergeable": true]), verdict: try verdict("changes_requested"),
            reviewing: false, base: "develop")
        #expect(behind.map(\.tone) == [.ok, .fail, .fail, .ok])
        #expect(behind.map(\.glyph) == ["✓", "✗", "✗", "✓"])
        let reviewing = MergeRowRules.facts(try git(["mergeStateStatus": "dirty"]), verdict: try verdict("commented"),
            reviewing: true, base: "main")
        #expect(reviewing.map(\.id) == [.ci, .critic, .conflicts])
        #expect(reviewing[1].text == L.t("prrow_fact_critic_reviewing"))
        #expect(reviewing[2].tone == .fail)
        // A Gitea draft reports mergeable:false; that is not a conflict.
        #expect(MergeRowRules.facts(try git(["mergeable": false, "isDraft": true]), verdict: nil, reviewing: false, base: "main")
            .map(\.id) == [.ci])
    }

    @Test func checksClearedMatchesTheServer() throws {
        #expect(MergeRowRules.checksCleared(try git()))
        #expect(MergeRowRules.checksCleared(try git(["checks": "none", "noCi": true])))
        #expect(!MergeRowRules.checksCleared(try git(["checks": "none"])))
        #expect(!MergeRowRules.checksCleared(try git(["checks": "pending", "noCi": true])))
    }

    // Mirrors ui/src/lib/components/viewport/pr-next-step.test.ts.
    @Test func nextStepMatchesTheWeb() {
        typealias R = MergeRowRules
        let fix = R.nextStep(.ciFailed, autopilot: false, criticReviewing: false, live: true)
        #expect(fix == .init(action: .fixCI, mode: .button, reason: nil))
        #expect(R.nextStep(.ciFailed, autopilot: true, criticReviewing: true, live: false)
            == .init(action: .fixCI, mode: .passive, reason: L.t("prrow_passive_ci")))
        #expect(R.nextStep(.ciFailed, autopilot: false, criticReviewing: true, live: false)
            == .init(action: .fixCI, mode: .locked, reason: L.t("prrow_locked_critic")))
        #expect(R.nextStep(.ciFailed, autopilot: false, criticReviewing: false, live: false)
            == .init(action: .fixCI, mode: .locked, reason: L.t("prrow_locked_not_live")))
        for kind in [R.Kind.behind, .conflict] {
            #expect(R.nextStep(kind, autopilot: false, criticReviewing: true, live: true) == .init(action: .rebase, mode: .button, reason: nil))
            #expect(R.nextStep(kind, autopilot: true, criticReviewing: false, live: true)
                == .init(action: .rebase, mode: .passive, reason: L.t("prrow_passive_rebase")))
            #expect(R.nextStep(kind, autopilot: false, criticReviewing: false, live: false)
                == .init(action: .rebase, mode: .locked, reason: L.t("prrow_locked_not_live")))
        }
        #expect(R.nextStep(.merged, autopilot: true, criticReviewing: true, live: false) == .init(action: .decommission, mode: .button, reason: nil))
        for kind in [R.Kind.ready, .ciRunning, .draft, .protected, .merging] {
            #expect(R.nextStep(kind, autopilot: false, criticReviewing: false, live: true).action == .merge)
        }
    }

    @Test func onlyALiveAgentIsSteerable() {
        var session = PreviewData.session(name: "steer")
        for status in [SessionStatusKnown.running, .idle, .blocked] {
            session.status = .init(known: status)
            #expect(MergeRowRules.agentLive(session, alive: nil))
            #expect(MergeRowRules.agentLive(session, alive: true))
            #expect(!MergeRowRules.agentLive(session, alive: false))
        }
        // #3854: a finished turn with a confirmed live agent takes the next step; unknown or
        // swept-dead liveness keeps it locked.
        session.status = .init(known: .done)
        #expect(MergeRowRules.agentLive(session, alive: true))
        #expect(!MergeRowRules.agentLive(session, alive: nil))
        #expect(!MergeRowRules.agentLive(session, alive: false))
        #expect(MergeRowRules.nextStep(.ciFailed, autopilot: false, criticReviewing: false,
            live: MergeRowRules.agentLive(session, alive: true)) == .init(action: .fixCI, mode: .button, reason: nil))
        #expect(MergeRowRules.nextStep(.behind, autopilot: false, criticReviewing: false,
            live: MergeRowRules.agentLive(session, alive: nil)).mode == .locked)
        session.status = .init(known: .archived)
        #expect(!MergeRowRules.agentLive(session, alive: true))
        for status in [SessionStatusKnown.running, .done] {
            session.status = .init(known: status); session.terminal = true
            #expect(!MergeRowRules.agentLive(session, alive: true))
        }
    }

    @Test func steersMatchTheWebText() throws {
        let red = try git(["checks": "failure", "headSha": "abcdef1234"])
        #expect(MergeRowRules.steer(.fixCI, git: red, base: "main") ==
            "Shepherd: CI is failing on PR #7 (head abcdef1): run `gh pr checks 7` once for the failing checks. Read the logs with "
            + "`gh run view <run-id> --log-failed`, fix the root cause, rebase onto your PR's base and push. "
            + "Don't watch the new run — Shepherd steers you when it finishes.")
        #expect(MergeRowRules.steer(.rebase, git: try git(["mergeStateStatus": "behind"]), base: "main") ==
            "Shepherd: your PR is behind main. Fetch origin and rebase your branch onto origin/main (never merge it in) "
            + "and push with --force-with-lease.")
        #expect(MergeRowRules.steer(.rebase, git: try git(["mergeStateStatus": "dirty"]), base: "dev") ==
            "Shepherd: your PR is in conflict with dev. Fetch origin and rebase your branch onto origin/dev (never merge it in), "
            + "resolve the conflicts and push with --force-with-lease.")
        #expect(MergeRowRules.steer(.decommission, git: red, base: "main") == nil)
        #expect(MergeRowRules.steer(.merge, git: red, base: "main") == nil)
    }

    /// #3831: a GitHub PR in a repo with PR CI that reports no checks waits, Merge locked.
    @Test func noChecksOnAGitHubPRWithCILocksMerge() throws {
        let none = try git(["kind": "github", "checks": "none", "mergeStateStatus": "clean"])
        #expect(MergeRowRules.kind(none, merging: false) == .noChecks)
        #expect(MergeRowRules.blockedText(.noChecks) == L.t("gitrail_merge_blocked_no_checks"))
        #expect(MergeRowRules.label(.noChecks, base: "main") == L.t("prrow_state_no_checks"))
        #expect(MergeRowRules.nextStep(.noChecks, autopilot: false, criticReviewing: false, live: true).action == .merge)
        #expect(MergeRowRules.facts(none, verdict: nil, reviewing: false, base: "main").first
            == .init(id: .ci, tone: .pending, text: L.t("prrow_fact_ci_no_checks")))
        // Branch protection does not mask it: the missing checks are the reason.
        #expect(MergeRowRules.kind(try git(["kind": "github", "checks": "none", "mergeStateStatus": "blocked"]),
            merging: false) == .noChecks)
    }

    func errorVerdict(head: String = "h", _ extra: [String: Any] = [:]) throws -> ReviewVerdict {
        var payload: [String: Any] = ["sessionId": "a", "headSha": head, "decision": "error", "summary": "", "body": "",
            "findings": [], "addressRound": 0, "addressCap": 3, "finalRoundPending": false, "finalRoundTimeoutMs": 0, "updatedAt": 1]
        payload.merge(extra) { $1 }
        return try JSONDecoder().decode(ReviewVerdict.self, from: JSONSerialization.data(withJSONObject: payload))
    }

    /// #4324 (web #4049): a technical critic error on the current head locks Merge; one on an
    /// older head does not.
    @Test func currentHeadCriticErrorLocksMerge() throws {
        let clean = try git(["headSha": "h", "mergeStateStatus": "clean"])
        let failed = MergeRowRules.criticRetry(try errorVerdict(), headSha: "h") != nil
        #expect(failed)
        #expect(MergeRowRules.kind(clean, merging: false, criticFailed: failed) == .reviewFailed)
        #expect(MergeRowRules.blockedText(.reviewFailed) == L.t("gitrail_merge_blocked_review_failed"))
        #expect(MergeRowRules.label(.reviewFailed, base: "main") == L.t("prrow_state_review_failed"))
        #expect(MergeRowRules.criticRetry(try errorVerdict(head: "old"), headSha: "h") == nil)
        #expect(MergeRowRules.criticRetry(try verdict("commented"), headSha: "h") == nil)
        #expect(MergeRowRules.criticRetry(try errorVerdict(), headSha: nil) == nil)
        // A running review wins over the old failure; CI and protection win over both.
        #expect(MergeRowRules.kind(clean, merging: false, reviewing: true, criticFailed: true) == .reviewing)
        #expect(MergeRowRules.blockedText(.reviewing) == L.t("gitrail_merge_blocked_reviewing"))
        #expect(MergeRowRules.kind(try git(["headSha": "h", "checks": "failure"]), merging: false, criticFailed: true) == .ciFailed)
        #expect(MergeRowRules.kind(try git(["mergeStateStatus": "blocked"]), merging: false, criticFailed: true) == .protected)
        #expect(MergeRowRules.kind(clean, merging: false) == .ready)
    }

    /// The server's retry state, never the client's own schedule; older servers send no retry fields.
    @Test func criticErrorFactShowsTheServerRetry() throws {
        let clean = try git(["headSha": "h", "mergeStateStatus": "clean"])
        func critic(_ v: ReviewVerdict) -> String? {
            MergeRowRules.facts(clean, verdict: v, reviewing: false, base: "main").first { $0.id == .critic }?.text
        }
        let at = 1_800_000_000_000
        let retry = try #require(MergeRowRules.criticRetry(try errorVerdict(["errorRound": 1, "autoRetryAt": at]), headSha: "h"))
        #expect(retry == .init(at: Date(timeIntervalSince1970: 1_800_000_000), attempt: 1, cap: 3))
        #expect(critic(try errorVerdict(["errorRound": 1, "autoRetryAt": at])) == L.t("prrow_fact_critic_error_retry",
            Date(timeIntervalSince1970: 1_800_000_000).formatted(date: .omitted, time: .shortened), "1", "3"))
        #expect(critic(try errorVerdict(["errorRound": 3, "autoRetryAt": NSNull()])) == L.t("prrow_fact_critic_error_exhausted"))
        #expect(critic(try errorVerdict()) == L.t("prrow_fact_critic_error"))
        #expect(critic(try errorVerdict(head: "old", ["errorRound": 1, "autoRetryAt": at])) == L.t("prrow_fact_critic_error"))
        #expect(critic(try verdict("commented")) == L.t("prrow_fact_critic_reviewed"))
        #expect(MergeRowRules.facts(clean, verdict: nil, reviewing: true, base: "main").first { $0.id == .critic }?.text
            == L.t("prrow_fact_critic_reviewing"))
    }

    @Test func noCiReposAndOtherForgesKeepNoneAsNoCI() throws {
        for extra: [String: Any] in [["kind": "github", "noCi": true], ["kind": "gitea"], ["kind": "local"]] {
            let none = try git(extra.merging(["checks": "none"]) { $1 })
            #expect(MergeRowRules.kind(none, merging: false) == .ready)
            #expect(MergeRowRules.facts(none, verdict: nil, reviewing: false, base: "main").first?.text
                == L.t("prrow_fact_ci_none"))
        }
    }

    /// #3831: the server reports a run that failed before any job as red CI with one
    /// `startupFailure` job linking the run; the logs link opens that run.
    @Test func startupFailureReadsAsRedCIWithItsRunLink() throws {
        let red = try git(["kind": "github", "checks": "failure", "url": "https://github.com/o/r/pull/7",
            "jobs": [["name": "CI", "state": "failure", "startupFailure": true,
                      "url": "https://github.com/o/r/actions/runs/42"]]])
        #expect(MergeRowRules.kind(red, merging: false) == .ciFailed)
        #expect(MergeRowRules.logsURL(red)?.absoluteString == "https://github.com/o/r/actions/runs/42")
        let unsafe = try git(["checks": "failure", "url": "https://github.com/o/r/pull/7",
            "jobs": [["name": "CI", "state": "failure", "url": "javascript:alert(1)"]]])
        #expect(MergeRowRules.logsURL(unsafe)?.absoluteString == "https://github.com/o/r/pull/7/checks")
    }

    @Test func logsOpenThePRChecksTab() throws {
        #expect(MergeRowRules.logsURL(try git(["url": "https://github.com/o/r/pull/7/"]))?.absoluteString
            == "https://github.com/o/r/pull/7/checks")
        #expect(MergeRowRules.logsURL(try git(["url": "javascript:alert(1)"])) == nil)
        #expect(MergeRowRules.logsURL(try git()) == nil)
    }

    // MARK: Progress strip (#4289, web bottom-strip.ts)

    func train(_ code: String, session: String = "a") throws -> [Components.Schemas.AutoMergeStatus] {
        try JSONDecoder().decode([Components.Schemas.AutoMergeStatus].self, from: JSONSerialization.data(withJSONObject: [
            ["repoPath": "/r", "enabled": true, "state": NSNull(), "detail": NSNull(), "sessionId": NSNull(),
             "waiting": [["sessionId": session, "code": code]]]]))
    }
    func strip(git: GitState? = nil, critic: Bool = false, plan: Bool = false, verdict: ReviewVerdict? = nil,
               autoAddress: Bool = false, pulse: Bool = false, automation: [Components.Schemas.AutoMergeStatus] = [],
               handedBack: Bool = false, mergeCard: Bool = false) -> ProgressStripRules.Strip? {
        ProgressStripRules.strip(sessionID: "a", git: git, criticReviewing: critic, planReviewing: plan, verdict: verdict,
            autoAddressOn: autoAddress, pulseShown: pulse, automation: automation, handedBack: handedBack, mergeCard: mergeCard)
    }

    @Test func progressStripKeepsTheWebPriority() throws {
        let pending = try git(["checks": "pending"])
        let held = try train("checks_pending")
        // Review beats pulse, CI and the train; the pulse strip beats CI and the train.
        #expect(strip(git: pending, critic: true, autoAddress: true, pulse: true, automation: held) == .review(watch: false))
        #expect(strip(git: pending, plan: true, automation: held) == .review(watch: false))
        #expect(strip(git: pending, pulse: true, automation: held) == nil)
        #expect(strip(git: pending, automation: held) == .ci(number: 7))
        #expect(strip(git: try git(), automation: held) == .autoMerge(code: "checks_pending", operatorOwned: false))
        #expect(strip(git: try git()) == nil)
        // CI only for an open PR; the train is per session.
        #expect(strip(git: try git(["state": "merged", "checks": "pending"])) == nil)
        #expect(strip(git: try git(), automation: try train("queued", session: "b")) == nil)
    }

    @Test func progressStripReviewWatchesWhenItsResultCannotLand() throws {
        #expect(strip(critic: true) == .review(watch: true))
        #expect(strip(critic: true, autoAddress: true) == .review(watch: false))
        // A streak at its cap only reports progress.
        #expect(strip(critic: true, verdict: try verdict("changes_requested"), autoAddress: true) == .review(watch: true))
    }

    @Test func progressStripNamesWhoOwnsTheTrainHold() throws {
        #expect(strip(automation: try train("rebase_cap")) == .autoMerge(code: "rebase_cap", operatorOwned: true))
        #expect(strip(automation: try train("changes_requested")) == .autoMerge(code: "changes_requested", operatorOwned: true))
        #expect(strip(autoAddress: true, automation: try train("changes_requested"))
            == .autoMerge(code: "changes_requested", operatorOwned: false))
        #expect(strip(automation: try train("behind"), handedBack: true) == .autoMerge(code: "behind", operatorOwned: true))
        // The merge card already names PR Steward's wait: no second line saying the same.
        #expect(strip(automation: try train("steward_watching"), mergeCard: true) == nil)
        #expect(strip(automation: try train("steward_watching")) != nil)
    }

    @Test func progressStripTextReusesTheWebCopy() {
        #expect(ProgressStripRules.text(.review(watch: true), sha: nil, handedBack: false) == L.t("reviewbanner_watch"))
        #expect(ProgressStripRules.text(.ci(number: 7), sha: nil, handedBack: false)
            == L.t("cibanner_running_bare") + " · " + L.t("cibanner_pr", "7"))
        #expect(ProgressStripRules.text(.autoMerge(code: "queued", operatorOwned: false), sha: nil, handedBack: false)
            == L.t("automergebanner_shepherd_lead") + " — " + L.t("automergebanner_queued"))
        #expect(ProgressStripRules.text(.autoMerge(code: "critic_pending", operatorOwned: false), sha: "abcdef123", handedBack: false)
            .hasSuffix(L.t("automergebanner_critic_pending", "abcdef1")))
        #expect(ProgressStripRules.text(.autoMerge(code: "behind", operatorOwned: true), sha: nil, handedBack: true)
            == L.t("automergebanner_operator_lead") + " — " + L.t("automergebanner_handed_back"))
        // A code this build does not know keeps the lead alone.
        #expect(ProgressStripRules.text(.autoMerge(code: "future_gate", operatorOwned: false), sha: nil, handedBack: false)
            == L.t("automergebanner_shepherd_lead"))
        // Every known code has copy in the catalog.
        for code in Components.Schemas.MergeWaitCodeKnown.allCases.map(\.rawValue) {
            let text = ProgressStripRules.text(.autoMerge(code: code, operatorOwned: false), sha: "abc", handedBack: false)
            #expect(!text.contains("automergebanner_"), "\(code)")
        }
    }
}
}
