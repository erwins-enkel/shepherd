import Foundation
import Testing
import ShepherdKit
@testable import ShepherdAppCore

/// Completed epics the way GET /api/epics/completed answers them. `fields` overrides or adds
/// top-level keys; a `nil` value removes one.
enum CompletedEpicFixtures {
    static var children: [[String: Any]] { [
        ["number": 5, "title": "angebote: Datenmodell und Migrationen",
         "url": "https://github.com/acme/widgets/issues/5", "prNumber": 20,
         "prUrl": "https://github.com/acme/widgets/pull/20", "mergedAt": 1_800_000_000_000, "integrated": true],
        ["number": 4, "title": "#4", "url": "https://github.com/acme/widgets/issues/4",
         "prNumber": NSNull(), "prUrl": NSNull(), "mergedAt": NSNull(), "integrated": false],
    ] }

    static func epic(parent: Int = 15, _ fields: [String: Any?] = [:]) throws -> CompletedEpic {
        var json: [String: Any] = [
            "repoPath": "/repos/eemockup", "parentIssueNumber": parent,
            "parentTitle": "Epic: Angebotskalkulator und Mockup-Modul",
            "completedAt": 1_800_000_000_000, "children": children,
            "integrationBranch": "epic/15-angebotskalkulator",
            "landingPrNumber": 29, "landingPrUrl": "https://github.com/acme/widgets/pull/29",
            "landingState": "open", "migrationPaths": [String](), "migrationsAckedAt": NSNull(),
            "landingRebasePauseReason": NSNull(), "landingRepairCount": 0,
            "landingRepairHead": NSNull(), "landingConflictReworkCount": 0,
        ]
        for (key, value) in fields { json[key] = value }
        return try JSONDecoder().decode(CompletedEpic.self, from: JSONSerialization.data(withJSONObject: json))
    }

    static func automation(reruns: String, repair: String, rerunSkip: String? = nil,
                           repairSkip: String? = nil, session: String? = nil) -> [String: Any] {
        func value(_ text: String?) -> Any { text.map { $0 as Any } ?? NSNull() }
        return [
            "reruns": ["status": reruns, "used": 1, "cap": 1, "skipReason": value(rerunSkip)],
            "repair": ["status": repair, "used": 0, "cap": 1, "skipReason": value(repairSkip),
                       "sessionId": value(session), "sessionStartedAt": NSNull()],
        ]
    }
}

extension CoreSeamTests {
@MainActor
struct CompletedEpicStatusTests {
    private typealias F = CompletedEpicFixtures

    @Test func everyLandingStateMapsToTheWebsSituation() throws {
        let cases: [([String: Any?], Bool, CompletedEpicSituation, CompletedEpicTurn, CompletedEpicTone)] = [
            (["landingState": "pending", "landingPrNumber": NSNull()], false, .preparing, .nothingToDo, .quiet),
            (["landingChecks": "pending", "landingMergeable": true], false, .checking, .nothingToDo, .quiet),
            (["landingRepairing": true, "landingMergeable": false], false, .repairing, .nothingToDo, .quiet),
            (["landingChecks": "failure", "landingMergeable": true,
              "landingCiAutomation": F.automation(reruns: "running", repair: "pending")],
             false, .ciRetrying, .nothingToDo, .quiet),
            (["landingChecks": "failure", "landingMergeable": true,
              "landingCiAutomation": F.automation(reruns: "done", repair: "done")],
             false, .ciFailed, .yourTurn, .warn),
            (["landingMergeable": false], false, .conflicts, .yourTurn, .warn),
            (["landingState": "none"], false, .nothingToLand, .yourTurn, .warn),
            (["landingChecks": "success", "landingMergeable": true, "landingReady": true],
             false, .ready, .ready, .ready),
            (["landingChecks": "success", "landingMergeable": true, "landingReady": true],
             true, .landing, .nothingToDo, .quiet),
            (["landingState": "merged"], false, .landed, .done, .quiet),
            (["landingState": "error", "landingPrNumber": NSNull()], false, .error, .yourTurn, .warn),
            (["landingChecks": "success", "landingMergeable": true, "landingReady": false],
             false, .notReady, .yourTurn, .warn),
        ]
        for (fields, landing, situation, turn, tone) in cases {
            let status = CompletedEpicStatus(try F.epic(fields), landing: landing)
            #expect(status.situation == situation, "\(fields)")
            #expect(status.turn == turn, "\(fields)")
            #expect(status.tone == tone, "\(fields)")
            #expect(status.needsOperator == (turn == .yourTurn || turn == .ready), "\(fields)")
        }
    }

