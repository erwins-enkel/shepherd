import XCTest
import SwiftUI
import UIKit
import ShepherdKit
@testable import ShepherdAppCore
@testable import ShepherdIOS

@MainActor
final class IOSSessionActionsTests: XCTestCase {
    func testRecapDetailFetchesOnlyWhenHosted() async throws {
        let summary = try JSONDecoder().decode(Recap.self, from: Data(#"{"sessionId":"s1","state":"ready","headline":"Done","body":"Summary","openItems":[],"updatedAt":1000}"#.utf8))
        var reads: [String] = []
        let detail = IOSRecapDetail(sessionID: "s1", summary: summary) { id in
            reads.append(id)
            var full = summary
            full.blocks = [.init(value2: .init(_type: .callout, id: "detail", tone: .init(known: .info), markdown: "Fetched block"))]
            return full
        }
        XCTAssertTrue(reads.isEmpty)
        let host = UIHostingController(rootView: detail)
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 844))
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer { window.isHidden = true; window.rootViewController = nil }
        let deadline = ContinuousClock.now + .seconds(5)
        while reads.isEmpty, ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertEqual(reads, ["s1"])
    }

    func testHeaderMenuKeepsEveryRailActionAcrossStatusesAndReadOnly() {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        XCTAssertTrue(IOSSessionHeaderActions.actions(fixture.state).contains(.stop))
        XCTAssertTrue(IOSSessionHeaderActions.actions(fixture.state).contains(.rename))
        XCTAssertTrue(IOSSessionHeaderActions.actions(fixture.state).contains(.amend))
        XCTAssertTrue(IOSSessionHeaderActions.actions(fixture.state).contains(.regenerateRecap))
        fixture.session.status = .init(known: .done)
        XCTAssertTrue(IOSSessionHeaderActions.actions(fixture.state).contains(.resume))
        XCTAssertTrue(IOSSessionHeaderActions.actions(fixture.state).contains(.toggleReady))
        for status in [SessionStatusKnown.running, .blocked, .done, .idle, .archived] {
            fixture.session.status = .init(known: status)
            for writable in [true, false] {
                fixture.writable = writable
                XCTAssertEqual(IOSSessionHeaderActions.actions(fixture.state), fixture.state.actions)
                XCTAssertTrue(Set(fixture.state.swipeActions).isSubset(of: Set(IOSSessionHeaderActions.actions(fixture.state))))
            }
        }
    }

    func testSwipeChoicesUseSharedAvailabilityAndStatefulReadyLabels() {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        XCTAssertEqual(fixture.state.swipeActions, [.stop])
        fixture.session.status = .init(known: .done)
        XCTAssertEqual(fixture.state.swipeActions, [.resume, .toggleReady])
        XCTAssertEqual(IOSSessionActionState.label(.toggleReady, session: fixture.session), L.t("native_ios_actions_ready"))
        fixture.session.readyToMerge = true
        XCTAssertEqual(IOSSessionActionState.label(.toggleReady, session: fixture.session), L.t("native_ios_actions_not_ready"))
        XCTAssertFalse(fixture.state.actions.contains(.relaunch))
        fixture.session.status = .init(known: .archived)
        XCTAssertTrue(fixture.state.swipeActions.isEmpty)
        XCTAssertTrue(fixture.state.actions.isEmpty)
    }

    func testReadyUsesWebOpenPRGateAndAlreadyReadyBackstop() {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        fixture.session.status = .init(known: .done)
        fixture.git.state = .init(known: .none)
        XCTAssertFalse(fixture.state.actions.contains(.toggleReady))
        fixture.session.readyToMerge = true
        XCTAssertTrue(fixture.state.actions.contains(.toggleReady))
        fixture.session.status = .init(known: .running)
        XCTAssertFalse(fixture.state.actions.contains(.toggleReady))
    }

    func testIsolatedAndInvalidatedStatesRejectEveryWriteIncludingDirectCalls() async {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        fixture.writable = false
        for action in SessionAction.allCases {
            fixture.state.present(action)
            await fixture.state.execute(action)
        }
        fixture.session.readyToMerge = true
        fixture.state.prepareMerge()
        fixture.state.confirmMerge(now: .distantFuture)
        await fixture.state.submit()
        XCTAssertTrue(fixture.calls.isEmpty)
        XCTAssertNil(fixture.state.sheet)
        fixture.writable = true
        fixture.state.invalidate()
        await fixture.state.execute(.stop)
        XCTAssertTrue(fixture.calls.isEmpty)
    }

    func testStopResumeReadyAndRecapReuseCoreSuccessAndFailureCopy() async {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        await fixture.state.execute(.stop)
        XCTAssertEqual(fixture.state.outcome.note, .success(L.t("cardmenu_stop_toast", fixture.session.name)))
        fixture.session.status = .init(known: .done)
        await fixture.state.execute(.resume)
        XCTAssertEqual(fixture.state.outcome.note, .success(L.t("native_actions_resumed", fixture.session.name)))
        await fixture.state.execute(.toggleReady)
        XCTAssertEqual(fixture.readyValue, true)
        fixture.session.readyToMerge = true
        await fixture.state.execute(.toggleReady)
        XCTAssertEqual(fixture.readyValue, false)
        await fixture.state.execute(.regenerateRecap)
        XCTAssertEqual(fixture.state.outcome.note, .success(L.t("native_actions_recap_requested")))
        fixture.error = ShepherdError.notFound
        await fixture.state.execute(.resume)
        XCTAssertEqual(fixture.state.command.message, L.t("cardmenu_resume_failed", fixture.session.name))
        XCTAssertNil(fixture.state.outcome.note)
        fixture.error = nil; fixture.recapOK = false
        await fixture.state.execute(.regenerateRecap)
        XCTAssertEqual(fixture.state.command.message, L.t("recap_regenerate_failed"))
    }

    func testBusyCommandsCannotOverlapAndLateActivationFailureIsDropped() async {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        fixture.hold = true
        let first = Task { await fixture.state.execute(.stop) }
        await settle { fixture.pending != nil }
        XCTAssertTrue(fixture.state.busy)
        await fixture.state.execute(.stop)
        fixture.state.present(.rename)
        XCTAssertNil(fixture.state.sheet)
        XCTAssertEqual(fixture.calls, ["stop"])
        fixture.writable = false; fixture.error = ShepherdError.notFound
        fixture.release()
        await first.value
        XCTAssertFalse(fixture.state.busy)
        XCTAssertNil(fixture.state.error)
        XCTAssertNil(fixture.state.outcome.note)
    }

    func testRenameValidationTrimBranchKeptAndNameTakenCopy() async {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        fixture.state.present(.rename)
        XCTAssertFalse(fixture.state.canSubmit)
        fixture.state.name = " \n "
        await fixture.state.submit()
        XCTAssertTrue(fixture.calls.isEmpty)
        fixture.state.name = "  shorter task  "
        fixture.branchRenamed = false
        await fixture.state.submit()
        XCTAssertEqual(fixture.renameName, "shorter task")
        XCTAssertEqual(fixture.state.outcome.note, .success(L.t("viewport_rename_branch_kept")))
        XCTAssertNil(fixture.state.sheet)
        fixture.state.present(.rename); fixture.state.name = "other task"
        fixture.error = ShepherdError.conflict(code: nil, message: "name_taken")
        await fixture.state.submit()
        XCTAssertEqual(fixture.state.error, RenameSubmission.failureCopy("name_taken"))
        XCTAssertEqual(fixture.state.name, "other task")
        XCTAssertEqual(fixture.state.sheet, .rename)
    }

    func testAmendUTF16LimitAndDeliveryNotePreserveDraftOnFailure() async {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        fixture.state.present(.amend)
        fixture.state.amendment = String(repeating: "😀", count: 1001)
        XCTAssertFalse(fixture.state.canSubmit)
        await fixture.state.submit()
        XCTAssertTrue(fixture.calls.isEmpty)
        fixture.state.amendment = "  Also cover Codex\nwith tests.  "
        fixture.steered = false
        await fixture.state.submit()
        XCTAssertEqual(fixture.amendedText, "Also cover Codex\nwith tests.")
        XCTAssertEqual(fixture.state.outcome.note, .success(AmendSubmission.note(steered: false)))
        fixture.state.present(.amend)
        fixture.state.amendment = "Keep this draft"; fixture.state.steer = false
        fixture.error = ShepherdError.notFound
        await fixture.state.submit()
        XCTAssertEqual(fixture.state.amendment, "Keep this draft")
        XCTAssertEqual(fixture.state.error, L.t("amend_failed"))
        fixture.error = nil
        await fixture.state.submit()
        XCTAssertEqual(fixture.state.outcome.note, .success(L.t("amend_recorded")))
    }

    func testSheetCompletionCannotTouchAChangedSelection() async {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        fixture.state.present(.rename); fixture.state.name = "new name"; fixture.hold = true
        let task = Task { await fixture.state.submit() }
        await settle { fixture.pending != nil }
        fixture.selected = false; fixture.replacementAllowed = false
        fixture.state.detailDidDisappear()
        fixture.selected = true
        fixture.release(); await task.value
        XCTAssertNil(fixture.state.outcome.note)
        XCTAssertNil(fixture.state.sheet)
    }

    func testRelaunchRequiresOptionsConfirmationAndSendsOnlyChangedOverrides() async {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        await fixture.state.execute(.relaunch)
        XCTAssertTrue(fixture.calls.isEmpty)
        fixture.state.present(.relaunch)
        XCTAssertEqual(fixture.state.sheet, .relaunch)
        let unchanged = IOSSessionActionState.relaunchRequest(session: fixture.session,
            repo: fixture.session.repoPath, branch: fixture.session.baseBranch, prompt: fixture.session.prompt)
        XCTAssertNil(unchanged.repoPath); XCTAssertNil(unchanged.baseBranch); XCTAssertNil(unchanged.prompt)
        fixture.state.repo = "/repos/elsewhere"; fixture.state.branch = "develop"; fixture.state.prompt = "Start again"
        await fixture.state.submit()
        XCTAssertEqual(fixture.relaunchRequest?.repoPath, "/repos/elsewhere")
        XCTAssertEqual(fixture.relaunchRequest?.baseBranch, "develop")
        XCTAssertEqual(fixture.relaunchRequest?.prompt, "Start again")
        XCTAssertNil(fixture.relaunchRequest?.agentProvider)
        XCTAssertNil(fixture.relaunchRequest?.model)
        XCTAssertEqual(fixture.selectedReplacement?.id, "replacement")
        XCTAssertEqual(fixture.replacementNote, .success(L.t("relaunch_done", "TASK-02")))
    }

    func testRelaunchAsTrustedIsOfferedOnlyOnConfinedSessionsAndSendsTrusted() async throws {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        XCTAssertFalse(fixture.state.canRelaunchTrusted, "a legacy row without a profile has no sandbox to drop")
        fixture.session.sandboxApplied = .trusted
        XCTAssertFalse(fixture.state.canRelaunchTrusted)
        fixture.session.sandboxApplied = .standard; fixture.session.agentProvider = .codex
        XCTAssertFalse(fixture.state.canRelaunchTrusted, "Codex never runs confined")
        fixture.session.agentProvider = .claude
        XCTAssertTrue(fixture.state.canRelaunchTrusted)
        fixture.writable = false
        fixture.state.presentRelaunchTrusted()
        XCTAssertNil(fixture.state.sheet)
        fixture.writable = true; fixture.session.sandboxApplied = .autonomous
        fixture.session.launchMetadata = try Self.launchMetadata(sandbox: "autonomous")
        fixture.state.presentRelaunchTrusted()
        XCTAssertEqual(fixture.state.sheet, .relaunchTrusted)
        XCTAssertTrue(fixture.calls.isEmpty, "the sheet is the explicit consent; nothing is sent before it")
        fixture.hold = true
        let submit = Task { await fixture.state.submit() }
        await settle { fixture.calls == ["relaunch"] }
        XCTAssertFalse(fixture.state.canSubmit)
        fixture.state.presentRelaunchTrusted()
        XCTAssertEqual(fixture.state.sheet, .relaunchTrusted)
        fixture.release(); await submit.value
        XCTAssertEqual(fixture.calls, ["relaunch"])
        XCTAssertEqual(fixture.relaunchRequest?.sandboxProfile, .trusted)
        XCTAssertNil(fixture.relaunchRequest?.repoPath); XCTAssertNil(fixture.relaunchRequest?.prompt)
        XCTAssertEqual(fixture.selectedReplacement?.id, "replacement")
    }

