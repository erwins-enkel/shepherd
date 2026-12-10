import XCTest
import SwiftUI
import ShepherdKit
import ShepherdAppCore
@testable import ShepherdIOS

@MainActor
final class IOSReviewFeedbackTests: XCTestCase {
    private func item(_ id: String = "rc:1", kind: String = "rc", path: String? = nil, line: Int? = nil,
                      state: String? = nil) throws -> ReviewFeedbackItem {
        var json: [String: Any] = ["id": id, "kind": kind, "author": "reviewer", "isBot": false,
            "body": "**Fix** this ![image](https://example.invalid/image.png)", "createdAt": 1, "status": "pending", "sentAt": NSNull()]
        json["path"] = path; json["line"] = line; json["reviewState"] = state
        return try JSONDecoder().decode(ReviewFeedbackItem.self, from: JSONSerialization.data(withJSONObject: json))
    }

    func testWhereLabelsMirrorWebIncludingOutdatedAndUnknownReviews() throws {
        XCTAssertEqual(IOSReviewFeedback.whereLabel(try item(path: "a.swift", line: 12)), .init(text: "a.swift:12", mono: true))
        XCTAssertEqual(IOSReviewFeedback.whereLabel(try item(path: "a.swift")), .init(text: "a.swift", mono: true))
        XCTAssertEqual(IOSReviewFeedback.whereLabel(try item()).text, L.t("reviewfeedback_kind_inline"))
        XCTAssertEqual(IOSReviewFeedback.whereLabel(try item(kind: "ic")).text, L.t("reviewfeedback_kind_comment"))
        for (state, key) in [("approved", "reviewfeedback_state_approved" as StaticString),
                             ("changes_requested", "reviewfeedback_state_changes_requested"), ("commented", "reviewfeedback_state_commented"),
                             ("future", "reviewfeedback_kind_review")] {
            XCTAssertEqual(IOSReviewFeedback.whereLabel(try item(kind: "review", state: state)).text, L.t(key))
        }
    }

    func testSelectionKeepsUntickedItemsAndSelectsNewArrivals() throws {
        var selection = IOSReviewFeedback.Selection()
        let first = try item(), second = try item("ic:2"), third = try item("rc:3")
        XCTAssertEqual(selection.ids(in: [first, second]), ["rc:1", "ic:2"])
        selection.set(first.id, selected: false)
        XCTAssertEqual(selection.ids(in: [first, second, third]), ["ic:2", "rc:3"])
        selection.set(first.id, selected: true)
        XCTAssertEqual(selection.ids(in: [first]), ["rc:1"])
    }

    func testRefusalCopyCoversAllReasonsAndUnknownFallback() {
        for (reason, key) in [("not_running", "reviewfeedback_not_running" as StaticString),
                             ("no_pr", "reviewfeedback_refused_no_pr"), ("pr_closed", "reviewfeedback_refused_pr_closed"),
                             ("nothing_pending", "reviewfeedback_refused_nothing_pending"), ("busy", "reviewfeedback_refused_busy"),
                             ("failed", "reviewfeedback_failed"), ("future", "reviewfeedback_failed")] {
            XCTAssertEqual(IOSReviewFeedback.refusalCopy(.init(unknown: reason)), L.t(key))
        }
        XCTAssertEqual(IOSReviewFeedback.countLabel(1), L.t("reviewfeedback_badge_one"))
        XCTAssertEqual(IOSReviewFeedback.countLabel(3), L.t("reviewfeedback_badge_other", "3"))
    }

    func testFailedCommandsKeepSelectionAndWritableGateRejectsWrites() async throws {
        let state = IOSReviewFeedbackCommand()
        var calls = 0
        let items = [try item()]
        var selection = IOSReviewFeedback.Selection()
        selection.set("other", selected: false)
        await state.run(ids: selection.ids(in: items), canWrite: false) { _ in calls += 1; return nil }
        XCTAssertEqual(calls, 0)
        await state.run(ids: selection.ids(in: items), canWrite: true) { ids in
            calls += 1; XCTAssertEqual(ids, ["rc:1"]); return .init(known: .busy)
        }
        XCTAssertEqual(state.error, L.t("reviewfeedback_refused_busy"))
        XCTAssertEqual(selection.ids(in: items), ["rc:1"])
        await state.run(ids: selection.ids(in: items), canWrite: true) { _ in throw URLError(.notConnectedToInternet) }
        XCTAssertEqual(state.error, L.t("reviewfeedback_failed"))
        XCTAssertFalse(state.busy)
        await state.run(ids: [], canWrite: true) { _ in calls += 1; return nil }
        XCTAssertEqual(calls, 1)
    }

    func testBusyRejectsDuplicateCommandsUntilResponseArrives() async {
        let state = IOSReviewFeedbackCommand()
        var response: CheckedContinuation<ReviewFeedbackSendRefusal?, Never>?
        let task = Task {
            await state.run(ids: ["rc:1"], canWrite: true) { _ in
                await withCheckedContinuation { response = $0 }
            }
        }
        let deadline = ContinuousClock.now.advanced(by: .seconds(5))
        while response == nil, ContinuousClock.now < deadline { await Task.yield() }
        XCTAssertTrue(state.busy)
        var calls = 0
        await state.run(ids: ["rc:1"], canWrite: true) { _ in calls += 1; return nil }
        XCTAssertEqual(calls, 0)
        response?.resume(returning: nil)
        await task.value
        XCTAssertFalse(state.busy)
    }