    @Test func onlyAReadyRowCanLand() throws {
        let ready = try F.epic(["landingChecks": "success", "landingMergeable": true, "landingReady": true])
        #expect(CompletedEpicStatus(ready).canLand)
        // Ready needs the landing PR's number as well as the server's word.
        let noNumber = try F.epic(["landingReady": true, "landingPrNumber": NSNull()])
        #expect(!CompletedEpicStatus(noNumber).canLand)
        #expect(!CompletedEpicStatus(try F.epic(["landingState": "merged"])).canLand)
    }

    @Test func redCiOffersTheRepairAgentOnlyOnGitHub() throws {
        let red = try F.epic(["landingChecks": "failure", "landingMergeable": true,
            "landingCiAutomation": F.automation(reruns: "done", repair: "skipped", repairSkip: "auto-drain-off")])
        let status = CompletedEpicStatus(red)
        #expect(status.canRepairCi)
        #expect(status.ciVariant == .drainOff)
        let gitea = try F.epic(["landingChecks": "failure", "landingMergeable": true,
            "landingCiAutomation": F.automation(reruns: "skipped", repair: "skipped",
                rerunSkip: "no-github", repairSkip: "no-github")])
        #expect(!CompletedEpicStatus(gitea).canRepairCi)
        #expect(CompletedEpicStatus(gitea).ciVariant == .unsupported)
    }

    @Test func aRebasePauseIsAConflictOnlyTheConflictReasonLetsTheOperatorResolve() throws {
        let conflict = CompletedEpicStatus(try F.epic(["landingRebasePauseReason": "conflict"]))
        #expect(conflict.situation == .conflicts)
        #expect(conflict.canResolveConflicts)
        let cap = CompletedEpicStatus(try F.epic(["landingRebasePauseReason": "cap"]))
        #expect(cap.situation == .conflicts)
        #expect(!cap.canResolveConflicts)
    }

    @Test func anUnknownLandingStateClaimsNothing() throws {
        let status = CompletedEpicStatus(try F.epic(["landingState": "rebasing"]))
        #expect(status.situation == .checking)
        #expect(!status.needsOperator)
    }
}

@MainActor
struct CompletedEpicCardTests {
    private typealias F = CompletedEpicFixtures
    private let now = 1_800_000_000_000 + 12 * 60_000

    @Test func aReadyCardLandsWithAConfirmationThatWarnsAboutMigrations() throws {
        let epic = try F.epic(["landingChecks": "success", "landingMergeable": true, "landingReady": true,
            "migrationPaths": ["packages/angebote/migrations/001.sql", "packages/mockups/migrations/001.sql"]])
        let card = CompletedEpicCard(epic, now: now)
        #expect(card.buttons.map(\.action) == [.land])
        #expect(card.buttons.first?.prominent == true)
        #expect(card.lockedReason == nil)
        #expect(card.showsFooter)
        #expect(card.finished == L.t("integrated_epics_finished_ago", "12m"))
        let confirmation = try #require(card.confirmation)
        #expect(confirmation.prompt == L.t("integrated_epics_land_confirm_prompt", "29"))
        #expect(confirmation.message == L.t("integrated_epics_land_confirm_body", "1", "15"))
        #expect(confirmation.migrationWarning == L.t("integrated_epics_land_confirm_migration_warn", "2"))
        // The web marks glossary terms; the native card reads them as their label.
        #expect(!card.body.contains("[["))
        #expect(card.steps.map(\.marker) == [.done, .done, .ready, .open])
    }