    func testRelaunchKeepsTheSubmittedSandboxAndSendsOnlyAChangedPick() async throws {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        fixture.session.launchMetadata = try Self.launchMetadata(sandbox: "standard")
        fixture.state.present(.relaunch)
        XCTAssertEqual(fixture.state.sandboxSeed, .standard)
        XCTAssertEqual(fixture.state.sandbox, .standard)
        XCTAssertNil(IOSSessionActionState.relaunchRequest(session: fixture.session, repo: fixture.session.repoPath,
            branch: fixture.session.baseBranch, prompt: fixture.session.prompt,
            sandbox: .standard, seed: .standard).sandboxProfile, "unchanged: the server keeps the original's choice")
        fixture.state.repo = "/repos/elsewhere"; fixture.state.sandbox = .autonomous
        await fixture.state.submit()
        XCTAssertEqual(fixture.relaunchRequest?.repoPath, "/repos/elsewhere")
        XCTAssertEqual(fixture.relaunchRequest?.sandboxProfile, .autonomous)

        let inherited = IOSActionFixture()
        defer { inherited.merge.teardown() }
        inherited.session.launchMetadata = try Self.launchMetadata(sandbox: nil)
        inherited.state.present(.relaunch)
        XCTAssertNil(inherited.state.sandboxSeed); XCTAssertNil(inherited.state.sandbox)
        inherited.state.repo = "/repos/elsewhere"
        await inherited.state.submit()
        XCTAssertNil(inherited.relaunchRequest?.sandboxProfile, "absent = the inherited repo default")
        let body = try XCTUnwrap(String(data: JSONEncoder().encode(XCTUnwrap(inherited.relaunchRequest)), encoding: .utf8))
        XCTAssertFalse(body.contains("sandboxProfile"))
    }

    private static func launchMetadata(sandbox: String?) throws -> Components.Schemas.SessionLaunchMetadata {
        let payload: [String: Any] = ["submittedChoices": ["sandboxProfile": sandbox.map { $0 as Any } ?? NSNull()]]
        return try JSONDecoder().decode(Components.Schemas.SessionLaunchMetadata.self,
            from: JSONSerialization.data(withJSONObject: payload))
    }

    func testRelaunchAcceptsAnUnchangedLongStoredPrompt() async {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        fixture.session.prompt = String(repeating: "Aufgabe 🐑\n", count: 8_001)
        fixture.state.present(.relaunch)
        XCTAssertEqual(fixture.state.prompt, fixture.session.prompt)
        XCTAssertTrue(fixture.state.canSubmit)
        await fixture.state.submit()
        XCTAssertEqual(fixture.calls, ["relaunch"])
        XCTAssertNil(fixture.relaunchRequest?.prompt)
        XCTAssertEqual(fixture.selectedReplacement?.id, "replacement")
    }

    func testRelaunchPreservesALongEditedPromptAndRejectsBlankInput() async {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        fixture.state.present(.relaunch)
        fixture.state.prompt = " \n "
        XCTAssertFalse(fixture.state.canSubmit)
        await fixture.state.submit()
        XCTAssertTrue(fixture.calls.isEmpty)

        let prompt = "Anfang\n" + String(repeating: "Aufgabe 🐑\n", count: 8_001) + "Ende\n"
        fixture.state.prompt = prompt
        XCTAssertTrue(fixture.state.canSubmit)
        await fixture.state.submit()
        XCTAssertEqual(fixture.calls, ["relaunch"])
        XCTAssertEqual(fixture.relaunchRequest?.prompt, prompt)
    }

    func testRelaunchPartialArchiveAndCodedErrors() async {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        fixture.archived = false
        fixture.state.present(.relaunch); await fixture.state.submit()
        XCTAssertEqual(fixture.state.outcome.note, .warning(L.t("relaunch_archive_failed")))
        XCTAssertNil(fixture.selectedReplacement)
        let cases: [(ShepherdError, StaticString)] = [(ShepherdError.conflict(code: "in_progress", message: "busy"), "relaunch_in_progress"),
                             (.upstreamFailure(code: "issue_unresolved", message: "missing"), "relaunch_issue_unresolved")]
        for (error, key) in cases {
            fixture.state.present(.relaunch); fixture.error = error
            await fixture.state.submit()
            XCTAssertEqual(fixture.state.error, L.t(key))
            XCTAssertEqual(fixture.state.sheet, .relaunch)
        }
    }

    func testRelaunchArchiveCanSelectReplacementButNeverStealsExplicitNavigation() async {
        for canSelect in [true, false] {
            let fixture = IOSActionFixture()
            defer { fixture.merge.teardown() }
            fixture.state.present(.relaunch); fixture.hold = true
            let task = Task { await fixture.state.submit() }
            await settle { fixture.pending != nil }
            fixture.selected = false; fixture.replacementAllowed = canSelect
            fixture.release(); await task.value
            XCTAssertEqual(fixture.selectedReplacement != nil, canSelect)
        }
    }

    func testMergeFetchesFreshContextArmsAndEchoesServerResponsibility() async throws {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        fixture.session.readyToMerge = true
        XCTAssertTrue(fixture.state.canMerge(fixture.session, git: [fixture.session.id: fixture.git], reviewing: false))
        XCTAssertFalse(fixture.state.canMerge(fixture.session, git: [fixture.session.id: fixture.git], reviewing: true))
        XCTAssertFalse(fixture.state.canMerge(fixture.session, git: [:], reviewing: false))
        fixture.state.prepareMerge()
        await settle { fixture.state.sheet == .merge }
        XCTAssertEqual(fixture.calls, ["git"])
        let opened = try XCTUnwrap(fixture.state.presentedAt)
        XCTAssertFalse(fixture.state.canConfirmMerge(now: opened))
        fixture.state.confirmMerge(now: opened)
        XCTAssertEqual(fixture.calls, ["git"])
        XCTAssertTrue(fixture.state.canConfirmMerge(now: opened.addingTimeInterval(0.4)))
        fixture.state.method = .rebase; fixture.state.deleteBranch = false
        fixture.state.confirmMerge(now: opened.addingTimeInterval(0.4))
        await settle { fixture.mergePayload != nil && !fixture.merge.busy }
        XCTAssertEqual(fixture.mergePayload?.headSha, "fresh-head")
        XCTAssertEqual(fixture.mergePayload?.baseRefName, "develop")
        XCTAssertEqual(fixture.mergePayload?.handoff?.rawValue, "reviewer")
        XCTAssertEqual(fixture.mergePayload?.handoffWho, "alex")
        XCTAssertEqual(fixture.mergePayload?.reviewBlockBy, "sam")
        XCTAssertEqual(fixture.mergeMethod, .rebase); XCTAssertEqual(fixture.deleteBranch, false)
        XCTAssertEqual(fixture.state.outcome.note, .success(L.t("prbadge_merged_toast", "42")))
        XCTAssertNil(fixture.state.candidate)
        XCTAssertFalse(fixture.state.canConfirmMerge(now: .distantFuture))
    }

    func testMergeRefusalSpendsConfirmationAndRetryMustFetchAgain() async throws {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        fixture.session.readyToMerge = true
        fixture.state.prepareMerge(); await settle { fixture.state.candidate != nil }
        fixture.error = ShepherdError.conflict(code: "merge_confirm_stale", message: "Revision changed")
        fixture.state.confirmMerge(now: .distantFuture)
        await settle { fixture.state.candidate == nil && !fixture.merge.busy }
        XCTAssertNotNil(fixture.state.error)
        fixture.state.confirmMerge(now: .distantFuture)
        XCTAssertEqual(fixture.calls, ["git", "merge"])
        fixture.error = nil
        fixture.state.prepareMerge(); await settle { fixture.state.candidate != nil }
        XCTAssertEqual(fixture.calls, ["git", "merge", "git"])
        XCTAssertFalse(fixture.state.canConfirmMerge(now: fixture.state.presentedAt!))
    }

    func testMergeUsesServerDefaultUnlessExplicitlyOverriddenAndResetsOnReopen() async {
        let methods: [MergeMethod?] = [nil, .squash, .merge, .rebase]
        for method in methods {
            let fixture = IOSActionFixture()
            defer { fixture.merge.teardown() }
            fixture.session.readyToMerge = true
            fixture.state.prepareMerge(); await settle { fixture.state.candidate != nil }
            XCTAssertNil(fixture.state.method)
            fixture.state.method = method
            fixture.state.confirmMerge(now: .distantFuture)
            await settle { fixture.calls.contains("merge") && !fixture.state.busy }
            XCTAssertEqual(fixture.mergeMethod, method)
            XCTAssertEqual(fixture.deleteBranch, true)
            fixture.state.prepareMerge(); await settle { fixture.state.candidate != nil }
            XCTAssertNil(fixture.state.method, "A fresh confirmation must restore the server default")
        }
    }

    func testMergeSerializationAndRefusalsOnlyAffectTheOriginatingSession() async {
        let first = IOSActionFixture()
        let second = IOSActionFixture(merge: first.merge)
        second.session.id = "other"
        defer { first.merge.teardown() }
        first.session.readyToMerge = true; second.session.readyToMerge = true
        first.state.prepareMerge(); await settle { first.state.candidate != nil }
        first.hold = true
        first.state.confirmMerge(now: .distantFuture)
        await settle { first.pending != nil }
        XCTAssertTrue(first.state.busy)
        XCTAssertFalse(second.state.busy)
        second.state.prepareMerge()
        XCTAssertNil(second.state.sheet)
        await second.state.execute(.stop)
        second.session.status = .init(known: .done)
        await second.state.execute(.resume)
        XCTAssertEqual(second.calls, ["stop", "resume"])
        XCTAssertNotNil(second.state.outcome.note)
        // The originating session also rejects concurrent lifecycle writes.
        await first.state.execute(.stop)
        XCTAssertEqual(first.calls, ["git", "merge"])
        first.error = .conflict(code: "merge_confirm_stale", message: "Revision changed")
        first.release()
        await settle { !first.state.busy }
        XCTAssertNotNil(first.state.error)
        XCTAssertNil(second.state.error)
        XCTAssertFalse(second.state.busy)
        first.error = nil
        await first.state.execute(.stop)
        XCTAssertNil(first.state.error, "Successful lifecycle commands clear this session's old refusal")
        XCTAssertNotNil(first.state.outcome.note)
    }

    func testMergePreparationErrorsAreLocalAndBackgroundSnapshotErrorsDoNotLeak() async {
        let merge = MergeModel(reads: .init(snapshot: { throw ShepherdError.notFound }))
        let first = IOSActionFixture(merge: merge)
        let second = IOSActionFixture(merge: merge)
        defer { merge.teardown() }
        await merge.refresh()
        XCTAssertNotNil(merge.error)
        XCTAssertNil(first.state.error); XCTAssertNil(second.state.error)
        first.session.readyToMerge = true
        first.error = .notFound
        first.state.prepareMerge()
        await settle { first.calls == ["git"] && !first.state.busy }
        XCTAssertNotNil(first.state.error)
        XCTAssertNil(first.state.sheet)
        XCTAssertNil(second.state.error)
        await second.state.execute(.stop)
        XCTAssertNil(second.state.error)
        XCTAssertNotNil(second.state.outcome.note)
    }

    func testLateMergeFailureAfterNavigationIsDroppedAndUnlocksOrigin() async {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        fixture.session.readyToMerge = true; fixture.hold = true
        fixture.state.prepareMerge(); await settle { fixture.pending != nil }
        fixture.selected = false; fixture.replacementAllowed = false
        fixture.state.detailDidDisappear()
        fixture.error = .notFound; fixture.release()
        await settle { !fixture.state.busy }
        XCTAssertNil(fixture.state.error)
        XCTAssertNil(fixture.state.sheet)
    }

