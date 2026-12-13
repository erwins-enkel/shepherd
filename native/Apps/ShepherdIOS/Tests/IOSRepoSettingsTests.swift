import XCTest
import Foundation
import SwiftUI
import ShepherdKit
import ShepherdAppCore
@testable import ShepherdIOS

@MainActor
final class IOSRepoSettingsTests: XCTestCase {
    private func project(commit: String? = nil) throws -> RepoConfigProject {
        let rules: [String: Any] = ["criticEnabled": false, "criticAllPrs": false, "criticSmellLensEnabled": false,
            "autoAddressEnabled": false, "autopilotEnabled": false, "planGateEnabled": false, "autoDrainEnabled": false,
            "autoMergeEnabled": false, "buildQueueEnabled": false, "draftMode": false, "signoffAuthority": "either",
            "manualStepsIssueEnabled": false, "preWarmEpicLandingCi": false, "epicStacksEnabled": false,
            "claudeShipStewardDefer": false, "autoLabel": "shepherd", "defaultModel": "inherit", "defaultEffort": "inherit"]
        var config = rules
        config.merge(["fieldSources": [:], "repoConfigCommit": commit as Any? ?? NSNull(),
            "epicClaimAutoRelease": false, "mergeWithoutCi": false,
            "sharedBrowserEnabled": false, "claudeAiConnectorsEnabled": false, "hidden": false, "pinned": false,
            "maxAuto": 1, "usageCeilingPct": 90, "sandboxProfile": "inherit", "egressExtraHosts": [],
            "browserAllowedHosts": [], "repoMode": "github", "previewOpenMode": "ask"]) { $1 }
        let json: [String: Any] = ["remoteSlug": "owner/app", "complete": false, "referenceInstanceId": "mac",
            "rules": rules, "repoConfigCommit": commit as Any? ?? NSNull(), "leitrechner": NSNull(),
            "machines": [
                ["instanceId": "mac", "name": "MacBook", "membership": "present", "reachable": true, "reason": NSNull(), "config": config],
                ["instanceId": "linux", "name": "Linux", "membership": "present", "reachable": false, "reason": "disconnected", "config": NSNull()]],
            "differences": ["applicable": true, "complete": false, "unavailableInstanceIds": ["linux"], "fields": [], "multipleAutoDrain": []]]
        return try JSONDecoder().decode(RepoConfigProject.self, from: JSONSerialization.data(withJSONObject: json))
    }

    func testOfflinePeerDoesNotBlockWriterAndDraftStaysLocal() throws {
        let profile = ServerProfile(name: "fixture", baseURL: URL(string: "http://localhost:8080")!, mode: .local)
        let client = try ShepherdClient(profile: profile, credentials: InMemoryCredentialStore())
        let model = IOSRepoSettingsModel(client: client, slug: "owner/app")
        model.project = try project()
        model.draft = RepoProjectDraft(rules: try XCTUnwrap(model.project?.rules), leader: nil)
        model.draft?.rules.criticEnabled = true
        model.draft?.rules.planGateEnabled = true
        XCTAssertEqual(model.changes.count, 2)
        XCTAssertEqual(model.writerID, "mac")
        XCTAssertEqual(model.project?.machines.last?.reachable, false)
        XCTAssertEqual(model.project?.rules?.criticEnabled, false)
        model.machineID = "linux"
        XCTAssertNil(model.machine?.config)
        XCTAssertEqual(IOSRepoSettingsModel.status(try project(commit: "abc")), L.t("native_repo_rules_shared"))
        model.project?.machines[0].config?.repoMode = "lightweight"
        XCTAssertTrue(model.isLocalOnly)
        XCTAssertEqual(IOSRepoSettingsModel.status(try XCTUnwrap(model.project)), L.t("native_repo_local_only"))
    }