    @Test func aLockedLandNamesItsReason() throws {
        let epic = try F.epic(["landingChecks": "failure", "landingMergeable": true,
            "landingCiAutomation": F.automation(reruns: "done", repair: "done", session: "sess_repair")])
        let card = CompletedEpicCard(epic, now: now)
        #expect(card.lockedReason == L.t("integrated_epics_land_not_ready_ci_failing"))
        #expect(card.heading == L.t("integrated_epics_heading_ci_after_repair"))
        let checks = try #require(URL(string: "https://github.com/acme/widgets/pull/29/checks"))
        #expect(card.buttons.map(\.action) == [.repairCi, .openSession("sess_repair"), .openURL(checks)])
        #expect(card.buttons.map(\.label).first == L.t("integrated_epics_repair_ci_again"))
        #expect(card.notes == [L.t("integrated_epics_repair_ci_hint")])
        #expect(card.confirmation == nil)
        #expect(card.steps[2].marker == .failure)
    }

    @Test func nothingToLandOpensTheEpicIssueAndRemovesInTheField() throws {
        let card = CompletedEpicCard(try F.epic(["landingState": "none"]), now: now)
        let issue = try #require(URL(string: "https://github.com/acme/widgets/issues/15"))
        #expect(card.buttons.map(\.action) == [.openURL(issue), .dismiss])
        #expect(card.notes == [L.t("integrated_epics_dismiss_hint")])
        #expect(!card.showsFooter)
        #expect(card.lockedReason == nil)
    }

    @Test func unacknowledgedMigrationsReplaceTheRemoveAction() throws {
        let card = CompletedEpicCard(try F.epic(["landingState": "merged", "migrationPaths": ["m/001.sql"]]), now: now)
        #expect(card.buttons.map(\.action) == [.ackMigrations])
        #expect(card.notes == [L.t("epic_migrations_pending", "1")])
        #expect(card.steps.map(\.marker) == [.done, .done, .done, .done])
    }

    @Test func childrenNameTheirPrOrTheirIssue() throws {
        let card = CompletedEpicCard(try F.epic(), now: now)
        #expect(card.childrenHeading == L.t("integrated_epics_children_heading", "1", "2"))
        #expect(card.children.map(\.ref) == [L.t("integrated_epics_pr_ref", "20"), "#4"])
        #expect(card.children.map(\.integrated) == [true, false])
        #expect(card.children[1].note == L.t("integrated_epics_child_closed"))
        // A child the forge never named carries no second line.
        #expect(card.children.map(\.title) == ["angebote: Datenmodell und Migrationen", nil])
    }

    @Test func strandedAndStaleConflictFlagsCarryTheirAge() throws {
        let stranded = CompletedEpicCard(try F.epic(["landingChecks": "success", "landingMergeable": true,
            "landingReady": true, "landingStranded": true]), now: 1_800_000_000_000 + 6 * 86_400_000)
        #expect(stranded.flags == [L.t("integrated_epics_land_stranded", "6d")])
        let conflict = CompletedEpicCard(try F.epic(["landingRebasePauseReason": "conflict",
            "landingConflictStranded": true, "landingConflictSince": 1_800_000_000_000]),
            now: 1_800_000_000_000 + 2 * 3_600_000)
        #expect(conflict.flags == [L.t("integrated_epics_land_conflict_stranded", "2h")])
    }

