import XCTest
import SwiftUI
import Vision
import ShepherdKit
@testable import ShepherdAppCore
@testable import ShepherdIOS

@MainActor
final class IOSEpicControlTests: XCTestCase {
    func testActionsFollowRunStatusModeAndReadyChildren() throws {
        var epic = try fixture()
        XCTAssertEqual(IOSEpicPolicy.actions(epic), [.pause, .approve])
        epic.run.mode = .init(value1: .auto)
        XCTAssertEqual(IOSEpicPolicy.actions(epic), [.pause])
        epic.run.mode = .init(value1: .attended)
        epic.children.removeAll(where: \.isReady)
        XCTAssertEqual(IOSEpicPolicy.actions(epic), [.pause])
        epic.run.status = .init(unknown: "paused")
        XCTAssertEqual(IOSEpicPolicy.actions(epic), [.resume])
        epic.run.status = .init(unknown: "idle")
        XCTAssertEqual(IOSEpicPolicy.actions(epic), [])
        epic.run.status = .init(unknown: "future")
        XCTAssertEqual(IOSEpicPolicy.actions(epic), [])
    }
    func testChildStartEligibilityAndIssueAttachment() throws {
        let epic = try fixture()
        for child in epic.children {
            XCTAssertEqual(IOSEpicPolicy.canStart(child), [188, 190, 192].contains(child.number))
        }
        var ready = try XCTUnwrap(epic.children.first { $0.number == 188 })
        ready.sessionId = "existing"
        XCTAssertFalse(IOSEpicPolicy.canStart(ready))
        let issue = IOSEpicPolicy.issue(ready)
        XCTAssertEqual(issue.number, ready.number)
        XCTAssertEqual(issue.title, ready.title)
        XCTAssertEqual(issue.body, ready.body)
        XCTAssertEqual(issue.url, ready.url)
        XCTAssertEqual(issue.blockedBy, ready.blockedBy)
    }
    func testParentAndPRLinksReplaceOnlyTheIssuePath() throws {
        var epic = try fixture()
        XCTAssertEqual(IOSEpicPolicy.parentURL(epic)?.absoluteString, "https://github.com/team/calendar/issues/193")
        let active = try XCTUnwrap(epic.children.first { $0.number == 191 })
        XCTAssertEqual(IOSEpicPolicy.prURL(active)?.absoluteString, "https://github.com/team/calendar/pull/211")
        XCTAssertNil(IOSEpicPolicy.prURL(epic.children[0]))
        for url in ["", "https://github.com/team/calendar", "https://github.com/team/calendar/pull/1", "javascript:alert(1)", "/issues/1", "https://github.com/team/calendar/issues/no"] {
            XCTAssertNil(IOSEpicPolicy.issueURL(url, kind: "issues", number: 193))
        }
        XCTAssertEqual(IOSEpicPolicy.issueURL("https://github.com/team/calendar/issues/188?x=1#body", kind: "pull", number: 211)?.absoluteString, "https://github.com/team/calendar/pull/211")
        epic.children = []
        XCTAssertNil(IOSEpicPolicy.parentURL(epic))
    }
    func testSettingsBuildStartAndStatusPreservingPatches() throws {
        let epic = try fixture()
        var settings = IOSEpicSettings(epic.run)
        settings.ignoreUsageCeiling = true
        let start = settings.patch(start: true, running: false)
        XCTAssertEqual(start.status, .running)
        XCTAssertNil(start.mode)
        XCTAssertNil(start.agentProvider)
        XCTAssertNil(start.model)
        XCTAssertNil(start.effort)
        XCTAssertEqual(start.ignoreUsageCeiling, true)
        XCTAssertNil(settings.patch(start: false, running: true).status)
        XCTAssertNil(settings.patch(start: false, running: false).ignoreUsageCeiling)
        settings.provider = .codex
        settings.normalize(fableAvailable: false, mythosAvailable: false)
        XCTAssertEqual(settings.model, "default")
        settings.model = "gpt-6-sol"; settings.effort = "ultra"
        settings.normalize(fableAvailable: false, mythosAvailable: false)
        XCTAssertEqual(settings.effort, "ultra")
        settings.model = "gpt-5.5"
        settings.normalize(fableAvailable: false, mythosAvailable: false)
        XCTAssertEqual(settings.effort, "default")
    }
    func testUnchangedSettingsOmitProviderModelAndEffortOnSaveAndStart() throws {
        var run = try fixture().run
        for inherited in [false, true] {
            if inherited { run.agentProvider = nil; run.model = nil; run.effort = nil }
            let settings = IOSEpicSettings(run)
            XCTAssertEqual(settings.provider, run.agentProvider)
            for start in [false, true] {
                let json = try settingsJSON(settings, start: start)
                XCTAssertNil(json["agentProvider"])
                XCTAssertNil(json["model"])
                XCTAssertNil(json["effort"])
                XCTAssertEqual(json["status"] as? String, start ? "running" : nil)
            }
        }
    }
    func testChangedSettingsSendOnlyTheChangedField() throws {
        let run = try fixture().run
        var provider = IOSEpicSettings(run)
        provider.provider = .codex
        XCTAssertEqual(try settingsJSON(provider) as NSDictionary, ["agentProvider": "codex"] as NSDictionary)
        var model = IOSEpicSettings(run)
        model.model = "sonnet"
        XCTAssertEqual(try settingsJSON(model) as NSDictionary, ["model": "sonnet"] as NSDictionary)
        var effort = IOSEpicSettings(run)
        effort.effort = "low"
        XCTAssertEqual(try settingsJSON(effort) as NSDictionary, ["effort": "low"] as NSDictionary)
        effort.effort = run.effort ?? "default"
        XCTAssertTrue(try settingsJSON(effort).isEmpty)
    }
    func testSwitchingToInheritOmitsUnsupportedNullRatherThanPinningDefaults() throws {
        let run = try fixture().run
        var provider = IOSEpicSettings(run)
        provider.provider = nil
        provider.normalize(fableAvailable: true, mythosAvailable: false)
        XCTAssertNil(provider.provider)
        XCTAssertEqual(provider.model, "default")
        XCTAssertEqual(provider.effort, "default")
        XCTAssertTrue(try settingsJSON(provider).isEmpty)
        var model = IOSEpicSettings(run)
        model.model = "default"
        XCTAssertTrue(try settingsJSON(model).isEmpty)
        var effort = IOSEpicSettings(run)
        effort.effort = "default"
        XCTAssertTrue(try settingsJSON(effort).isEmpty)
        // Generated single-optionals collapse explicit null to nil and re-encode
        // it as omission. Remove this fallback when the contract supports null.
        let decoded = try JSONDecoder().decode(Components.Schemas.EpicRunPatch.self,
            from: Data(#"{"agentProvider":null,"model":null,"effort":null}"#.utf8))
        let encoded = try JSONSerialization.jsonObject(with: JSONEncoder().encode(decoded)) as? [String: Any]
        XCTAssertEqual(encoded?.count, 0)
    }
    func testMachineChoiceIsKeptAndAutomaticSendsExplicitNull() throws {
        var run = try fixture().run
        XCTAssertNil(IOSEpicSettings(run).machine)
        var pick = IOSEpicSettings(run)
        pick.machine = "mac"
        XCTAssertEqual(try settingsJSON(pick) as NSDictionary, ["machine": "mac"] as NSDictionary)
        run.machine = "mac"
        let kept = IOSEpicSettings(run)
        XCTAssertEqual(kept.machine, "mac")
        XCTAssertTrue(try settingsJSON(kept).isEmpty, "An unchanged machine is not re-sent")
        XCTAssertEqual(try settingsJSON(kept, start: true) as NSDictionary, ["status": "running"] as NSDictionary)
        var automatic = IOSEpicSettings(run)
        automatic.machine = nil
        XCTAssertEqual(try settingsJSON(automatic) as NSDictionary, ["machine": NSNull()] as NSDictionary)
        // A stored machine that is offline right now stays the choice until changed.
        var other = IOSEpicSettings(run)
        other.machine = "linux"
        XCTAssertEqual(try settingsJSON(other) as NSDictionary, ["machine": "linux"] as NSDictionary)
    }
    func testMachineOptionsListAutomaticHereConnectedAndAStoredOfflineMachine() {
        let here = host("self", "Server"), mac = host("mac-1234567890", "MacBook"), studio = host("studio-1234567890", "Studio")
        XCTAssertEqual(IOSEpicPolicy.machineOptions(available: [], stored: nil, known: []), [])
        XCTAssertEqual(IOSEpicPolicy.machineOptions(available: [here], stored: nil, known: []), [], "No other machine: no picker")
        let connected = IOSEpicPolicy.machineOptions(available: [here, mac], stored: nil, known: [])
        XCTAssertEqual(connected.map(\.id), [nil, "self", "mac-1234567890"])
        XCTAssertEqual(connected.map(\.label), [L.t("newtask_runon_auto"), L.t("epic_machine_here", "Server"), PlacementCopy.machineLabel(mac)])
        XCTAssertEqual(IOSEpicPolicy.machineOptions(available: [here, mac], stored: "mac-1234567890", known: []).count, 3)
        let offline = IOSEpicPolicy.machineOptions(available: [here, mac], stored: studio.instanceId, known: [studio])
        XCTAssertEqual(offline.last, .init(id: studio.instanceId, label: L.t("epic_machine_offline", "Studio")))
        let unknown = IOSEpicPolicy.machineOptions(available: [], stored: "abcdef123456", known: [])
        XCTAssertEqual(unknown.map(\.id), [nil, "abcdef123456"])
        XCTAssertEqual(unknown.last?.label, L.t("epic_machine_offline", "abcdef12"))
    }
    func testControlReadsMachinesForTheEpicRepo() async throws {
        let (hub, owner, group) = try await context()
        defer { hub.disconnect(group.profile.id) }
        let control = IOSEpicControl(group: group, owner: owner, directory: IOSEpicDirectory(),
            readMachines: { _, path in XCTAssertEqual(path, group.repoPath); return [self.host("self", "Server"), self.host("mac", "MacBook")] })
        await control.loadMachines()
        XCTAssertEqual(control.machines.map(\.instanceId), ["self", "mac"])
        let failing = IOSEpicControl(group: group, owner: owner, directory: IOSEpicDirectory(),
            readMachines: { _, _ in throw ShepherdError.notFound })
        await failing.loadMachines()
        XCTAssertTrue(failing.machines.isEmpty)
    }
    func testRemoteChildOpensItsMirroredSessionAndNeverStartsHere() async throws {
        let (hub, _, group) = try await context()
        defer { hub.disconnect(group.profile.id) }
        let epic = try fixture()
        let ready = try XCTUnwrap(epic.children.first { $0.number == 188 })
        var pending = try remote(ready, sessionId: nil, prNumber: nil)
        XCTAssertFalse(IOSEpicPolicy.canStart(pending), "A child sent to another machine never starts here")
        var mirrored = PreviewData.session(id: "remote-188", desig: "TASK-9", status: .init(known: .running))
        mirrored.issueNumber = 188
        mirrored.host = host("mac", "MacBook")
        let rows = [IOSMergedSessionPresentation.Row(profile: group.profile, session: mirrored, mirrored: true)]
        XCTAssertNil(IOSEpicPolicy.row(for: pending, group: group, rows: rows), "Unconfirmed start: nothing to open")
        pending = try remote(ready, sessionId: "remote-188", prNumber: 301)
        XCTAssertEqual(IOSEpicPolicy.row(for: pending, group: group, rows: rows)?.session.id, "remote-188")
        XCTAssertEqual(IOSEpicPolicy.prURL(pending)?.absoluteString, "https://github.com/team/calendar/pull/301")
        mirrored.host = host("linux", "Linux")
        XCTAssertNil(IOSEpicPolicy.row(for: pending, group: group,
            rows: [.init(profile: group.profile, session: mirrored, mirrored: true)]), "Same id on another machine is not it")
        let local = try XCTUnwrap(epic.children.first { $0.number == 189 })
        XCTAssertEqual(IOSEpicPolicy.row(for: local, group: group, rows: [])?.session.id, "189")
    }
    func testRunningMirroredChildNamesItsTaskAndMachineOnOpen() async throws {
        let (hub, _, group) = try await context()
        defer { hub.disconnect(group.profile.id) }
        let epic = try fixture(), digest = EpicDigest(epic)
        let base = try remote(try XCTUnwrap(epic.children.first { $0.number == 188 }), sessionId: "remote-188", prNumber: nil)
        var json = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(base)) as? [String: Any])
        json["state"] = "running"
        let running = try JSONDecoder().decode(EpicChild.self, from: JSONSerialization.data(withJSONObject: json))
        var mirrored = PreviewData.session(id: "remote-188", desig: "TASK-42", status: .init(known: .running))
        mirrored.host = host("mac", "MacBook")
        let row = try XCTUnwrap(IOSEpicPolicy.row(for: running, group: group,
            rows: [.init(profile: group.profile, session: mirrored, mirrored: true)]))
        XCTAssertEqual(IOSEpicPolicy.jumpTask(running, row: row), "TASK-42")
        XCTAssertNil(IOSEpicPolicy.jumpTask(base, row: row), "A ready child names no task")
        let jump = IOSEpicJump(task: "TASK-42", machine: "MacBook") {}
        try await render(IOSEpicChildContent(digest: digest, child: running, session: jump).background(SessionListStyle.background),
            name: "epic-child-remote-task-dark", contains: [L.t("native_ios_epic_open_task", "TASK-42")])
        try await render(IOSEpicDetailContent(repo: group.repoName, digest: digest, now: 0,
            task: { $0.number == 188 ? "TASK-42" : nil }).background(SessionListStyle.background),
            name: "epic-detail-child-task-dark", contains: ["TASK-42"])
        // Unconfirmed: the generic label, never an invented task ID.
        let unconfirmed = IOSEpicJump(task: nil, machine: "MacBook") {}
        try await render(IOSEpicChildContent(digest: digest, child: running, session: unconfirmed).background(SessionListStyle.background),
            name: "epic-child-remote-untasked-dark", contains: [L.t("native_ios_epic_open_session")])
    }
    func testChildDetailNamesItsRepoWithTheNumber() async throws {
        XCTAssertEqual(IOSEpicPolicy.repoLabel(slug: "team/calendar", name: "calendar"), "team/calendar")
        XCTAssertEqual(IOSEpicPolicy.repoLabel(slug: nil, name: "calendar"), "calendar")
        XCTAssertEqual(IOSEpicPolicy.repoLabel(slug: "", name: "calendar"), "calendar")
        let (hub, owner, group) = try await context()
        defer { hub.disconnect(group.profile.id) }
        XCTAssertEqual(IOSEpicControl(group: group, owner: owner, directory: IOSEpicDirectory()).repoLabel, "calendar",
            "Without a forge slug the checkout name stands in")
        let epic = try fixture(), digest = EpicDigest(epic)
        let child = try XCTUnwrap(epic.children.first { $0.number == 188 })
        // Same number, two repos: each detail names its own; a long slug wraps at accessibility sizes.
        try await render(IOSEpicChildContent(repo: "team/calendar", digest: digest, child: child)
            .background(SessionListStyle.background), name: "epic-child-repo-dark", contains: ["team/calendar #188"])
        try await render(IOSEpicChildContent(repo: "erwins-enkel/mehrsprachigkeit-kalender-veroeffentlichen-integrationen",
            digest: digest, child: child).dynamicTypeSize(.accessibility3).background(SessionListStyle.background),
            name: "epic-child-repo-long-dark", contains: ["erwins-enkel/", "integrationen", "#188"])
    }
    func testRenderRemoteChildPendingAndPickerOnEpicSettings() async throws {
        let (hub, _, group) = try await context()
        defer { hub.disconnect(group.profile.id) }
        let epic = try fixture(), digest = EpicDigest(epic)
        let pending = try remote(try XCTUnwrap(epic.children.first { $0.number == 188 }), sessionId: nil, prNumber: nil)
        try await render(IOSEpicChildContent(digest: digest, child: pending).background(SessionListStyle.background),
            name: "epic-child-remote-pending-dark", contains: ["MacBook", L.t("native_ios_epic_machine_pending", "MacBook").components(separatedBy: " ")[0]])
        var values = IOSEpicSettings(epic.run)
        values.machine = "studio"
        let options = IOSEpicPolicy.machineOptions(available: [host("self", "Server"), host("mac", "MacBook")],
            stored: "studio", known: [host("studio", "Studio")])
        try await render(IOSEpicSettingsContent(values: .constant(values), start: false, running: true, machines: options)
            .background(SessionListStyle.background), name: "epic-settings-machine-dark",
            contains: [L.t("epic_machine_label"), L.t("epic_machine_offline", "Studio")])
    }
    private func host(_ id: String, _ name: String) -> SessionHost {
        SessionHost(instanceId: id, name: name, platform: InstancePlatform(known: .macos))
    }
    private func remote(_ child: EpicChild, sessionId: String?, prNumber: Int?) throws -> EpicChild {
        var json = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(child)) as? [String: Any])
        json["elsewhere"] = ["host": ["instanceId": "mac", "name": "MacBook", "platform": "macos"],
                             "sessionId": sessionId.map { $0 as Any } ?? NSNull(), "prNumber": prNumber.map { $0 as Any } ?? NSNull()]
        return try JSONDecoder().decode(EpicChild.self, from: JSONSerialization.data(withJSONObject: json))
    }
    private func settingsJSON(_ settings: IOSEpicSettings, start: Bool = false) throws -> [String: Any] {
        try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(
            settings.patch(start: start, running: true))) as? [String: Any])
    }
    func testStartChecksLeaderAndRequiresAnExplicitRequeueChoice() async throws {
        let (hub, owner, group) = try await context()
        defer { hub.disconnect(group.profile.id) }
        let selection = IOSEpicSelection(group: group)
        XCTAssertNil(selection.resolve(in: []))
        XCTAssertEqual(selection.fallback?.id, group.id, "Detail remains available after the last session leaves")
        let directory = IOSEpicDirectory()
        let epic = try fixture()
        var writes: [Bool] = []
        let control = IOSEpicControl(group: group, owner: owner, directory: directory,
            readLeader: { _, path in XCTAssertEqual(path, group.repoPath); return 42 },
            write: { _, _, _, patch, requeue in
                XCTAssertEqual(patch.status, .running); writes.append(requeue); return epic
            })
        await control.update(.init(status: .running))
        XCTAssertEqual(control.leader, 42)
        XCTAssertTrue(writes.isEmpty)
        control.cancelStart()
        XCTAssertTrue(writes.isEmpty)
        await control.update(.init(status: .running))
        control.confirm(requeue: true)
        // The UI dismisses its dialog immediately; it must not erase the captured write.
        control.cancelStart()
        await until { writes.count == 1 && !control.busy }
        XCTAssertEqual(writes, [true])
        XCTAssertEqual(directory.digest(group, owner: owner)?.epic, epic)
    }
    func testLoadFailureIsVisibleAndSettingsDoNotCheckOrSupersedeLeader() async throws {
        let (hub, owner, group) = try await context()
        defer { hub.disconnect(group.profile.id) }
        let directory = IOSEpicDirectory(readEpic: { _, _, _ in throw URLError(.notConnectedToInternet) })
        var checks = 0
        var epic = try fixture()
        epic.run.mode = .init(value1: .auto)
        let returned = epic
        let control = IOSEpicControl(group: group, owner: owner, directory: directory,
            readLeader: { _, _ in checks += 1; throw URLError(.notConnectedToInternet) },
            write: { _, _, _, patch, _ in XCTAssertNil(patch.status); return returned })
        await control.load()
        XCTAssertNotNil(control.error)
        XCTAssertNil(control.digest)
        await control.update(.init(status: .running))
        XCTAssertNotNil(control.error)
        XCTAssertEqual(checks, 1)
        await control.update(.init(mode: .auto))
        XCTAssertNil(control.error)
        XCTAssertEqual(checks, 1)
        XCTAssertEqual(control.digest?.epic.run.mode.iosValue, "auto")
    }
    func testBusyRequestsAndOldActivationCannotOverwriteTheDirectory() async throws {
        let (hub, owner, group) = try await context()
        defer { hub.disconnect(group.profile.id) }
        let directory = IOSEpicDirectory()
        let epic = try fixture()
        var continuation: CheckedContinuation<Epic, Error>?
        var writes = 0
        let control = IOSEpicControl(group: group, owner: owner, directory: directory,
            write: { _, _, _, _, _ in
                writes += 1
                return try await withCheckedThrowingContinuation { continuation = $0 }
            })
        let request = Task { await control.update(.init(status: .paused)) }
        await until { continuation != nil }
        XCTAssertTrue(control.busy)
        await control.update(.init(mode: .auto))
        XCTAssertEqual(writes, 1)
        hub.disconnect(group.profile.id)
        continuation?.resume(returning: epic)
        await request.value
        XCTAssertFalse(control.current)
        XCTAssertNil(directory.digest(group, owner: owner))
    }
    func testMutationWinsOverAnOlderDetailReadAndApprovalRefreshesTheHeader() async throws {
        let (hub, owner, group) = try await context()
        defer { hub.disconnect(group.profile.id) }
        var old = try fixture(); old.run.status = .init(unknown: "paused")
        let previous = old, updated = try fixture()
        var continuation: CheckedContinuation<Epic, Error>?
        let directory = IOSEpicDirectory(readEpic: { _, _, _ in
            try await withCheckedThrowingContinuation { continuation = $0 }
        })
        let read = Task { try await directory.loadDetail(group, owner: owner) }
        await until { continuation != nil }
        directory.accept(updated, group: group, owner: owner)
        continuation?.resume(returning: previous)
        try await read.value
        XCTAssertEqual(directory.digest(group, owner: owner)?.epic, updated)
        // An update to another parent must not strand this detail's first/refresh read.
        continuation = nil
        let secondRead = Task { try await directory.loadDetail(group, owner: owner) }
        await until { continuation != nil }
        var otherSession = group.rows[0].session
        otherSession.epicParent = 194; otherSession.issueNumber = 195
        let otherGroup = IOSMergedSessionPresentation.merge([.init(profile: group.profile,
            groups: [.init(stage: .active, sessions: [otherSession])], sessions: [otherSession],
            rendered: [otherSession], git: [:], finished: [], owed: [])], selectedRepos: []).epicGroups[0]
        var otherEpic = updated
        otherEpic.parentIssueNumber = 194; otherEpic.run.parentIssueNumber = 194
        directory.accept(otherEpic, group: otherGroup, owner: owner)
        continuation?.resume(returning: previous)
        try await secondRead.value
        XCTAssertEqual(directory.digest(group, owner: owner)?.epic, previous)
        directory.accept(updated, group: group, owner: owner)
        var next = updated
        next.children[1].state = .init(unknown: "running")
        let approved = next
        var calls = 0
        let control = IOSEpicControl(group: group, owner: owner, directory: directory,
            approveNext: { _, _, _ in calls += 1; return approved })
        await control.approve()
        XCTAssertEqual(calls, 1)
        XCTAssertEqual(control.digest?.epic, approved)
        await control.approve()
        XCTAssertEqual(calls, 1, "No ready child remains")
    }
    func testWriteFailuresKeepTheGraphAndReadOnlyLaunchesRejectWrites() async throws {
        let (hub, owner, group) = try await context()
        defer { hub.disconnect(group.profile.id) }
        let directory = IOSEpicDirectory(), epic = try fixture()
        directory.accept(epic, group: group, owner: owner)
        var writes = 0
        let control = IOSEpicControl(group: group, owner: owner, directory: directory,
            write: { _, _, _, _, _ in writes += 1; throw ShepherdError.conflict(code: nil, message: "another epic leads") },
            approveNext: { _, _, _ in writes += 1; throw URLError(.notConnectedToInternet) })
        await control.perform(.pause)
        XCTAssertTrue(control.error?.contains("another epic leads") == true)
        XCTAssertEqual(control.digest?.epic, epic)
        XCTAssertFalse(control.busy)
        await control.approve()
        XCTAssertNotNil(control.error)
        XCTAssertEqual(control.digest?.epic, epic)
        XCTAssertEqual(writes, 2)
        owner.liveRequestAudit = ReadOnlyRequestAudit()
        XCTAssertFalse(control.writable)
        await control.perform(.pause)
        await control.approve()
        XCTAssertEqual(writes, 2)
    }
    func testOrphanedClaimReadsPausedAndReleasesOnlyThatChildAfterConfirmation() async throws {
        XCTAssertEqual(IOSEpicPolicy.orphanedClaim(try drain(detail: "188"), parent: 193), 188)
        XCTAssertNil(IOSEpicPolicy.orphanedClaim(try drain(detail: "188"), parent: 194), "Another epic's hold")
        XCTAssertNil(IOSEpicPolicy.orphanedClaim(try drain(reason: "usage", detail: "188"), parent: 193))
        XCTAssertNil(IOSEpicPolicy.orphanedClaim(try drain(detail: "x"), parent: 193))
        XCTAssertNil(IOSEpicPolicy.orphanedClaim(nil, parent: 193))
        let epic = try fixture()
        XCTAssertEqual(IOSEpicCopy.runChip(epic, held: true), L.t("native_ios_epic_paused"))
        XCTAssertEqual(IOSEpicCopy.runChip(epic), L.t("epic_role_leading"))

        let (hub, owner, group) = try await context()
        defer { hub.disconnect(group.profile.id) }
        let directory = IOSEpicDirectory(readEpic: { _, _, _ in epic })
        var current: DrainStatus? = try drain(detail: "188")
        var released: [Int] = [], refusal: Error?
        let control = IOSEpicControl(group: group, owner: owner, directory: directory,
            readDrain: { _, path in XCTAssertEqual(path, group.repoPath); return current },
            release: { _, path, number in
                XCTAssertEqual(path, group.repoPath)
                if let refusal { throw refusal }
                released.append(number); current = try self.drain(reason: nil, detail: nil)
            })
        await control.load()
        XCTAssertEqual(control.orphanedClaim, 188)
        XCTAssertNotNil(control.digest)

        await control.releaseClaim(189)
        XCTAssertTrue(released.isEmpty, "Only the child the hold names")

        refusal = ShepherdError.conflict(code: nil, message: "live session")
        await control.releaseClaim(188)
        XCTAssertEqual(control.error, L.t("drain_claims_changed"))
        XCTAssertEqual(control.orphanedClaim, 188, "A refusal keeps the hold visible")
        refusal = URLError(.notConnectedToInternet)
        await control.releaseClaim(188)
        XCTAssertEqual(control.error, L.t("drain_claims_failed"))

        owner.liveRequestAudit = ReadOnlyRequestAudit()
        await control.releaseClaim(188)
        XCTAssertTrue(released.isEmpty, "Read-only launches never release")
        owner.liveRequestAudit = nil

        refusal = nil
        await control.releaseClaim(188)
        XCTAssertEqual(released, [188])
        XCTAssertNil(control.error)
        XCTAssertNil(control.orphanedClaim, "The reread drain no longer holds")
        XCTAssertFalse(control.busy)
    }
    func testHoldMatrixNamesScopeAndOnlyTheMatchingWayOut() throws {
        typealias A = IOSEpicHold.Action
        let cases: [(String, String, IOSEpicHold.Scope, IOSEpicHold.Tone, [A])] = [
            ("bootstrap_incomplete", "ci_on_main,P2", .repo, .halt, [.bootstrapOverride]),
            ("usage", "", .run, .halt, [.usageLift]),
            ("epic_base_conflict", "epic/193", .epic, .halt, [.baseResolve, .baseContinue(.base)]),
            ("epic_base_stale", "epic/193", .epic, .halt, [.baseContinue(.base)]),
            ("epic_predecessor_unlanded", "#180", .epic, .halt, [.baseContinue(.predecessor)]),
            ("blocked", "TASK-07", .epic, .halt, [.openSession("s-7")]),
            ("changes_requested", "TASK-07", .epic, .halt, [.openSession("s-7")]),
            ("error", "TASK-08", .epic, .halt, [.openSession("s-8")]),
            ("awaiting_approval", "189", .epic, .wait, [.approve]),
            ("epic_claim_orphaned", "188", .epic, .halt, [.releaseClaim(188)])
        ]
        for (reason, detail, scope, tone, actions) in cases {
            let hold = try XCTUnwrap(IOSEpicHold(try holdDrain(reason, detail: detail), parent: 193), reason)
            XCTAssertEqual(hold.code, reason)
            XCTAssertEqual(hold.scope, scope, reason)
            XCTAssertEqual(hold.tone, tone, reason)
            XCTAssertEqual(hold.actions, actions, reason)
            XCTAssertFalse(hold.what.isEmpty || hold.text.isEmpty || hold.detail.isEmpty, reason)
        }
        let bootstrap = try XCTUnwrap(IOSEpicHold(try holdDrain("bootstrap_incomplete", detail: "ci_on_main,P2"), parent: 193))
        XCTAssertTrue(bootstrap.text.contains(L.t("readiness_gf_ci_on_main_title")) && bootstrap.text.contains("P2"))
        XCTAssertEqual(IOSEpicHold(try holdDrain("blocked", detail: "TASK-99"), parent: 193)?.actions, [],
                       "No live session by that desig: explained, nothing to open")
        XCTAssertEqual(IOSEpicHold(try holdDrain("blocked", detail: "TASK-09"), parent: 193)?.actions, [],
                       "A holder on another machine is not opened by a local id")
        XCTAssertNil(IOSEpicHold(try holdDrain("usage", detail: ""), parent: 194), "Another epic's hold")
        XCTAssertNil(IOSEpicHold(try holdDrain(nil, detail: nil), parent: 193))
        XCTAssertNil(IOSEpicHold(nil, parent: 193))
        let unknown = try XCTUnwrap(IOSEpicHold(try holdDrain("memory_pressure", detail: ""), parent: 193))
        XCTAssertEqual(unknown.actions, [], "An unknown hold is explained, never given a default action")
        XCTAssertTrue(unknown.text.contains("memory_pressure"))
        XCTAssertNil(IOSEpicHold(try holdDrain("cap", detail: "", paused: false), parent: 193), "Not a hold")
        XCTAssertEqual(IOSEpicHold.baseReworkFailed(ShepherdError.conflict(code: "busy", message: "")), L.t("epic_base_resolve_busy"))
        XCTAssertEqual(IOSEpicHold.baseReworkFailed(ShepherdError.conflict(code: "not-conflicting", message: "")),
                       L.t("epic_base_resolve_not_conflicting"))
        XCTAssertEqual(IOSEpicHold.baseReworkFailed(URLError(.notConnectedToInternet)), L.t("epic_base_resolve_failed"))
    }
    func testHoldActionsCallOnlyTheOfferedRouteForThisEpicAndReread() async throws {
        let (hub, owner, group) = try await context()
        defer { hub.disconnect(group.profile.id) }
        let epic = try fixture()
        let directory = IOSEpicDirectory(readEpic: { _, _, _ in epic })
        var current: DrainStatus? = try holdDrain("awaiting_approval", detail: "189")
        var calls: [String] = [], refusal: Error?, reads = 0
        let control = IOSEpicControl(group: group, owner: owner, directory: directory,
            write: { _, path, parent, patch, _ in
                calls.append("write \(path) \(parent) ceiling=\(patch.ignoreUsageCeiling.map(String.init) ?? "nil")"); return epic
            },
            approveNext: { _, path, parent in calls.append("approve \(path) \(parent)"); current = nil; return epic },
            readDrain: { _, _ in reads += 1; return current },
            overrideBase: { _, path, parent, kind in
                if let refusal { throw refusal }
                calls.append("override \(path) \(parent) \(kind.rawValue)"); current = nil
            },
            reworkBase: { _, path, parent in
                if let refusal { throw refusal }
                calls.append("rework \(path) \(parent)")
            },
            overrideBootstrap: { _, path in calls.append("bootstrap \(path)"); current = nil })
        // Approve from the hold runs without a loaded graph offering it (the sheet hides the line's
        // Approve exactly then): the drain reports the wait and the server re-checks.
        await control.loadHold()
        XCTAssertNil(control.digest)
        await control.resolve(.approve)
        XCTAssertEqual(calls, ["approve \(group.repoPath) 193"])
        XCTAssertNil(control.hold)
        calls = []

        current = try holdDrain("epic_base_conflict", detail: "epic/193")
        await control.loadHold()
        XCTAssertEqual(control.hold?.code, "epic_base_conflict")

        await control.resolve(.baseContinue(.predecessor))
        await control.resolve(.usageLift)
        XCTAssertTrue(calls.isEmpty, "A way out the current hold does not offer never runs")

        refusal = ShepherdError.conflict(code: "busy", message: "repair live")
        await control.resolve(.baseResolve)
        XCTAssertEqual(control.error, L.t("epic_base_resolve_busy"))
        XCTAssertEqual(control.hold?.code, "epic_base_conflict", "A refusal keeps the hold visible")
        refusal = nil

        owner.liveRequestAudit = ReadOnlyRequestAudit()
        await control.resolve(.baseResolve)
        XCTAssertTrue(calls.isEmpty, "Read-only launches never write")
        owner.liveRequestAudit = nil

        await control.resolve(.baseResolve)
        XCTAssertEqual(calls, ["rework \(group.repoPath) 193"])
        XCTAssertNil(control.error)
        let before = reads
        await control.resolve(.baseContinue(.base))
        XCTAssertEqual(calls.last, "override \(group.repoPath) 193 base")
        XCTAssertGreaterThan(reads, before, "Every way out rereads the hold")
        XCTAssertNil(control.hold, "The reread drain no longer holds")

        current = try holdDrain("usage", detail: "")
        await control.loadHold()
        await control.resolve(.usageLift)
        XCTAssertEqual(calls.last, "write \(group.repoPath) 193 ceiling=true")

        current = try holdDrain("bootstrap_incomplete", detail: "prd")
        await control.loadHold()
        await control.resolve(.bootstrapOverride)
        XCTAssertEqual(calls.last, "bootstrap \(group.repoPath)")
        XCTAssertNil(control.hold)

        current = try holdDrain("usage", detail: "", parent: 194)
        await control.loadHold()
        XCTAssertNil(control.hold, "Another epic's hold never attaches here")
        XCTAssertFalse(control.busy)
    }
    private func holdDrain(_ reason: String?, detail: String?, parent: Int = 193, paused: Bool = true) throws -> DrainStatus {
        func holder(_ id: String, _ desig: String, host: Bool = false) -> [String: Any] {
            var value: [String: Any] = ["sessionId": id, "desig": desig, "issueNumber": 189, "epicParent": parent]
            if host { value["host"] = ["instanceId": "a2222222-2222-4222-8222-222222222222", "name": "Studio", "platform": "darwin"] }
            return value
        }
        let summary: [String: Any] = ["leadingEpic": parent, "windingDown": [], "next": [], "after": [],
            "slots": ["used": 2, "max": 3, "holders": [holder("s-7", "TASK-07"), holder("s-9", "TASK-09", host: true)]],
            "landingRepairs": [holder("s-8", "TASK-08")]]
        let json: [String: Any] = ["repoPath": "/repos/calendar", "enabled": true, "paused": reason != nil && paused,
            "reason": reason as Any? ?? NSNull(), "detail": detail as Any? ?? NSNull(), "queued": 0, "inFlight": 0,
            "max": 1, "epicParent": parent, "runSummary": summary]
        return try JSONDecoder().decode(DrainStatus.self, from: JSONSerialization.data(withJSONObject: json))
    }
    private func drain(reason: String? = "epic_claim_orphaned", detail: String?) throws -> DrainStatus {
        let json: [String: Any] = ["repoPath": "/repos/calendar", "enabled": true, "paused": reason != nil,
            "reason": reason as Any? ?? NSNull(), "detail": detail as Any? ?? NSNull(), "queued": 0, "inFlight": 0,
            "max": 1, "epicParent": 193]
        return try JSONDecoder().decode(DrainStatus.self, from: JSONSerialization.data(withJSONObject: json))
    }
    func testComposerUsesTheOwningRepoAndPickedChild() async throws {
        let (hub, owner, group) = try await context()
        defer { hub.disconnect(group.profile.id) }
        let store = try XCTUnwrap(owner.store)
        let model = ComposeModel(client: store.client, defaults: owner.composerDefaults)
        let child = try fixture().children[1]
        model.repoPath = group.repoPath
        model.pickIssue(IOSEpicPolicy.issue(child))
        XCTAssertEqual(model.repoPath, "/repos/calendar")
        XCTAssertEqual(model.activeIssue?.number, 188)
        XCTAssertTrue(model.prompt.contains("188"))
        XCTAssertTrue(model.prompt.contains(child.title))
    }
    func testRenderFourDarkEpicScreens() async throws {
        let (hub, owner, group) = try await context()
        defer { hub.disconnect(group.profile.id) }
        let epic = try fixture(), digest = EpicDigest(epic)
        let directory = IOSEpicDirectory(readEpic: { _, _, _ in epic })
        directory.accept(epic, group: group, owner: owner)
        let control = directory.control(group, owner: owner)
        let child = epic.children[1]
        let now = 13_920_000
        let main = VStack(alignment: .leading, spacing: 16) {
            Text(verbatim: "SHEPHERD").sessionFont(weight: .semibold).padding(12)
            IOSEpicGroupHeader(group: group, summary: nil, digest: digest, collapsed: false,
                now: now, toggle: {}, open: {}, control: control).padding(.horizontal, 10)
            SessionCardView(card: IOSSessionListPresentation.card(group.rows[0].session,
                displayed: group.rows[0].session, now: now), chain: digest.chain(189), select: {}).padding(.horizontal, 12)
            IOSEpicFoldRow(fold: digest.fold(shown: [189, 191]), parent: 193, expanded: true, toggle: {}, open: {}).padding(12)
            Spacer()
        }.background(SessionListStyle.background)
        try await render(main, name: "epic-herd-dark", contains: [L.t("epic_pause"), "193"])
        try await render(IOSEpicSheet(control: control, now: now, session: { _ in nil }, created: { _ in }),
            name: "epic-detail-dark", contains: [L.t("epic_pause"), L.t("native_ios_epic_attended")], height: 1500)
        try await render(IOSEpicChildSheet(control: control, digest: digest, child: child, session: nil, created: { _ in }),
            name: "epic-child-dark", contains: [L.t("native_ios_epic_start_child"), "188"])
        var idle = epic; idle.run.status = .init(unknown: "idle")
        try await render(IOSEpicSettingsSheet(control: control, epic: idle), name: "epic-start-dark",
            contains: [L.t("native_ios_epic_start"), L.t("native_ios_epic_ignore_ceiling"), L.t("epic_provider_label"), L.t("epic_model_label"), L.t("epic_effort_label")])
    }

    func testRenderOrphanedClaimHoldOnHeaderAndSheet() async throws {
        let (hub, owner, group) = try await context()
        defer { hub.disconnect(group.profile.id) }
        let epic = try fixture(), digest = EpicDigest(epic)
        let directory = IOSEpicDirectory(readEpic: { _, _, _ in epic })
        directory.accept(epic, group: group, owner: owner)
        let control = IOSEpicControl(group: group, owner: owner, directory: directory,
            readDrain: { _, _ in try self.drain(detail: "188") })
        await control.loadHold()
        XCTAssertEqual(control.orphanedClaim, 188)
        let header = VStack {
            IOSEpicGroupHeader(group: group, summary: nil, digest: digest, collapsed: true, now: 13_920_000,
                toggle: {}, open: {}, control: control).padding(.horizontal, 10)
            Spacer()
        }.background(SessionListStyle.background)
        try await render(header, name: "epic-claim-hold-herd-dark",
            contains: [L.t("epic_rowhold_claim_what"), L.t("epic_rowhold_claim_release"), L.t("native_ios_epic_paused")])
        try await render(IOSEpicDetailContent(repo: group.repoName, digest: digest, now: 13_920_000, hold: control.hold),
            name: "epic-claim-hold-detail-dark", contains: [L.t("epic_rowhold_claim_release"), "188"], height: 1500)
    }
    private func blockers(_ options: String = #"[{"id":"autonomous_claude","changes":{"sandboxProfile":"autonomous","agentProvider":"claude"},"enabled":true,"checks":[{"id":"cli","ok":true},{"id":"bwrap","ok":true},{"id":"egress","ok":true}]},{"id":"trusted","changes":{"sandboxProfile":"trusted"},"enabled":true,"checks":[{"id":"remote_https","ok":true}]},{"id":"autonomous","changes":{"sandboxProfile":"autonomous"},"enabled":false,"why":"cli","checks":[{"id":"cli","ok":false}]}]"#,
                          causes: String? = nil) throws -> EpicAutoBlockers {
        let causes = causes ?? #"[{"code":"sandbox_interactive","scope":"repo","detail":"standard"},{"code":"sandbox_provider_unconfined","scope":"epic","detail":"codex"},{"code":"sandbox_backend_unavailable","scope":"host","detail":"autonomous"},{"code":"sandbox_future","scope":"planet","detail":"x"}]"#
        return try JSONDecoder().decode(EpicAutoBlockers.self, from: Data(
            #"{"agentProvider":"codex","causes":\#(causes),"options":\#(options),"preselect":"autonomous_claude"}"#.utf8))
    }
    func testAutoFixCopyNamesEveryCauseOptionAndUnknownCode() throws {
        let model = try blockers()
        let causes = model.causes.map(IOSEpicAutoFixCopy.cause)
        XCTAssertEqual(causes.map(\.scopeLabel), [L.t("epic_autofix_scope_repo"), L.t("epic_autofix_scope_epic"), L.t("epic_autofix_scope_host"), "PLANET"])
        XCTAssertEqual(causes[1].what, L.t("epic_autofix_cli", L.t("agent_provider_codex")))
        XCTAssertEqual(causes[2].scopeHelp, L.t("tooltip_autofix_scope_host_body"), "A host cause explains that no setting fixes it")
        XCTAssertEqual(causes[3].text, L.t("epic_autofix_cause_other"), "An unknown code still reads safely")
        XCTAssertNil(causes[3].scopeHelp)
        let options = model.options.map { IOSEpicAutoFixCopy.option($0, in: model, repo: "calendar") }
        XCTAssertEqual(options[0].title, L.t("epic_autofix_title_sandbox", L.t("epic_autofix_profile_autonomous")) + " + " + L.t("epic_autofix_cli", L.t("agent_provider_claude")))
        XCTAssertEqual(options[0].place, L.t("epic_autofix_where_both"))
        XCTAssertEqual(options[0].change, L.t("epic_autofix_changes_label") + " " + L.t("epic_autofix_change_cli", L.t("agent_provider_codex"), L.t("agent_provider_claude")))
        XCTAssertEqual(options[0].checks.map(\.text), [L.t("epic_autofix_check_bwrap_ok"), L.t("epic_autofix_check_egress_ok")])
        XCTAssertEqual(options[1].risk, L.t("epic_autofix_risk_trusted", "calendar"))
        XCTAssertEqual(options[1].body, L.t("epic_autofix_body_keeps_cli", L.t("agent_provider_codex")))
        XCTAssertFalse(options[2].enabled)
        XCTAssertEqual(options[2].title, L.t("epic_autofix_title_autonomous_only"))
        XCTAssertEqual(options[2].disabledWhy, L.t("epic_autofix_disabled_cli", L.t("agent_provider_codex")))
        XCTAssertTrue(options[2].checks.isEmpty)
        XCTAssertEqual(IOSEpicAutoFixCopy.selected(model, picked: nil), "autonomous_claude")
        XCTAssertEqual(IOSEpicAutoFixCopy.selected(model, picked: "trusted"), "trusted")
        XCTAssertEqual(IOSEpicAutoFixCopy.selected(model, picked: "autonomous"), "autonomous_claude", "A disabled pick never applies")
        XCTAssertEqual(IOSEpicAutoFixCopy.confirm(model.options[0].changes, repo: "calendar"),
            L.t("epic_autofix_done_sandbox", "calendar", L.t("epic_autofix_profile_autonomous")) + " " + L.t("epic_autofix_done_cli", L.t("agent_provider_claude")))
    }
    func testAutoFixAppliesOnlyEnabledWaysUndoesVerbatimAndDropsStaleAnswers() async throws {
        let (hub, owner, group) = try await context()
        defer { hub.disconnect(group.profile.id) }
        let epic = try fixture()
        let directory = IOSEpicDirectory(readEpic: { _, _, _ in epic })
        let held = try blockers(), clear = try blockers("[]", causes: "[]")
        let undo = EpicAutoFixUndo(json: Data(#"{"agentProvider":null,"effort":null,"model":null,"sandboxProfile":"inherit"}"#.utf8))
        var reads = 0, actions: [EpicAutoFixAction] = [], refusal: Error?
        var pendingRead: CheckedContinuation<EpicAutoBlockers, Error>?
        let control = IOSEpicControl(group: group, owner: owner, directory: directory,
            readDrain: { _, _ in nil },
            readAutoFix: { _, path, parent in
                XCTAssertEqual(path, group.repoPath); XCTAssertEqual(parent, 193)
                reads += 1
                if reads == 2 { return try await withCheckedThrowingContinuation { pendingRead = $0 } }
                return held
            },
            applyAutoFix: { _, _, _, action in
                actions.append(action)
                if let refusal { throw refusal }
                if case .restore = action { return .init(undo: undo, blockers: held) }
                return .init(undo: undo, blockers: clear)
            })
        await control.load()
        XCTAssertEqual(control.autoFix, held, "Causes show before the start, from the server alone")

        await control.applyFix("autonomous")
        XCTAssertTrue(actions.isEmpty, "A disabled way is never posted")
        await control.applyFix("nonexistent")
        XCTAssertTrue(actions.isEmpty)

        // A read that answers after the apply never overwrites the newer model.
        let stale = Task { await control.loadAutoFix() }
        await until { pendingRead != nil }
        await control.applyFix("autonomous_claude")
        XCTAssertEqual(actions, [.option("autonomous_claude")])
        XCTAssertEqual(control.autoFix, clear)
        XCTAssertEqual(control.autoFixApplied?.undo, undo)
        XCTAssertEqual(control.autoFixApplied?.summary, IOSEpicAutoFixCopy.confirm(held.options[0].changes, repo: group.repoName))
        pendingRead?.resume(returning: held)
        await stale.value
        XCTAssertEqual(control.autoFix, clear, "The stale answer was dropped")

        refusal = URLError(.notConnectedToInternet)
        await control.undoFix()
        XCTAssertTrue(control.autoFixError?.hasPrefix(L.t("epic_autofix_undo_failed")) == true)
        XCTAssertNotNil(control.autoFixApplied, "A failed Undo can be retried")
        refusal = nil
        await control.undoFix()
        XCTAssertEqual(actions.last, .restore(undo), "Undo sends the server's previous verbatim")
        XCTAssertNil(control.autoFixApplied)
        XCTAssertEqual(control.autoFix, held)
        XCTAssertNil(control.autoFixError)

        refusal = ShepherdError.conflict(code: nil, message: "option unavailable")
        let readsBefore = reads
        await control.applyFix("trusted")
        XCTAssertEqual(control.autoFixError, L.t("epic_autofix_unavailable"))
        XCTAssertEqual(reads, readsBefore + 1, "A refused way reloads the causes")
        XCTAssertNil(control.autoFixApplied)
        refusal = ShepherdError.badRequest("invalid epic run patch")
        await control.applyFix("trusted")
        XCTAssertTrue(control.autoFixError?.hasPrefix(L.t("epic_autofix_failed")) == true)
        XCTAssertFalse(control.busy)

        let posted = actions.count
        owner.liveRequestAudit = ReadOnlyRequestAudit()
        await control.applyFix("trusted")
        XCTAssertEqual(actions.count, posted, "Read-only launches never apply")
        owner.liveRequestAudit = nil
        hub.disconnect(group.profile.id)
        await control.applyFix("trusted")
        XCTAssertEqual(actions.count, posted, "A switched server never receives the write")
    }
    func testRenderAutoFixCardInTheRunCard() async throws {
        let (hub, owner, group) = try await context()
        defer { hub.disconnect(group.profile.id) }
        _ = owner
        let digest = EpicDigest(try fixture()), model = try blockers()
        try await render(IOSEpicDetailContent(repo: group.repoName, digest: digest, now: 13_920_000,
            autoFix: IOSEpicAutoFixCard(blockers: model, repo: group.repoName)),
            name: "epic-autofix-detail-dark", contains: [L.t("epic_autofix_head_none"), L.t("epic_autofix_apply")], height: 1900)
        try await render(IOSEpicAutoFixCard(blockers: try blockers("[]", causes: "[]"), repo: group.repoName,
            applied: .init(summary: L.t("epic_autofix_done_cli", L.t("agent_provider_claude")), undo: .init(json: Data("{}".utf8)))).padding(16),
            name: "epic-autofix-applied-dark", contains: [L.t("epic_autofix_undo")])
    }
    func testRowHaltReadsTheWaysOutOnlyForItsOwnEpicAndFixesThroughTheSharedFlow() async throws {
        let (hub, owner, group) = try await context()
        defer { hub.disconnect(group.profile.id) }
        let epic = try fixture()
        let directory = IOSEpicDirectory(readEpic: { _, _, _ in epic })
        let held = try blockers(), clear = try blockers("[]", causes: "[]")
        let undo = EpicAutoFixUndo(json: Data(#"{"sandboxProfile":"inherit"}"#.utf8))
        var current: DrainStatus? = try drain(reason: "sandbox_interactive", detail: "standard")
        var reads = 0, actions: [EpicAutoFixAction] = []
        let control = IOSEpicControl(group: group, owner: owner, directory: directory,
            readDrain: { _, _ in current },
            readAutoFix: { _, path, parent in
                XCTAssertEqual(path, group.repoPath); XCTAssertEqual(parent, 193)
                reads += 1; return held
            },
            applyAutoFix: { _, _, _, action in
                actions.append(action)
                if case .restore = action { return .init(undo: undo, blockers: held) }
                return .init(undo: undo, blockers: clear)
            })
        // The header's observation reads the hold alone — the row's Fix needs the model too.
        await control.loadHold()
        XCTAssertEqual(control.halt, IOSEpicHalt(current, repo: group.repoPath, parent: 193))
        XCTAssertEqual(reads, 1)
        XCTAssertEqual(control.autoFix, held)
        XCTAssertEqual(IOSEpicRowHaltCopy.button(control.autoFix), L.t("epic_row_fix"))
        await control.loadHold()
        XCTAssertEqual(reads, 1, "A known model is not reread for the same hold")

        // The row's Fix applies through the detail's flow: the line goes, Undo stays.
        await control.applyFix("trusted")
        XCTAssertEqual(actions, [.option("trusted")])
        XCTAssertNil(IOSEpicRowHaltCopy.line(control.halt, blockers: control.autoFix), "The cleared model hides the line")
        XCTAssertNotNil(control.autoFixApplied)
        await control.undoFix()
        XCTAssertEqual(actions.last, .restore(undo))
        XCTAssertNotNil(IOSEpicRowHaltCopy.line(control.halt, blockers: control.autoFix))

        // Read-only and a switched server keep the line but never write.
        owner.liveRequestAudit = ReadOnlyRequestAudit()
        XCTAssertFalse(control.writable)
        await control.applyFix("trusted")
        XCTAssertEqual(actions.count, 2, "Read-only launches never apply from the row")
        owner.liveRequestAudit = nil

        // Another epic's sandbox hold in the same repo is not this row's.
        current = try JSONDecoder().decode(DrainStatus.self, from: JSONSerialization.data(withJSONObject: [
            "repoPath": "/repos/calendar", "enabled": true, "paused": true, "reason": "sandbox_interactive",
            "detail": "standard", "queued": 0, "inFlight": 0, "max": 1, "epicParent": 194] as [String: Any]))
        await control.loadHold()
        XCTAssertNil(control.halt)
        XCTAssertNil(IOSEpicRowHaltCopy.line(control.halt, blockers: control.autoFix))

        hub.disconnect(group.profile.id)
        await control.applyFix("trusted")
        XCTAssertEqual(actions.count, 2, "A switched server never receives the write")
    }
    func testRenderRowHaltOnTheHeaderAndItsFixSheet() async throws {
        let (hub, owner, group) = try await context()
        defer { hub.disconnect(group.profile.id) }
        let epic = try fixture(), digest = EpicDigest(epic), model = try blockers()
        let directory = IOSEpicDirectory(readEpic: { _, _, _ in epic })
        directory.accept(epic, group: group, owner: owner)
        let control = IOSEpicControl(group: group, owner: owner, directory: directory,
            readDrain: { _, _ in try self.drain(reason: "sandbox_provider_unconfined", detail: "codex") },
            readAutoFix: { _, _, _ in model })
        await control.loadHold()
        XCTAssertNotNil(control.halt)
        let header = VStack {
            IOSEpicGroupHeader(group: group, summary: nil, digest: digest, collapsed: true, now: 13_920_000,
                toggle: {}, open: {}, control: control).padding(.horizontal, 10)
            Spacer()
        }.background(SessionListStyle.background)
        try await render(header, name: "epic-row-halt-herd-dark",
            contains: [L.t("epic_row_halt_lead"), L.t("epic_autofix_short_backend"), L.t("epic_row_fix")])
        // A small display stacks Fix under the causes instead of clipping them.
        let small = VStack {
            IOSEpicGroupHeader(group: group, summary: nil, digest: digest, collapsed: true, now: 13_920_000,
                toggle: {}, open: {}, control: control).padding(.horizontal, 10)
            Spacer()
        }.background(SessionListStyle.background).dynamicTypeSize(.accessibility1)
        try await render(small, name: "epic-row-halt-herd-large-type-dark", contains: [L.t("epic_row_fix")], height: 1200)
        XCTAssertTrue(IOSEpicGroupHeader(group: group, summary: nil, digest: digest, collapsed: true, toggle: {}, control: control)
            .accessibilityValue.contains(L.t("epic_row_halt_lead")), "VoiceOver hears the halt on the collapsed row")
        try await render(IOSEpicRowHaltSheet(control: control), name: "epic-row-halt-sheet-dark",
            contains: [L.t("epic_autofix_head_none"), L.t("epic_autofix_apply")], height: 1500)
        owner.liveRequestAudit = ReadOnlyRequestAudit()
        try await render(IOSEpicRowHaltSheet(control: control), name: "epic-row-halt-sheet-read-only-dark",
            contains: [L.t("epic_autofix_head_none")], height: 1500)
        owner.liveRequestAudit = nil
    }
    private func until(_ condition: () -> Bool) async {
        let deadline = ContinuousClock.now.advanced(by: .seconds(15))
        while !condition(), ContinuousClock.now < deadline { await Task.yield() }
        XCTAssertTrue(condition())
    }
    private func context() async throws -> (IOSServerHub, AppModel, IOSMergedSessionPresentation.EpicGroup) {
        URLProtocol.registerClass(IOSMultiServerFixtureTransport.self)
        let launch = try IOSLaunchEnvironment(configuration: .init(isIsolated: true))
        let hub = IOSServerHub(launch: launch)
        let profile = try hub.catalogue.addRemoteProfile(name: "Epic controls", address: "https://epic-controls.multi.fixture.invalid")
        try launch.credentials.save(.init(token: "fixture", tokenId: "fixture"), for: profile.credentialKey)
        IOSMultiServerFixtureTransport.set([], for: profile.baseURL)
        await hub.connect(profile)
        let owner = try XCTUnwrap(hub.models[profile.id])
        try await owner.store?.bootstrap()
        // These tests inject every mutation; production isolated launches keep their audit.
        owner.liveRequestAudit = nil
        var row = PreviewData.session(id: "189", desig: "TASK-189", status: .init(known: .running))
        row.repoPath = "/repos/calendar"; row.epicParent = 193; row.issueNumber = 189
        let group = IOSMergedSessionPresentation.merge([.init(profile: profile,
            groups: [.init(stage: .active, sessions: [row])], sessions: [row], rendered: [row],
            git: [:], finished: [], owed: [])], selectedRepos: []).epicGroups[0]
        return (hub, owner, group)
    }
    private func fixture() throws -> Epic {
        let titles = ["Mehrsprachigkeit 1: Sprachmodell", "Mehrsprachigkeit 2: Übersetzungen", "Mehrsprachigkeit 3: Verwaltung und Gastgeber", "Mehrsprachigkeit 5: Integrationen — WordPress", "Mehrsprachigkeit 4: Benachrichtigungen", "Mehrsprachigkeit 6: Kalender veröffentlichen"]
        let numbers = [187, 188, 189, 191, 190, 192], states = ["merged", "ready", "running", "in-review", "blocked", "blocked"]
        let children: [[String: Any]] = numbers.enumerated().map { i, number in
            ["number": number, "title": titles[i], "url": "https://github.com/team/calendar/issues/\(number)",
             "order": i, "body": "Übersetze den Kalender in die EU-Sprachen.\n\nDie bestehenden Texte und das Sprachmodell wiederverwenden.",
             "blockedBy": number == 190 ? [188, 189] : number == 192 ? [190, 191] : [],
             "state": states[i], "sessionId": number == 189 || number == 191 ? String(number) : NSNull(),
             "prNumber": number == 191 ? 211 : NSNull(), "issueClosed": i == 0,
             "integrationMerged": false, "claimed": number == 189 || number == 191]
        }
        let data = try JSONSerialization.data(withJSONObject: ["repoPath": "/repos/calendar", "parentIssueNumber": 193,
            "parentTitle": "Epic: Mehrsprachigkeit — Calendar in EU-Sprachen", "source": "native", "children": children, "warnings": [],
            "run": ["repoPath": "/repos/calendar", "parentIssueNumber": 193, "mode": "attended", "status": "running", "agentProvider": "claude", "model": "opus", "effort": "high"],
            "timing": ["startedAt": 0, "pausedAt": NSNull(), "pausedMs": 0, "landingStartedAt": NSNull(), "landedAt": NSNull(), "agentMs": 0, "idleMs": 0]])
        return try JSONDecoder().decode(Epic.self, from: data)
    }
    private func render<V: View>(_ view: V, name: String, contains words: [String], height: CGFloat = 844) async throws {
        let size = CGSize(width: 390, height: height)
        let content = view.preferredColorScheme(.dark).environment(\.locale, Locale(identifier: "de"))
            .frame(width: size.width, height: size.height).ignoresSafeArea(.container)
        let host = UIHostingController(rootView: content)
        host.safeAreaRegions = []
        let window = UIWindow(frame: CGRect(origin: .zero, size: size))
        window.rootViewController = host; window.isHidden = false; host.view.frame = window.bounds
        defer { window.isHidden = true; window.rootViewController = nil }
        var image: UIImage?
        let deadline = ContinuousClock.now.advanced(by: .seconds(15))
        var text = ""
        while ContinuousClock.now < deadline {
            host.view.setNeedsLayout(); host.view.layoutIfNeeded()
            await Task.yield()
            let format = UIGraphicsImageRendererFormat(); format.scale = 2
            image = UIGraphicsImageRenderer(size: size, format: format).image { _ in
                host.view.drawHierarchy(in: host.view.bounds, afterScreenUpdates: true)
            }
            let request = VNRecognizeTextRequest(); request.recognitionLevel = .accurate
            request.recognitionLanguages = ["en-US", "de-DE"]
            try VNImageRequestHandler(cgImage: XCTUnwrap(image?.cgImage)).perform([request])
            text = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: " ")
            if words.allSatisfy({ text.localizedCaseInsensitiveContains($0) }) { break }
        }
        for word in words { XCTAssertTrue(text.localizedCaseInsensitiveContains(word), "\(name): missing \(word) in \(text)") }
        let renderer = ImageRenderer(content: Image(uiImage: try XCTUnwrap(image)).resizable().frame(width: size.width, height: size.height))
        renderer.scale = 2
        let output = ProcessInfo.processInfo.environment["SHEPHERD_EPIC_RENDER_DIR"]
            ?? NSTemporaryDirectory() + "/epic-controls-render"
        let directory = URL(fileURLWithPath: output)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try XCTUnwrap(renderer.uiImage?.pngData()).write(to: directory.appendingPathComponent(name + ".png"))
    }
}