    func testSaveBarCountsPendingRulesShowsSavedValuesAndOutcome() throws {
        let profile = ServerProfile(name: "fixture", baseURL: URL(string: "http://localhost:8080")!, mode: .local)
        let client = try ShepherdClient(profile: profile, credentials: InMemoryCredentialStore())
        let model = IOSRepoSettingsModel(client: client, slug: "owner/app")
        model.project = try project()
        model.draft = RepoProjectDraft(rules: try XCTUnwrap(model.project?.rules), leader: nil)
        XCTAssertEqual(model.saveBar, .hidden, "No changes, no bar")
        model.draft?.rules.criticEnabled = true
        model.draft?.rules.signoffAuthority = "human"
        XCTAssertEqual(model.saveBar, .pending(2))
        XCTAssertEqual(model.savedValue("criticEnabled"), "0")
        XCTAssertEqual(model.savedValue("signoffAuthority"), "either")
        XCTAssertNil(model.savedValue("planGateEnabled"), "Unchanged rules show no saved value")
        model.draft?.rules.criticEnabled = false
        XCTAssertEqual(model.saveBar, .pending(1), "Undoing an edit drops it from the count")
        let rules = try JSONSerialization.jsonObject(with: JSONEncoder().encode(try XCTUnwrap(model.project?.rules)))
        model.receipt = try JSONDecoder().decode(RepoConfigProjectWrite.self, from: JSONSerialization.data(withJSONObject: [
            "rules": rules, "repoConfigCommit": "abcdef1234567890", "leitrechner": NSNull(), "notifications": []]))
        XCTAssertEqual(model.saveBar, .pending(1), "Pending edits win over the last outcome")
        model.draft = RepoProjectDraft(rules: try XCTUnwrap(model.project?.rules), leader: nil)
        XCTAssertEqual(model.saveBar, .saved)
        model.receipt = nil
        XCTAssertEqual(model.saveBar, .hidden)
    }