    @Test func strandedChipsFlipOnTheClientClock() throws {
        let start = 1_800_000_000_000
        let epic = try F.epic(["landingChecks": "success", "landingMergeable": true, "landingReady": true,
            "landingStranded": false, "landingStrandedAt": start + 86_400_000,
            "landingConflictSince": start, "landingConflictStranded": false,
            "landingConflictStrandedAt": start + 3_600_000])
        #expect(CompletedEpicCard(epic, now: start + 60_000).flags.isEmpty)
        #expect(CompletedEpicCard(epic, now: start + 2 * 86_400_000).flags == [
            L.t("integrated_epics_land_stranded", "2d"),
            L.t("integrated_epics_land_conflict_stranded", "2d"),
        ])
    }

    /// #3874: while Shepherd prepares, checks, retries, repairs or lands, the card is alive — one
    /// running landing step and a "Shepherd is on it" chip; the operator's turns and landed are not.
    @Test func onlyAWorkingCardRunsItsLandingStep() throws {
        let working: [[String: Any?]] = [
            ["landingState": "pending", "landingPrNumber": NSNull()], ["landingChecks": "pending"],
            ["landingRepairing": true],
            ["landingChecks": "failure", "landingCiAutomation": F.automation(reruns: "running", repair: "pending")],
        ]
        for fields in working {
            let card = CompletedEpicCard(try F.epic(fields), now: now)
            #expect(card.isWorking, "\(fields)")
            #expect(card.turnLabel == L.t("integrated_epics_turn_nothing"), "\(fields)")
            #expect(card.steps.map(\.marker) == [.done, .done, .running, .open], "\(fields)")
        }
        let ready = try F.epic(["landingReady": true])
        #expect(CompletedEpicCard(ready, now: now, landing: true).isWorking)
        let idle: [[String: Any?]] = [
            ["landingChecks": "failure", "landingCiAutomation": F.automation(reruns: "done", repair: "done")],
            ["landingMergeable": false], ["landingReady": true], ["landingState": "merged"],
        ]
        for fields in idle {
            let card = CompletedEpicCard(try F.epic(fields), now: now)
            #expect(!card.isWorking, "\(fields)")
            #expect(!card.steps.contains { $0.marker == .running }, "\(fields)")
        }
    }

    @Test func everyCardStringResolves() throws {
        let situations: [[String: Any?]] = [
            ["landingState": "pending"], ["landingChecks": "pending"], ["landingRepairing": true],
            ["landingChecks": "failure", "landingCiAutomation": F.automation(reruns: "running", repair: "pending")],
            ["landingChecks": "failure", "landingCiAutomation": F.automation(reruns: "done", repair: "pending")],
            ["landingMergeable": false], ["landingRebasePauseReason": "driver"], ["landingState": "none"],
            ["landingReady": true], ["landingState": "merged"], ["landingState": "error"],
            ["landingChecks": "success", "landingMergeable": true],
        ]
        for fields in situations {
            let card = CompletedEpicCard(try F.epic(fields), now: now)
            var texts: [String] = [card.turnLabel, card.summary, card.heading, card.body, card.identity, card.finished]
            for step in card.steps { texts += [step.label, step.value] }
            texts += card.buttons.map { $0.label }
            texts += card.notes
            for text in texts {
                #expect(!text.contains("integrated_epics_"), "\(fields): \(text)")
                #expect(!text.contains("[["), "\(fields): \(text)")
            }
        }
        #expect(CompletedEpicsBand.waitingLabel(1) == L.t("native_epics_waiting_on_you_one"))
        #expect(CompletedEpicsBand.waitingLabel(3) == L.t("integrated_epics_waiting_on_you", "3"))
        #expect(L.t("native_epics_load_failed") != "native_epics_load_failed")
    }
}

@MainActor
struct CompletedEpicsBandTests {
    private typealias F = CompletedEpicFixtures

    @Test func readyLeadsThenYourTurnThenQuietThenDone() throws {
        let landed = try F.epic(parent: 1, ["landingState": "merged"])
        let checking = try F.epic(parent: 2, ["landingChecks": "pending"])
        let conflict = try F.epic(parent: 3, ["landingMergeable": false])
        let ready = try F.epic(parent: 4, ["landingReady": true])
        let order = CompletedEpicsBand.sorted([landed, checking, conflict, ready]).map(\.parentIssueNumber)
        #expect(order == [4, 3, 2, 1])
        #expect(CompletedEpicsBand.waiting([landed, checking, conflict, ready]) == 2)
        // A land in flight is nobody's turn any more.
        let key = CompletedEpicsBand.key(ready)
        #expect(CompletedEpicsBand.waiting([ready], landing: [key]) == 0)
    }