    func testCachePrunesRemovedStatesRetainsSelectedArchiveAndWaitsForCommandCompletion() async throws {
        resetStreamSeams()
        defer { resetStreamSeams() }
        let launch = try IOSLaunchEnvironment(configuration: .init(isIsolated: true))
        let app = launch.makeModel()
        let profile = try app.addRemoteProfile(name: "Fixture", address: "http://127.0.0.1:1")
        await app.activate(profile)
        defer { app.deactivate() }
        // The activated store keeps bootstrapping against the unreachable address and
        // holds every pushed frame in its snapshot-load buffer until a load ends, so it
        // cannot order these events. An unstarted store applies them synchronously; only
        // the Actions and Merge extensions are borrowed from the activation.
        let store = try SessionStore(profile: ServerProfile(name: "fixture",
            baseURL: URL(string: "http://127.0.0.1:1")!, mode: .local), credentials: InMemoryCredentialStore())
        let controller = IOSSessionActions(store: store, app: app)
        defer { controller.teardown() }
        let session = PreviewData.session()
        store.apply(.sessionNew(session))
        var state: IOSSessionActionState? = controller.state(for: session)
        state?.amendment = "saved draft"
        weak var removed = state
        app.selectedSessionID = session.id
        store.apply(.sessionArchived(.init(id: session.id)))
        // A later list change exercises reconciliation while the archive is selected.
        let live = PreviewData.session(id: "live")
        store.apply(.sessionNew(live))
        _ = controller.state(for: live)
        await settle { controller.cachedSessionIDs.contains(live.id) }
        XCTAssertTrue(state === controller.state(for: session))
        XCTAssertEqual(state?.amendment, "saved draft")
        app.selectedSessionID = nil
        state = nil
        await settle { removed == nil && !controller.cachedSessionIDs.contains(session.id) }

        let inFlight = controller.state(for: live)
        var pending: CheckedContinuation<Void, Never>?
        var completed = false
        let relaunch = Task {
            await inFlight.command.run({
                // Relaunch archives its source before the request returns its replacement.
                store.apply(.sessionArchived(.init(id: live.id)))
                await withCheckedContinuation { pending = $0 }
                completed = true
            }, failureCopy: { $0 }, isCurrent: { true })
        }
        await settle { pending != nil }
        // Another removed row must be pruned without dropping the unfinished relaunch.
        let other = PreviewData.session(id: "other")
        store.apply(.sessionNew(other))
        _ = controller.state(for: other)
        store.apply(.sessionArchived(.init(id: other.id)))
        await settle { !controller.cachedSessionIDs.contains(other.id) }
        XCTAssertTrue(controller.cachedSessionIDs.contains(live.id))
        XCTAssertTrue(inFlight.command.busy)
        pending?.resume(); pending = nil
        _ = await relaunch.value
        await settle { controller.cachedSessionIDs.isEmpty }
        XCTAssertTrue(completed)
        XCTAssertNil(inFlight.sheet)
    }

    func testMergeRejectsUnknownRolesLostReadyAndChangedSelection() async throws {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        fixture.session.readyToMerge = true
        fixture.git = try IOSActionFixture.decodeGit(handoff: "future-role")
        fixture.state.prepareMerge(); await settle { fixture.state.candidate != nil }
        XCTAssertFalse(fixture.state.canConfirmMerge(now: .distantFuture))
        fixture.state.dismiss(); fixture.git = try IOSActionFixture.decodeGit()
        fixture.state.prepareMerge(); await settle { fixture.state.candidate != nil }
        fixture.session.readyToMerge = false
        fixture.state.confirmMerge(now: .distantFuture)
        fixture.session.readyToMerge = true; fixture.selected = false
        fixture.state.confirmMerge(now: .distantFuture)
        XCTAssertEqual(fixture.calls, ["git", "git"])
    }

    func testActivationInstallsActionsAndMergeInputsWithoutMacHost() async throws {
        resetStreamSeams()
        defer { resetStreamSeams() }
        let launch = try IOSLaunchEnvironment(configuration: .init(isIsolated: true))
        let app = launch.makeModel()
        let profile = try app.addRemoteProfile(name: "Fixture", address: "http://127.0.0.1:1")
        await app.activate(profile)
        defer { app.deactivate() }
        XCTAssertNotNil(app.extension(IOSSessionActions.self))
        XCTAssertNotNil(app.extension(ActionsModel.self)); XCTAssertNotNil(app.extension(MergeModel.self))
        XCTAssertTrue(MergeInputs.planReviewBlocked(app, "missing"))
        XCTAssertTrue(MergeInputs.terminalEnded(app, "missing"))
        let session = PreviewData.session()
        app.store?.apply(.sessionNew(session))
        let controller = try XCTUnwrap(app.extension(IOSSessionActions.self))
        let state = controller.state(for: session)
        XCTAssertTrue(state === controller.state(for: session))
        XCTAssertFalse(state.allowsWrites)
        await state.execute(.stop)
        XCTAssertEqual(app.liveRequestAudit?.counts.rejected, 0)
        app.deactivate()
        XCTAssertFalse(state.allowsWrites)
        // Prove cleanup restores conservative defaults instead of keeping the
        // process-wide closures installed by makeModel().
        MergeInputs.reviewing = { _, _ in true }
        MergeInputs.git = { _ in [session.id: try! IOSActionFixture.decodeGit()] }
        resetStreamSeams()
        XCTAssertFalse(MergeInputs.reviewing(app, session.id))
        XCTAssertTrue(MergeInputs.git(app).isEmpty)
        XCTAssertTrue(MergeInputs.planReviewBlocked(app, session.id))
        XCTAssertTrue(MergeInputs.terminalEnded(app, session.id))
    }

    func testHoldMergesTheShownPRWithServerDefaultsAndNoSheet() async throws {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        fixture.session.readyToMerge = true
        fixture.git = try IOSActionFixture.decodeGit(extra: ["mergeGate": NSNull(), "mergeStateStatus": "clean"])
        XCTAssertTrue(fixture.state.canHoldMerge(fixture.git))
        fixture.state.holdMerge()
        XCTAssertTrue(fixture.state.merging)
        await settle { fixture.mergePayload != nil && !fixture.merge.busy }
        XCTAssertEqual(fixture.calls, ["merge"], "The hold merges the card's PR without a fresh confirmation read")
        XCTAssertEqual(fixture.mergePayload?.headSha, "fresh-head")
        XCTAssertEqual(fixture.mergePayload?.baseRefName, "develop")
        XCTAssertNil(fixture.mergePayload?.handoff)
        XCTAssertNil(fixture.mergeMethod); XCTAssertNil(fixture.deleteBranch)
        XCTAssertNil(fixture.state.sheet)
        XCTAssertFalse(fixture.state.merging)
        XCTAssertEqual(fixture.state.outcome.note, .success(L.t("prbadge_merged_toast", "42")))
    }

    func testHoldNeverMergesATakeoverALockedPROrWithoutWriteAccess() async throws {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        fixture.session.readyToMerge = true
        // The default fixture names another reviewer and a review block: a takeover.
        XCTAssertTrue(IOSMergeConfirmationFacts.isTakeover(fixture.git))
        XCTAssertFalse(fixture.state.canHoldMerge(fixture.git))
        fixture.state.holdMerge()
        let locked: [[String: Any]] = [["checks": "pending"], ["checks": "failure"], ["mergeStateStatus": "behind"],
            ["mergeStateStatus": "dirty"], ["isDraft": true], ["mergeStateStatus": "blocked"], ["inMergeQueue": true],
            ["state": "merged"]]
        for extra in locked {
            fixture.git = try IOSActionFixture.decodeGit(extra: extra.merging(["mergeGate": NSNull()]) { $1 })
            XCTAssertFalse(fixture.state.canHoldMerge(fixture.git), "\(extra)")
            fixture.state.holdMerge()
        }
        fixture.git = try IOSActionFixture.decodeGit(extra: ["mergeGate": NSNull()])
        XCTAssertTrue(fixture.state.canHoldMerge(fixture.git))
        fixture.writable = false
        XCTAssertFalse(fixture.state.canHoldMerge(fixture.git)); fixture.state.holdMerge()
        fixture.writable = true; fixture.selected = false
        XCTAssertFalse(fixture.state.canHoldMerge(fixture.git)); fixture.state.holdMerge()
        fixture.selected = true; fixture.session.readyToMerge = false
        XCTAssertFalse(fixture.state.canHoldMerge(fixture.git)); fixture.state.holdMerge()
        XCTAssertEqual(fixture.calls, [])
    }

    func testHoldRefusalShowsTheServerErrorInTheCard() async throws {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        fixture.session.readyToMerge = true
        fixture.git = try IOSActionFixture.decodeGit(extra: ["mergeGate": NSNull()])
        fixture.error = ShepherdError.conflict(code: "merge_confirm_stale", message: "Revision changed")
        fixture.state.holdMerge()
        await settle { fixture.calls == ["merge"] && !fixture.merge.busy }
        XCTAssertNotNil(fixture.state.error)
        XCTAssertNil(fixture.state.outcome.note)
        XCTAssertFalse(fixture.state.merging)
    }

    func testReviewRequestReportsSkippedAndFailedButNotStarted() async {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        await fixture.state.requestReview()
        XCTAssertNil(fixture.state.outcome.note); XCTAssertNil(fixture.state.error)
        fixture.reviewStatus = "skipped"
        await fixture.state.requestReview()
        XCTAssertEqual(fixture.state.outcome.note, .warning(L.t("gitrail_review_skipped")))
        fixture.reviewStatus = "declined"
        await fixture.state.requestReview()
        XCTAssertEqual(fixture.state.error, L.t("gitrail_review_failed"))
        fixture.writable = false
        await fixture.state.requestReview()
        XCTAssertEqual(fixture.calls, ["review", "review", "review"])
    }

    func testHideArtifactsCallsTheServerOnceAndSaysSo() async {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        await fixture.state.hideArtifacts()
        XCTAssertEqual(fixture.calls, ["hideArtifacts"])
        XCTAssertEqual(fixture.state.outcome.note, .success(L.t("artifactrow_hidden_toast")))
        fixture.failures["hideArtifacts"] = .notFound
        await fixture.state.hideArtifacts()
        XCTAssertEqual(fixture.state.error, L.t("artifactrow_hide_failed"))
        // Read-only: the menu offers no hide, and the state refuses one.
        fixture.writable = false
        await fixture.state.hideArtifacts()
        XCTAssertEqual(fixture.calls, ["hideArtifacts", "hideArtifacts"])
    }

    func testNextStepSteersOnceAndSaysSent() async throws {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        let red = try IOSActionFixture.decodeGit(extra: ["checks": "failure"])
        fixture.hold = true
        async let first = fixture.state.sendStep(.fixCI, git: red, base: "main")
        await settle { fixture.calls == ["reply"] }
        // A double tap while the first steer is in flight sends nothing.
        let second = await fixture.state.sendStep(.fixCI, git: red, base: "main")
        fixture.release()
        let sent = await first
        XCTAssertTrue(sent); XCTAssertFalse(second)
        XCTAssertEqual(fixture.replies, [MergeRowRules.ciFixSteer(red)])
        XCTAssertTrue(fixture.state.stepSent)
        // Still "Sent": a later tap sends nothing either.
        let third = await fixture.state.sendStep(.fixCI, git: red, base: "main")
        XCTAssertFalse(third)
        XCTAssertEqual(fixture.calls, ["reply"])
        await settle { !fixture.state.stepSent }
        let rebase = await fixture.state.sendStep(.rebase, git: try IOSActionFixture.decodeGit(extra: ["mergeStateStatus": "behind"]), base: "main")
        XCTAssertTrue(rebase)
        XCTAssertEqual(fixture.replies.last, MergeRowRules.rebaseSteer(base: "main", conflict: false))
    }

    func testNextStepFailureShowsInTheCardAndFreesTheButton() async throws {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        fixture.error = .notFound
        let red = try IOSActionFixture.decodeGit(extra: ["checks": "failure"])
        let failed = await fixture.state.sendStep(.fixCI, git: red, base: "main")
        XCTAssertFalse(failed)
        XCTAssertEqual(fixture.state.error, L.t("steerbar_send_failed"))
        XCTAssertFalse(fixture.state.stepSent); XCTAssertFalse(fixture.state.busy)
        // Nothing to send for the decommission step, and a read-only client sends nothing.
        fixture.error = nil
        let decommission = await fixture.state.sendStep(.decommission, git: red, base: "main")
        XCTAssertFalse(decommission)
        fixture.writable = false
        let readOnly = await fixture.state.sendStep(.fixCI, git: red, base: "main")
        XCTAssertFalse(readOnly)
        XCTAssertEqual(fixture.calls, ["reply"])
    }