    func testEpicClaimAutoReleaseIsAMachinePatchThatTheLocalTargetAccepts() throws {
        let patch = RepoMachinePatch(epicClaimAutoRelease: true)
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(patch)) as? [String: Any])
        XCTAssertEqual(json as NSDictionary, ["epicClaimAutoRelease": true] as NSDictionary, "Sends only the toggle")
        let local = try JSONDecoder().decode(RepoConfigPatch.self, from: JSONEncoder().encode(patch))
        XCTAssertEqual(local.epicClaimAutoRelease, true)
        let config = try XCTUnwrap(try project().machines.first?.config)
        XCTAssertFalse(config.epicClaimAutoRelease, "Off by default")
    }

    func testSettingsFormRendersWithOfflinePeer() async throws {
        try await renderSettings(name: "repo-settings-offline-peer")
    }

    func testSaveBarRendersPendingChangesAtLargeType() async throws {
        try await renderSettings(name: "repo-settings-save-bar-large-type", typeSize: .accessibility2) {
            $0.draft?.rules.criticEnabled = true
            $0.draft?.rules.signoffAuthority = "human"
        }
    }

    private func renderSettings(name: String, typeSize: DynamicTypeSize = .large,
                                edit: (IOSRepoSettingsModel) -> Void = { _ in }) async throws {
        let profile = ServerProfile(name: "fixture", baseURL: URL(string: "https://settings.multi.fixture.invalid")!, mode: .remote)
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [IOSMultiServerFixtureTransport.self]
        let client = try ShepherdClient(profile: profile, credentials: InMemoryCredentialStore(),
            urlSession: URLSession(configuration: configuration))
        let model = IOSRepoSettingsModel(client: client, slug: "owner/app")
        model.project = try project()
        model.draft = RepoProjectDraft(rules: try XCTUnwrap(model.project?.rules), leader: nil)
        edit(model)
        let size = CGSize(width: 390, height: 844)
        let host = UIHostingController(rootView: NavigationStack {
            IOSRepoSettingsView(model: model)
        }.preferredColorScheme(.dark).dynamicTypeSize(typeSize))
        let window = UIWindow(frame: CGRect(origin: .zero, size: size))
        window.rootViewController = host; window.isHidden = false
        defer { window.isHidden = true; window.rootViewController = nil }
        func ready(_ view: UIView) -> Bool {
            if let list = view as? UICollectionView { return !list.visibleCells.isEmpty }
            return view.subviews.contains(where: ready)
        }
        let deadline = ContinuousClock.now.advanced(by: .seconds(10))
        while !ready(host.view), ContinuousClock.now < deadline {
            host.view.layoutIfNeeded()
            await Task.yield()
        }
        XCTAssertTrue(ready(host.view))
        let image = UIGraphicsImageRenderer(size: size).image { _ in
            host.view.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
        let attachment = XCTAttachment(image: image)
        attachment.name = name; attachment.lifetime = .keepAlways
        add(attachment)
    }

    func testSameNameReposKeepDistinctSettingsTargetsAndOneCoordinatorPerSlug() async throws {
        let launch = try IOSLaunchEnvironment(configuration: .init(isIsolated: true))
        let hub = IOSServerHub(defaults: launch.defaults, catalogue: launch.makeModel(activeProfileKey: "catalogue")) {
            launch.makeModel(activeProfileKey: "active.\($0)", persistsProfileCatalogue: false)
        }
        defer { for id in hub.connectedIDs { hub.disconnect(id) } }
        URLProtocol.registerClass(IOSMultiServerFixtureTransport.self)
        let run = UUID().uuidString.lowercased()
        let a = try hub.catalogue.addRemoteProfile(name: "Mac", address: "https://a-\(run).multi.fixture.invalid")
        let b = try hub.catalogue.addRemoteProfile(name: "Linux", address: "https://b-\(run).multi.fixture.invalid")
        for profile in [a, b] {
            try launch.credentials.save(.init(token: "fixture", tokenId: "fixture"), for: profile.credentialKey)
        }
        IOSMultiServerFixtureTransport.setRepos(#"[{"name":"app","path":"/a/app","display":"app","realPath":"/a/app","isFork":false,"hidden":false,"remoteSlug":"owner/app"},{"name":"app","path":"/b/app","display":"app","realPath":"/b/app","isFork":false,"hidden":false,"remoteSlug":"other/app"}]"#, for: a.baseURL)
        IOSMultiServerFixtureTransport.setRepos(#"[{"name":"app","path":"/linux/app","display":"app","realPath":"/linux/app","isFork":false,"hidden":false,"remoteSlug":"owner/app"}]"#, for: b.baseURL)
        await hub.connect(a); await hub.connect(b)
        for app in hub.connected { try await app.store?.bootstrap() }
        let chip = IOSMergedSessionPresentation.Chip(name: "app", paths: ["/a/app", "/b/app", "/linux/app"], count: 3)
        let targets = IOSRepoSettingsTarget.targets(chip: chip, hub: hub)
        XCTAssertEqual(targets.count, 2)
        XCTAssertEqual(Set(targets.compactMap(\.slug)), ["owner/app", "other/app"])
        XCTAssertEqual(targets.filter { $0.slug == "owner/app" }.count, 1)
        hub.toggleRepo(chip.paths)
        XCTAssertEqual(hub.selectedRepos, chip.paths)
    }

    func testPresetWritesOnceToOwningRepoAndAdoptsServerResponse() async throws {
        let (hub, owner, profile) = try await context()
        defer { hub.disconnect(profile.id) }
        let initial = try config(), updated = try config(["criticEnabled": true, "autoAddressEnabled": true,
            "autopilotEnabled": true, "autoDrainEnabled": true, "autoMergeEnabled": true])
        var writes: [(String, RepoConfigPatch)] = []
        let control = IOSRepoSettingsControl(owner: owner, path: "/repos/calendar", read: { _, path in
            XCTAssertEqual(path, "/repos/calendar"); return initial
        }, write: { _, path, patch in writes.append((path, patch)); return updated })
        await control.load()
        await control.select(.full)
        XCTAssertEqual(writes.count, 1)
        XCTAssertEqual(writes.first?.0, "/repos/calendar")
        let patch = try XCTUnwrap(writes.first?.1)
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(patch)) as? [String: Bool])
        XCTAssertEqual(body, ["criticEnabled": true, "autoAddressEnabled": true, "autopilotEnabled": true,
                              "autoDrainEnabled": true, "autoMergeEnabled": true, "draftMode": false])
        XCTAssertEqual(control.config, updated)
        XCTAssertNotNil(control.summary)
        XCTAssertFalse(control.busy)
    }

    func testFailureRetainsSelectionAndReadOnlyRejectsWrites() async throws {
        let (hub, owner, profile) = try await context()
        defer { hub.disconnect(profile.id) }
        let initial = try config()
        var writes = 0
        let control = IOSRepoSettingsControl(owner: owner, path: "/repos/calendar", read: { _, _ in initial },
            write: { _, _, _ in writes += 1; throw URLError(.notConnectedToInternet) })
        await control.load()
        await control.select(.full)
        XCTAssertEqual(writes, 1)
        XCTAssertEqual(control.config, initial)
        XCTAssertNotNil(control.error)
        XCTAssertFalse(control.busy)
        owner.liveRequestAudit = ReadOnlyRequestAudit()
        await control.select(.review)
        XCTAssertEqual(writes, 1)
        XCTAssertFalse(control.writable)
    }

    func testLocalOnlyRepoRejectsForgePresets() async throws {
        let (hub, owner, profile) = try await context()
        defer { hub.disconnect(profile.id) }
        let local = try config(["repoMode": "lightweight"])
        var writes = 0
        let control = IOSRepoSettingsControl(owner: owner, path: "/local", read: { _, _ in local },
            write: { _, _, _ in writes += 1; return local })
        await control.load()
        await control.select(.backlog)
        await control.select(.full)
        XCTAssertEqual(writes, 0)
        await control.select(.review)
        XCTAssertEqual(writes, 1)
    }

    func testDeactivationRejectsLateReadAndFutureWrites() async throws {
        let (hub, owner, profile) = try await context()
        defer { hub.disconnect(profile.id) }
        let initial = try config()
        var continuation: CheckedContinuation<RepoConfig, Never>?
        var writes = 0
        let control = IOSRepoSettingsControl(owner: owner, path: "/repos/calendar", read: { _, _ in
            await withCheckedContinuation { continuation = $0 }
        }, write: { _, _, _ in writes += 1; return initial })
        let loading = Task { await control.load() }
        while continuation == nil { await Task.yield() }
        owner.deactivate()
        continuation?.resume(returning: initial)
        await loading.value
        XCTAssertNil(control.config)
        XCTAssertFalse(control.current)
        await control.select(.full)
        XCTAssertEqual(writes, 0)
    }

    func testDuplicateTapsAndLateSaveAfterDisconnectAreIgnored() async throws {
        let (hub, owner, profile) = try await context()
        defer { hub.disconnect(profile.id) }
        let initial = try config(), updated = try config(["criticEnabled": true])
        var continuation: CheckedContinuation<RepoConfig, Never>?
        var writes = 0
        let control = IOSRepoSettingsControl(owner: owner, path: "/repos/calendar", read: { _, _ in initial },
            write: { _, _, _ in
                writes += 1
                return await withCheckedContinuation { continuation = $0 }
            })
        await control.load()
        let saving = Task { await control.select(.review) }
        while continuation == nil { await Task.yield() }
        await control.select(.full)
        XCTAssertEqual(writes, 1)
        owner.deactivate()
        continuation?.resume(returning: updated)
        await saving.value
        XCTAssertEqual(control.config, initial)
        XCTAssertFalse(control.busy)
        await control.select(.full)
        XCTAssertEqual(writes, 1)
    }

    func testLoadCanRetryAndHintsFollowEffectiveConfig() async throws {
        let (hub, owner, profile) = try await context()
        defer { hub.disconnect(profile.id) }
        let initial = try config(["autoDrainEnabled": true, "sandboxDefaultProfile": "standard", "noPrCi": true])
        var reads = 0
        let control = IOSRepoSettingsControl(owner: owner, path: "/repos/calendar", read: { _, _ in
            reads += 1
            if reads == 1 { throw URLError(.notConnectedToInternet) }
            return initial
        })
        await control.load()
        XCTAssertNil(control.config)
        XCTAssertNotNil(control.error)
        await control.load()
        XCTAssertEqual(control.config, initial)
        XCTAssertNil(control.error)
        XCTAssertEqual(control.hints.count, 2)
    }

    func testSearchFindsOfferedSettingsAcrossSections() {
        typealias Search = IOSRepoSettingsSearch
        XCTAssertTrue(Search.matches("").isEmpty)
        XCTAssertTrue(Search.matches("   ").isEmpty)
        XCTAssertEqual(Search.matches(L.t("automation_coding_cli_label")).map(\.target), [.agentProvider])
        XCTAssertEqual(Search.matches(L.t("reposettings_merge_mode_name").uppercased()).map(\.target), [.mergeMode])
        // A section label finds every setting filed under it, the chain included.
        XCTAssertEqual(Search.matches(L.t("reposettings_section_autonomy")).map(\.target), [.autonomy, .chain])
        // Descriptions match too.
        let description = String(L.t("reposettings_chain_desc").prefix(12))
        XCTAssertTrue(Search.matches(description).map(\.target).contains(.chain))
        XCTAssertTrue(Search.matches(L.t("automation_claudereview_name")).map(\.target).contains(.claudeReviewSkipsCritic))
        XCTAssertTrue(Search.matches("zz-no-such-setting").isEmpty)
        XCTAssertEqual(Set(Search.entries.map(\.target)), Set(Search.Target.allCases))
    }

    func testSecretsAddClearsValueAndValidatesBeforeAnyWrite() async throws {
        let (hub, owner, profile) = try await context()
        defer { hub.disconnect(profile.id) }
        var stored: [RepoSecret] = []
        var writes: [(String, String, String)] = []
        let settings = IOSRepoSettingsControl(owner: owner, path: "/repos/calendar", read: { _, _ in try self.config() })
        let control = IOSRepoSecretsControl(settings: settings, list: { _, path in
            XCTAssertEqual(path, "/repos/calendar"); return stored
        }, put: { _, path, name, value in
            writes.append((path, name, value))
            stored = [RepoSecret(name: name, updatedAt: 1_700_000_000_000, lastInjectedAt: nil)]
        }, delete: { _, _, _ in XCTFail("no delete") })
        await control.load()
        XCTAssertTrue(control.secrets.isEmpty)
        control.name = "1BAD"; control.value = "x"
        await control.add()
        XCTAssertEqual(control.error, L.t("automation_secrets_err_name"))
        control.name = "NPM_TOKEN"; control.value = "\n"
        await control.add()
        XCTAssertEqual(control.error, L.t("automation_secrets_err_value"))
        XCTAssertTrue(writes.isEmpty)
        control.value = "s3cret\n"
        await control.add()
        XCTAssertEqual(writes.map(\.1), ["NPM_TOKEN"])
        XCTAssertEqual(writes.first?.0, "/repos/calendar")
        XCTAssertEqual(control.name, "")
        XCTAssertEqual(control.value, "")
        XCTAssertEqual(control.secrets.map(\.name), ["NPM_TOKEN"])
        XCTAssertEqual(control.notice, L.t("automation_secrets_saved", "NPM_TOKEN"))
        XCTAssertFalse(control.notice?.contains("s3cret") ?? true)
        control.name = "NPM_TOKEN"; control.value = "again"
        await control.add()
        XCTAssertEqual(control.error, L.t("automation_secrets_err_exists"))
        XCTAssertEqual(writes.count, 1)
    }

    func testSecretsReplaceAndDeleteMapRefusalsAndKeepFailedValue() async throws {
        let (hub, owner, profile) = try await context()
        defer { hub.disconnect(profile.id) }
        var stored = [RepoSecret(name: "NPM_TOKEN", updatedAt: 1, lastInjectedAt: 2)]
        var putError: (any Error)? = ShepherdError.badRequest("invalid-value")
        let settings = IOSRepoSettingsControl(owner: owner, path: "/repos/calendar", read: { _, _ in try self.config() })
        let control = IOSRepoSecretsControl(settings: settings, list: { _, _ in stored }, put: { _, _, _, _ in
            if let putError { throw putError }
        }, delete: { _, _, name in stored.removeAll { $0.name == name } })
        await control.load()
        control.openReplace("NPM_TOKEN"); control.replaceValue = "too-long"
        await control.replace("NPM_TOKEN")
        XCTAssertEqual(control.notice, L.t("automation_secrets_err_invalid_value", "NPM_TOKEN"))
        XCTAssertTrue(control.noticeIsError)
        XCTAssertEqual(control.replacing, "NPM_TOKEN")
        XCTAssertEqual(control.replaceValue, "too-long")
        putError = nil
        await control.replace("NPM_TOKEN")
        XCTAssertNil(control.replacing)
        XCTAssertEqual(control.replaceValue, "")
        XCTAssertEqual(IOSRepoSecretsControl.writeError(ShepherdError.forbidden, secret: "A", fallback: "automation_secrets_save_failed"),
                       L.t("automation_secrets_err_scope"))
        XCTAssertEqual(IOSRepoSecretsControl.writeError(ShepherdError.serverFailure(status: 503, message: nil), secret: "A",
                                                        fallback: "automation_secrets_save_failed"),
                       L.t("automation_secrets_err_unavailable"))
        XCTAssertEqual(IOSRepoSecretsControl.writeError(URLError(.timedOut), secret: "A", fallback: "automation_secrets_delete_failed"),
                       L.t("automation_secrets_delete_failed", "A"))
        await control.remove("NPM_TOKEN")
        XCTAssertTrue(control.secrets.isEmpty)
        XCTAssertEqual(control.notice, L.t("automation_secrets_deleted", "NPM_TOKEN"))
    }

    func testSecretsReadOnlyAndDeactivatedRejectWritesAndFailedLoadIsShown() async throws {
        let (hub, owner, profile) = try await context()
        defer { hub.disconnect(profile.id) }
        var writes = 0
        let settings = IOSRepoSettingsControl(owner: owner, path: "/repos/calendar", read: { _, _ in try self.config() })
        let control = IOSRepoSecretsControl(settings: settings, list: { _, _ in throw URLError(.notConnectedToInternet) },
            put: { _, _, _, _ in writes += 1 }, delete: { _, _, _ in writes += 1 })
        await control.load()
        XCTAssertTrue(control.loadFailed)
        owner.liveRequestAudit = ReadOnlyRequestAudit()
        XCTAssertFalse(control.writable)
        control.name = "OK"; control.value = "x"
        await control.add()
        await control.remove("OK")
        owner.liveRequestAudit = nil
        owner.deactivate()
        await control.add()
        XCTAssertEqual(writes, 0)
        XCTAssertEqual(control.value, "x")
    }

    func testSecretMetaNamesUpdateAndInjection() {
        let now = Date(timeIntervalSince1970: 1_700_000_000)
        let never = IOSRepoSecretsSection.meta(RepoSecret(name: "A", updatedAt: 1_700_000_000_000, lastInjectedAt: nil), now: now)
        XCTAssertTrue(never.hasSuffix(L.t("automation_secrets_never_injected")))
        let injected = IOSRepoSecretsSection.meta(RepoSecret(name: "A", updatedAt: 1_699_999_000_000, lastInjectedAt: 1_699_999_900_000), now: now)
        XCTAssertFalse(injected.contains(L.t("automation_secrets_never_injected")))
        XCTAssertEqual(IOSRepoSettingsSearch.matches(L.t("automation_secrets_name")).map(\.target), [.agentSecrets])
    }

    func testStewardDeferRuleIsSearchableAndNamedInTheChangeReview() {
        XCTAssertEqual(IOSRepoSettingsSearch.matches(L.t("automation_claude_ship_steward_defer_name")).map(\.target), [.stewardDefer])
        XCTAssertEqual(IOSRepoSettingsView.fieldName("claudeShipStewardDefer"), L.t("automation_claude_ship_steward_defer_name"))
    }

    func testReviewFeedbackPatchStaysOnOwningRepoAndReadOnlyRetainsConfig() async throws {
        let (hub, owner, profile) = try await context()
        defer { hub.disconnect(profile.id) }
        let initial = try config(["reviewFeedbackMode": "manual", "reviewFeedbackBots": ["claude"]])
        let updated = try config(["reviewFeedbackMode": "always", "reviewFeedbackBots": ["copilot"], "reviewFeedbackResolve": true])
        var writes: [(String, RepoConfigPatch)] = []
        let control = IOSRepoSettingsControl(owner: owner, path: "/repos/review-target", read: { _, _ in initial },
            write: { _, path, patch in writes.append((path, patch)); return updated })
        await control.load()
        let patch = RepoConfigPatch(reviewFeedbackMode: "always", reviewFeedbackBots: ["copilot"], reviewFeedbackResolve: true)
        owner.liveRequestAudit = ReadOnlyRequestAudit()
        await control.save(patch)
        XCTAssertTrue(writes.isEmpty)
        XCTAssertEqual(control.config, initial)
        owner.liveRequestAudit = nil
        await control.save(patch)
        XCTAssertEqual(writes.count, 1)
        XCTAssertEqual(writes.first?.0, "/repos/review-target")
        XCTAssertEqual(writes.first?.1.reviewFeedbackMode, "always")
        XCTAssertEqual(writes.first?.1.reviewFeedbackBots, ["copilot"])
        XCTAssertEqual(writes.first?.1.reviewFeedbackResolve, true)
        XCTAssertEqual(control.config, updated)
    }

    func testBusyReviewBotSaveReportsNoPersistence() async throws {
        let (hub, owner, profile) = try await context()
        defer { hub.disconnect(profile.id) }
        let config = try config(["reviewFeedbackMode": "manual"])
        var response: CheckedContinuation<RepoConfig, Never>?
        var writes = 0
        let control = IOSRepoSettingsControl(owner: owner, path: "/repos/review-target", read: { _, _ in config },
            write: { _, _, _ in
                writes += 1
                return await withCheckedContinuation { response = $0 }
            })
        await control.load()
        let first = Task { await control.save(.init(reviewFeedbackMode: "always")) }
        let deadline = ContinuousClock.now.advanced(by: .seconds(5))
        while response == nil, ContinuousClock.now < deadline { await Task.yield() }
        XCTAssertNotNil(response)
        let saved = await control.save(.init(reviewFeedbackBots: ["claude"]))
        XCTAssertFalse(saved, "A skipped save must not clear the bot editor's draft")
        XCTAssertEqual(writes, 1)
        response?.resume(returning: config)
        let firstSaved = await first.value
        XCTAssertTrue(firstSaved)
    }

    private func context() async throws -> (IOSServerHub, AppModel, ServerProfile) {
        URLProtocol.registerClass(IOSMultiServerFixtureTransport.self)
        let launch = try IOSLaunchEnvironment(configuration: .init(isIsolated: true))
        let hub = IOSServerHub(launch: launch)
        let profile = try hub.catalogue.addRemoteProfile(name: "Repo settings", address: "https://repos-\(UUID().uuidString).multi.fixture.invalid")
        try launch.credentials.save(.init(token: "fixture", tokenId: "fixture"), for: profile.credentialKey)
        IOSMultiServerFixtureTransport.set([], for: profile.baseURL)
        await hub.connect(profile)
        let owner = try XCTUnwrap(hub.models[profile.id])
        // Activation starts the store; these tests inject their reads and writes, so no second bootstrap is needed.
        _ = try XCTUnwrap(owner.store)
        // All writes are injected; production isolated launches retain their audit.
        owner.liveRequestAudit = nil
        return (hub, owner, profile)
    }

    func testClaudeReviewSwitchHidesOnOlderServersAndNamesItsLocks() throws {
        XCTAssertFalse(IOSClaudeReviewSettings.supported(try config()), "An older server omits the field")
        let on = try config(["criticEnabled": true, "claudeReviewSkipsCritic": true])
        XCTAssertTrue(IOSClaudeReviewSettings.supported(on))
        XCTAssertTrue(IOSClaudeReviewSettings.isOn(on))
        XCTAssertNil(IOSClaudeReviewSettings.lockReason(on))
        let criticOff = try config(["criticEnabled": false, "claudeReviewSkipsCritic": true])
        XCTAssertFalse(IOSClaudeReviewSettings.isOn(criticOff), "Only counts while the Critic is on")
        XCTAssertEqual(IOSClaudeReviewSettings.lockReason(criticOff), L.t("automation_claudereview_needs_critic"))
        let lightweight = try config(["criticEnabled": true, "claudeReviewSkipsCritic": true, "repoMode": "lightweight"])
        XCTAssertFalse(IOSClaudeReviewSettings.isOn(lightweight))
        XCTAssertEqual(IOSClaudeReviewSettings.lockReason(lightweight), L.t("automation_lightweight_unavailable"))
        let wedged = try config(["criticEnabled": true, "claudeReviewSkipsCritic": false, "draftMode": true,
            "signoffAuthority": "critic"])
        XCTAssertEqual(IOSClaudeReviewSettings.lockReason(wedged), L.t("automation_claudereview_needs_signoff"))
        let explanation = IOSClaudeReviewSettings.explanation()
        XCTAssertEqual(explanation.sections.count, 4)
        XCTAssertFalse(explanation.sections.contains { $0.label.isEmpty || $0.text.isEmpty })
    }

    func testClaudeReviewWritesOnlyItsFieldAndDraftMovesACriticOnlySignoff() async throws {
        let (hub, owner, profile) = try await context()
        defer { hub.disconnect(profile.id) }
        let initial = try config(["criticEnabled": true, "claudeReviewSkipsCritic": false, "signoffAuthority": "critic"])
        var writes: [RepoConfigPatch] = []
        let control = IOSRepoSettingsControl(owner: owner, path: "/repos/calendar", read: { _, _ in initial },
            write: { _, _, patch in writes.append(patch); return initial })
        await control.load()
        await control.save(.init(claudeReviewSkipsCritic: true))
        func body(_ patch: RepoConfigPatch) throws -> NSDictionary {
            try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(patch)) as? NSDictionary)
        }
        XCTAssertEqual(try body(try XCTUnwrap(writes.first)), ["claudeReviewSkipsCritic": true])

        let replaced = try config(["criticEnabled": true, "claudeReviewSkipsCritic": true, "signoffAuthority": "critic"])
        XCTAssertEqual(try body(IOSClaudeReviewSettings.mergePatch(.draft, config: replaced)),
            ["autoMergeEnabled": false, "draftMode": true, "signoffAuthority": "human"])
        XCTAssertEqual(try body(IOSClaudeReviewSettings.mergePatch(.draft, config: initial)),
            ["autoMergeEnabled": false, "draftMode": true], "Without the switch the sign-off stays")
        XCTAssertEqual(try body(IOSClaudeReviewSettings.mergePatch(.auto, config: replaced)),
            ["autoMergeEnabled": true, "draftMode": false])

        var rules = try XCTUnwrap(try project().rules)
        rules.claudeReviewSkipsCritic = false
        var draft = RepoProjectDraft(rules: rules, leader: nil)
        draft.rules.claudeReviewSkipsCritic = true
        XCTAssertEqual(try draft.changes().map(\.id), ["claudeReviewSkipsCritic"])
        let projectBody = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(draft.patch())) as? NSDictionary)
        XCTAssertEqual(projectBody, ["rules": ["claudeReviewSkipsCritic": true]], "Leaves every other rule alone")
        XCTAssertEqual(IOSRepoSettingsView.fieldName("claudeReviewSkipsCritic"), L.t("automation_claudereview_name"))
    }

    func testMergeCardNamesOnlyTheClaudeCodeReviewWait() throws {
        let session = PreviewData.session(name: "Code review wait", prompt: "Wait for Claude Code Review.")
        func automation(_ code: String, session id: String? = nil) throws -> [Components.Schemas.AutoMergeStatus] {
            let json: [String: Any] = ["repoPath": session.repoPath, "enabled": true, "state": NSNull(), "detail": NSNull(),
                "sessionId": NSNull(), "waiting": [["sessionId": id ?? session.id, "code": code]]]
            return [try JSONDecoder().decode(Components.Schemas.AutoMergeStatus.self,
                from: JSONSerialization.data(withJSONObject: json))]
        }
        let pending = IOSClaudeReviewSettings.mergeWait(try automation("code_review_pending"), session: session)
        XCTAssertEqual(pending?.failed, false)
        XCTAssertEqual(pending?.text, "\(L.t("automergebanner_tip_title")) — \(L.t("automergebanner_code_review_pending"))")
        XCTAssertEqual(IOSClaudeReviewSettings.mergeWait(try automation("code_review_failed"), session: session)?.failed, true)
        XCTAssertNil(IOSClaudeReviewSettings.mergeWait(try automation("critic_pending"), session: session))
        XCTAssertNil(IOSClaudeReviewSettings.mergeWait(try automation("code_review_pending", session: "other"), session: session))
        XCTAssertNil(IOSClaudeReviewSettings.mergeWait([], session: session))
    }

    private func config(_ overrides: [String: Any] = [:]) throws -> RepoConfig {
        var json: [String: Any] = [
            "fieldSources": [String: String](), "repoConfigCommit": NSNull(),
            "criticEnabled": false, "criticAllPrs": false, "criticSmellLensEnabled": false,
            "autoAddressEnabled": false, "autopilotEnabled": false, "planGateEnabled": false,
            "autoDrainEnabled": false, "autoMergeEnabled": false, "buildQueueEnabled": false,
            "draftMode": false, "manualStepsIssueEnabled": false, "preWarmEpicLandingCi": false,
            "epicClaimAutoRelease": false,
            "mergeWithoutCi": false, "epicStacksEnabled": false, "claudeShipStewardDefer": false,
            "sharedBrowserEnabled": false,
            "claudeAiConnectorsEnabled": false, "hidden": false, "pinned": false,
            "signoffAuthority": "either", "maxAuto": 1, "autoLabel": "shepherd", "usageCeilingPct": 90,
            "sandboxProfile": "inherit", "defaultModel": "inherit", "defaultEffort": "inherit",
            "egressExtraHosts": [String](), "browserAllowedHosts": [String](), "repoMode": "github", "previewOpenMode": "ask",
        ]
        json.merge(overrides) { $1 }
        return try JSONDecoder().decode(RepoConfig.self, from: JSONSerialization.data(withJSONObject: json))
    }
}