    @Test func bandFoldsAwayOnlyWhileNothingWaitsOnTheOperator() throws {
        // The band always leads the herd (#4288); in-flight landings start collapsed, a turn opens it.
        let checking = try F.epic(parent: 2, ["landingChecks": "pending"])
        let ready = try F.epic(parent: 4, ["landingReady": true])
        #expect(CompletedEpicsBand.collapsedByDefault(waiting: CompletedEpicsBand.waiting([checking])))
        #expect(!CompletedEpicsBand.collapsedByDefault(waiting: CompletedEpicsBand.waiting([checking, ready])))
        #expect(CompletedEpicsBand.collapsedByDefault(
            waiting: CompletedEpicsBand.waiting([ready], landing: [CompletedEpicsBand.key(ready)])))
    }

    @Test func agoMatchesTheWebsFormat() {
        #expect(CompletedEpicsBand.ago(45_000) == "45s")
        #expect(CompletedEpicsBand.ago(12 * 60_000) == "12m")
        #expect(CompletedEpicsBand.ago(3 * 3_600_000) == "3h")
        #expect(CompletedEpicsBand.ago(6 * 86_400_000) == "6d")
        #expect(CompletedEpicsBand.ago(-5_000) == "0s")
    }
}

/// Counts and gates the model's calls; a gate holds a call until the test releases it.
actor CompletedEpicsProbe {
    private(set) var lists = 0
    private(set) var dismissed: [Int] = []
    private(set) var landed: [Int] = []
    var rows: [CompletedEpic] = []
    var failDismiss = false
    /// Holds the next list() after it read `rows`, until `release()`.
    var hold = false
    private var gate: CheckedContinuation<Void, Never>?
    var waiting: Bool { gate != nil }

    func list() async -> [CompletedEpic] {
        lists += 1
        let snapshot = rows
        if hold {
            hold = false
            await withCheckedContinuation { gate = $0 }
        }
        return snapshot
    }
    func release() { gate?.resume(); gate = nil }
    func set(hold: Bool) { self.hold = hold }
    func dismiss(_ parent: Int) throws {
        dismissed.append(parent)
        if failDismiss { throw ShepherdError.badRequest("refused") }
    }
    /// Lands like the server: the row's landing state turns merged before the answer.
    func land(_ parent: Int) {
        landed.append(parent)
        rows = rows.map { row in
            guard row.parentIssueNumber == parent else { return row }
            var merged = row
            merged.landingState = EpicLandingState(known: .merged)
            return merged
        }
    }
    func set(rows: [CompletedEpic]) { self.rows = rows }
    func set(failDismiss: Bool) { self.failDismiss = failDismiss }
}

@Suite(.serialized) @MainActor
struct CompletedEpicsModelTests {
    private typealias F = CompletedEpicFixtures

    private func eventually(_ condition: () async -> Bool) async -> Bool {
        let deadline = ContinuousClock.now + .seconds(10)
        while !(await condition()), ContinuousClock.now < deadline { await Task.yield() }
        return await condition()
    }

    private func makeModel(_ probe: CompletedEpicsProbe) -> CompletedEpicsModel {
        CompletedEpicsModel(api: .init(
            list: { await probe.list() },
            land: { _, parent in await probe.land(parent) },
            dismiss: { _, parent in try await probe.dismiss(parent) }))
    }

    private func frame(_ object: [String: Any]) throws -> Data {
        try JSONSerialization.data(withJSONObject: object)
    }

    @Test func refreshLoadsAndFramesKeepTheBandLive() async throws {
        let probe = CompletedEpicsProbe()
        await probe.set(rows: [try F.epic(parent: 15)])
        let model = makeModel(probe)
        defer { model.teardown() }
        await model.refresh()
        #expect(model.loaded)
        #expect(model.epics.map(\.parentIssueNumber) == [15])

        let merged: [String: Any] = [
            "repoPath": "/repos/eemockup", "parentIssueNumber": 22, "parentTitle": "Epic #22",
            "completedAt": 1_800_000_000_000, "children": [[String: Any]](), "landingPrNumber": 30,
            "landingPrUrl": NSNull(), "landingState": "merged", "migrationPaths": [String](),
            "migrationsAckedAt": NSNull(), "landingRebasePauseReason": NSNull(), "landingConflictReworkCount": 0,
        ]
        model.receive(name: "epic:completed", payload: try frame(merged))
        #expect(model.epics.map(\.parentIssueNumber) == [22, 15])

        model.receive(name: "epic:completed-cleared",
            payload: try frame(["repoPath": "/repos/eemockup", "parentIssueNumber": 15]))
        #expect(model.epics.map(\.parentIssueNumber) == [22])
    }

