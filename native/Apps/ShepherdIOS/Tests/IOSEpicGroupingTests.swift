import XCTest
import SwiftUI
import Vision
import ShepherdKit
@testable import ShepherdAppCore
@testable import ShepherdIOS

@MainActor
final class IOSEpicGroupingTests: XCTestCase {
    private func remoteEpic(machine: String = "mac-id", parent: Int = 200,
                            status: String = "running", merged: Bool = false) throws -> RemoteEpic {
        var epic = try sentEpic(parent: parent, elsewhere: [(101, "worker", "sent-child")])
        epic.repoPath = "/Users/kai/app"
        epic.run.status = .init(unknown: status)
        if merged { epic.children[0].state = .init(unknown: "merged") }
        var object = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(epic)) as? [String: Any])
        object["host"] = ["instanceId": machine, "name": "MacBook", "platform": "macos"]
        object["connection"] = ["state": "disconnected", "since": 12]
        object["drain"] = try JSONSerialization.jsonObject(with: JSONEncoder().encode(drainStatus(parent: parent)))
        object["remoteSlug"] = "owner/app"
        return try JSONDecoder().decode(RemoteEpic.self, from: JSONSerialization.data(withJSONObject: object))
    }

    func testBootstrapRemoteEpicGroupsMirroredChildAndCarriesMachineState() async throws {
        let epic = try remoteEpic()
        let model = IOSRemoteEpics(read: { [epic] })
        await model.refresh()
        defer { model.teardown() }
        var coordinator = source(profile("coordinator"), active: [])
        coordinator.remoteEpics = model.epics
        coordinator.remote = [mirrored("child", issue: 101)]
        let snapshot = IOSMergedSessionPresentation.merge([coordinator], selectedRepos: [])
        let group = try XCTUnwrap(snapshot.epicGroups.first)
        XCTAssertEqual(group.id, "remote:mac-id:/Users/kai/app#200")
        XCTAssertEqual(group.rows.map(\.session.id), ["child"])
        XCTAssertTrue(group.rows[0].mirrored)
        XCTAssertEqual(group.remote?.host.instanceId, "mac-id")
        XCTAssertEqual(group.remote?.connection.state.known, .disconnected)
        XCTAssertEqual(group.stages["child"], .active)
        XCTAssertTrue(snapshot.groups.isEmpty)
    }

    func testRemoteEpicEventsReplaceOnlyTheirMachineInPlaceAndEmptyRemovesIt() async throws {
        let a = try remoteEpic(machine: "a"), b = try remoteEpic(machine: "b")
        let a2 = try remoteEpic(machine: "a", parent: 300)
        let c = try remoteEpic(machine: "c")
        let model = IOSRemoteEpics(read: { [b, a, c, a] })
        await model.refresh()
        func event(_ machine: String, _ epics: [RemoteEpic]) throws {
            let payload = try JSONEncoder().encode(RemoteEpicsEvent(instanceId: machine, epics: epics))
            model.receive(.unknown(name: "remote:epics", payload: payload))
        }
        try event("a", [a2, b]) // A machine cannot replace another machine's epics.
        XCTAssertEqual(model.epics.map { $0.host.instanceId }, ["b", "a", "c"])
        XCTAssertEqual(model.epics.map { $0.epic.parentIssueNumber }, [200, 300, 200])
        try event("a", [])
        XCTAssertEqual(model.epics.map { $0.host.instanceId }, ["b", "c"])
        try event("a", [a])
        XCTAssertEqual(model.epics.map { $0.host.instanceId }, ["b", "c", "a"])
        model.teardown()
    }

    func testRemoteEpicReloadKeepsTransportFailuresAndClearsRefusedReads() async throws {
        let epic = try remoteEpic()
        var error: ShepherdError?
        let model = IOSRemoteEpics(read: { if let error { throw error }; return [epic] })
        await model.refresh()
        error = .transport("offline")
        await model.refresh()
        XCTAssertEqual(model.epics.count, 1)
        error = .unauthenticated
        await model.refresh()
        XCTAssertTrue(model.epics.isEmpty)
        error = nil
        await model.refresh()
        XCTAssertEqual(model.epics.count, 1)
        model.teardown()
        await model.refresh()
        XCTAssertTrue(model.epics.isEmpty)
    }

    func testRemoteEpicsSubscribeAtStartAndReloadAfterConnectionReturnsLive() async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [IOSMultiServerFixtureTransport.self]
        let session = URLSession(configuration: configuration)
        defer { session.invalidateAndCancel() }
        let launch = try IOSLaunchEnvironment(configuration: .init(isIsolated: true))
        let app = launch.makeModel()
        let profile = ServerProfile(name: "events", baseURL: URL(string: "https://remote-epic-events.multi.fixture.invalid")!,
            mode: .remote, credentialKey: "remote-epic-events")
        try launch.credentials.save(.init(token: "fixture", tokenId: "fixture"), for: profile.credentialKey)
        IOSMultiServerFixtureTransport.set([], for: profile.baseURL)
        let client = try ShepherdClient(profile: profile, credentials: launch.credentials, urlSession: session, requestAttempts: 1)
        let store = SessionStore(client: client)
        let epic = try remoteEpic(), next = try remoteEpic(parent: 300)
        var reads = 0
        var loaded = [epic]
        let model = IOSRemoteEpics(store: store, app: app, read: { reads += 1; return loaded })
        defer { model.teardown(); store.stop() }
        func settle(file: StaticString = #filePath, line: UInt = #line, _ condition: () -> Bool) async {
            let deadline = ContinuousClock.now.advanced(by: .seconds(5))
            while !condition(), ContinuousClock.now < deadline { try? await Task.sleep(for: .milliseconds(10)) }
            XCTAssertTrue(condition(), file: file, line: line)
        }
        await settle { model.epics.count == 1 }
        let bootstrapReads = reads
        await store.start()
        await settle { reads > bootstrapReads }
        XCTAssertEqual(store.connection, .live)
        store.apply(.unknown(name: "remote:epics", payload: try JSONEncoder().encode(
            RemoteEpicsEvent(instanceId: "mac-id", epics: [next]))))
        await settle { model.epics.first?.epic.parentIssueNumber == 300 }
        let beforeReconnect = reads
        loaded = []
        func settingsReads() -> Int {
            IOSMultiServerFixtureTransport.requests(at: profile.baseURL).filter { $0 == "/api/settings" }.count
        }
        let beforeFailure = settingsReads()
        IOSMultiServerFixtureTransport.failNextSettingsRead(at: profile.baseURL)
        await store.start()
        XCTAssertEqual(settingsReads() - beforeFailure, 2, "The failed bootstrap must retry before the store returns live")
        XCTAssertEqual(store.connection, .live)
        await settle { reads > beforeReconnect && model.epics.isEmpty }
        // A transport failure/retry leaves the same event tap alive.
        store.apply(.unknown(name: "remote:epics", payload: try JSONEncoder().encode(
            RemoteEpicsEvent(instanceId: "mac-id", epics: [next]))))
        await settle { model.epics.first?.epic.parentIssueNumber == 300 }
        // Activation changes invalidate both event and reload results, even before teardown.
        app.deactivate(includingPendingActivation: true)
        loaded = [epic]
        await model.refresh()
        XCTAssertEqual(model.epics.first?.epic.parentIssueNumber, 300)
    }

    func testRemoteEpicFramesDuringReloadWinOverStaleSnapshotAndTeardownRejectsLateRead() async throws {
        let old = try remoteEpic(), replacement = try remoteEpic(parent: 300)
        let gate = EpicReadGate()
        var started = false
        let model = IOSRemoteEpics(read: { started = true; await gate.wait(); return [old] })
        let task = Task { await model.refresh() }
        let deadline = ContinuousClock.now.advanced(by: .seconds(5))
        while !started, ContinuousClock.now < deadline { await Task.yield() }
        XCTAssertTrue(started)
        model.receive(.unknown(name: "remote:epics", payload: try JSONEncoder().encode(
            RemoteEpicsEvent(instanceId: "mac-id", epics: [replacement]))))
        gate.release()
        await task.value
        XCTAssertEqual(model.epics.map { $0.epic.parentIssueNumber }, [300])
        model.teardown()

        let lateGate = EpicReadGate()
        var lateStarted = false
        let stopped = IOSRemoteEpics(read: { lateStarted = true; await lateGate.wait(); return [old] })
        let lateTask = Task { await stopped.refresh() }
        let lateDeadline = ContinuousClock.now.advanced(by: .seconds(5))
        while !lateStarted, ContinuousClock.now < lateDeadline { await Task.yield() }
        XCTAssertTrue(lateStarted)
        stopped.teardown()
        lateGate.release()
        await lateTask.value
        XCTAssertTrue(stopped.epics.isEmpty)
    }

    func testRemoteDirectoryUsesGraphWithoutCoordinatorReadsAndHeaderNamesMachine() async throws {
        var coordinator = source(profile("coordinator"), active: [])
        coordinator.remoteEpics = [try remoteEpic()]
        let group = try XCTUnwrap(IOSMergedSessionPresentation.merge([coordinator], selectedRepos: []).epicGroups.first)
        let launch = try IOSLaunchEnvironment(configuration: .init(isIsolated: true))
        let owner = launch.makeModel()
        var reads = 0
        let directory = IOSEpicDirectory(read: { _, _ in
            reads += 1
            return .init(epics: [], subIssues: [])
        }, readEpic: { _, _, _ in reads += 1; return group.remote!.epic })
        await directory.load([group], owners: [group.profile.id: owner], fallback: owner)
        XCTAssertEqual(reads, 0)
        XCTAssertNil(directory.summary(group, owner: owner))
        XCTAssertTrue(directory.showsSessionless(group, owner: owner))
        let digest = try XCTUnwrap(directory.digest(group, owner: owner))
        XCTAssertEqual(digest.epic.parentIssueNumber, 200)
        let header = IOSEpicGroupHeader(group: group, summary: nil, digest: digest, collapsed: true, toggle: {})
        XCTAssertTrue(header.accessibilityValue.contains("MacBook"))
        XCTAssertTrue(header.accessibilityValue.contains(RemoteSessionCopy.stateLabel(group.remote!.connection)))
    }

    func testLocalSessionNeverJoinsRemoteEpicAndDirectMachineSuppressesRemoteGroup() throws {
        var coordinator = source(profile("coordinator"), active: [session("local", issue: 101, repo: "/Users/kai/app")])
        coordinator.remoteEpics = [try remoteEpic()]
        let snapshot = IOSMergedSessionPresentation.merge([coordinator], selectedRepos: [])
        XCTAssertEqual(snapshot.groups.flatMap(\.rows).map(\.session.id), ["local"])
        XCTAssertTrue(try XCTUnwrap(snapshot.epicGroups.first).sessionless)
        var direct = source(profile("direct"), active: [])
        direct.instanceID = "mac-id"
        XCTAssertTrue(IOSMergedSessionPresentation.merge([coordinator, direct], selectedRepos: []).epicGroups.isEmpty)
    }

    func testRemoteEpicRejectsShelvedArchivedParentAndWrongMachineOrCheckout() throws {
        var coordinator = source(profile("coordinator"), active: [])
        coordinator.remoteEpics = [try remoteEpic()]
        var shelved = mirrored("shelved", issue: 101)
        shelved.additionalProperties.value["shelved"] = true
        var archived = mirrored("archived", issue: 101); archived.status = .init(known: .archived)
        var elsewhere = mirrored("wrong-path", issue: 101); elsewhere.repoPath = "/other"
        coordinator.remote = [shelved, archived, elsewhere, mirrored("parent", issue: 200),
            mirrored("wrong-machine", machine: "other", issue: 101)]
        let snapshot = IOSMergedSessionPresentation.merge([coordinator], selectedRepos: [])
        XCTAssertTrue(snapshot.epicGroups.isEmpty, "A listed shelved child suppresses a sessionless duplicate")
    }

    func testRemoteEpicRepoFilterUsesSlugAndSessionlessRunState() throws {
        var coordinator = source(profile("coordinator"), active: [session("local")])
        coordinator.remoteEpics = [try remoteEpic()]
        let repo = Repo(name: "app", path: "/repos/app", display: "app", realPath: "/repos/app",
            isFork: false, remoteSlug: "OWNER/APP", hidden: false)
        coordinator.repos = [repo]
        func groups(_ selected: Set<String> = [], lens: HerdLens = .all,
                    origin: IOSSessionOrigin? = nil) -> [IOSMergedSessionPresentation.EpicGroup] {
            IOSMergedSessionPresentation.merge([coordinator], selectedRepos: selected, lens: lens, origin: origin).epicGroups
        }
        XCTAssertEqual(groups(["/repos/app"]).count, 1)
        coordinator.repos[0].remoteSlug = "owner/other"
        XCTAssertTrue(groups(["/repos/app"]).isEmpty)
        XCTAssertEqual(groups().count, 1)
        XCTAssertTrue(groups(lens: .ready).isEmpty)
        XCTAssertTrue(groups(origin: .manual).isEmpty)
        coordinator.remoteEpics = [try remoteEpic(status: "paused")]
        XCTAssertTrue(try XCTUnwrap(groups().first).sessionless)
        coordinator.remoteEpics = [try remoteEpic(merged: true)]
        XCTAssertTrue(groups().isEmpty)
        coordinator.remoteEpics = [try remoteEpic(status: "stopped")]
        XCTAssertTrue(groups().isEmpty)
    }

    func testRemoteEpicDedupesAcrossCoordinatorsAndSentMatchWins() throws {
        var first = source(profile("first"), active: [])
        first.remoteEpics = [try remoteEpic()]
        first.epics = [try sentEpic(elsewhere: [(101, "mac-id", "child")])]
        first.drain = [try drainStatus(parent: 200)]
        first.remote = [mirrored("child", issue: 101)]
        var second = source(profile("second"), active: [])
        second.remoteEpics = first.remoteEpics; second.remote = first.remote
        let snapshot = IOSMergedSessionPresentation.merge([first, second], selectedRepos: [])
        let member = try XCTUnwrap(snapshot.epicGroups.first { !$0.rows.isEmpty })
        XCTAssertNil(member.remote)
        XCTAssertEqual(member.profile.id, first.profile.id)
        XCTAssertEqual(member.rows.map(\.session.id), ["child"])
        first.epics = []; first.drain = []
        let remote = IOSMergedSessionPresentation.merge([first, second], selectedRepos: []).epicGroups
        XCTAssertEqual(remote.count, 1)
        XCTAssertEqual(remote.first?.profile.id, first.profile.id)
    }

    func testRemoteEpicElsewhereChildOnDirectWorkerJoinsRemoteGroup() throws {
        var coordinator = source(profile("coordinator"), active: [])
        coordinator.remoteEpics = [try remoteEpic()]
        coordinator.remote = [mirrored("sent-child", machine: "worker")]
        var worker = source(profile("worker"), active: [session("sent-child")])
        worker.instanceID = "worker"
        let snapshot = IOSMergedSessionPresentation.merge([coordinator, worker], selectedRepos: [])
        let group = try XCTUnwrap(snapshot.epicGroups.first)
        XCTAssertEqual(snapshot.epicGroups.count, 1)
        XCTAssertEqual(group.id, "remote:mac-id:/Users/kai/app#200")
        XCTAssertNotNil(group.remote)
        XCTAssertFalse(group.sessionless)
        XCTAssertEqual(group.rows.map(\.session.id), ["sent-child"])
        XCTAssertFalse(group.rows[0].mirrored)
        XCTAssertTrue(snapshot.groups.isEmpty)
    }

    func testRemoteEpicElsewhereChildMirroredJoinsRemoteGroup() throws {
        var coordinator = source(profile("coordinator"), active: [])
        coordinator.remoteEpics = [try remoteEpic()]
        coordinator.remote = [mirrored("sent-child", machine: "worker")]
        let snapshot = IOSMergedSessionPresentation.merge([coordinator], selectedRepos: [])
        let group = try XCTUnwrap(snapshot.epicGroups.first)
        XCTAssertEqual(snapshot.epicGroups.count, 1)
        XCTAssertEqual(group.id, "remote:mac-id:/Users/kai/app#200")
        XCTAssertFalse(group.sessionless)
        XCTAssertEqual(group.rows.map(\.session.id), ["sent-child"])
        XCTAssertTrue(group.rows[0].mirrored)
        XCTAssertTrue(snapshot.groups.isEmpty)
    }

    func testShelvedRemoteElsewhereChildStaysOutOfTheRemoteGroup() throws {
        var coordinator = source(profile("coordinator"), active: [])
        coordinator.remoteEpics = [try remoteEpic()]
        var shelved = mirrored("sent-child", machine: "worker")
        shelved.additionalProperties.value["shelved"] = true
        coordinator.remote = [shelved]
        let snapshot = IOSMergedSessionPresentation.merge([coordinator], selectedRepos: [])
        XCTAssertTrue(snapshot.epicGroups.isEmpty, "A listed shelved child suppresses a sessionless duplicate")
        XCTAssertEqual(snapshot.groups.flatMap(\.rows).map(\.session.id), ["sent-child"])
    }

    func testRemoteSessionlessGroupHidesUnderStatusFilter() throws {
        var coordinator = source(profile("coordinator"), active: [])
        coordinator.remoteEpics = [try remoteEpic()]
        XCTAssertEqual(IOSMergedSessionPresentation.merge([coordinator], selectedRepos: []).epicGroups.count, 1)
        XCTAssertTrue(IOSMergedSessionPresentation.merge([coordinator], selectedRepos: [],
            statusFilter: .running).epicGroups.isEmpty)
    }

    func testCuesTallyMemberStagesAndTheFingerprintFollowsMoves() {
        var blocked = session("c", parent: 100, issue: 103)
        blocked.status = .init(known: .blocked)
        let group = IOSMergedSessionPresentation.merge([source(profile("one"),
            active: [session("a", parent: 100, issue: 101), blocked],
            ready: [session("b", parent: 100, issue: 102)])], selectedRepos: []).epicGroups[0]
        XCTAssertEqual(group.stages["b"], .ready)
        XCTAssertEqual(group.cues, IOSEpicCues(ready: 1, blocked: 1))
        XCTAssertFalse(group.cues.isEmpty)
        let moved = IOSMergedSessionPresentation.merge([source(profile("one"),
            active: [session("a", parent: 100, issue: 101), session("b", parent: 100, issue: 102), blocked])],
            selectedRepos: []).epicGroups[0]
        XCTAssertNotEqual(group.fingerprint, moved.fingerprint)
    }

    func testRowHaltBelongsOnlyToItsRepoAndParentAndNamesEveryCause() throws {
        func drain(repo: String = "/repos/calendar", parent: Int? = 193, reason: String?, detail: String? = "codex") throws -> DrainStatus {
            let json: [String: Any] = ["repoPath": repo, "enabled": true, "paused": reason != nil, "reason": reason as Any? ?? NSNull(),
                "detail": detail as Any? ?? NSNull(), "queued": 0, "inFlight": 0, "max": 1, "epicParent": parent as Any? ?? NSNull()]
            return try JSONDecoder().decode(DrainStatus.self, from: JSONSerialization.data(withJSONObject: json))
        }
        let halt = try XCTUnwrap(IOSEpicHalt(try drain(reason: "sandbox_provider_unconfined"), repo: "/repos/calendar", parent: 193))
        XCTAssertEqual(halt, IOSEpicHalt(try drain(reason: "sandbox_provider_unconfined"), repo: "/repos/calendar", parent: 193))
        for reason in IOSEpicHalt.reasons {
            XCTAssertNotNil(IOSEpicHalt(try drain(reason: reason), repo: "/repos/calendar", parent: 193), reason)
        }
        XCTAssertNil(IOSEpicHalt(try drain(reason: "sandbox_interactive"), repo: "/repos/calendar", parent: 194), "Another epic's halt")
        XCTAssertNil(IOSEpicHalt(try drain(repo: "/repos/shop", reason: "sandbox_interactive"), repo: "/repos/calendar", parent: 193),
            "Another repo's drain with the same parent number")
        XCTAssertNil(IOSEpicHalt(try drain(parent: nil, reason: "sandbox_interactive"), repo: "/repos/calendar", parent: 193))
        XCTAssertNil(IOSEpicHalt(try drain(reason: "epic_claim_orphaned"), repo: "/repos/calendar", parent: 193), "Not a sandbox hold")
        XCTAssertNil(IOSEpicHalt(try drain(reason: nil), repo: "/repos/calendar", parent: 193))
        XCTAssertNil(IOSEpicHalt(nil, repo: "/repos/calendar", parent: 193))
        XCTAssertNil(IOSEpicHold(try drain(reason: "sandbox_interactive"), parent: 193),
            "The generic hold line leaves a sandbox halt to its own line with Fix")

        // Before the model answers, the drain's own hold names the cause; there is no button yet.
        XCTAssertEqual(IOSEpicRowHaltCopy.line(halt, blockers: nil), L.t("epic_autofix_short_provider", L.t("agent_provider_codex")))
        XCTAssertNil(IOSEpicRowHaltCopy.button(nil))
        XCTAssertNil(IOSEpicRowHaltCopy.line(nil, blockers: nil))
        func model(_ causes: String, _ options: String) throws -> EpicAutoBlockers {
            try JSONDecoder().decode(EpicAutoBlockers.self, from: Data(#"{"agentProvider":"codex","causes":\#(causes),"options":\#(options),"preselect":null}"#.utf8))
        }
        let causes = #"[{"code":"sandbox_interactive","scope":"repo","detail":"standard"},{"code":"sandbox_backend_unavailable","scope":"host","detail":"autonomous"},{"code":"sandbox_future","scope":"planet","detail":"x"}]"#
        let fixable = try model(causes, #"[{"id":"trusted","changes":{"sandboxProfile":"trusted"},"enabled":true,"checks":[]}]"#)
        XCTAssertEqual(IOSEpicRowHaltCopy.line(halt, blockers: fixable), [L.t("epic_autofix_short_interactive"),
            L.t("epic_autofix_short_backend"), L.t("epic_autofix_short_other")].joined(separator: " "))
        XCTAssertEqual(IOSEpicRowHaltCopy.button(fixable), L.t("epic_row_fix"))
        // A host cause no setting fixes still opens, to explain it.
        let hostOnly = try model(#"[{"code":"sandbox_backend_unavailable","scope":"host","detail":"autonomous"}]"#,
            #"[{"id":"autonomous","changes":{"sandboxProfile":"autonomous"},"enabled":false,"why":"bwrap","checks":[{"id":"bwrap","ok":false}]}]"#)
        XCTAssertEqual(IOSEpicRowHaltCopy.button(hostOnly), L.t("native_ios_epic_row_halt_details"))
        XCTAssertEqual(IOSEpicRowHaltCopy.button(try model(causes, "[]")), L.t("native_ios_epic_row_halt_details"))
        // A fix just cleared the model while the drain catches up: the line goes.
        let cleared = try model("[]", "[]")
        XCTAssertNil(IOSEpicRowHaltCopy.line(halt, blockers: cleared))
        XCTAssertNil(IOSEpicRowHaltCopy.button(cleared))
    }

    func testFingerprintFollowsOpeningAndReplacingPRWithoutAStageChange() {
        let profile = profile("pr")
        let member = session("a", parent: 100, issue: 101)
        func group(_ number: Int?) -> IOSMergedSessionPresentation.EpicGroup {
            var git = GitState(state: .init(known: .open), checks: .init(known: .none), deployConfigured: false)
            git.number = number
            return IOSMergedSessionPresentation.merge([.init(profile: profile,
                groups: [.init(stage: .active, sessions: [member])], sessions: [member],
                rendered: [member], git: [member.id: git], finished: [], owed: [])],
                selectedRepos: []).epicGroups[0]
        }
        XCTAssertNotEqual(group(nil).fingerprint, group(112).fingerprint)
        XCTAssertNotEqual(group(112).fingerprint, group(113).fingerprint)
    }

    func testFingerprintIgnoresStatusChangesWhileBlockedCueStaysLive() {
        let profile = profile("status")
        func group(_ status: SessionStatus) -> IOSMergedSessionPresentation.EpicGroup {
            var member = session("a", parent: 100, issue: 101)
            member.status = status
            return IOSMergedSessionPresentation.merge([source(profile, active: [member])],
                selectedRepos: []).epicGroups[0]
        }
        let running = group(.init(known: .running))
        for status in [SessionStatus(known: .idle), .init(unknown: "waiting"), .init(known: .blocked)] {
            let changed = group(status)
            XCTAssertEqual(running.fingerprint, changed.fingerprint)
            XCTAssertEqual(changed.cues.blocked, status.known == .blocked ? 1 : 0)
        }
    }

    func testBlockedCueUsesTheOwningServersRenderedStatus() {
        let profile = profile("working")
        var blocked = session("a", parent: 100)
        blocked.status = .init(known: .blocked)
        var rendered = blocked
        rendered.status = .init(known: .running)
        let group = IOSMergedSessionPresentation.merge([.init(profile: profile,
            groups: [.init(stage: .active, sessions: [blocked])], sessions: [blocked],
            rendered: [rendered], git: [:], finished: [], owed: [])], selectedRepos: []).epicGroups[0]
        XCTAssertEqual(group.cues.blocked, 0)
        XCTAssertEqual(group.rows[0].session.status.known, .blocked)
    }

    func testDirectoryKeepsTheFullEpicAndRereadsWhenAMemberMoves() async throws {
        URLProtocol.registerClass(IOSMultiServerFixtureTransport.self)
        let launch = try IOSLaunchEnvironment(configuration: .init(isIsolated: true))
        let hub = IOSServerHub(launch: launch)
        let profile = try hub.catalogue.addRemoteProfile(name: "Epics", address: "https://epics-full.multi.fixture.invalid")
        try launch.credentials.save(.init(token: "fixture", tokenId: "fixture"), for: profile.credentialKey)
        IOSMultiServerFixtureTransport.set([], for: profile.baseURL)
        await hub.connect(profile)
        defer { hub.disconnect(profile.id) }
        let owner = try XCTUnwrap(hub.models[profile.id])
        try await owner.store?.bootstrap()
        let epic = try JSONDecoder().decode(Epic.self, from: Data(#"""
            {"repoPath":"/repos/app","parentIssueNumber":100,"parentTitle":"Epic: Ship","source":"native",
            "children":[{"number":101,"title":"First","url":"https://x/101","order":0,"body":"","blockedBy":[],
            "state":"running","sessionId":"a","prNumber":null,"issueClosed":false,"integrationMerged":false,"claimed":true},
            {"number":102,"title":"Second","url":"https://x/102","order":1,"body":"","blockedBy":[101],
            "state":"blocked","sessionId":null,"prNumber":null,"issueClosed":false,"integrationMerged":false,"claimed":false}],
            "warnings":[],"run":{"repoPath":"/repos/app","parentIssueNumber":100,"mode":"auto","status":"running"}}
            """#.utf8))
        var epicReads = 0
        var failEpic = false
        var failListing = true
        var listingReads = 0
        let directory = IOSEpicDirectory(read: { _, _ in
            listingReads += 1
            if failListing { throw URLError(.badServerResponse) }
            return .init(epics: [], subIssues: [])
        }, readEpic: { _, path, parent in
            epicReads += 1
            XCTAssertEqual(path, "/repos/app")
            XCTAssertEqual(parent, 100)
            if failEpic { throw URLError(.notConnectedToInternet) }
            return epic
        })
        let running = IOSMergedSessionPresentation.merge([source(profile,
            active: [session("a", parent: 100, issue: 101)])], selectedRepos: []).epicGroups
        await directory.load(running, owners: hub.models, fallback: owner)
        XCTAssertEqual(listingReads, 1)
        XCTAssertNotNil(directory.digest(running[0], owner: owner))
        failListing = false
        failEpic = true
        await directory.load(running, owners: hub.models, fallback: owner)
        XCTAssertEqual(epicReads, 2, "A failed listing must retry without a membership change")
        XCTAssertNotNil(directory.digest(running[0], owner: owner), "Keep the last known epic on failure")
        failEpic = false
        await directory.load(running, owners: hub.models, fallback: owner)
        await directory.load(running, owners: hub.models, fallback: owner)
        XCTAssertEqual(epicReads, 3, "Only a completely successful load is cached")
        XCTAssertEqual(try XCTUnwrap(directory.digest(running[0], owner: owner)).chain(101)?.unlocks, [102])
        // The member moves to Ready: the fingerprint changes and the epic is read again.
        let moved = IOSMergedSessionPresentation.merge([source(profile, active: [],
            ready: [session("a", parent: 100, issue: 101)])], selectedRepos: []).epicGroups
        failEpic = true
        await directory.load(moved, owners: hub.models, fallback: owner)
        XCTAssertEqual(epicReads, 4)
        failEpic = false
        await directory.load(moved, owners: hub.models, fallback: owner)
        XCTAssertEqual(epicReads, 5, "A failed detail read must retry the same fingerprint")
        failEpic = true
        await directory.load(moved, owners: hub.models, fallback: owner, force: true)
        failEpic = false
        await directory.load(moved, owners: hub.models, fallback: owner)
        XCTAssertEqual(epicReads, 7, "A failed forced refresh invalidates previous completion")
        XCTAssertNotNil(directory.digest(moved[0], owner: owner), "a failed re-read keeps the last known epic")
        hub.disconnect(profile.id)
        XCTAssertNil(directory.digest(moved[0], owner: owner))
    }

    func testEpicCopyNamesRunClockAndStage() throws {
        let epic = try JSONDecoder().decode(Epic.self, from: Data(#"""
            {"repoPath":"/repos/app","parentIssueNumber":100,"parentTitle":"Epic: Ship","source":"native",
            "children":[{"number":101,"title":"First","url":"https://x/101","order":0,"body":"","blockedBy":[],
            "state":"running","sessionId":"a","prNumber":null,"issueClosed":false,"integrationMerged":false,"claimed":true}],
            "warnings":[],"run":{"repoPath":"/repos/app","parentIssueNumber":100,"mode":"auto","status":"running"},
            "timing":{"startedAt":0,"pausedAt":null,"pausedMs":0,"landingStartedAt":null,"landedAt":null,"agentMs":0,"idleMs":0}}
            """#.utf8))
        XCTAssertEqual(IOSEpicCopy.runChip(epic), L.t("epic_role_leading"))
        XCTAssertEqual(IOSEpicCopy.clock(epic, now: 10_020_000), L.t("native_ios_epic_since", "2h 47m"))
        XCTAssertEqual(IOSEpicCopy.stage(EpicDigest(epic)), L.t("native_ios_epic_stage", "1", "1"))
        XCTAssertNil(IOSEpicCopy.forecast(epic))
    }

    func testChainStripReadsAsOneSentence() throws {
        let epic = try JSONDecoder().decode(Epic.self, from: Data(#"""
            {"repoPath":"/repos/app","parentIssueNumber":100,"parentTitle":"Epic: Ship","source":"native",
            "children":[
            {"number":101,"title":"A","url":"https://x/101","order":0,"body":"","blockedBy":[],"state":"running","sessionId":"a","prNumber":null,"issueClosed":false,"integrationMerged":false,"claimed":true},
            {"number":102,"title":"B","url":"https://x/102","order":1,"body":"","blockedBy":[101],"state":"blocked","sessionId":null,"prNumber":null,"issueClosed":false,"integrationMerged":false,"claimed":false},
            {"number":103,"title":"C","url":"https://x/103","order":2,"body":"","blockedBy":[101],"state":"blocked","sessionId":null,"prNumber":null,"issueClosed":false,"integrationMerged":false,"claimed":false}],
            "warnings":[],"run":{"repoPath":"/repos/app","parentIssueNumber":100,"mode":"auto","status":"running"}}
            """#.utf8))
        var mixed = epic
        mixed.children[0].state = .init(unknown: "merged")
        mixed.children[2].blockedBy = [101, 102]
        let mixedChain = try XCTUnwrap(EpicDigest(mixed).chain(103))
        XCTAssertEqual(IOSEpicChainStrip.needsText(mixedChain, limit: 2),
            "✓ #101 · " + L.t("native_ios_epic_need_open", "#102"))
        mixed.children[2].blockedBy = [101, 102, 104]
        var fourth = mixed.children[1]
        fourth.number = 104
        mixed.children.append(fourth)
        XCTAssertEqual(IOSEpicChainStrip.needsText(try XCTUnwrap(EpicDigest(mixed).chain(103)), limit: 2),
            "✓ #101 · " + L.t("native_ios_epic_need_open", "#102") + " +1")
        let chain = try XCTUnwrap(EpicDigest(epic).chain(101))
        XCTAssertEqual(IOSEpicChainStrip.accessibilityText(chain), L.t("native_ios_epic_chain_aria",
            L.t("native_ios_epic_needs_none"), "1", "2", "101",
            "#102, #103, " + L.t("native_ios_epic_parallel", "2")))
    }

    func testArchivedReviewsKeepConfirmedOpenPRsOfChildrenWithoutALiveSession() throws {
        // 101: archived, confirmed open PR → shown. 102: same, but a live session lists it → its row.
        // 103: merged. 104: only the unconfirmed retiredPrNumber. 105: on another machine whose
        // mirrored session is live. 106: non-http URL → shown without a link.
        func child(_ number: Int, state: String = "in-review", review: String? = "https://github.com/o/r/pull/9",
                   extra: String = "") -> String {
            #"{"number":\#(number),"title":"T\#(number)","url":"https://github.com/o/r/issues/\#(number)","order":0,"body":"","blockedBy":[],"state":"\#(state)","sessionId":null,"prNumber":null,"issueClosed":false,"integrationMerged":false,"claimed":true"#
                + (review.map { #","archivedReview":{"number":\#(number + 800),"url":"\#($0)"}"# } ?? "") + extra + "}"
        }
        let children = [child(101), child(102), child(103, state: "merged"),
            child(104, review: nil, extra: #","retiredPrNumber":904"#),
            child(105, extra: #","elsewhere":{"host":{"instanceId":"mac","name":"Mac","platform":"macos"},"sessionId":"m1","prNumber":905}"#),
            child(106, review: "javascript:alert(1)")].joined(separator: ",")
        let epic = try JSONDecoder().decode(Epic.self, from: Data(#"""
            {"repoPath":"/repos/app","parentIssueNumber":100,"parentTitle":"Epic","source":"native",
            "children":[\#(children)],
            "warnings":[],"run":{"repoPath":"/repos/app","parentIssueNumber":100,"mode":"auto","status":"running"},
            "timing":{"startedAt":0,"pausedAt":null,"pausedMs":0,"landingStartedAt":null,"landedAt":null,"agentMs":0,"idleMs":0}}
            """#.utf8))
        var mirrored = session("m1")
        mirrored.host = SessionHost(instanceId: "mac", name: "Mac", platform: InstancePlatform(known: .macos))
        var archived = session("old", parent: 100, issue: 101)
        archived.status = .init(known: .archived)
        let reviews = IOSEpicPolicy.archivedReviews(epic, sessions: [archived, session("live", parent: 100, issue: 102),
            session("other", parent: 100, issue: 101, repo: "/repos/other")], mirrored: [mirrored])
        XCTAssertEqual(reviews, [
            .init(issue: 101, title: "T101", number: 901, url: URL(string: "https://github.com/o/r/pull/9")),
            .init(issue: 106, title: "T106", number: 906, url: nil),
        ])
        XCTAssertEqual(IOSEpicPolicy.archivedReviews(epic, sessions: [], mirrored: []).map(\.issue), [101, 102, 105, 106],
            "once the sessions end, their open PRs show")
    }

    func testJumpTaskNamesOnlyTheConfirmedSessionOfARunningChild() throws {
        func child(_ state: String, _ id: String?) throws -> EpicChild {
            try JSONDecoder().decode(EpicChild.self, from: Data("""
                {"number":101,"title":"A","url":"https://x/101","order":0,"body":"","blockedBy":[],
                "state":"\(state)","sessionId":\(id.map { "\"\($0)\"" } ?? "null"),"prNumber":null,
                "issueClosed":false,"integrationMerged":false,"claimed":true}
                """.utf8))
        }
        let group = IOSMergedSessionPresentation.merge([source(profile("jump"), active: [
            session("replacement", parent: 100, issue: 101), session("a", parent: 100, issue: 999)])],
            selectedRepos: []).epicGroups[0]
        let confirmed = try child("running", "a")
        XCTAssertEqual(IOSEpicPolicy.jumpTask(confirmed, row: try XCTUnwrap(group.row(for: confirmed))), "TASK-a")
        let review = try child("in-review", "a")
        XCTAssertEqual(IOSEpicPolicy.jumpTask(review, row: try XCTUnwrap(group.row(for: review))), "TASK-a")
        for unconfirmed in [try child("running", "stale"), try child("running", nil)] {
            let fallback = try XCTUnwrap(group.row(for: unconfirmed), "the issue match still opens")
            XCTAssertNil(IOSEpicPolicy.jumpTask(unconfirmed, row: fallback), "an issue-number match names no task")
        }
        let ready = try child("ready", "a")
        XCTAssertNil(IOSEpicPolicy.jumpTask(ready, row: try XCTUnwrap(group.row(for: ready))), "only running / in review")
    }

    func testSheetMatchesSessionIDThenIssueEvenWhenIDIsStale() throws {
        var child = try JSONDecoder().decode(EpicChild.self, from: Data(#"""
            {"number":101,"title":"A","url":"https://x/101","order":0,"body":"","blockedBy":[],
            "state":"running","sessionId":"a","prNumber":null,"issueClosed":false,"integrationMerged":false,"claimed":true}
            """#.utf8))
        let group = IOSMergedSessionPresentation.merge([source(profile("match"), active: [
            session("replacement", parent: 100, issue: 101), session("a", parent: 100, issue: 999)])],
            selectedRepos: []).epicGroups[0]
        XCTAssertEqual(group.row(for: child)?.session.id, "a", "session ID has precedence")
        child.sessionId = "stale"
        XCTAssertEqual(group.row(for: child)?.session.id, "replacement", "a stale ID falls back to the issue")
        child.sessionId = nil
        XCTAssertEqual(group.row(for: child)?.session.id, "replacement")
        child.number = 888
        XCTAssertNil(group.row(for: child))
        let selection = IOSEpicSelection(id: group.id)
        let current = IOSMergedSessionPresentation.merge([source(group.profile, active: [
            session("new", parent: 100, issue: 888), session("latest", parent: 100, issue: 101)])],
            selectedRepos: []).epicGroups
        XCTAssertEqual(selection.resolve(in: current)?.row(for: child)?.session.id, "new")
        child.number = 101
        XCTAssertEqual(selection.resolve(in: current)?.row(for: child)?.session.id, "latest")
        XCTAssertNil(selection.resolve(in: []))
    }

    func testChildStateCopyDistinguishesReadyWaitingMergedAndActive() throws {
        var child = try JSONDecoder().decode(EpicChild.self, from: Data(#"""
            {"number":101,"title":"A","url":"https://x/101","order":0,"body":"","blockedBy":[],
            "state":"ready","sessionId":null,"prNumber":null,"issueClosed":false,"integrationMerged":false,"claimed":false}
            """#.utf8))
        let states: [(String, StaticString)] = [("ready", "epicflow_legend_ready"), ("blocked", "epicflow_legend_waiting"),
            ("merged", "epicflow_legend_merged"), ("running", "epic_state_running"),
            ("in-review", "epic_state_in_review")]
        for (state, key) in states {
            child.state = .init(unknown: state)
            XCTAssertEqual(IOSEpicCopy.state(child), L.t(key))
        }
    }

    func testCollapsedHeaderAnnouncesFullTitleAndEveryCue() throws {
        var blocked = session("blocked", parent: 100)
        blocked.status = .init(known: .blocked)
        var group = IOSMergedSessionPresentation.merge([source(profile("cues"), active: [
            session("ci", parent: 100), session("rework", parent: 100),
            session("merge", parent: 100), blocked], ready: [session("ready", parent: 100)])],
            selectedRepos: []).epicGroups[0]
        group.stages["ci"] = .ciFailed
        group.stages["rework"] = .needsRework
        group.stages["merge"] = .branchProtectionBlocked
        let summary = try JSONDecoder().decode(EpicSummary.self, from: Data(#"{"parentIssueNumber":100,"parentTitle":"Epic: Ship","total":5,"merged":0,"status":"idle","source":"github"}"#.utf8))
        let header = IOSEpicGroupHeader(group: group, summary: summary, collapsed: true, toggle: {})
        let expected = [summary.parentTitle, L.t("epic_group_cue_ci_failed", "1"),
            L.t("epic_group_cue_changes_requested", "1"), L.t("epic_group_cue_merge_blocked", "1"),
            L.t("epic_group_cue_ready", "1"), L.t("epic_group_cue_blocked", "1")]
        for text in expected {
            XCTAssertTrue(header.accessibilityValue.contains(text), "Missing announcement: \(text)")
        }
    }

    private func profile(_ name: String) -> ServerProfile {
        .init(name: name, baseURL: URL(string: "https://\(name).fixture.invalid")!, mode: .remote, credentialKey: name)
    }
    private func session(_ id: String, parent: Int? = nil, issue: Int? = nil, repo: String = "/repos/app") -> Session {
        var value = PreviewData.session(id: id, desig: "TASK-\(id)", status: .init(known: .running))
        value.repoPath = repo; value.epicParent = parent; value.issueNumber = issue
        return value
    }
    private func source(_ profile: ServerProfile, active: [Session], ready: [Session] = []) -> IOSMergedSessionPresentation.Source {
        .init(profile: profile, groups: [.init(stage: .active, sessions: active), .init(stage: .ready, sessions: ready)],
            sessions: active + ready, rendered: active + ready, git: [:], finished: [], owed: [])
    }
    func testMembersLeaveStagesAndEmptyStagesDisappearWithoutChangingCounts() {
        let a = session("a", parent: 12, issue: 13)
        let b = session("b", parent: 12, issue: 14)
        let normal = session("normal")
        let result = IOSMergedSessionPresentation.merge([source(profile("one"), active: [a, normal], ready: [b])], selectedRepos: [])
        XCTAssertEqual(result.groups.map(\.stage), [.active])
        XCTAssertEqual(result.groups.flatMap(\.rows).map(\.session.id), ["normal"])
        XCTAssertEqual(result.epicGroups.first?.rows.map(\.session.id), ["a", "b"])
        XCTAssertEqual(result.tallies.total, 3)
        XCTAssertEqual(result.chips.first?.count, 3)
        let onlyEpics = IOSMergedSessionPresentation.merge([source(profile("one"), active: [a], ready: [b])], selectedRepos: [])
        XCTAssertTrue(onlyEpics.groups.isEmpty)
        XCTAssertEqual(onlyEpics.epicGroups.count, 1)
    }
    func testParentAndNilMembershipRemainInLifecycleGroups() {
        let parent = session("parent", parent: 12, issue: 12)
        let normal = session("normal", issue: 13)
        // Membership follows epicParent even while issueNumber is unknown.
        let child = session("child", parent: 12)
        let result = IOSMergedSessionPresentation.merge([source(profile("one"), active: [parent, normal, child])], selectedRepos: [])
        XCTAssertEqual(result.groups.flatMap(\.rows).map(\.session.id), ["parent", "normal"])
        XCTAssertEqual(result.epicGroups.first?.rows.map(\.session.id), ["child"])
    }
    func testServersStaySeparateAndGroupsSortByRepoThenParent() {
        let one = profile("one"), two = profile("two")
        let same = session("same", parent: 10, issue: 11)
        let result = IOSMergedSessionPresentation.merge([
            source(one, active: [session("z", parent: 1, repo: "/repos/z"), same,
                session("early", parent: 2, repo: "/different/app")]),
            source(two, active: [same])], selectedRepos: [])
        XCTAssertEqual(result.epicGroups.map(\.repoName), ["app", "app", "app", "z"])
        XCTAssertEqual(result.epicGroups.map(\.parentNumber), [2, 10, 10, 1])
        XCTAssertEqual(Set(result.epicGroups.map(\.id)).count, 4)
        XCTAssertEqual(Set(result.epicGroups.filter { $0.parentNumber == 10 }.map(\.profile.id)), [one.id, two.id])
    }
    func testRepoFilterAppliesToEpicAndLifecycleGroups() {
        let result = IOSMergedSessionPresentation.merge([source(profile("one"), active: [
            session("a", parent: 1, repo: "/repos/a"), session("b", parent: 1, repo: "/repos/b"),
            session("normal-a", repo: "/repos/a"), session("normal-b", repo: "/repos/b")])], selectedRepos: ["/repos/a"])
        XCTAssertEqual(result.epicGroups.flatMap(\.rows).map(\.session.id), ["a"])
        XCTAssertEqual(result.groups.flatMap(\.rows).map(\.session.id), ["normal-a"])
        XCTAssertEqual(result.tallies.total, 2)
        XCTAssertEqual(result.chips.map(\.count), [2, 2])
    }
    func testDrainFindsARunningEpicWithoutChildSessionsOncePerServer() throws {
        let one = profile("one"), two = profile("two")
        func withDrain(_ source: IOSMergedSessionPresentation.Source, _ drains: [DrainStatus],
                       finished: [Session] = []) -> IOSMergedSessionPresentation.Source {
            .init(profile: source.profile, groups: source.groups, sessions: source.sessions + finished,
                rendered: source.rendered, git: [:], finished: finished, owed: [], drain: drains)
        }
        let drain = try drainStatus(parent: 200)
        let member = session("m", parent: 100, issue: 101)
        let result = IOSMergedSessionPresentation.merge([withDrain(source(one, active: [member]), [drain])],
            selectedRepos: [])
        XCTAssertEqual(result.epicGroups.map(\.parentNumber), [100, 200], "Session-less groups trail")
        XCTAssertEqual(result.epicGroups.map(\.sessionless), [false, true])
        XCTAssertEqual(result.epicGroups[1].id, "\(one.id):/repos/app#200")
        XCTAssertTrue(result.epicGroups[1].rows.isEmpty)
        // A child session (also arriving later) forms the one group; no session-less copy beside it.
        let arrived = IOSMergedSessionPresentation.merge([withDrain(source(one,
            active: [session("c", parent: 200, issue: 201)]), [drain])], selectedRepos: [])
        XCTAssertEqual(arrived.epicGroups.map(\.sessionless), [false])
        XCTAssertEqual(arrived.epicGroups.map(\.parentNumber), [200])
        // A member listed outside the lifecycle groups still counts as listed.
        let listed = IOSMergedSessionPresentation.merge([withDrain(source(one, active: []), [drain],
            finished: [session("s", parent: 200, issue: 202)])], selectedRepos: [])
        XCTAssertTrue(listed.epicGroups.isEmpty)
        // Each server keeps its own drain's epic; a lens, origin or repo filter hides it.
        let both = IOSMergedSessionPresentation.merge([withDrain(source(one, active: []), [drain]),
            withDrain(source(two, active: []), [drain])], selectedRepos: [])
        XCTAssertEqual(Set(both.epicGroups.map(\.profile.id)), [one.id, two.id])
        XCTAssertEqual(both.epicGroups.count, 2)
        let plain = [withDrain(source(one, active: [session("x", repo: "/repos/other")]), [drain])]
        XCTAssertTrue(IOSMergedSessionPresentation.merge(plain, selectedRepos: [], lens: .ready).epicGroups.isEmpty)
        XCTAssertTrue(IOSMergedSessionPresentation.merge(plain, selectedRepos: [], origin: .manual).epicGroups.isEmpty)
        XCTAssertTrue(IOSMergedSessionPresentation.merge(plain, selectedRepos: ["/repos/other"]).epicGroups.isEmpty)
        XCTAssertTrue(IOSMergedSessionPresentation.merge([withDrain(source(one, active: []),
            [try drainStatus(parent: nil)])], selectedRepos: []).epicGroups.isEmpty)
    }

    private func sentEpic(parent: Int = 200, elsewhere: [(issue: Int, machine: String, session: String?)]) throws -> Epic {
        let children = elsewhere.map { child in
            #"{"number":\#(child.issue),"title":"T\#(child.issue)","url":"https://github.com/o/r/issues/\#(child.issue)","order":0,"body":"","blockedBy":[],"state":"running","sessionId":null,"prNumber":null,"issueClosed":false,"integrationMerged":false,"claimed":true,"elsewhere":{"host":{"instanceId":"\#(child.machine)","name":"Mac","platform":"macos"},"sessionId":\#(child.session.map { "\"\($0)\"" } ?? "null"),"prNumber":null}}"#
        }.joined(separator: ",")
        return try JSONDecoder().decode(Epic.self, from: Data(#"""
            {"repoPath":"/repos/app","parentIssueNumber":\#(parent),"parentTitle":"Epic","source":"native",
            "children":[\#(children)],
            "warnings":[],"run":{"repoPath":"/repos/app","parentIssueNumber":\#(parent),"mode":"auto","status":"running"},
            "timing":{"startedAt":0,"pausedAt":null,"pausedMs":0,"landingStartedAt":null,"landedAt":null,"agentMs":0,"idleMs":0}}
            """#.utf8))
    }

    private func mirrored(_ id: String, machine: String = "mac-id", issue: Int? = nil) -> Session {
        var copy = session(id, issue: issue, repo: "/Users/kai/app")
        copy.host = SessionHost(instanceId: machine, name: "MacBook", platform: InstancePlatform(known: .macos))
        copy.connection = SessionConnection(state: .init(known: .connected), since: 1)
        return copy
    }

    func testAMirroredChildTheDrainSentJoinsItsEpicByMachineAndSession() throws {
        let coordinator = profile("coordinator")
        var child = mirrored("m1", issue: 201)
        child.git = GitState(state: .init(known: .open), checks: .init(known: .failure), deployConfigured: false)
        child.git?.number = 77
        func merged(_ remote: [Session], epics: [Epic], drain: Int? = 200,
                    lens: HerdLens = .all) throws -> IOSMergedSessionPresentation.Snapshot {
            var source = source(coordinator, active: [session("local", parent: 200, issue: 202)])
            source.instanceID = "linux-id"
            source.remote = remote
            source.epics = epics
            source.drain = [try drainStatus(parent: drain)]
            return IOSMergedSessionPresentation.merge([source], selectedRepos: [], lens: lens)
        }
        let epic = try sentEpic(elsewhere: [(201, "mac-id", "m1")])
        let joined = try merged([child], epics: [epic])
        XCTAssertEqual(joined.epicGroups.count, 1)
        let group = joined.epicGroups[0]
        XCTAssertEqual(group.id, "\(coordinator.id):/repos/app#200")
        XCTAssertEqual(group.rows.map(\.session.id), ["local", "m1"])
        XCTAssertEqual(group.rows.map(\.mirrored), [false, true])
        XCTAssertEqual(group.stages["m1"], .ciFailed, "staged by the PR state its machine reports")
        XCTAssertEqual(group.prNumbers["m1"], 77)
        XCTAssertFalse(joined.groups.flatMap(\.rows).contains { $0.session.id == "m1" }, "no second row")
        XCTAssertEqual(IOSEpicPolicy.row(for: epic.children[0], group: group, rows: group.rows)?.id, group.rows[1].id)
        XCTAssertEqual(EpicDigest(epic).child(session: "m1", host: "mac-id", issue: nil)?.number, 201)
        XCTAssertNil(EpicDigest(epic).child(session: "m1", host: "other-id", issue: nil))

        // A drain-found epic with only the sent child is one group with that member, never session-less.
        var only = source(coordinator, active: [])
        only.instanceID = "linux-id"; only.remote = [child]; only.epics = [epic]
        only.drain = [try drainStatus(parent: 200)]
        let alone = IOSMergedSessionPresentation.merge([only], selectedRepos: [])
        XCTAssertEqual(alone.epicGroups.map(\.sessionless), [false])
        XCTAssertEqual(alone.epicGroups[0].rows.map(\.session.id), ["m1"])

        func stray(_ snapshot: IOSMergedSessionPresentation.Snapshot) -> Bool {
            snapshot.groups.flatMap(\.rows).contains { $0.session.id == "m1" && $0.mirrored }
                && !snapshot.epicGroups.flatMap(\.rows).contains { $0.session.id == "m1" }
        }
        // Another machine's session with the same ID, a start not confirmed, an archived copy and
        // an epic the drain no longer leads all stay in the lifecycle list.
        XCTAssertTrue(stray(try merged([mirrored("m1", machine: "other-id", issue: 201)], epics: [epic])))
        XCTAssertTrue(stray(try merged([child], epics: [try sentEpic(elsewhere: [(201, "mac-id", nil)])])))
        XCTAssertTrue(stray(try merged([child], epics: [epic], drain: nil)))
        XCTAssertTrue(stray(try merged([child], epics: [])))
        var archived = child
        archived.status = .init(known: .archived)
        XCTAssertFalse(try merged([archived], epics: [epic]).epicGroups.flatMap(\.rows).contains { $0.session.id == "m1" })
        // A plain issue-number match on another machine never groups.
        XCTAssertTrue(stray(try merged([mirrored("m1", issue: 202)], epics: [try sentEpic(elsewhere: [(201, "mac-id", "m9")])])))
    }

    func testADirectlyConnectedMachinesOwnSentChildJoinsTheCoordinatorsEpicOnce() throws {
        let linux = profile("coordinator"), mac = profile("macbook")
        var coordinator = source(linux, active: [])
        coordinator.instanceID = "linux-id"
        coordinator.remote = [mirrored("m1", issue: 201)]
        coordinator.epics = [try sentEpic(elsewhere: [(201, "mac-id", "m1")])]
        coordinator.drain = [try drainStatus(parent: 200)]
        var own = session("m1", issue: 201, repo: "/Users/kai/app")
        own.status = .init(known: .blocked)
        var macbook = IOSMergedSessionPresentation.Source(profile: mac, groups: [.init(stage: .active, sessions: [own])],
            sessions: [own], rendered: [own], git: [:], finished: [], owed: [])
        macbook.instanceID = "mac-id"
        // The same session ID on a machine the epic did not send it to stays put.
        var bystander = IOSMergedSessionPresentation.Source(profile: profile("bystander"),
            groups: [.init(stage: .active, sessions: [own])], sessions: [own], rendered: [own], git: [:], finished: [], owed: [])
        bystander.instanceID = "third-id"
        for order in [[coordinator, macbook, bystander], [macbook, bystander, coordinator]] {
            let merged = IOSMergedSessionPresentation.merge(order, selectedRepos: [])
            XCTAssertEqual(merged.epicGroups.count, 1)
            let group = merged.epicGroups[0]
            XCTAssertEqual(group.profile.id, linux.id, "the group belongs to the server leading the epic")
            XCTAssertEqual(group.rows.map(\.session.id), ["m1"])
            XCTAssertEqual(group.rows[0].profile.id, mac.id, "it opens through its own machine")
            XCTAssertFalse(group.rows[0].mirrored)
            XCTAssertEqual(group.cues.blocked, 1)
            XCTAssertEqual(merged.groups.flatMap(\.rows).filter { $0.session.id == "m1" }.map(\.profile.id), [order.first { $0.instanceID == "third-id" }!.profile.id])
        }
    }

    // #3016: an epic child whose PR the epic integrated is merged work, not active epic work (#4318).
    private func integratedEpic(_ children: String) throws -> Epic {
        try JSONDecoder().decode(Epic.self, from: Data(#"""
            {"repoPath":"/repos/app","parentIssueNumber":200,"parentTitle":"Epic","source":"native","children":[\#(children)],
            "warnings":[],"run":{"repoPath":"/repos/app","parentIssueNumber":200,"mode":"auto","status":"running"}}
            """#.utf8))
    }
    private func epicChild(_ issue: Int, integrated pr: Int?, extra: String = "") -> String {
        #"{"number":\#(issue),"title":"T","url":"https://github.com/o/r/issues/\#(issue)","order":0,"body":"","blockedBy":[],"state":"merged","sessionId":null,"prNumber":\#(pr ?? 0),"issueClosed":false,"integrationMerged":true,"claimed":true\#(pr.map { #","integratedPrNumber":\#($0)"# } ?? "")\#(extra)}"#
    }
    private func mergedGit(_ number: Int) -> GitState {
        var git = GitState(state: .init(known: .merged), checks: .init(known: .none), deployConfigured: false)
        git.number = number
        return git
    }

    func testALocalChildWhosePRTheEpicIntegratedStaysInTheLifecycleGroupsWithANote() throws {
        let one = profile("one")
        let done = session("done", parent: 200, issue: 201), working = session("working", parent: 200, issue: 202)
        func merged(_ epics: [Epic], git: GitState) -> IOSMergedSessionPresentation.Snapshot {
            var source = IOSMergedSessionPresentation.Source(profile: one,
                groups: [.init(stage: .active, sessions: [working]), .init(stage: .merged, sessions: [done])],
                sessions: [working, done], rendered: [working, done], git: [done.id: git], finished: [], owed: [])
            source.epics = epics
            return IOSMergedSessionPresentation.merge([source], selectedRepos: [])
        }
        let epic = try integratedEpic(epicChild(201, integrated: 77) + "," + epicChild(202, integrated: nil))
        let snapshot = merged([epic], git: mergedGit(77))
        XCTAssertEqual(snapshot.epicGroups.flatMap(\.rows).map(\.session.id), ["working"], "integrated work leaves the epic")
        let row = try XCTUnwrap(snapshot.groups.first { $0.stage == .merged }?.rows.first)
        XCTAssertEqual(row.session.id, "done")
        XCTAssertEqual(row.integrated, IntegratedChildNote(parentIssueNumber: 200, host: nil, settle: nil))
        XCTAssertEqual(row.integrated?.label, L.t("integrated_chip", "200"))
        // Another merged PR, the epic not loaded, or an older server without the field: still epic work.
        for other in [merged([epic], git: mergedGit(78)), merged([], git: mergedGit(77)),
                      merged([try integratedEpic(epicChild(201, integrated: nil))], git: mergedGit(77))] {
            XCTAssertEqual(Set(other.epicGroups.flatMap(\.rows).map(\.session.id)), ["working", "done"])
            XCTAssertNil(other.groups.flatMap(\.rows).first { $0.integrated != nil })
        }
    }

    func testASentChildsOpenSettleShowsItsMachineAndReasonAlsoFromTheDrainAlone() throws {
        let coordinator = profile("coordinator")
        var child = mirrored("m1", issue: 201)
        child.git = mergedGit(77)
        let settle = #","remoteSettle":{"host":{"instanceId":"mac-id","name":"MacBook","platform":"macos"},"sessionId":"m1","reason":"held"}"#
        let elsewhere = #","elsewhere":{"host":{"instanceId":"mac-id","name":"MacBook","platform":"macos"},"sessionId":"m1","prNumber":77}"#
        func merged(_ remote: [Session], epics: [Epic], drain: [[String: Any]] = [], repos: Set<String> = [],
                    lens: HerdLens = .all) throws -> IOSMergedSessionPresentation.Snapshot {
            var source = source(coordinator, active: repos.isEmpty ? [] : [session("x", repo: "/repos/other")])
            source.instanceID = "linux-id"; source.remote = remote; source.epics = epics
            var status = try JSONSerialization.jsonObject(with: JSONEncoder().encode(try drainStatus(parent: 200))) as! [String: Any]
            status["remoteSettle"] = drain
            source.drain = [try JSONDecoder().decode(DrainStatus.self, from: JSONSerialization.data(withJSONObject: status))]
            return IOSMergedSessionPresentation.merge([source], selectedRepos: repos, lens: lens)
        }
        let snapshot = try merged([child], epics: [try integratedEpic(epicChild(201, integrated: 77, extra: elsewhere + settle))])
        XCTAssertTrue(snapshot.epicGroups.flatMap(\.rows).isEmpty)
        let row = try XCTUnwrap(snapshot.groups.flatMap(\.rows).first { $0.session.id == "m1" })
        XCTAssertEqual(row.integrated?.host?.instanceId, "mac-id")
        XCTAssertEqual(row.integrated?.settle?.known, .held)
        XCTAssertEqual(row.integrated?.tone, .warn)
        XCTAssertTrue(snapshot.pendingSettles.isEmpty, "a listed row carries its settle")

        // The epic's record is gone: the drain alone notes the listed row and lists the unlisted one.
        let open: [[String: Any]] = [
            ["issueNumber": 201, "parentIssueNumber": 200, "sessionId": "m1", "reason": "teleported",
             "host": ["instanceId": "mac-id", "name": "MacBook", "platform": "macos"]],
            ["issueNumber": 203, "parentIssueNumber": 200, "sessionId": "gone", "reason": "offline",
             "host": ["instanceId": "mac-id", "name": "MacBook", "platform": "macos"]]]
        let drained = try merged([child], epics: [], drain: open)
        let note = try XCTUnwrap(drained.groups.flatMap(\.rows).first { $0.session.id == "m1" }?.integrated)
        XCTAssertEqual(note.parentIssueNumber, 200)
        XCTAssertNil(note.settle?.known, "an unknown reason survives")
        XCTAssertEqual(note.label, IntegratedChildNote(parentIssueNumber: 200, host: child.host,
            settle: .init(known: .requested)).label, "and reads as in progress")
        XCTAssertEqual(drained.pendingSettles.map(\.sessionId), ["gone"])
        XCTAssertEqual(drained.pendingSettles.first?.note.settle?.known, .offline)
        // Plain All lens within the repo filter only; an older server's drain lists none.
        XCTAssertTrue(try merged([child], epics: [], drain: open, lens: .ready).pendingSettles.isEmpty)
        XCTAssertTrue(try merged([child], epics: [], drain: open, repos: ["/repos/other"]).pendingSettles.isEmpty)
        XCTAssertTrue(try merged([], epics: []).pendingSettles.isEmpty)
    }

    func testDirectoryShowsASessionlessGroupOnlyForAConfirmedRunningOrPausedEpic() async throws {
        URLProtocol.registerClass(IOSMultiServerFixtureTransport.self)
        let launch = try IOSLaunchEnvironment(configuration: .init(isIsolated: true))
        let hub = IOSServerHub(launch: launch)
        let profile = try hub.catalogue.addRemoteProfile(name: "Sessionless", address: "https://epics-sessionless.multi.fixture.invalid")
        try launch.credentials.save(.init(token: "fixture", tokenId: "fixture"), for: profile.credentialKey)
        IOSMultiServerFixtureTransport.set([], for: profile.baseURL)
        await hub.connect(profile)
        defer { hub.disconnect(profile.id) }
        let owner = try XCTUnwrap(hub.models[profile.id])
        try await owner.store?.bootstrap()
        var status = "running", childState = "running", fail = false
        let directory = IOSEpicDirectory(read: { _, _ in throw URLError(.badServerResponse) }, readEpic: { _, _, parent in
            if fail { throw URLError(.notConnectedToInternet) }
            return try JSONDecoder().decode(Epic.self, from: Data(#"""
                {"repoPath":"/repos/app","parentIssueNumber":\#(parent),"parentTitle":"Epic","source":"native",
                "children":[{"number":201,"title":"One","url":"https://x/201","order":0,"body":"","blockedBy":[],
                "state":"\#(childState)","sessionId":null,"prNumber":null,"issueClosed":false,"integrationMerged":false,"claimed":true}],
                "warnings":[],"run":{"repoPath":"/repos/app","parentIssueNumber":\#(parent),"mode":"auto","status":"\#(status)"}}
                """#.utf8))
        })
        let groups = IOSMergedSessionPresentation.merge([.init(profile: profile, groups: [], sessions: [],
            rendered: [], git: [:], finished: [], owed: [], drain: [try drainStatus(parent: 200)])],
            selectedRepos: []).epicGroups
        let group = try XCTUnwrap(groups.first)
        XCTAssertFalse(directory.showsSessionless(group, owner: owner), "Hidden until the epic confirms its run")
        fail = true
        await directory.load(groups, owners: hub.models, fallback: owner, force: true)
        XCTAssertFalse(directory.showsSessionless(group, owner: owner), "A failed read never shows it as active")
        fail = false
        for (run, child, shows) in [("running", "running", true), ("paused", "blocked", true),
                                    ("idle", "running", false), ("running", "merged", false)] {
            status = run; childState = child
            await directory.load(groups, owners: hub.models, fallback: owner, force: true)
            XCTAssertEqual(directory.showsSessionless(group, owner: owner), shows, "\(run) / \(child)")
        }
        status = "paused"; childState = "blocked"
        await directory.load(groups, owners: hub.models, fallback: owner, force: true)
        fail = true
        await directory.load(groups, owners: hub.models, fallback: owner, force: true)
        XCTAssertTrue(directory.showsSessionless(group, owner: owner), "A failed re-read keeps the known copy")
        let header = IOSEpicGroupHeader(group: group, summary: nil, digest: directory.digest(group, owner: owner),
            collapsed: true, toggle: {})
        XCTAssertTrue(header.accessibilityValue.contains(L.t("epic_sessionless_paused")))
        let member = session("a", parent: 100, issue: 101)
        let regular = IOSMergedSessionPresentation.merge([source(profile, active: [member])], selectedRepos: []).epicGroups[0]
        XCTAssertTrue(directory.showsSessionless(regular, owner: owner), "Groups with sessions always show")
    }

    private func drainStatus(parent: Int?, repo: String = "/repos/app") throws -> DrainStatus {
        let json: [String: Any] = ["repoPath": repo, "enabled": true, "paused": false, "reason": NSNull(),
            "detail": NSNull(), "queued": 0, "inFlight": 0, "max": 1, "epicParent": parent as Any? ?? NSNull()]
        return try JSONDecoder().decode(DrainStatus.self, from: JSONSerialization.data(withJSONObject: json))
    }

    func testEpicStringsResolveInBothLocales() throws {
        for locale in ["en", "de"] {
            let bundle = try XCTUnwrap(Bundle(path: CoreResources.bundle.path(forResource: locale, ofType: "lproj")!))
            for key in ["epic_badge", "epic_group_collapse_aria", "epic_group_expand_aria", "upnext_pill_epic",
                        "epic_role_leading", "epic_group_cue_ready", "epicflow_title", "epicflow_merged",
                        "childrun_step_unlocks", "native_ios_epic_needs", "native_ios_epic_stage",
                        "native_ios_epic_more_steps", "native_ios_epic_fold_next_after", "native_ios_epic_open_aria",
                        "native_ios_epic_chain_aria", "native_ios_epic_slots_hint", "native_ios_epic_open_web",
                        "epic_group_cue_no_agent", "epic_sessionless_running", "epic_sessionless_paused",
                        "epic_sessionless_reason_paused", "epic_archived_review_status"] {
                XCTAssertNotEqual(bundle.localizedString(forKey: key, value: nil, table: nil), key)
            }
        }
    }
    func testDirectoryCachesPerRepoAndRefreshesNewParentsAndPullToRefresh() async throws {
        URLProtocol.registerClass(IOSMultiServerFixtureTransport.self)
        let launch = try IOSLaunchEnvironment(configuration: .init(isIsolated: true))
        let hub = IOSServerHub(launch: launch)
        let profile = try hub.catalogue.addRemoteProfile(name: "Epics", address: "https://epics.multi.fixture.invalid")
        try launch.credentials.save(.init(token: "fixture", tokenId: "fixture"), for: profile.credentialKey)
        IOSMultiServerFixtureTransport.set([], for: profile.baseURL)
        await hub.connect(profile)
        defer { hub.disconnect(profile.id) }
        let owner = try XCTUnwrap(hub.models[profile.id])
        try await owner.store?.bootstrap()
        var reads = 0
        var fail = false
        let summary = try JSONDecoder().decode(EpicSummary.self, from: Data(#"{"parentIssueNumber":100,"parentTitle":"Epic title","total":5,"merged":2,"status":"idle","source":"github"}"#.utf8))
        let epic = try JSONDecoder().decode(Epic.self, from: Data(#"""
            {"repoPath":"/repos/app","parentIssueNumber":100,"parentTitle":"Epic title","source":"native",
            "children":[],"warnings":[],"run":{"repoPath":"/repos/app","parentIssueNumber":100,"mode":"auto","status":"running"}}
            """#.utf8))
        let directory = IOSEpicDirectory(read: { _, path in
            reads += 1
            XCTAssertEqual(path, "/repos/app")
            if fail { throw URLError(.notConnectedToInternet) }
            return .init(epics: [summary], subIssues: [])
        }, readEpic: { _, _, parent in
            var copy = epic
            copy.parentIssueNumber = parent
            return copy
        })
        let groups = IOSMergedSessionPresentation.merge([source(profile, active: [session("a", parent: 100)])], selectedRepos: []).epicGroups
        await directory.load(groups, owners: hub.models, fallback: owner)
        await directory.load(groups, owners: hub.models, fallback: owner)
        XCTAssertEqual(reads, 1)
        XCTAssertEqual(directory.summary(groups[0], owner: owner)?.parentTitle, "Epic title")
        let more = IOSMergedSessionPresentation.merge([source(profile, active: [session("a", parent: 100), session("b", parent: 200)])], selectedRepos: []).epicGroups
        await directory.load(more, owners: hub.models, fallback: owner)
        XCTAssertEqual(reads, 2)
        XCTAssertNil(directory.summary(more[1], owner: owner))
        fail = true
        await directory.load(more, owners: hub.models, fallback: owner, force: true)
        await directory.load(more, owners: hub.models, fallback: owner)
        XCTAssertEqual(reads, 4, "Failed refreshes remain retryable without force")
        fail = false
        await directory.load(more, owners: hub.models, fallback: owner)
        await directory.load(more, owners: hub.models, fallback: owner)
        XCTAssertEqual(reads, 5)
        XCTAssertEqual(directory.summary(groups[0], owner: owner)?.merged, 2)
        hub.disconnect(profile.id)
        XCTAssertNil(directory.summary(groups[0], owner: owner))
    }

    func testDirectoryLoadsHealthySummaryWhileAnotherServerNeverAnswers() async throws {
        URLProtocol.registerClass(IOSMultiServerFixtureTransport.self)
        let launch = try IOSLaunchEnvironment(configuration: .init(isIsolated: true))
        let hub = IOSServerHub(launch: launch)
        let run = UUID().uuidString.lowercased()
        let a = try hub.catalogue.addRemoteProfile(name: "Offline", address: "https://epic-a-\(run).multi.fixture.invalid")
        let b = try hub.catalogue.addRemoteProfile(name: "Online", address: "https://epic-b-\(run).multi.fixture.invalid")
        for profile in [a, b] {
            try launch.credentials.save(.init(token: "fixture", tokenId: "fixture"), for: profile.credentialKey)
            await hub.connect(profile)
        }
        defer { hub.disconnect(a.id); hub.disconnect(b.id) }
        let offline = EpicReadGate(), online = EpicReadGate()
        let summary = try JSONDecoder().decode(EpicSummary.self, from: Data(#"{"parentIssueNumber":100,"parentTitle":"Healthy summary","total":1,"merged":0,"status":"idle","source":"github"}"#.utf8))
        let directory = IOSEpicDirectory { client, _ in
            await (client.profile.id == a.id ? offline : online).wait()
            return .init(epics: [summary], subIssues: [])
        }
        let groups = IOSMergedSessionPresentation.merge([
            source(a, active: [session("a", parent: 100)]), source(b, active: [session("b", parent: 100)])], selectedRepos: []).epicGroups
        let owner = try XCTUnwrap(hub.models[b.id])
        let load = Task { await directory.load(groups, owners: hub.models, fallback: owner) }
        let deadline = ContinuousClock.now.advanced(by: .seconds(15))
        while !(offline.waiting && online.waiting), ContinuousClock.now < deadline { await Task.yield() }
        XCTAssertTrue(offline.waiting && online.waiting, "Both requests must start independently")
        online.release()
        let group = try XCTUnwrap(groups.first { $0.profile.id == b.id })
        while directory.summary(group, owner: owner) == nil, ContinuousClock.now < deadline { await Task.yield() }
        XCTAssertEqual(directory.summary(group, owner: owner)?.parentTitle, "Healthy summary")
        XCTAssertTrue(offline.waiting)
        offline.release()
        await load.value
    }

    func testDirectoryPublishesBeforeSlowDetailsAndCancelsWithItsCaller() async throws {
        URLProtocol.registerClass(IOSMultiServerFixtureTransport.self)
        let launch = try IOSLaunchEnvironment(configuration: .init(isIsolated: true))
        let hub = IOSServerHub(launch: launch)
        let profile = try hub.catalogue.addRemoteProfile(name: "Progressive", address: "https://epic-progress.multi.fixture.invalid")
        try launch.credentials.save(.init(token: "fixture", tokenId: "fixture"), for: profile.credentialKey)
        IOSMultiServerFixtureTransport.set([], for: profile.baseURL)
        await hub.connect(profile)
        defer { hub.disconnect(profile.id) }
        let owner = try XCTUnwrap(hub.models[profile.id])
        try await owner.store?.bootstrap()
        let summary = try JSONDecoder().decode(EpicSummary.self, from: Data(#"{"parentIssueNumber":100,"parentTitle":"Available now","total":1,"merged":0,"status":"idle","source":"github"}"#.utf8))
        let epic = try JSONDecoder().decode(Epic.self, from: Data(#"""
            {"repoPath":"/repos/app","parentIssueNumber":100,"parentTitle":"Available now","source":"native",
            "children":[],"warnings":[],"run":{"repoPath":"/repos/app","parentIssueNumber":100,"mode":"auto","status":"running"}}
            """#.utf8))
        let slow = EpicReadGate()
        var reads: [Int] = []
        var cancelled = false
        let directory = IOSEpicDirectory(read: { _, _ in .init(epics: [summary], subIssues: []) },
            readEpic: { _, _, parent in
                reads.append(parent)
                if parent == 200 && reads.count == 2 {
                    await slow.wait()
                    cancelled = Task.isCancelled
                }
                return epic
            })
        let groups = IOSMergedSessionPresentation.merge([source(profile, active: [
            session("a", parent: 100), session("b", parent: 200), session("c", parent: 300)])],
            selectedRepos: []).epicGroups
        let load = Task { await directory.load(groups, owners: hub.models, fallback: owner) }
        let deadline = ContinuousClock.now.advanced(by: .seconds(15))
        while !slow.waiting, ContinuousClock.now < deadline { await Task.yield() }
        XCTAssertTrue(slow.waiting)
        XCTAssertEqual(directory.summary(groups[0], owner: owner)?.parentTitle, "Available now")
        XCTAssertNotNil(directory.digest(groups[0], owner: owner))
        load.cancel()
        slow.release()
        await load.value
        XCTAssertTrue(cancelled, "Cancellation must reach an in-flight detail request")
        XCTAssertEqual(reads, [100, 200], "Cancellation must prevent subsequent requests")
        XCTAssertNotNil(directory.digest(groups[0], owner: owner), "Keep already published data")

        await directory.load(groups, owners: hub.models, fallback: owner)
        await directory.load(groups, owners: hub.models, fallback: owner)
        XCTAssertEqual(reads, [100, 200, 100, 200, 300], "A cancelled first load retries without force")

        // A newer load also cancels the old request, even if the caller has not cancelled it.
        let gate = EpicReadGate()
        var first = true
        var superseded = false
        var details = 0
        let replacement = IOSEpicDirectory(read: { _, _ in
            if first {
                first = false
                await gate.wait()
                superseded = Task.isCancelled
            }
            return .init(epics: [summary], subIssues: [])
        }, readEpic: { _, _, _ in details += 1; return epic })
        let old = Task { await replacement.load(groups, owners: hub.models, fallback: owner) }
        while !gate.waiting, ContinuousClock.now < deadline { await Task.yield() }
        XCTAssertTrue(gate.waiting)
        await replacement.load([], owners: hub.models, fallback: owner)
        gate.release()
        await old.value
        XCTAssertTrue(superseded)
        XCTAssertEqual(details, 0)
        await replacement.load(groups, owners: hub.models, fallback: owner)
        XCTAssertEqual(details, 3, "A superseded first load retries without force")

        // Cancelling a forced refresh must also invalidate an already cached fingerprint.
        let refreshGate = EpicReadGate()
        var pause = false
        var refreshReads = 0
        let refreshable = IOSEpicDirectory(read: { _, _ in
            refreshReads += 1
            if pause { await refreshGate.wait() }
            return .init(epics: [summary], subIssues: [])
        }, readEpic: { _, _, _ in epic })
        await refreshable.load(groups, owners: hub.models, fallback: owner)
        pause = true
        let refresh = Task { await refreshable.load(groups, owners: hub.models, fallback: owner, force: true) }
        let refreshDeadline = ContinuousClock.now.advanced(by: .seconds(15))
        while !refreshGate.waiting, ContinuousClock.now < refreshDeadline { await Task.yield() }
        XCTAssertTrue(refreshGate.waiting)
        refresh.cancel()
        refreshGate.release()
        await refresh.value
        XCTAssertNotNil(refreshable.digest(groups[0], owner: owner))
        pause = false
        await refreshable.load(groups, owners: hub.models, fallback: owner)
        await refreshable.load(groups, owners: hub.models, fallback: owner)
        XCTAssertEqual(refreshReads, 3, "A cancelled forced refresh retries without force")
    }

    func testRenderDarkEpicListSection() async throws {
        let result = IOSMergedSessionPresentation.merge([source(profile("one"), active: [
            session("01", parent: 100, issue: 101), session("02", parent: 200, issue: 201), session("03")])], selectedRepos: [])
        let summary = try JSONDecoder().decode(EpicSummary.self, from: Data(#"{"parentIssueNumber":100,"parentTitle":"Ship epic grouping","total":5,"merged":2,"status":"idle","source":"github"}"#.utf8))
        let epic = try JSONDecoder().decode(Epic.self, from: Data(#"""
            {"repoPath":"/repos/app","parentIssueNumber":100,"parentTitle":"Epic: Ship epic grouping","source":"native",
            "children":[
            {"number":101,"title":"First","url":"https://x/101","order":0,"body":"","blockedBy":[],"state":"running","sessionId":"01","prNumber":112,"issueClosed":false,"integrationMerged":false,"claimed":true},
            {"number":102,"title":"Second","url":"https://x/102","order":1,"body":"","blockedBy":[101],"state":"blocked","sessionId":null,"prNumber":null,"issueClosed":false,"integrationMerged":false,"claimed":false},
            {"number":103,"title":"Third","url":"https://x/103","order":2,"body":"","blockedBy":[101],"state":"blocked","sessionId":null,"prNumber":null,"issueClosed":false,"integrationMerged":false,"claimed":false},
            {"number":104,"title":"Fourth","url":"https://x/104","order":3,"body":"","blockedBy":[],"state":"in-review","sessionId":null,"prNumber":null,"issueClosed":false,"integrationMerged":false,"claimed":true,"archivedReview":{"number":140,"url":"https://x/pull/140"}}],
            "warnings":[],"run":{"repoPath":"/repos/app","parentIssueNumber":100,"mode":"auto","status":"running"}}
            """#.utf8))
        let digest = EpicDigest(epic)
        let content = List {
            ForEach(result.epicGroups) { group in
                IOSEpicGroupHeader(group: group, summary: group.parentNumber == 100 ? summary : nil,
                    digest: group.parentNumber == 100 ? digest : nil, collapsed: false, toggle: {}, open: {})
                ForEach(group.rows) { row in
                    SessionCardView(card: IOSSessionListPresentation.card(row.session, displayed: row.session, now: 0),
                        chain: group.parentNumber == 100 ? digest.chain(101) : nil, select: {})
                        .listRowInsets(EdgeInsets(top: 0, leading: 22, bottom: 0, trailing: 10))
                        .listRowBackground(IOSEpicRailBackground()).listRowSeparator(.hidden)
                }
                if group.parentNumber == 100 {
                    ForEach(IOSEpicPolicy.archivedReviews(epic, sessions: group.rows.map(\.session), mirrored: [])) {
                        IOSEpicArchivedReviewRow(review: $0)
                            .listRowInsets(EdgeInsets(top: 0, leading: 22, bottom: 0, trailing: 10))
                            .listRowBackground(IOSEpicRailBackground()).listRowSeparator(.hidden)
                    }
                    IOSEpicFoldRow(fold: digest.fold(shown: [101, 104]), parent: 100, expanded: true, toggle: {}, open: {})
                        .listRowInsets(EdgeInsets(top: 0, leading: 22, bottom: 0, trailing: 10))
                        .listRowBackground(IOSEpicRailBackground()).listRowSeparator(.hidden)
                }
            }
            Text(verbatim: "WORKING").sessionFont(label: true, weight: .medium)
                .foregroundStyle(SessionListStyle.blue).frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            ForEach(result.groups.flatMap(\.rows)) { row in
                SessionCardView(card: IOSSessionListPresentation.card(row.session, displayed: row.session, now: 0), select: {})
                    .listRowInsets(EdgeInsets(top: 0, leading: 10, bottom: 0, trailing: 10))
                    .listRowBackground(SessionListStyle.background).listRowSeparator(.hidden)
            }
        }.listStyle(.plain).scrollContentBackground(.hidden).listRowSpacing(6)
            .environment(\.defaultMinListRowHeight, 0)
            .background(SessionListStyle.background).preferredColorScheme(.dark)
        // Reuse the hosted-render path from IOSMultiServerRenderTests: ImageRenderer
        // can omit UIKit-backed parts of cards when used directly in an isolated test.
        let size = CGSize(width: 390, height: 844)
        let host = UIHostingController(rootView: content.frame(width: size.width, height: size.height).ignoresSafeArea(.container))
        host.safeAreaRegions = []
        let window = UIWindow(frame: CGRect(origin: .zero, size: size))
        window.rootViewController = host; window.isHidden = false; host.view.frame = window.bounds
        defer { window.isHidden = true; window.rootViewController = nil }
        func ready(_ view: UIView) -> Bool {
            if let list = view as? UICollectionView { return !list.visibleCells.isEmpty }
            return view.subviews.contains(where: ready)
        }
        let deadline = ContinuousClock.now.advanced(by: .seconds(15))
        while !ready(host.view), ContinuousClock.now < deadline {
            host.view.setNeedsLayout(); host.view.layoutIfNeeded()
            await Task.yield()
        }
        XCTAssertTrue(ready(host.view))
        let format = UIGraphicsImageRendererFormat(); format.scale = 2
        var rendered = false
        let image = UIGraphicsImageRenderer(size: size, format: format).image { _ in
            rendered = host.view.drawHierarchy(in: host.view.bounds, afterScreenUpdates: true)
        }
        XCTAssertTrue(rendered)
        // Check rendered text, not accessibility copy: a compressed column can still
        // be announced by VoiceOver while being completely invisible on screen.
        let textRequest = VNRecognizeTextRequest()
        textRequest.recognitionLevel = .accurate
        textRequest.recognitionLanguages = ["en-US", "de-DE"]
        try VNImageRequestHandler(cgImage: XCTUnwrap(image.cgImage)).perform([textRequest])
        let visibleText = (textRequest.results ?? []).compactMap { $0.topCandidates(1).first?.string }
            .joined(separator: " ").uppercased()
        XCTAssertTrue(visibleText.contains(L.t("native_ios_epic_needs").uppercased()),
            "The needs column must remain visible at iPhone width: \(visibleText)")
        XCTAssertTrue(visibleText.contains(L.t("native_ios_epic_more_steps", "2").uppercased()),
            "The folded-step count must remain readable at iPhone width: \(visibleText)")
        XCTAssertTrue(visibleText.contains(L.t("native_ios_epic_open_pr", "140").uppercased()),
            "An ended child's open PR must stay visible in its epic (#4254): \(visibleText)")
        let renderer = ImageRenderer(content: Image(uiImage: image).resizable().frame(width: size.width, height: size.height))
        renderer.scale = 2
        let directory = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("render")
        print("epic render: \(directory.appendingPathComponent("epic-session-list-dark.png").path)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try XCTUnwrap(renderer.uiImage?.pngData()).write(to: directory.appendingPathComponent("epic-session-list-dark.png"))
    }
}

@MainActor
private final class EpicReadGate {
    private var continuation: CheckedContinuation<Void, Never>?
    private var released = false
    var waiting: Bool { continuation != nil }
    func wait() async {
        guard !released else { return }
        await withCheckedContinuation { continuation = $0 }
    }
    func release() { released = true; continuation?.resume(); continuation = nil }
}