    func testAutopilotIsTheSessionOverrideElseTheRepoDefault() async {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        XCTAssertFalse(fixture.state.autopilot)
        fixture.repoAutopilotDefault = true
        await fixture.state.loadRepoAutopilot()
        await fixture.state.loadRepoAutopilot()
        XCTAssertTrue(fixture.state.autopilot)
        XCTAssertEqual(fixture.calls, ["repoConfig"])
        fixture.session.autopilotEnabled = false
        XCTAssertFalse(fixture.state.autopilot)

        let own = IOSActionFixture()
        defer { own.merge.teardown() }
        own.session.autopilotEnabled = true
        await own.state.loadRepoAutopilot()
        XCTAssertTrue(own.state.autopilot)
        XCTAssertEqual(own.calls, [])
    }

    /// #4289: the progress strip reads auto-address once per session state, so switching between
    /// Chat and Terminal (which rebuilds the strip) sends no second request.
    func testRepoAutoAddressIsReadOncePerSessionState() async {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        XCTAssertFalse(fixture.state.repoAutoAddress)
        await fixture.state.loadRepoAutoAddress()
        await fixture.state.loadRepoAutoAddress()
        XCTAssertTrue(fixture.state.repoAutoAddress)
        XCTAssertEqual(fixture.calls, ["repoAutoAddress"])
    }