    @Test func aLandingGateFrameReplacesTheRowButNeverAddsOne() async throws {
        let probe = CompletedEpicsProbe()
        await probe.set(rows: [try F.epic(parent: 15, ["landingChecks": "pending"])])
        let model = makeModel(probe)
        defer { model.teardown() }
        await model.refresh()

        let gate: [String: Any?] = ["landingChecks": "success", "landingMergeable": true, "landingReady": true,
            "landingRepairing": false, "landingStrandedAt": 1_900_000_000_000]
        model.receive(name: "epic:landing-gate", payload: try JSONEncoder().encode(F.epic(parent: 15, gate)))
        #expect(model.epics.count == 1)
        #expect(model.epics[0].landingReady == true)
        #expect(model.epics[0].landingMergeable == true)
        #expect(model.epics[0].landingStrandedAt == 1_900_000_000_000)
        #expect(model.status(model.epics[0]).canLand)

        // A late frame for a dismissed or unknown row stays out.
        model.receive(name: "epic:landing-gate", payload: try JSONEncoder().encode(F.epic(parent: 16, gate)))
        #expect(model.epics.map(\.parentIssueNumber) == [15])
        #expect(await probe.lists == 1)
    }

    @Test func aLandingGateFrameDuringTheReadForcesAReread() async throws {
        let probe = CompletedEpicsProbe()
        await probe.set(rows: [try F.epic(parent: 15, ["landingChecks": "pending"])])
        await probe.set(hold: true)
        let model = makeModel(probe)
        defer { model.teardown() }
        let read = Task { await model.refresh() }
        #expect(await eventually { await probe.waiting })

        // The frame finds no row yet (bootstrap), but the held answer is now stale.
        let fresh = try F.epic(parent: 15, ["landingChecks": "success"])
        await probe.set(rows: [fresh])
        model.receive(name: "epic:landing-gate", payload: try JSONEncoder().encode(fresh))
        await probe.release()
        await read.value

        #expect(await probe.lists == 2)
        #expect(model.epics.map(\.landingChecks?.rawValue) == ["success"])
    }

    @Test func dismissIsOptimisticAndRestoresTheRowWhenTheServerRefuses() async throws {
        let probe = CompletedEpicsProbe()
        let epic = try F.epic(parent: 15)
        await probe.set(rows: [epic])
        await probe.set(failDismiss: true)
        let model = makeModel(probe)
        defer { model.teardown() }
        await model.refresh()

        model.dismiss(epic)
        #expect(model.epics.isEmpty)
        #expect(await eventually { model.actionError != nil })
        #expect(model.epics.map(\.parentIssueNumber) == [15])
        #expect(model.actionError == L.t("integrated_epics_dismiss_failed"))
        #expect(await probe.dismissed == [15])
    }

    @Test func onlyAReadyRowIsSentToLand() async throws {
        let probe = CompletedEpicsProbe()
        let red = try F.epic(parent: 15, ["landingChecks": "failure"])
        let ready = try F.epic(parent: 16, ["landingReady": true])
        await probe.set(rows: [red, ready])
        let model = makeModel(probe)
        defer { model.teardown() }
        await model.refresh()

        model.land(red)
        model.land(ready)
        #expect(model.landing == [CompletedEpicsBand.key(ready)])
        #expect(model.status(ready).situation == .landing)
        #expect(await eventually { model.landing.isEmpty })
        #expect(await probe.landed == [16])
    }
}

@Suite(.serialized) @MainActor
struct CompletedEpicsOutcomeTests {
    private typealias F = CompletedEpicFixtures