    func testBotValidationMatchesWebAndPresetCanBeRestored() {
        let check = IOSReviewFeedbackSettings.checkBot
        XCTAssertEqual(try? check(" CodeRabbitAI[bot] \n", []).get(), "coderabbitai")
        XCTAssertEqual(check(" ", []), .failure(.empty))
        for value in ["@bot", "-bot", "a_b", "a.b", "ä", String(repeating: "a", count: 40)] {
            XCTAssertEqual(check(value, []), .failure(.invalid))
        }
        XCTAssertEqual(check("Bot", ["bot"]), .failure(.duplicate))
        XCTAssertEqual(check("new", Array(repeating: "bot", count: 20)), .failure(.full))
        XCTAssertEqual(IOSReviewFeedbackSettings.presetBots, ["coderabbitai", "copilot-pull-request-reviewer", "copilot", "claude"])
        XCTAssertTrue(IOSReviewFeedbackSettings.isPreset(Array(IOSReviewFeedbackSettings.presetBots.reversed())))
        XCTAssertFalse(IOSReviewFeedbackSettings.isPreset([]))
        XCTAssertTrue(IOSRepoSettingsSearch.matches(L.t("reposettings_review_bots_name")).contains { $0.target == .reviewFeedbackBots })
    }

    func testResolveExplanationNamesAccountConsequenceBeforeSwitchingOn() {
        let text = IOSReviewFeedbackSettings.resolveExplanation
        XCTAssertTrue(text.hasPrefix(L.t("tooltip_review_resolve_summary")))
        for key: StaticString in ["tooltip_review_resolve_what_body", "tooltip_review_resolve_when_body",
                                  "tooltip_review_resolve_cost_body", "tooltip_review_resolve_resume_body"] {
            XCTAssertTrue(text.contains(L.t(key)))
        }
        XCTAssertTrue(text.contains("GitHub"))
    }

    func testOwnerMatchingRejectsRemovalHostChangeAndDisconnection() {
        var session = PreviewData.session(id: "same")
        XCTAssertTrue(IOSReviewFeedback.matchesOwner(session, current: session))
        XCTAssertFalse(IOSReviewFeedback.matchesOwner(session, current: nil))
        session.host = .init(instanceId: "mac", name: "Mac", platform: .init(known: .macos))
        XCTAssertFalse(IOSReviewFeedback.matchesOwner(session, current: PreviewData.session(id: "same")))
        var other = session
        other.host?.instanceId = "other"
        XCTAssertFalse(IOSReviewFeedback.matchesOwner(session, current: other))
        other = session
        other.connection = .init(state: .init(known: .disconnected), since: 1)
        XCTAssertFalse(IOSReviewFeedback.matchesOwner(session, current: other))
        XCTAssertTrue(IOSReviewFeedback.matchesOwner(session, current: session))
    }

    func testMarkdownPreservesInlineFormattingAndDropsUnsafeLinks() {
        let text = IOSReviewFeedback.body("**Fix**\n[good](https://github.com/a) [bad](javascript:alert) ![image](https://example.invalid/i.png)")
        XCTAssertTrue(String(text.characters).contains("Fix\n"))
        XCTAssertTrue(text.runs.contains { $0.link?.scheme == "https" })
        XCTAssertFalse(text.runs.contains { $0.link?.scheme == "javascript" })
    }

    func testSharedRulesDraftIncludesReviewFieldsWithoutMachinePatch() throws {
        let json = #"{"criticEnabled":false,"criticAllPrs":false,"criticSmellLensEnabled":false,"autoAddressEnabled":false,"autopilotEnabled":false,"planGateEnabled":false,"autoDrainEnabled":false,"autoMergeEnabled":false,"buildQueueEnabled":false,"draftMode":false,"signoffAuthority":"human","manualStepsIssueEnabled":false,"preWarmEpicLandingCi":false,"epicStacksEnabled":false,"claudeShipStewardDefer":false,"autoLabel":"","defaultModel":"inherit","defaultEffort":"inherit","reviewFeedbackMode":"manual","reviewFeedbackBots":[],"reviewFeedbackResolve":false}"#
        let rules = try JSONDecoder().decode(RepoRules.self, from: Data(json.utf8))
        var draft = RepoProjectDraft(rules: rules, leader: nil)
        draft.rules.reviewFeedbackMode = "always"
        draft.rules.reviewFeedbackBots = ["claude"]
        draft.rules.reviewFeedbackResolve = true
        XCTAssertEqual(Set(try draft.changes().map(\.id)), ["reviewFeedbackMode", "reviewFeedbackBots", "reviewFeedbackResolve"])
        let patch = try draft.patch()
        XCTAssertEqual(patch.rules?.reviewFeedbackMode, "always")
        XCTAssertEqual(patch.rules?.reviewFeedbackBots, ["claude"])
        XCTAssertEqual(patch.rules?.reviewFeedbackResolve, true)
    }
}