    func testRenderFixtureImages() async throws {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        let directory = URL(fileURLWithPath: "/private/tmp/claude-501/-Users-kai-osthoff-githubrepos-shepherd/36c6a6cb-46a0-4781-99da-a39e745b0a43/scratchpad/ios-actions")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let recap = Recap(sessionId: fixture.session.id, state: .init(known: .ready), verdict: .init(known: .ready),
            headline: "iPhone session steering is ready", body: "Added shared session commands and deliberate merge confirmation.",
            openItems: ["Check the iPhone layout before shipping."], changedFiles: ["Actions/IOSSessionActions.swift"], updatedAt: 1)
        func render<V: View>(_ view: V, _ name: String, large: Bool = false, height: CGFloat = 700) throws {
            let framed = view.padding(16).frame(width: 390, height: height, alignment: .topLeading)
                .background(SessionListStyle.background).preferredColorScheme(.dark)
                .environment(\.dynamicTypeSize, large ? .accessibility1 : .large)
            let renderer = ImageRenderer(content: framed); renderer.scale = 2
            try XCTUnwrap(renderer.uiImage?.pngData()).write(to: directory.appendingPathComponent(name + ".png"))
        }
        func bar(_ ready: Bool = false) -> some View {
            IOSSessionActionBarContent(session: fixture.session, state: fixture.state, recap: recap, repos: [], canMerge: ready, rendersStaticFixture: true)
        }
        try render(bar(), "actions-running", height: 330)
        fixture.session.status = .init(known: .done); fixture.session.readyToMerge = true
        try render(bar(true), "actions-ready", height: 380)
        try render(bar(true), "actions-large-type", large: true, height: 650)
        fixture.writable = false
        try render(bar(), "actions-read-only", height: 380)
        fixture.writable = true; fixture.session.readyToMerge = false
        fixture.state.present(.amend); fixture.state.amendment = "Also check the German labels with VoiceOver."
        try render(IOSActionEditorContent(session: fixture.session, state: fixture.state, repos: [], kind: .amend,
            rendersStaticFixture: true), "amend")
        fixture.state.present(.relaunch)
        try render(IOSActionEditorContent(session: fixture.session, state: fixture.state, repos: [], kind: .relaunch,
            rendersStaticFixture: true), "relaunch")
        fixture.session.sandboxApplied = .standard; fixture.state.presentRelaunchTrusted()
        try render(IOSActionEditorContent(session: fixture.session, state: fixture.state, repos: [], kind: .relaunchTrusted,
            rendersStaticFixture: true), "relaunch-trusted")
        fixture.state.dismiss(); fixture.session.readyToMerge = true
        fixture.state.prepareMerge(); await settle { fixture.state.candidate != nil }
        try render(IOSMergeConfirmationContent(session: fixture.session, state: fixture.state,
            clock: .distantFuture, rendersStaticFixture: true), "merge-confirmation", height: 760)
        try render(IOSRecapContent(recap: recap), "recap")
        try render(IOSActionFeedback(error: L.t("recap_regenerate_failed"), busy: true, rendersStaticFixture: true), "progress-error", height: 250)
        try render(IOSActionFeedback(note: .success(L.t("prbadge_merged_toast", "42"))), "merge-success", height: 200)
        fixture.state.dismiss()
        func card(_ git: GitState, canMerge: Bool = true, alive: Bool? = nil, verdict: ReviewVerdict? = nil) -> some View {
            IOSMergeCard(session: fixture.session, state: fixture.state, git: git, verdict: verdict, reviewing: false,
                canMerge: canMerge, alive: alive, rendersStaticFixture: true)
        }
        let ready = try IOSActionFixture.decodeGit(extra: ["mergeGate": NSNull(), "mergeStateStatus": "clean"])
        try render(card(ready), "merge-card-ready", height: 160)
        try render(card(ready), "merge-card-large-type", large: true, height: 520)
        try render(card(try IOSActionFixture.decodeGit(extra: ["mergeGate": NSNull(), "checks": "pending"])), "merge-card-ci-running", height: 160)
        try render(card(try IOSActionFixture.decodeGit(extra: ["mergeGate": NSNull(), "checks": "failure", "mergeStateStatus": "unstable"])),
            "merge-card-ci-failed", height: 160)
        try render(card(try IOSActionFixture.decodeGit(extra: ["mergeGate": NSNull(), "mergeStateStatus": "behind"])), "merge-card-behind", height: 160)
        try render(card(try IOSActionFixture.decodeGit(extra: ["mergeStateStatus": "clean"])), "merge-card-takeover", height: 160)
        // #4324: a technical critic failure on the current head locks Merge and shows the server's retry state.
        func criticError(_ extra: [String: Any]) throws -> ReviewVerdict {
            var payload: [String: Any] = ["sessionId": fixture.session.id, "headSha": "fresh-head", "decision": "error",
                "summary": "", "body": "", "findings": [], "addressRound": 0, "addressCap": 3, "finalRoundPending": false,
                "finalRoundTimeoutMs": 0, "updatedAt": 1]
            payload.merge(extra) { $1 }
            return try JSONDecoder().decode(ReviewVerdict.self, from: JSONSerialization.data(withJSONObject: payload))
        }
        try render(card(ready, verdict: try criticError(["errorRound": 1, "autoRetryAt": 1_800_000_000_000])),
            "merge-card-critic-retry", height: 200)
        try render(card(ready, verdict: try criticError(["errorRound": 3, "autoRetryAt": NSNull()])),
            "merge-card-critic-exhausted", height: 200)
        fixture.writable = false
        try render(card(ready, canMerge: false), "merge-card-read-only", height: 200)
        // #3718: the next step in the main slot.
        fixture.writable = true; fixture.session.readyToMerge = false; fixture.session.status = .init(known: .running)
        let red = try IOSActionFixture.decodeGit(extra: ["mergeGate": NSNull(), "checks": "failure", "mergeStateStatus": "blocked"])
        try render(card(red), "merge-card-fix-ci", height: 160)
        try render(card(try IOSActionFixture.decodeGit(extra: ["mergeGate": NSNull(), "mergeStateStatus": "dirty"])),
            "merge-card-rebase", height: 160)
        try render(card(red, alive: false), "merge-card-locked-not-live", height: 200)
        try render(card(red, alive: false), "merge-card-locked-large-type", large: true, height: 560)
        fixture.session.autopilotEnabled = true
        try render(card(red), "merge-card-autopilot", height: 160)
        fixture.session.autopilotEnabled = nil
        try render(card(try IOSActionFixture.decodeGit(extra: ["mergeGate": NSNull(), "state": "merged"])), "merge-card-merged", height: 160)
        // #3878: the artifact card without a PR, and the artifact row inside the merge card.
        let artifact = try JSONDecoder().decode(SessionArtifact.self, from: Data(#"{"url":"https://claude.ai/artifact/GEQx5QVP82WzdTBfcxx313","title":"Onboarding flow: three variants of the first-run screen","versions":3,"firstSeenAt":1,"updatedAt":1,"toolUseId":null}"#.utf8))
        try render(IOSArtifactCard(artifacts: [artifact], rendersStaticFixture: true), "artifact-card", height: 160)
        try render(IOSArtifactCard(artifacts: [artifact], rendersStaticFixture: true), "artifact-card-large-type", large: true, height: 520)
        // #3879: several artifacts — the card names the count, the merge row opens the menu.
        let earlier = try JSONDecoder().decode(SessionArtifact.self, from: Data(#"{"url":"https://claude.ai/artifact/abc","title":"Pricing table","versions":1,"firstSeenAt":1,"updatedAt":0,"toolUseId":null}"#.utf8))
        try render(IOSArtifactCard(artifacts: [artifact, earlier], rendersStaticFixture: true), "artifact-card-several", height: 160)
        func artifactRow(_ artifacts: [SessionArtifact] = [artifact]) -> some View {
            IOSMergeCard(session: fixture.session, state: fixture.state, git: ready, verdict: nil, reviewing: false,
                canMerge: true, artifacts: artifacts, rendersStaticFixture: true)
        }
        fixture.session.readyToMerge = true; fixture.session.status = .init(known: .done)
        try render(artifactRow(), "merge-card-artifact", height: 220)
        try render(artifactRow(), "merge-card-artifact-large-type", large: true, height: 700)
        try render(artifactRow([artifact, earlier]), "merge-card-artifacts-several", height: 220)
    }

    func testMirroredAutopilotNeverReadsThisServersRepoConfig() async {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        fixture.repoAutopilotDefault = true
        fixture.session.host = .init(instanceId: "linux", name: "Linux", platform: .init(known: .linux))
        await fixture.state.loadRepoAutopilot()
        XCTAssertFalse(fixture.state.autopilot)
        XCTAssertEqual(fixture.calls, [])
    }

    func testMirroredMergeCardFollowsTheMachineConnectionAndNeverActsOnAShadowedSession() async throws {
        resetStreamSeams()
        defer { resetStreamSeams() }
        let app = try IOSLaunchEnvironment(configuration: .init(isIsolated: true)).makeModel()
        let profile = try app.addRemoteProfile(name: "Fixture", address: "http://127.0.0.1:1")
        await app.activate(profile)
        defer { app.deactivate() }
        // Writable, as a signed-in non-isolated app is; no request leaves this test.
        app.liveRequestAudit = nil; app.allowsTerminalInput = true
        let store = try XCTUnwrap(app.store)
        let controller = try XCTUnwrap(app.extension(IOSSessionActions.self))
        var mirrored = PreviewData.session(id: "mirrored-merge")
        mirrored.host = .init(instanceId: "linux", name: "Linux", platform: .init(known: .linux))
        mirrored.connection = SessionConnection(state: .init(known: .connected), since: 1)
        store.acceptSession(mirrored)
        app.selectedSessionID = mirrored.id
        let state = controller.state(for: mirrored)
        // Connected: Merge and Decommission run on the machine; its lifecycle menu stays empty.
        XCTAssertTrue(state.allowsWrites)
        XCTAssertTrue(state.canDecommission)
        XCTAssertTrue(state.actions.isEmpty)
        XCTAssertTrue(IOSRemoteMergeCard.offersCard(mirrored, visible: store.visibleSession(id: mirrored.id)))
        XCTAssertNil(IOSRemoteMergeCard.lockedNote(mirrored))

        // Disconnected: the card stays readable, every write is locked and says why.
        mirrored.connection = SessionConnection(state: .init(known: .disconnected), since: 1)
        store.acceptSession(mirrored)
        XCTAssertFalse(state.allowsWrites)
        XCTAssertFalse(state.canDecommission)
        XCTAssertTrue(IOSRemoteMergeCard.offersCard(mirrored, visible: store.visibleSession(id: mirrored.id)))
        XCTAssertEqual(IOSRemoteMergeCard.lockedNote(mirrored), L.t("remote_detail_actions_unavailable_aria", "Linux"))

        // The server answers a local session with the same id: the mirrored one gets no card.
        store.apply(.sessionNew(PreviewData.session(id: mirrored.id)))
        XCTAssertFalse(IOSRemoteMergeCard.offersCard(mirrored, visible: store.visibleSession(id: mirrored.id)))
        XCTAssertFalse(IOSRemoteMergeCard.offersCard(PreviewData.session(id: "local"), visible: PreviewData.session(id: "local")))
    }

    func testSheetBindingShowsAndClosesOnlyItsOwnKinds() {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        let card = fixture.state.sheetBinding([.merge, .decommission])
        let menu = fixture.state.sheetBinding([.continueWith])
        fixture.state.sheet = .merge
        XCTAssertEqual(card.wrappedValue, .merge)
        XCTAssertNil(menu.wrappedValue)
        menu.wrappedValue = nil // the other host's dismissal never closes this sheet
        XCTAssertEqual(fixture.state.sheet, .merge)
        card.wrappedValue = nil
        XCTAssertNil(fixture.state.sheet)
    }

    func testDecommissionIsOfferedForEveryLiveSessionButNeverArchivedOrReadOnly() {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        for status in [SessionStatusKnown.running, .blocked, .idle, .done] {
            fixture.session.status = .init(known: status)
            XCTAssertTrue(fixture.state.canDecommission)
        }
        fixture.session.status = .init(known: .archived)
        XCTAssertFalse(fixture.state.canDecommission)
        fixture.state.presentDecommission()
        XCTAssertNil(fixture.state.sheet)
        fixture.session.status = .init(known: .done); fixture.writable = false
        XCTAssertFalse(fixture.state.canDecommission)
        fixture.state.presentDecommission()
        XCTAssertNil(fixture.state.sheet)
        fixture.writable = true; fixture.selected = false
        fixture.state.presentDecommission()
        XCTAssertNil(fixture.state.sheet)
        fixture.selected = true; fixture.state.invalidate()
        XCTAssertFalse(fixture.state.canDecommission)
        XCTAssertTrue(fixture.calls.isEmpty)
    }

    func testDecommissionReadsLeftoversAndFreshPRAndOffersTheWebChoices() async throws {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        fixture.git = try IOSActionFixture.decodeGit(extra: ["state": "none"])
        fixture.state.presentDecommission()
        XCTAssertEqual(fixture.state.sheet, .decommission)
        XCTAssertFalse(fixture.state.decommission.loaded)
        XCTAssertFalse(fixture.state.canConfirmDecommission(.keep, now: .distantFuture))
        await settle { fixture.state.decommission.loaded }
        XCTAssertEqual(Set(fixture.calls), ["leftovers", "git"])
        XCTAssertEqual(fixture.state.decommission.choices, [.keep])
        XCTAssertFalse(fixture.state.decommission.asksAboutPR)
        XCTAssertFalse(fixture.state.decommission.probesUnavailable)

        let github: [String: Any] = ["kind": "github", "mergeStateStatus": "clean"]
        fixture.state.dismiss()
        fixture.git = try IOSActionFixture.decodeGit(extra: github)
        fixture.state.presentDecommission(); await settle { fixture.state.decommission.loaded }
        XCTAssertEqual(fixture.state.decommission.choices, [.keep, .merge, .close])
        XCTAssertTrue(IOSMergeConfirmationFacts.isTakeover(fixture.state.decommission.git))
        XCTAssertFalse(IOSMergeConfirmationFacts.isTakeover(nil))

        let blocked: [[String: Any]] = [["isDraft": true], ["mergeStateStatus": "dirty"],
            ["mergeStateStatus": "unknown", "checks": "failure"], ["kind": "local"]]
        for block in blocked {
            fixture.state.dismiss()
            fixture.git = try IOSActionFixture.decodeGit(extra: github.merging(block) { $1 })
            fixture.state.presentDecommission(); await settle { fixture.state.decommission.loaded }
            XCTAssertEqual(fixture.state.decommission.choices, [.keep, .close], "\(block)")
        }
    }

    func testDecommissionProbeFailuresNeverBlockAndFallBackToTheCachedPR() async throws {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        fixture.failures = ["leftovers": .notFound, "git": .notFound]
        fixture.state.presentDecommission(); await settle { fixture.state.decommission.loaded }
        XCTAssertTrue(fixture.state.decommission.probesUnavailable)
        XCTAssertTrue(fixture.state.decommission.leftovers.isEmpty)
        XCTAssertEqual(fixture.state.decommission.git?.number, 42)
        XCTAssertEqual(fixture.state.decommission.choices, [.keep, .close])

        fixture.state.dismiss(); fixture.failures = [:]
        fixture.leftovers = try IOSActionFixture.decodeLeftovers(["vite"], probesUnavailable: true)
        fixture.state.presentDecommission(); await settle { fixture.state.decommission.loaded }
        XCTAssertTrue(fixture.state.decommission.probesUnavailable)
        XCTAssertEqual(fixture.state.decommission.leftovers.map(\.key), ["vite"])
        fixture.calls = []
        await fixture.state.confirmDecommission(.keep, now: .distantFuture)
        XCTAssertEqual(fixture.calls, ["archive"])
        XCTAssertNil(fixture.reap, "Nothing selected reaps nothing")
    }

    func testDecommissionArmsLikeTheMergeConfirmation() async throws {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        fixture.state.presentDecommission(); await settle { fixture.state.decommission.loaded }
        let opened = try XCTUnwrap(fixture.state.presentedAt)
        XCTAssertFalse(fixture.state.canConfirmDecommission(.keep, now: opened))
        await fixture.state.confirmDecommission(.keep, now: opened)
        XCTAssertFalse(fixture.calls.contains("archive"))
        XCTAssertTrue(fixture.state.canConfirmDecommission(.keep, now: opened.addingTimeInterval(0.4)))
        XCTAssertFalse(fixture.state.canConfirmDecommission(.merge, now: .distantFuture),
            "A PR on a forge without a merge is never offered one")
    }

    func testDecommissionChoicesRunThePRStepThenArchiveWithTheSelectedLeftovers() async throws {
        let cases: [(IOSDecommissionChoice, [String])] = [
            (.keep, ["archive"]), (.close, ["closePR", "archive"]), (.merge, ["merge", "archive"]),
        ]
        for (choice, expected) in cases {
            let fixture = IOSActionFixture()
            defer { fixture.merge.teardown() }
            fixture.git = try IOSActionFixture.decodeGit(extra: ["kind": "github", "mergeStateStatus": "clean"])
            fixture.leftovers = try IOSActionFixture.decodeLeftovers(["b", "a", "c"])
            fixture.state.presentDecommission(); await settle { fixture.state.decommission.loaded }
            fixture.calls = []
            fixture.state.decommission.reap = ["b", "a"]
            await fixture.state.confirmDecommission(choice, now: .distantFuture)
            XCTAssertEqual(fixture.calls, expected)
            XCTAssertEqual(fixture.reap, ["a", "b"])
            XCTAssertNil(fixture.state.sheet)
            XCTAssertNil(fixture.state.error)
            XCTAssertEqual(fixture.decommissionedID, fixture.session.id)
            if choice == .merge {
                XCTAssertNil(fixture.mergeMethod)
                XCTAssertEqual(fixture.deleteBranch, true)
                XCTAssertEqual(fixture.mergePayload?.headSha, "fresh-head")
                XCTAssertEqual(fixture.mergePayload?.handoffWho, "alex")
                XCTAssertEqual(fixture.mergePayload?.reviewBlockBy, "sam")
            }
        }
    }

    func testDecommissionArchiveFailureRetriesOnlyTheArchive() async throws {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        fixture.state.presentDecommission(); await settle { fixture.state.decommission.loaded }
        fixture.calls = []
        fixture.failures = ["archive": .notFound]
        await fixture.state.confirmDecommission(.close, now: .distantFuture)
        XCTAssertEqual(fixture.calls, ["closePR", "archive"])
        XCTAssertEqual(fixture.state.sheet, .decommission)
        XCTAssertEqual(fixture.state.error, L.t("native_archive_failed", ShepherdErrorCopy.message(ShepherdError.notFound)))
        XCTAssertEqual(fixture.state.decommission.choices, [.keep], "The PR is settled; only the archive is left")
        XCTAssertNil(fixture.decommissionedID)
        fixture.failures = [:]
        await fixture.state.confirmDecommission(.keep, now: .distantFuture)
        XCTAssertEqual(fixture.calls, ["closePR", "archive", "archive"])
        XCTAssertNil(fixture.state.sheet)
        XCTAssertEqual(fixture.decommissionedID, fixture.session.id)
    }

    func testDecommissionMergeRefusalRereadsThePRBeforeARetry() async throws {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        let github: [String: Any] = ["kind": "github", "mergeStateStatus": "clean"]
        fixture.git = try IOSActionFixture.decodeGit(extra: github)
        fixture.state.presentDecommission(); await settle { fixture.state.decommission.loaded }
        fixture.calls = []
        fixture.git = try IOSActionFixture.decodeGit(extra: github.merging(["headSha": "newer-head"]) { $1 })
        fixture.failures = ["merge": ShepherdError.conflict(code: "merge_confirm_stale", message: "Revision changed")]
        await fixture.state.confirmDecommission(.merge, now: .distantFuture)
        XCTAssertEqual(fixture.calls, ["merge", "git"])
        XCTAssertEqual(fixture.mergePayload?.headSha, "fresh-head")
        XCTAssertNotNil(fixture.state.error)
        XCTAssertEqual(fixture.state.sheet, .decommission)
        XCTAssertTrue(fixture.state.decommission.loaded)
        XCTAssertEqual(fixture.state.decommission.git?.headSha, "newer-head")
        XCTAssertEqual(fixture.state.decommission.choices, [.keep, .merge, .close])
        fixture.failures = [:]
        await fixture.state.confirmDecommission(.merge, now: .distantFuture)
        XCTAssertEqual(fixture.mergePayload?.headSha, "newer-head")
        XCTAssertEqual(fixture.calls, ["merge", "git", "merge", "archive"])
    }

    func testDecommissionSuccessLeavesTheDetailOnlyWhileStillSelected() async throws {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        fixture.state.presentDecommission(); await settle { fixture.state.decommission.loaded }
        fixture.hold = true
        let task = Task { await fixture.state.confirmDecommission(.keep, now: .distantFuture) }
        await settle { fixture.pending != nil }
        XCTAssertTrue(fixture.state.busy)
        fixture.state.dismiss()
        XCTAssertEqual(fixture.state.sheet, .decommission, "A running decommission cannot be dismissed")
        fixture.selected = false
        fixture.release(); await task.value
        XCTAssertEqual(fixture.calls.last, "archive")
        XCTAssertNil(fixture.state.sheet)
        XCTAssertNil(fixture.decommissionedID)
    }

    func testHeldDecommissionArchivesAtOnceWhenNothingIsLeftToChoose() async throws {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        fixture.git = try IOSActionFixture.decodeGit(extra: ["state": "none"])
        await fixture.state.decommissionHeld()
        XCTAssertEqual(Set(fixture.calls.prefix(2)), ["leftovers", "git"])
        XCTAssertEqual(fixture.calls.last, "archive")
        XCTAssertNil(fixture.reap)
        XCTAssertNil(fixture.state.sheet)
        XCTAssertNil(fixture.state.error)
        XCTAssertFalse(fixture.state.busy)
        XCTAssertEqual(fixture.decommissionedID, fixture.session.id)

        // A host that cannot detect leftovers is a notice, not a choice: the hold still archives.
        let unknown = IOSActionFixture()
        defer { unknown.merge.teardown() }
        unknown.git = try IOSActionFixture.decodeGit(extra: ["state": "none"])
        unknown.leftovers = try IOSActionFixture.decodeLeftovers([], probesUnavailable: true)
        await unknown.state.decommissionHeld()
        XCTAssertEqual(unknown.calls.last, "archive")
        XCTAssertNil(unknown.state.sheet)
        XCTAssertEqual(unknown.decommissionedID, unknown.session.id)
    }

    func testHeldDecommissionOpensTheSheetOnlyForAnOpenPROrLeftovers() async throws {
        let pr = IOSActionFixture()
        defer { pr.merge.teardown() }
        await pr.state.decommissionHeld()
        XCTAssertEqual(Set(pr.calls), ["leftovers", "git"])
        XCTAssertEqual(pr.state.sheet, .decommission)
        XCTAssertTrue(pr.state.decommission.loaded)
        XCTAssertTrue(pr.state.decommission.asksAboutPR)
        XCTAssertNotNil(pr.state.presentedAt)
        XCTAssertFalse(pr.state.busy)
        XCTAssertNil(pr.decommissionedID)

        let leftovers = IOSActionFixture()
        defer { leftovers.merge.teardown() }
        leftovers.git = try IOSActionFixture.decodeGit(extra: ["state": "none"])
        leftovers.leftovers = try IOSActionFixture.decodeLeftovers(["vite"])
        await leftovers.state.decommissionHeld()
        XCTAssertEqual(leftovers.state.sheet, .decommission)
        XCTAssertEqual(leftovers.state.decommission.leftovers.map(\.key), ["vite"])
        XCTAssertEqual(leftovers.state.decommission.choices, [.keep])
        XCTAssertFalse(leftovers.calls.contains("archive"))
        leftovers.state.decommission.reap = ["vite"]
        await leftovers.state.confirmDecommission(.keep, now: .distantFuture)
        XCTAssertEqual(leftovers.calls.last, "archive")
        XCTAssertEqual(leftovers.reap, ["vite"])
        XCTAssertEqual(leftovers.decommissionedID, leftovers.session.id)
    }

    func testHeldDecommissionProbeFailuresFallBackToTheCachedPR() async throws {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        fixture.failures = ["leftovers": .notFound, "git": .notFound]
        await fixture.state.decommissionHeld()
        XCTAssertEqual(fixture.state.sheet, .decommission, "The cached snapshot still shows the open PR")
        XCTAssertEqual(fixture.state.decommission.git?.number, 42)
        XCTAssertNil(fixture.state.error)
        XCTAssertFalse(fixture.calls.contains("archive"))
    }

    func testHeldDecommissionArchiveFailureStaysOnTheSession() async throws {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        fixture.git = try IOSActionFixture.decodeGit(extra: ["state": "none"])
        fixture.failures = ["archive": .notFound]
        await fixture.state.decommissionHeld()
        XCTAssertEqual(fixture.calls.last, "archive")
        XCTAssertEqual(fixture.state.error, L.t("native_archive_failed", ShepherdErrorCopy.message(ShepherdError.notFound)))
        XCTAssertNil(fixture.state.sheet)
        XCTAssertNil(fixture.decommissionedID)
    }

    func testHeldDecommissionIsGatedLikeTheSheet() async throws {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        fixture.git = try IOSActionFixture.decodeGit(extra: ["state": "none"])
        fixture.session.status = .init(known: .archived)
        await fixture.state.decommissionHeld()
        fixture.session.status = .init(known: .done); fixture.writable = false
        await fixture.state.decommissionHeld()
        fixture.writable = true; fixture.selected = false
        await fixture.state.decommissionHeld()
        fixture.selected = true; fixture.state.invalidate()
        await fixture.state.decommissionHeld()
        XCTAssertTrue(fixture.calls.isEmpty)
        XCTAssertNil(fixture.state.sheet)
        XCTAssertNil(fixture.decommissionedID)
    }

    func testMergeAvailableMatchesTheWebPredicate() throws {
        func pr(_ over: [String: Any]) throws -> GitState {
            let base: [String: Any] = ["kind": "github", "state": "open", "number": 12, "checks": "success", "deployConfigured": false]
            let payload = base.merging(over) { $1 }
            return try JSONDecoder().decode(GitState.self, from: JSONSerialization.data(withJSONObject: payload))
        }
        let available: [[String: Any]] = [
            [:], ["kind": "gitea"], ["mergeable": NSNull()], ["mergeStateStatus": "clean", "checks": "failure"],
            ["mergeStateStatus": "unstable", "checks": "failure"], ["checks": "pending"],
            ["mergeable": true, "mergeStateStatus": "clean"],
        ]
        let unavailable: [[String: Any]] = [
            ["kind": "local"], ["state": "merged"], ["state": "closed"], ["state": "none"], ["number": NSNull()],
            ["isDraft": true], ["mergeable": false], ["mergeStateStatus": "blocked"], ["mergeStateStatus": "behind"],
            ["mergeStateStatus": "unknown", "checks": "failure"], ["checks": "failure"],
            ["mergeable": NSNull(), "mergeStateStatus": "dirty"],
        ]
        XCTAssertFalse(MergeConfirmationRules.mergeAvailable(nil))
        for over in available { XCTAssertTrue(MergeConfirmationRules.mergeAvailable(try pr(over)), "\(over)") }
        for over in unavailable { XCTAssertFalse(MergeConfirmationRules.mergeAvailable(try pr(over)), "\(over)") }
    }

    func testContinueSelectionKeepsRefreshedStateAndAcceptsOnlyNewDestinations() throws {
        let store = try SessionStore(profile: ServerProfile(name: "fixture",
            baseURL: URL(string: "http://127.0.0.1:1")!, mode: .local), credentials: InMemoryCredentialStore())
        defer { store.stop() }
        let response = PreviewData.session(id: "source")
        var refreshed = response
        refreshed.status = .init(known: .done); refreshed.agentProvider = .codex
        store.acceptSession(refreshed)
        XCTAssertEqual(IOSSessionActions.replacementSession(response, originalID: "source", store: store), refreshed)
        XCTAssertEqual(store.session(id: "source"), refreshed)
        store.apply(.sessionArchived(.init(id: "source")))
        XCTAssertNil(IOSSessionActions.replacementSession(response, originalID: "source", store: store))
        XCTAssertNil(store.session(id: "source"))
        var moved = PreviewData.session(id: "moved")
        moved.host = .init(instanceId: "linux", name: "Linux", platform: .init(known: .linux))
        XCTAssertEqual(IOSSessionActions.replacementSession(moved, originalID: "source", store: store), moved)
        XCTAssertEqual(store.remoteSession(id: "moved"), moved)
    }

    func testContinueSuccessfulReplaceDoesNotFailWhenRefreshFails() async throws {
        let response = PreviewData.session(id: "source")
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [IOSContinueProtocol.self]
        configuration.httpAdditionalHeaders = ["X-Continue-Fixture": try JSONEncoder().encode(response).base64EncodedString()]
        let transport = URLSession(configuration: configuration)
        defer { transport.invalidateAndCancel() }
        let client = try ShepherdClient(profile: .init(name: "fixture", baseURL: URL(string: "https://continue.invalid")!,
            mode: .remote), credentials: InMemoryCredentialStore(), urlSession: transport)
        let store = SessionStore(client: client)
        defer { store.stop() }
        store.acceptSession(response)
        let operations = IOSActionOperations.live(store)
        let choice = ComposeActions(provider: .codex)
        var selected: String?
        let success = await choice.replace(id: response.id, choice: choice.replaceRequest, operation: operations.replace,
            select: { selected = $0.id }, isCurrent: { true })
        XCTAssertTrue(success)
        XCTAssertNil(choice.error)
        XCTAssertEqual(selected, response.id)
    }

    func testContinueHeldNoticeSurvivesSourceRemoval() async {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        fixture.moveHeld = true
        fixture.state.presentContinueWith(); await fixture.state.loadContinueWith()
        fixture.state.continueOptions.pick = "linux"; fixture.hold = true
        let task = Task { await fixture.state.confirmContinueWith() }
        await settle { fixture.pending != nil }
        fixture.sessionPresent = false; fixture.selected = false
        fixture.state.detailDidDisappear()
        fixture.release(); await task.value
        XCTAssertEqual(fixture.continuationNote, .info(L.t("experiment_move_held", "Linux")))
        XCTAssertNil(fixture.selectedReplacement)
    }

    func testContinueLiveControllerSeesMirroredSessions() async throws {
        resetStreamSeams()
        defer { resetStreamSeams() }
        let app = try IOSLaunchEnvironment(configuration: .init(isIsolated: true)).makeModel()
        let profile = try app.addRemoteProfile(name: "Fixture", address: "http://127.0.0.1:1")
        await app.activate(profile)
        defer { app.deactivate() }
        let store = try SessionStore(profile: ServerProfile(name: "fixture",
            baseURL: URL(string: "http://127.0.0.1:1")!, mode: .local), credentials: InMemoryCredentialStore())
        let controller = IOSSessionActions(store: store, app: app)
        defer { controller.teardown() }
        var session = PreviewData.session(id: "mirrored-continue")
        session.host = .init(instanceId: "linux", name: "Linux", platform: .init(known: .linux))
        store.acceptSession(session)
        app.selectedSessionID = session.id
        let state = controller.state(for: session)
        XCTAssertTrue(state.offersContinueWith)
        XCTAssertTrue(state.actions.isEmpty)
        XCTAssertTrue(state.swipeActions.isEmpty)
        XCTAssertFalse(state.canDecommission)
        XCTAssertFalse(state.allowsWrites)
    }

    func testContinueMenuUsesSharedContextRulesAndReadOnlyDisablesPresentation() async {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        for status in [SessionStatusKnown.running, .blocked, .done, .idle, .archived] {
            for comparison in [false, true] {
                fixture.session.status = .init(known: status)
                fixture.session.experimentRole = comparison ? .init(known: .comparison) : nil
                XCTAssertEqual(fixture.state.offersContinueWith, fixture.rules.contextMenu(for: fixture.session).contains(.replace))
            }
        }
        fixture.session.status = .init(known: .done); fixture.session.experimentRole = nil
        fixture.writable = false
        XCTAssertTrue(fixture.state.offersContinueWith)
        fixture.state.presentContinueWith()
        XCTAssertNil(fixture.state.sheet)
        await fixture.state.confirmContinueWith()
        XCTAssertTrue(fixture.calls.isEmpty)
    }

    func testContinueOnOwnMachineReplacesOnlyAndKeepsChosenConfiguration() async throws {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        fixture.state.presentContinueWith()
        await fixture.state.loadContinueWith()
        let choice = try XCTUnwrap(fixture.state.continuation)
        XCTAssertEqual(fixture.placementRepo, fixture.session.repoPath)
        XCTAssertEqual(fixture.state.continueOptions.pick, "own")
        choice.provider = .codex; choice.model = "gpt-6.2-sol"; choice.effort = "high"; choice.handoff = .summarize
        await fixture.state.confirmContinueWith()
        XCTAssertEqual(fixture.calls, ["placement", "replace"])
        XCTAssertEqual(fixture.replaceRequest?.agentProvider, .codex)
        XCTAssertEqual(fixture.replaceRequest?.model, "gpt-6.2-sol")
        XCTAssertEqual(fixture.replaceRequest?.effort, "high")
        XCTAssertEqual(fixture.replaceRequest?.handoffMode, .summarize)
        XCTAssertEqual(fixture.selectedReplacement?.id, fixture.session.id)
        XCTAssertNil(fixture.state.sheet)
    }

    func testContinueOnAnotherMachineMovesOnlyAndSelectsResult() async throws {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        fixture.state.presentContinueWith(); await fixture.state.loadContinueWith()
        fixture.state.continueOptions.pick = "linux"
        let choice = try XCTUnwrap(fixture.state.continuation)
        choice.provider = .codex; choice.model = "gpt-6.2-astra"; choice.effort = "max"; choice.handoff = .summarize
        await fixture.state.confirmContinueWith()
        XCTAssertEqual(fixture.calls, ["placement", "move"])
        XCTAssertEqual(fixture.moveRequest?.target.instanceId, "linux")
        XCTAssertEqual(fixture.moveRequest?.agentProvider, .codex)
        XCTAssertEqual(fixture.moveRequest?.model, "gpt-6.2-astra")
        XCTAssertEqual(fixture.moveRequest?.effort, "max")
        XCTAssertEqual(fixture.moveRequest?.handoffMode, .summarize)
        XCTAssertEqual(fixture.selectedReplacement?.id, "moved")
        XCTAssertNil(fixture.replaceRequest)
    }

    func testContinuePlacementFailureAndMirrorsFallBackToPlainReplace() async {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        fixture.failures["placement"] = .notFound
        fixture.state.presentContinueWith(); await fixture.state.loadContinueWith()
        XCTAssertTrue(fixture.state.continueOptions.machines.isEmpty)
        XCTAssertNil(fixture.state.error)
        await fixture.state.confirmContinueWith()
        XCTAssertEqual(fixture.calls, ["placement", "replace"])
        fixture.calls = []; fixture.failures = [:]
        fixture.session.host = .init(instanceId: "remote", name: "Remote", platform: .init(known: .linux))
        fixture.state.presentContinueWith(); await fixture.state.loadContinueWith()
        XCTAssertTrue(fixture.state.continueOptions.machines.isEmpty)
        await fixture.state.confirmContinueWith()
        XCTAssertEqual(fixture.calls, ["replace"])
    }

    func testContinueHeldAndArchiveFailureNotesBothSurvive() async {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        fixture.moveHeld = true; fixture.archived = false
        fixture.state.presentContinueWith(); await fixture.state.loadContinueWith()
        fixture.state.continueOptions.pick = "linux"
        await fixture.state.confirmContinueWith()
        XCTAssertNil(fixture.selectedReplacement)
        XCTAssertEqual(fixture.state.outcome.note?.tone, .warning)
        XCTAssertEqual(fixture.state.outcome.note?.text,
            L.t("experiment_move_held", "Linux") + "\n" + L.t("experiment_move_not_archived", "Linux"))
        fixture.archived = true
        fixture.state.presentContinueWith(); await fixture.state.loadContinueWith()
        fixture.state.continueOptions.pick = "linux"
        await fixture.state.confirmContinueWith()
        XCTAssertEqual(fixture.state.outcome.note, .info(L.t("experiment_move_held", "Linux")))
    }

    func testContinueMoveCodedFailuresAndReplaceHandoffFailure() async {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        let cases: [(ShepherdError, String)] = [
            (.conflict(code: "move_merging", message: "409"), L.t("experiment_move_merging")),
            (.conflict(code: "move_no_branch", message: "422"), L.t("experiment_move_no_branch")),
            (.upstreamFailure(code: "handoff_push_failed", message: "push reason"), L.t("experiment_move_push_failed", "push reason")),
            (.conflict(code: "remote_target_unavailable", message: "offline"), L.t("newtask_runon_unavailable", "Linux")),
        ]
        for (error, expected) in cases {
            fixture.state.presentContinueWith(); await fixture.state.loadContinueWith()
            fixture.state.continueOptions.pick = "linux"; fixture.error = error
            await fixture.state.confirmContinueWith()
            XCTAssertEqual(fixture.state.error, expected)
            XCTAssertEqual(fixture.state.sheet, .continueWith)
            fixture.error = nil; fixture.state.dismiss()
        }
        XCTAssertEqual(fixture.calls.filter { $0 == "move" }.count, cases.count)
        XCTAssertFalse(fixture.calls.contains("replace"))
        fixture.state.presentContinueWith()
        fixture.error = .conflict(code: "handoff_in_progress", message: "waiting")
        await fixture.state.confirmContinueWith()
        XCTAssertEqual(fixture.state.error, L.t("handoff_failed"))
    }

    func testContinueUncertainMoveClosesSheetSoItCannotStartTwice() async {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        for error in [ShepherdError.upstreamFailure(code: "move_target_unknown", message: "504"), .transport("lost")] {
            fixture.state.presentContinueWith(); await fixture.state.loadContinueWith()
            fixture.state.continueOptions.pick = "linux"; fixture.error = error
            await fixture.state.confirmContinueWith()
            XCTAssertNil(fixture.state.sheet)
            XCTAssertEqual(fixture.state.outcome.note?.tone, .warning)
            XCTAssertFalse(fixture.state.canConfirmContinue)
            await fixture.state.confirmContinueWith()
            fixture.error = nil
        }
        XCTAssertEqual(fixture.calls.filter { $0 == "move" }.count, 2)
        XCTAssertFalse(fixture.calls.contains("replace"))
    }

    func testContinueRejectsSecondConfirmAndLateCompletionsAfterNavigation() async {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        fixture.state.presentContinueWith(); await fixture.state.loadContinueWith()
        fixture.state.continueOptions.pick = "linux"; fixture.hold = true
        let first = Task { await fixture.state.confirmContinueWith() }
        await settle { fixture.pending != nil }
        XCTAssertTrue(fixture.state.busy)
        await fixture.state.confirmContinueWith()
        XCTAssertEqual(fixture.calls, ["placement", "move"])
        fixture.selected = false; fixture.replacementAllowed = false
        fixture.state.detailDidDisappear()
        fixture.release(); await first.value
        XCTAssertNil(fixture.selectedReplacement)
        XCTAssertNil(fixture.state.outcome.note)
        XCTAssertNil(fixture.state.error)
        XCTAssertFalse(fixture.state.busy)
    }

    func testContinueInteractiveDismissDoesNotLeakItsFailureIntoNextAction() async {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        fixture.state.presentContinueWith()
        fixture.error = .conflict(code: "handoff_in_progress", message: "waiting")
        await fixture.state.confirmContinueWith()
        XCTAssertEqual(fixture.state.error, L.t("handoff_failed"))
        // SwiftUI's interactive sheet dismissal clears its binding directly.
        fixture.state.sheet = nil; fixture.error = nil
        await fixture.state.execute(.stop)
        XCTAssertNil(fixture.state.error)
        XCTAssertEqual(fixture.state.outcome.note, .success(L.t("cardmenu_stop_toast", fixture.session.name)))
    }

    func testContinueReadOnlyAfterOpeningRejectsConfirm() async {
        let fixture = IOSActionFixture()
        defer { fixture.merge.teardown() }
        fixture.state.presentContinueWith()
        fixture.writable = false
        XCTAssertFalse(fixture.state.canConfirmContinue)
        await fixture.state.confirmContinueWith()
        XCTAssertTrue(fixture.calls.isEmpty)
    }

    func testPulseRestartNeedsConfirmationAndKeepsBusyThroughGrace() async {
        let fixture = IOSActionFixture(); defer { fixture.merge.teardown() }
        fixture.makeOverdue()
        fixture.state.requestCiRestart(job: "verify / tests")
        XCTAssertTrue(fixture.calls.isEmpty)
        XCTAssertEqual(fixture.state.restartConfirmation, "verify / tests")
        await fixture.state.confirmCiRestart()
        XCTAssertEqual(fixture.restartJob, "verify / tests")
        XCTAssertEqual(fixture.calls, ["restartCi"])
        XCTAssertTrue(fixture.state.isRestarting(job: "verify / tests", now: .now))
        XCTAssertFalse(fixture.state.isRestarting(job: "verify / tests", now: .now.addingTimeInterval(181)))
        XCTAssertEqual(fixture.state.outcome.note, .success(L.t("pulseactions_rerun_started", "tests")))
        fixture.git.jobs = []
        fixture.state.updatePulse(now: .now)
        XCTAssertFalse(fixture.state.isRestarting(job: "verify / tests", now: .now))
    }

    func testPulseRestartMapsUnsupportedAndFailure() async {
        let fixture = IOSActionFixture(); defer { fixture.merge.teardown() }
        fixture.makeOverdue()
        for (error, key) in [(ShepherdError.badRequest("unsupported"), "pulseactions_rerun_unsupported" as StaticString),
                             (.notFound, "pulseactions_rerun_failed")] {
            fixture.error = error
            fixture.state.requestCiRestart(job: "verify / tests")
            await fixture.state.confirmCiRestart()
            XCTAssertEqual(fixture.state.error, L.t(key))
            XCTAssertFalse(fixture.state.isRestarting(job: "verify / tests", now: .now))
        }
    }

    func testPulseWritesRespectReadOnlyRemoteReviewBusyAndInvalidation() async {
        let fixture = IOSActionFixture(); defer { fixture.merge.teardown() }
        fixture.makeOverdue()
        fixture.writable = false
        fixture.state.requestCiRestart(job: "verify / tests"); await fixture.state.confirmCiRestart()
        await fixture.state.takeOverPulse(); await fixture.state.stopPulse()
        XCTAssertTrue(fixture.calls.isEmpty)
        fixture.writable = true; fixture.reviewing = true
        fixture.state.requestCiRestart(job: "verify / tests")
        XCTAssertNil(fixture.state.restartConfirmation)
        XCTAssertNil(fixture.state.pulse(now: .now))
        fixture.reviewing = false
        fixture.session.host = .init(instanceId: "remote", name: "other", platform: .init(known: .macos))
        fixture.state.requestCiRestart(job: "verify / tests"); await fixture.state.stopPulse(); await fixture.state.takeOverPulse()
        XCTAssertTrue(fixture.calls.isEmpty)
        fixture.session.host = nil; fixture.makeLoop(); await fixture.state.refreshSteers(); fixture.calls = []
        fixture.session.autopilotEnabled = true
        fixture.session.host = .init(instanceId: "remote", name: "other", platform: .init(known: .macos))
        await fixture.state.stopPulse(); await fixture.state.takeOverPulse()
        XCTAssertTrue(fixture.calls.isEmpty)
        fixture.session.host = nil; fixture.makeOverdue(); fixture.pulseSteers = []
        await fixture.state.refreshSteers(); fixture.calls = []; fixture.hold = true
        fixture.state.requestCiRestart(job: "verify / tests")
        let task = Task { await fixture.state.confirmCiRestart() }
        await settle { fixture.pending != nil }
        XCTAssertTrue(fixture.state.busy)
        fixture.state.requestCiRestart(job: "verify / tests"); await fixture.state.stopPulse()
        XCTAssertEqual(fixture.calls, ["restartCi"])
        fixture.state.invalidate(); fixture.release(); await task.value
        XCTAssertNil(fixture.state.outcome.note)
        XCTAssertFalse(fixture.state.isRestarting(job: "verify / tests", now: .now))
    }

    func testLoopTakeOverUsesOffOverrideAndStopOnlyWhileRunning() async {
        let fixture = IOSActionFixture(); defer { fixture.merge.teardown() }
        fixture.makeLoop(); await fixture.state.refreshSteers(); fixture.calls = []
        fixture.session.autopilotEnabled = true
        await fixture.state.takeOverPulse()
        XCTAssertEqual(fixture.autopilotValue, false)
        XCTAssertFalse(fixture.state.autopilot)
        await fixture.state.stopPulse()
        XCTAssertEqual(fixture.calls, ["setAutopilot", "stop"])
        fixture.session.status = .init(known: .idle)
        await fixture.state.stopPulse()
        XCTAssertEqual(fixture.calls, ["setAutopilot", "stop"])
        fixture.session.status = .init(known: .running); fixture.error = .notFound
        await fixture.state.stopPulse()
        XCTAssertEqual(fixture.state.error, L.t("pulseactions_stop_failed"))
        fixture.session.autopilotEnabled = true
        await fixture.state.takeOverPulse()
        XCTAssertEqual(fixture.state.error, L.t("session_autopilot_toggle_failed"))
    }

    func testRestartFailedFrameNamesSessionAndClearsGraceEvenBeforeAccepted() async {
        let fixture = IOSActionFixture(); defer { fixture.merge.teardown() }
        fixture.makeOverdue(); fixture.hold = true
        fixture.state.requestCiRestart(job: "verify / tests")
        let task = Task { await fixture.state.confirmCiRestart() }
        await settle { fixture.pending != nil }
        fixture.state.applyPulseEvent(.unknown(name: "session:ci-restart-failed", payload: Data("{\"id\":\"\(fixture.session.id)\",\"reason\":\"cancel\"}".utf8)))
        fixture.release(); await task.value
        XCTAssertFalse(fixture.state.isRestarting(job: "verify / tests", now: .now))
        XCTAssertNil(fixture.state.outcome.note)
        XCTAssertEqual(fixture.state.error, L.t("toast_ci_restart_cancel_failed", fixture.session.name))
        fixture.state.applyPulseEvent(.unknown(name: "session:ci-restart-failed", payload: Data("{\"id\":\"\(fixture.session.id)\",\"reason\":\"rerun\"}".utf8)))
        XCTAssertEqual(fixture.state.error, L.t("toast_ci_restart_rerun_failed", fixture.session.name))
        fixture.state.applyPulseEvent(.unknown(name: "session:ci-restart-failed", payload: Data(#"{"id":"other","reason":"cancel"}"#.utf8)))
        XCTAssertEqual(fixture.state.error, L.t("toast_ci_restart_rerun_failed", fixture.session.name))
    }

    func testSteerRefreshKeyAndFailedReadPreserveLastLog() async {
        let fixture = IOSActionFixture(); defer { fixture.merge.teardown() }
        fixture.makeLoop()
        let key = fixture.state.steerLogRefreshKey
        await fixture.state.refreshSteers()
        XCTAssertEqual(fixture.state.steerLog.count, 3)
        fixture.error = .notFound
        fixture.git.headSha = "new-head"
        XCTAssertNotEqual(fixture.state.steerLogRefreshKey, key)
        await fixture.state.refreshSteers()
        XCTAssertEqual(fixture.state.steerLog.count, 3)
        fixture.session.status = .init(known: .done)
        XCTAssertNil(fixture.state.steerLogRefreshKey)
        fixture.session.status = .init(known: .running)
        fixture.session.host = .init(instanceId: "remote", name: "other", platform: .init(known: .macos))
        XCTAssertNil(fixture.state.steerLogRefreshKey)
    }

    func testRestartFailureArrivesThroughOwningStoreTapAndTeardownDropsLateFrames() async throws {
        resetStreamSeams(); defer { resetStreamSeams() }
        let launch = try IOSLaunchEnvironment(configuration: .init(isIsolated: true))
        let app = launch.makeModel()
        let profile = try app.addRemoteProfile(name: "Fixture", address: "http://127.0.0.1:1")
        await app.activate(profile); defer { app.deactivate() }
        let store = try SessionStore(profile: ServerProfile(name: "fixture",
            baseURL: URL(string: "http://127.0.0.1:1")!, mode: .local), credentials: InMemoryCredentialStore())
        let controller = IOSSessionActions(store: store, app: app); defer { controller.teardown() }
        let session = PreviewData.session()
        store.apply(.sessionNew(session))
        let state = controller.state(for: session)
        store.apply(.unknown(name: "session:ci-restart-failed",
            payload: Data(#"{"id":"s1","reason":"cancel"}"#.utf8)))
        await settle { state.error != nil }
        XCTAssertEqual(state.error, L.t("toast_ci_restart_cancel_failed", session.name))
        controller.teardown()
        store.apply(.unknown(name: "session:ci-restart-failed",
            payload: Data(#"{"id":"s1","reason":"rerun"}"#.utf8)))
        XCTAssertNil(state.error)
        XCTAssertTrue(controller.cachedSessionIDs.isEmpty)
    }

    func testRenderPulseFixtureImages() async throws {
        let fixture = IOSActionFixture(); defer { fixture.merge.teardown() }
        fixture.makeOverdue()
        let directory = URL(fileURLWithPath: "/private/tmp/claude-501/s/713354982190/scratchpad")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        func render(_ name: String, kind: IOSPulseKind?, polling: Components.Schemas.SessionActivitySignal.CiPollingPayload? = nil) throws {
            let view = IOSPulseActionStripContent(session: fixture.session, state: fixture.state, kind: kind, polling: polling, now: .now)
                .padding(16).frame(width: 390, height: 330, alignment: .topLeading)
                .background(SessionListStyle.background).preferredColorScheme(.dark)
            let renderer = ImageRenderer(content: view); renderer.scale = 2
            try XCTUnwrap(renderer.uiImage?.pngData()).write(to: directory.appendingPathComponent("pulse-" + name + ".png"))
        }
        try render("overdue", kind: fixture.state.pulse(now: .now))
        fixture.makeLoop(); await fixture.state.refreshSteers(); fixture.session.autopilotEnabled = true
        try render("looping", kind: fixture.state.pulse(now: .now))
        try render("polling", kind: nil, polling: .init(polls: 12, inputTokens: 3400, since: 1))
        fixture.makeOverdue(); fixture.pulseSteers = []; await fixture.state.refreshSteers()
        fixture.session.host = .init(instanceId: "remote", name: "other", platform: .init(known: .macos))
        try render("remote-locked", kind: fixture.state.pulse(now: .now))
    }

    private func settle(line: UInt = #line, _ condition: () -> Bool) async {
        let deadline = ContinuousClock.now + .seconds(15)
        while !condition(), ContinuousClock.now < deadline { await Task.yield() }
        XCTAssertTrue(condition(), line: line)
    }
}

@MainActor
private final class IOSActionFixture {
    var session = PreviewData.session(name: "iPhone session actions")
    var writable = true
    var sessionPresent = true
    var continuationNote: ActionNote?
    var selected = true
    var reviewing = false
    var restartJob: String?
    var autopilotValue: Bool?
    var pulseSteers: [Components.Schemas.SteerLogEntry] = []
    var replacementAllowed = true
    var calls: [String] = []
    var error: ShepherdError?
    var hold = false
    var pending: CheckedContinuation<Void, Never>?
    var branchRenamed = true
    var steered = true
    var archived = true
    var recapOK = true
    var renameName: String?
    var amendedText: String?
    var readyValue: Bool?
    var replaceRequest: ComposeReplaceRequest?
    var moveRequest: SessionMoveRequest?
    var placementRepo: String?
    var moveHeld = false
    var relaunchRequest: RelaunchRequest?
    var selectedReplacement: Session?
    var replacementNote: ActionNote?
    var git = try! decodeGit()
    var mergePayload: Components.Schemas.MergeConfirmation?
    var mergeMethod: MergeMethod?
    var deleteBranch: Bool?
    var reviewStatus = "started"
    var leftovers = try! decodeLeftovers([])
    var reap: [String]?
    var decommissionedID: String?
    var failures: [String: ShepherdError] = [:]
    var replies: [String] = []
    var repoAutopilotDefault = false
    let merge: MergeModel
    init(merge: MergeModel? = nil) {
        self.merge = merge ?? MergeModel(reads: .init(snapshot: { MergeSnapshot() }))
        session.isolated = true; session.branch = "work/continue"
    }
    lazy var rules = ActionsModel(reads: .init(recaps: { [:] }), now: { 1 })
    lazy var state = IOSSessionActionState(operations: operations, merge: merge,
        session: { self.sessionPresent ? self.session : nil }, actions: { self.rules.actions(for: $0) },
        contextMenu: { self.rules.contextMenu(for: $0) }, git: { self.git },
        canWrite: { self.writable }, isSelected: { self.selected }, isReviewing: { self.reviewing },
        canSelectReplacement: { self.replacementAllowed },
        decommissioned: { self.decommissionedID = $0 },
        reportContinuation: { self.continuationNote = $0 },
        selectReplacement: { self.selectedReplacement = $0; self.replacementNote = $1 })
    var operations: IOSActionOperations {
        .init(stop: { _ in try await self.record("stop") },
            resume: { _ in try await self.record("resume") },
            ready: { _, value in self.readyValue = value; try await self.record("ready") },
            rename: { _, name in
                self.renameName = name; try await self.record("rename")
                var renamed = self.session; renamed.name = name
                return RenameResult(session: renamed, branchRenamed: self.branchRenamed)
            }, amend: { id, text, _ in
                self.amendedText = text; try await self.record("amend")
                return AmendmentCreated(amendment: .init(id: "a1", sessionId: id, text: text, createdAt: 1), steered: self.steered)
            }, relaunch: { _, request in
                self.relaunchRequest = request; try await self.record("relaunch")
                return RelaunchResult(session: PreviewData.session(id: "replacement", desig: "TASK-02"), archived: self.archived)
            }, recap: { _ in
                try await self.record("recap")
                return RecapRegenerateResult(ok: self.recapOK, status: .init(known: self.recapOK ? .started : .error))
            }, git: { _ in try await self.record("git"); return self.git },
            merge: { _, method, delete, payload in
                self.mergePayload = payload; self.mergeMethod = method; self.deleteBranch = delete
                try await self.record("merge"); return self.git
            }, reviewPR: { _ in
                try await self.record("review"); return PrReviewResult(ok: true, status: PrReviewTriggerKnown(rawValue: self.reviewStatus).map { .init(known: $0) } ?? .init(unknown: self.reviewStatus))
            }, leftovers: { _ in try await self.record("leftovers"); return self.leftovers },
            closePR: { _ in try await self.record("closePR"); return self.git },
            archive: { _, reap in self.reap = reap; try await self.record("archive") },
            reply: { _, text in self.replies.append(text); try await self.record("reply") },
            repoAutopilot: { _ in try await self.record("repoConfig"); return self.repoAutopilotDefault },
            repoAutoAddress: { _ in try await self.record("repoAutoAddress"); return true },
            hideArtifacts: { _ in try await self.record("hideArtifacts") },
            replace: { _, request in
                self.replaceRequest = request; try await self.record("replace"); return self.session
            }, move: { _, request in
                self.moveRequest = request; try await self.record("move")
                return .init(session: self.moveHeld ? nil : PreviewData.session(id: "moved"), held: self.moveHeld, archived: self.archived)
            }, placement: { request in
                self.placementRepo = request.repoPath; try await self.record("placement")
                return .init(active: true, machines: [
                    .init(instanceId: "own", name: "Mac", platform: .init(known: .macos)),
                    .init(instanceId: "linux", name: "Linux", platform: .init(known: .linux)),
                ], withoutCheckout: ["linux"])
            },
            restartCi: { _, job in self.restartJob = job; try await self.record("restartCi") },
            setAutopilot: { _, value in
                self.autopilotValue = value; try await self.record("setAutopilot")
                self.session.autopilotEnabled = value
            },
            steerLog: { _ in try await self.record("steerLog"); return self.pulseSteers })
    }
    func makeOverdue() {
        git.checks = .init(known: .pending)
        git.jobs = [.init(name: "verify / tests", state: .init(known: .pending),
            url: "https://github.com/example/project/actions/runs/42/job/7", startedAt: Int(Date.now.timeIntervalSince1970 * 1000) - 300_000, typicalMs: 60_000)]
    }
    func makeLoop() {
        git.checks = .init(known: .failure)
        pulseSteers = (0..<3).map { .init(ts: $0, kind: "ci_fix", headSha: "head") }
    }
    func record(_ call: String) async throws {
        calls.append(call)
        if hold { await withCheckedContinuation { pending = $0 } }
        if let error = failures[call] ?? error { throw error }
    }
    func release() { hold = false; pending?.resume(); pending = nil }
    static func decodeGit(handoff: String = "reviewer", extra: [String: Any] = [:]) throws -> GitState {
        var payload: [String: Any] = ["state": "open", "checks": "success", "deployConfigured": false, "number": 42, "title": "iPhone session actions", "headSha": "fresh-head",
            "baseRefName": "develop", "mergeMethod": "squash", "mergeGate": ["handoff": handoff, "handoffWho": "alex", "reviewBlockBy": "sam"]]
        payload.merge(extra) { $1 }
        return try JSONDecoder().decode(GitState.self, from: JSONSerialization.data(withJSONObject: payload))
    }
    static func decodeLeftovers(_ keys: [String], probesUnavailable: Bool = false) throws -> ComposeLeftovers {
        let payload: [String: Any] = ["probesUnavailable": probesUnavailable, "leftovers": keys.map {
            ["kind": "process", "name": $0, "port": NSNull(), "key": $0] as [String: Any]
        }]
        return try JSONDecoder().decode(ComposeLeftovers.self, from: JSONSerialization.data(withJSONObject: payload))
    }
}


private final class IOSContinueProtocol: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { request.url?.host == "continue.invalid" }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let replacing = request.httpMethod == "POST" && request.url?.path == "/api/sessions/source/replace"
        let data = request.value(forHTTPHeaderField: "X-Continue-Fixture").flatMap { Data(base64Encoded: $0) } ?? Data()
        let body = replacing ? Data("{\"session\":".utf8) + data + Data("}".utf8) : Data(#"{"error":"refresh unavailable"}"#.utf8)
        let response = HTTPURLResponse(url: request.url!, statusCode: replacing ? 200 : 400,
            httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: body)
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}