    private func eventually(_ condition: () async -> Bool) async -> Bool {
        let deadline = ContinuousClock.now + .seconds(10)
        while !(await condition()), ContinuousClock.now < deadline { await Task.yield() }
        return await condition()
    }

    @Test func successesLeaveLandingAndSortBySuccessTime() async throws {
        let old = try F.epic(parent: 1)
        let closed = try F.epic(parent: 2, ["outcome": "closed-unlanded"])
        let landed = try F.epic(parent: 3, ["outcome": "landed", "succeededAt": 1_800_000_001_000])
        let incremental = try F.epic(parent: 4, ["outcome": "incremental"])
        let model = CompletedEpicsModel(api: .init(list: { [incremental, old, closed, landed] }))
        defer { model.teardown() }
        await model.refresh()
        #expect(model.landingEpics.map(\.parentIssueNumber) == [1, 2])
        #expect(model.succeededEpics.map(\.parentIssueNumber) == [3, 4])
        #expect(!EpicOutcomeRow.isSucceeded(closed))
        #expect(!EpicOutcomeRow.isSucceeded(old))
    }

    @Test func acknowledgeWaitsForOKAndCoalescesDuplicates() async throws {
        let epic = try F.epic(["outcome": "landed"])
        let gate = OutcomeGate()
        let model = CompletedEpicsModel(api: .init(list: { [epic] }, acknowledge: { _, _ in try await gate.send() }))
        defer { model.teardown() }
        await model.refresh()
        model.acknowledge(epic)
        model.acknowledge(epic)
        #expect(model.epics.count == 1)
        #expect(model.acknowledging == [CompletedEpicsBand.key(epic)])
        #expect(await eventually { await gate.calls == 1 })
        #expect(model.epics.count == 1)
        await gate.finish()
        #expect(await eventually { model.epics.isEmpty && model.acknowledging.isEmpty })
        #expect(model.history == nil)
    }

    @Test func failedAcknowledgeKeepsTheRowAndCanRetry() async throws {
        let epic = try F.epic(["outcome": "incremental"])
        let model = CompletedEpicsModel(api: .init(list: { [epic] }, acknowledge: { _, _ in throw ShepherdError.notFound }))
        defer { model.teardown() }
        await model.refresh()
        model.acknowledge(epic)
        #expect(await eventually { !model.acknowledgeFailed.isEmpty })
        #expect(model.epics.count == 1)
        #expect(model.acknowledging.isEmpty)
        model.acknowledge(epic)
        #expect(model.acknowledgeFailed.isEmpty)
        #expect(await eventually { !model.acknowledgeFailed.isEmpty })
    }

    @Test func pendingMigrationsUseTheirEndpointAndHistoryRereads() async throws {
        let epic = try F.epic(["outcome": "landed", "migrationPaths": ["001.sql"]])
        let gate = OutcomeGate()
        let model = CompletedEpicsModel(api: .init(list: { [epic] },
            ackMigrations: { _, _ in try await gate.send() },
            acknowledge: { _, _ in Issue.record("must acknowledge migrations instead") }, history: { [epic] }))
        defer { model.teardown() }
        await model.loadHistory()
        #expect(model.history?.count == 1)
        model.acknowledge(epic)
        #expect(await eventually { await gate.calls == 1 })
        await gate.finish()
        #expect(await eventually { model.acknowledging.isEmpty })
        #expect(model.history == nil)
        await model.loadHistory()
        #expect(model.history?.count == 1)
    }

    @Test func historyLoadsFailsAndRecognisesAnOlderServer() async throws {
        let epic = try F.epic(["outcome": "closed-unlanded"])
        let success = CompletedEpicsModel(api: .init(list: { [] }, history: { [epic] }))
        await success.loadHistory()
        #expect(success.history?.count == 1)
        #expect(!success.historyFailed && !success.historyUnsupported)
        success.teardown()
        let failure = CompletedEpicsModel(api: .init(list: { [] }, history: { throw ShepherdError.transport("offline") }))
        await failure.loadHistory()
        #expect(failure.historyFailed && !failure.historyUnsupported)
        failure.teardown()
        let older = CompletedEpicsModel(api: .init(list: { [] }, history: { throw ShepherdError.notFound }))
        await older.loadHistory()
        #expect(older.historyFailed && older.historyUnsupported)
        older.teardown()
    }

    @Test func historyCoalescesAndDropsResultsAfterTeardown() async throws {
        let gate = OutcomeGate()
        let model = CompletedEpicsModel(api: .init(list: { [] }, history: { try await gate.send(); return [] }))
        let read = Task { await model.loadHistory() }
        #expect(await eventually { await gate.calls == 1 })
        await model.loadHistory()
        #expect(await gate.calls == 1)
        model.teardown()
        await gate.finish()
        await read.value
        #expect(model.history == nil)
    }

    @Test func completedClearedInvalidatesAnInflightHistoryRead() async throws {
        let epic = try F.epic(["outcome": "landed"])
        var confirmed = epic
        confirmed.acknowledgedAt = 1_800_000_001_000
        let fresh = confirmed
        let gate = OutcomeGate()
        let model = CompletedEpicsModel(api: .init(list: { [epic] }, history: {
            if await gate.calls == 0 { try await gate.send(); return [epic] }
            return [fresh]
        }))
        defer { model.teardown() }
        await model.refresh()
        let read = Task { await model.loadHistory() }
        #expect(await eventually { await gate.calls == 1 })
        model.receive(name: "epic:completed-cleared", payload: try JSONSerialization.data(withJSONObject: [
            "repoPath": epic.repoPath, "parentIssueNumber": epic.parentIssueNumber,
        ]))
        #expect(model.epics.isEmpty)
        await gate.finish()
        await read.value
        #expect(model.history?.first?.acknowledgedAt == fresh.acknowledgedAt)
    }

    @Test func lateAcknowledgeAfterTeardownCannotChangeRows() async throws {
        let epic = try F.epic(["outcome": "landed"])
        let gate = OutcomeGate()
        let model = CompletedEpicsModel(api: .init(list: { [epic] }, acknowledge: { _, _ in try await gate.send() }))
        await model.refresh()
        model.acknowledge(epic)
        #expect(await eventually { await gate.calls == 1 })
        model.teardown()
        await gate.finish()
        // A yield gives the resumed task its main-actor turn; the stopped model rejects it.
        await Task.yield()
        #expect(model.epics.count == 1)
        #expect(model.acknowledgeFailed.isEmpty)
    }

    @Test func outcomeStringsResolveAndFactsStayTruthful() throws {
        for fields: [String: Any?] in [
            ["outcome": "landed"], ["outcome": "landed", "landingPrNumber": NSNull()],
            ["outcome": "incremental"], ["outcome": "closed-unlanded"],
        ] {
            let epic = try F.epic(fields)
            let row = EpicOutcomeRow(epic, now: 1_800_000_060_000)
            for text in [row.chip, row.summary, row.ago ?? "", row.ackLabel, row.ackHint] + row.facts.flatMap({ [$0.label, $0.value] }) {
                #expect(!text.contains("succeeded_epics_") && !text.contains("epic_history_"))
                #expect(!text.contains("%@") && !text.contains("$@"))
            }
            #expect(row.issueURL?.absoluteString == "https://github.com/acme/widgets/issues/15")
            #expect(row.canAck == row.succeeded)
            #expect(row.facts.count == (row.succeeded ? 2 : 1))
        }
        let confirmed = EpicOutcomeRow(try F.epic(["outcome": "landed", "acknowledgedAt": 1_800_000_001_000]), now: 1_800_000_060_000)
        #expect(!confirmed.canAck)
        #expect(confirmed.facts[1].value != L.t("epic_history_unconfirmed"))
    }
}

actor OutcomeGate {
    private(set) var calls = 0
    private var continuation: CheckedContinuation<Void, any Error>?
    func send() async throws {
        calls += 1
        try await withCheckedThrowingContinuation { continuation = $0 }
    }
    func finish() { continuation?.resume(); continuation = nil }
}

}
