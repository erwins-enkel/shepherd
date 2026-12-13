import Foundation
import ShepherdKit
import SwiftUI
import Testing
@testable import ShepherdAppCore

extension CoreSeamTests {
@MainActor @Suite struct ComposeModelTests {

    private static func providerDiagnostics(claude: String = "ok", codex: String? = "ok") throws -> DiagnosticsSnapshot {
        var checks = [["id": "claude", "state": claude, "hintKey": "fixture"]]
        if let codex { checks.append(["id": "codex", "state": codex, "hintKey": "fixture"]) }
        let data = try JSONSerialization.data(withJSONObject: ["checks": checks, "generatedAt": 0, "overall": "ok"])
        return try JSONDecoder().decode(DiagnosticsSnapshot.self, from: data)
    }

    @Test func capacityPreselectionMatchesTheWebDialog() throws {
        let ready = try Self.providerDiagnostics()
        #expect(ComposeRunConfig.capacitySuggestedProvider(defaultProvider: .claude, diagnostics: ready, holdLikely: true) == .codex)
        #expect(ComposeRunConfig.capacitySuggestedProvider(defaultProvider: .claude, diagnostics: ready, holdLikely: false) == .claude)
        #expect(ComposeRunConfig.capacitySuggestedProvider(defaultProvider: .codex, diagnostics: ready, holdLikely: true) == .codex)
        #expect(ComposeRunConfig.capacitySuggestedProvider(defaultProvider: .codex, diagnostics: nil, holdLikely: false) == .codex)
        #expect(ComposeRunConfig.capacitySuggestedProvider(defaultProvider: .claude, diagnostics: nil, holdLikely: true) == .claude)
        #expect(ComposeRunConfig.capacitySuggestedProvider(defaultProvider: .claude,
            diagnostics: try Self.providerDiagnostics(codex: nil), holdLikely: true) == .claude)
        for state in ["optional", "installed", "warning", "error"] {
            #expect(ComposeRunConfig.capacitySuggestedProvider(defaultProvider: .claude,
                diagnostics: try Self.providerDiagnostics(claude: state), holdLikely: true) == .claude)
            #expect(ComposeRunConfig.capacitySuggestedProvider(defaultProvider: .claude,
                diagnostics: try Self.providerDiagnostics(codex: state), holdLikely: true) == .claude)
        }
    }

    @Test func capacityPreselectionUsesTheWebHoldThresholdAndRawWindows() throws {
        var settings = ShepherdKit.Settings(repoRoot: "/repo", repoRootDisplay: "repo", firstRunPending: false,
            defaultModel: "opus", defaultEffort: "default", defaultAgentProvider: .claude,
            authMode: .subscription, operatorLanguage: .en)
        let ready = try Self.providerDiagnostics()
        let cases: [(Double?, Double?, Bool, Double, AgentProvider)] = [
            (79.9, 20, true, 80, .claude), (80, 20, true, 80, .codex), (80.1, 20, true, 80, .codex),
            (20, 80, true, 80, .codex), (90, 90, false, 80, .claude),
            (85, 20, true, 90, .claude), (90, 20, true, 90, .codex), (nil, nil, true, 80, .claude)
        ]
        for (session, week, enabled, threshold, expected) in cases {
            settings.usageHoldEnabled = enabled; settings.usageHoldPct = threshold
            let limits = UsageLimits(session5h: session.map { .init(pct: $0, resetAt: 0) },
                week: week.map { .init(pct: $0, resetAt: 0) }, perModelWeek: [], credits: nil,
                stale: true, calibratedAt: nil, subscriptionOnly: false)
            #expect(ComposeRunConfig.capacitySuggestedProvider(defaultProvider: .claude, diagnostics: ready,
                holdLikely: ComposeReadiness.holdLikely(limits: limits, settings: settings)) == expected)
        }
        settings.usageHoldEnabled = true; settings.usageHoldPct = nil
        #expect(ComposeReadiness.holdLikely(limits: nil, settings: settings) == false)
        let observedOnly = try JSONDecoder().decode(UsageLimits.self, from: Data(#"{"session5h":null,"week":null,"perModelWeek":[],"credits":null,"stale":false,"calibratedAt":null,"subscriptionOnly":false,"observed":{"session5h":null,"week":{"pct":100,"resetAt":0,"scrapedAt":0}}}"#.utf8))
        #expect(ComposeReadiness.holdLikely(limits: observedOnly, settings: settings) == false)
    }

    @Test func initialProviderSeedsItsModelAndSurvivesSettingsReconciliation() throws {
        let model = Self.composer(runDefaults: .init(provider: .claude, claudeModel: "opus", codexModel: "gpt-5.5", effort: "max"),
                                  initialProvider: .codex)
        defer { model.teardown() }
        model.repoPath = "/repo"; model.prompt = "Add tests"
        let request = try #require(model.createRequest(baseBranch: "main"))
        #expect(request.agentProvider == .codex)
        #expect(request.model == "gpt-5.5")
        #expect(request.effort == nil)
        model.runDefaults = .init(provider: .claude, claudeModel: "sonnet", codexModel: "gpt-6-astra", effort: "ultra")
        #expect(model.provider == .codex)
        #expect(model.model == "gpt-6-astra")
        #expect(model.effort == "ultra")
        model.selectProviderManually(.claude); model.model = "sonnet"; model.effort = "high"
        model.runDefaults = .init(provider: .codex, claudeModel: "opus", codexModel: "gpt-5.5")
        #expect(model.provider == .claude)
        #expect(model.model == "sonnet")
        #expect(model.effort == "high")
    }

    @Test func bootstrapDefaultsUpdateUntouchedRunPickers() {
        let model = Self.composer()
        defer { model.teardown() }
        model.runDefaults = .init(provider: .codex, claudeModel: "opus", codexModel: "gpt-6-astra", effort: "ultra")
        #expect(model.provider == .codex)
        #expect(model.model == "gpt-6-astra")
        #expect(model.effort == "ultra")
    }

    @Test func bootstrapDefaultsPreserveExplicitRunChoices() {
        let model = Self.composer()
        defer { model.teardown() }
        model.selectProviderManually(.claude)
        model.model = "sonnet"
        model.effort = "high"
        model.runDefaults = .init(provider: .codex, claudeModel: "opus", codexModel: "gpt-6-astra", effort: "ultra")
        #expect(model.provider == .claude)
        #expect(model.model == "sonnet")
        #expect(model.effort == "high")
    }

    @Test func preselectedProviderResolvesEpicThenRepoThenGlobal() {
        #expect(ComposeRunConfig.preselectProvider(epic: nil, repo: nil, global: .claude) == .claude)
        #expect(ComposeRunConfig.preselectProvider(epic: nil, repo: .codex, global: .claude) == .codex)
        #expect(ComposeRunConfig.preselectProvider(epic: .claude, repo: .codex, global: .codex) == .claude)
        #expect(ComposeRunConfig.repoPinnedProvider("inherit") == nil)
        #expect(ComposeRunConfig.repoPinnedProvider(nil) == nil)
        #expect(ComposeRunConfig.repoPinnedProvider("codex") == .codex)
    }

    @Test func repoCliPreselectsUntilPickedAndReseedsOnRepoSwitch() {
        let model = Self.composer(runDefaults: .init(provider: .claude, claudeModel: "opus", codexModel: "gpt-6-astra", effort: "high"))
        defer { model.teardown() }
        model.repoPath = "/codex-repo"
        model.applyRepoProviderDefault(stored: "codex")
        #expect(model.provider == .codex)
        #expect(model.model == "gpt-6-astra")
        #expect(model.effort == "high")
        #expect(model.showsRepoDefaultProvider)
        model.repoPath = "/inherit-repo"
        #expect(model.provider == .claude)
        #expect(model.model == "opus")
        model.applyRepoProviderDefault(stored: "inherit")
        #expect(model.provider == .claude)
        #expect(!model.showsRepoDefaultProvider)
        model.repoPath = "/codex-repo"
        model.applyRepoProviderDefault(stored: "codex")
        model.selectProviderManually(.claude)
        #expect(!model.showsRepoDefaultProvider)
        model.repoPath = "/other-codex-repo"
        model.applyRepoProviderDefault(stored: "codex")
        #expect(model.provider == .claude)
    }

    @Test func epicCliWinsOverRepoCli() {
        let model = Self.composer(runDefaults: .init(provider: .claude, codexModel: "gpt-6-astra"))
        defer { model.teardown() }
        model.epicProvider = .claude
        model.repoPath = "/codex-repo"
        model.applyRepoProviderDefault(stored: "codex")
        #expect(model.provider == .claude)
        #expect(!model.showsRepoDefaultProvider)
        model.epicProvider = nil
        #expect(model.provider == .codex)
        #expect(model.model == "gpt-6-astra")
    }

    @Test func replacementRefreshesAnAlreadyPopulatedStore() async throws {
        var original = PreviewData.session(id: "replace-existing")
        original.agentProvider = .claude
        original.model = "opus"
        original.effort = "high"
        original.readyToMerge = true
        var replacement = original
        replacement.agentProvider = .codex
        replacement.model = "gpt-6-astra"
        replacement.effort = "ultra"
        replacement.readyToMerge = false
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [ComposeReplacementProtocol.self]
        configuration.httpAdditionalHeaders = ["X-Compose-Fixture": try JSONEncoder().encode(replacement).base64EncodedString()]
        let transport = URLSession(configuration: configuration)
        defer { transport.invalidateAndCancel() }
        let client = try ShepherdClient(profile: .init(name: "fixture", baseURL: URL(string: "https://compose.invalid")!,
            mode: .remote), credentials: InMemoryCredentialStore(), urlSession: transport)
        let store = SessionStore(client: client)
        defer { store.stop() }
        store.apply(.sessionNew(original))
        #expect(store.session(id: original.id)?.agentProvider == .claude)
        let actions = ComposeActions(provider: .codex)
        defer { actions.teardown() }
        var selected: String?
        let success = await actions.replace(id: original.id,
            choice: .init(agentProvider: .codex, model: "gpt-6-astra", effort: "ultra"), store: store,
            select: { selected = $0.id }, isCurrent: { true })
        #expect(success)
        #expect(selected == original.id)
        #expect(store.sessions.count == 1)
        let updated = try #require(store.session(id: original.id))
        #expect(updated.agentProvider == .codex)
        #expect(updated.model == "gpt-6-astra")
        #expect(updated.effort == "ultra")
        #expect(!updated.readyToMerge)
    }

    /// #3998: a transport failure keeps the replace request's ID so confirming the same choice
    /// again retries the same handoff; a server answer settles it, a different choice is new.
    @Test func replaceRetriesTheSameChoiceWithItsRequestIDUntilTheServerAnswers() async throws {
        let actions = ComposeActions(provider: .codex)
        defer { actions.teardown() }
        func attempt(_ id: String, _ choice: ComposeReplaceRequest, failing error: ShepherdError) async -> String? {
            var sent: String?
            _ = await actions.replace(id: id, choice: choice, operation: { _, request in
                sent = request.requestId
                throw error
            }, select: { _ in }, isCurrent: { true })
            return sent
        }
        let offline = ShepherdError.transport("offline")
        let held = ShepherdError.conflict(code: "handoff_in_progress", message: "held")
        let codex = ComposeReplaceRequest(agentProvider: .codex, model: "gpt-6-astra", handoffMode: .resume)
        let first = try #require(await attempt("rid-a", codex, failing: offline))
        #expect(await attempt("rid-a", codex, failing: offline) == first)
        let other = await attempt("rid-a", .init(agentProvider: .claude, handoffMode: .resume), failing: offline)
        #expect(other != nil && other != first)
        // The newest choice is the one retained; going back to the first is a new action.
        let back = await attempt("rid-a", codex, failing: offline)
        #expect(back != nil && back != first && back != other)
        // A server answer (409 held handoff) settles it: the next confirmation is a new request.
        let answered = try #require(await attempt("rid-b", codex, failing: held))
        let after = await attempt("rid-b", codex, failing: offline)
        #expect(after != nil && after != answered)
        // An explicit ID is never replaced.
        var explicit = codex; explicit.requestId = "operator-chosen"
        #expect(await attempt("rid-c", explicit, failing: offline) == "operator-chosen")
    }

    private static func closeHeldStore(_ mode: String) throws -> (SessionStore, URLSession) {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [ComposeCloseHeldProtocol.self]
        configuration.httpAdditionalHeaders = ["X-Close-Fixture": mode]
        let transport = URLSession(configuration: configuration)
        let client = try ShepherdClient(profile: .init(name: "fixture", baseURL: URL(string: "https://close.invalid")!,
            mode: .remote), credentials: InMemoryCredentialStore(), urlSession: transport)
        let store = SessionStore(client: client)
        store.apply(.sessionNew(PreviewData.session(id: "held-close")))
        return (store, transport)
    }

    @Test func heldCloseArchivesAtOnceOnlyWithNothingToReap() async throws {
        let cases: [(mode: String, asks: Bool)] = [("empty", false), ("leftovers", true), ("probe-fails", true)]
        for (mode, asks) in cases {
            let (store, transport) = try Self.closeHeldStore(mode)
            defer { transport.invalidateAndCancel(); store.stop() }
            let session = try #require(store.session(id: "held-close"))
            let command = SessionCommandState()
            let opens = await ComposeActions.closeHeld(session, store: store, command: command, isCurrent: { true })
            #expect(opens == asks, "\(mode)")
            #expect((store.session(id: session.id) == nil) == !asks, "\(mode)")
            #expect(command.message == nil, "\(mode)")
            #expect(!command.busy, "\(mode)")
        }
    }

    @Test func heldCloseArchiveFailureKeepsTheSessionAndExplains() async throws {
        let (store, transport) = try Self.closeHeldStore("archive-fails")
        defer { transport.invalidateAndCancel(); store.stop() }
        let session = try #require(store.session(id: "held-close"))
        let command = SessionCommandState()
        #expect(await ComposeActions.closeHeld(session, store: store, command: command, isCurrent: { true }) == false)
        #expect(store.session(id: session.id) != nil)
        #expect(command.message == L.t("native_archive_failed",
            ShepherdErrorCopy.message(ShepherdError.upstreamFailure(code: nil, message: "teardown failed"))))
    }

    @Test func heldCloseOpensNoSheetForASessionTheOperatorLeft() async throws {
        let (store, transport) = try Self.closeHeldStore("leftovers")
        defer { transport.invalidateAndCancel(); store.stop() }
        let session = try #require(store.session(id: "held-close"))
        let command = SessionCommandState()
        #expect(await ComposeActions.closeHeld(session, store: store, command: command, isCurrent: { false }) == false)
        #expect(store.session(id: session.id) != nil)
        #expect(command.message == nil)
    }

    @Test func recommendationDropsCompletionOnSessionSwitchBeforeDisappearance() async throws {
        let actions = ComposeActions(provider: .claude)
        defer { actions.teardown() }
        var selectedID: String? = "original"
        var pending: CheckedContinuation<String, Never>?
        let task = Task { await actions.run(operation: {
            await withCheckedContinuation { pending = $0 }
        }, apply: { actions.recommendation = $0 }, isCurrent: {
            ComposeActions.matchesSelection(sessionID: "original", selectedID: selectedID)
        }) }
        try await eventually { pending != nil }
        selectedID = "other"
        pending?.resume(returning: "Stale recommendation")
        #expect(await task.value == false)
        #expect(actions.recommendation == nil)
        #expect(ComposeActions.matchesSelection(sessionID: nil, selectedID: "other"))
        #expect(!ComposeActions.matchesSelection(sessionID: "original", selectedID: nil))
    }

    @Test func actionSelectionResetsAcrossProvidersAndKeepsHandoff() {
        let actions = ComposeActions(provider: .codex)
        actions.model = "gpt-6-astra"; actions.effort = "ultra"
        actions.handoff = .summarize
        #expect(actions.variantRequest.model == "gpt-6-astra")
        #expect(actions.variantRequest.effort == "ultra")
        actions.provider = .claude
        #expect(actions.model == "default")
        #expect(actions.effort == "default")
        #expect(actions.replaceRequest.handoffMode == .summarize)
        #expect(actions.replaceRequest.model == nil)
    }

    @Test func actionCompletionCannotEscapeItsPresentationOrRunTwice() async throws {
        let actions = ComposeActions(provider: .claude)
        var pending: CheckedContinuation<String, Never>?
        var results: [String] = []
        let task = Task { await actions.run(operation: {
            await withCheckedContinuation { pending = $0 }
        }, apply: { results.append($0) }, isCurrent: { true }) }
        try await eventually { pending != nil }
        #expect(actions.busy)
        let duplicate = await actions.run(operation: { "duplicate" }, apply: { results.append($0) }, isCurrent: { true })
        #expect(!duplicate)
        actions.teardown()
        pending?.resume(returning: "late")
        #expect(await task.value == false)
        #expect(results.isEmpty)
        let stale = await actions.run(operation: { "stale" }, apply: { results.append($0) }, isCurrent: { false })
        #expect(!stale)
        #expect(results.isEmpty)
    }

    @Test func actionDropsCompletionAfterServerSwitchWithoutTeardown() async throws {
        let actions = ComposeActions(provider: .claude)
        var current = true
        var pending: CheckedContinuation<String, Never>?
        var applied = false
        let task = Task { await actions.run(operation: {
            await withCheckedContinuation { pending = $0 }
        }, apply: { _ in applied = true }, isCurrent: { current }) }
        try await eventually { pending != nil }
        current = false
        pending?.resume(returning: "other server")
        #expect(await task.value == false)
        #expect(!applied)
        #expect(!actions.busy)
    }

    @Test func actionFailuresAreRetryableAndSteersRequireAVisiblePlacement() async {
        let actions = ComposeActions(provider: .claude)
        _ = await actions.run(operation: { throw ComposeRecommendationError.failed("no-history") }, apply: { (_: String) in }, isCurrent: { true })
        #expect(actions.error == L.t("recommend_err_no_history"))
        #expect(!actions.busy)
        actions.steers = [.init(id: "s", label: "Test", text: "Run tests", inSteerBar: false, onIssues: false)]
        #expect(!actions.canSaveSteers)
        actions.steers[0].inSteerBar = true
        #expect(actions.canSaveSteers)
        let ok = await actions.run(operation: { "ready" }, apply: { actions.recommendation = $0 }, isCurrent: { true })
        #expect(ok)
        #expect(actions.error == nil)
        #expect(actions.recommendation == "ready")
    }

    @Test func issueSearchIsScopedToTheSelectedRepository() {
        let model = Self.composer()
        defer { model.teardown() }
        model.repoPath = "/first"
        model.issueQuery = "old issue"
        model.repoPath = "/first"
        #expect(model.issueQuery == "old issue")
        model.repoPath = "/second"
        #expect(model.issueQuery.isEmpty)
    }

    static func composer(attachments: AttachmentModel? = nil, shaping: ShapeRoundModel? = nil, coaching: PromptCoachModel? = nil,
                         runDefaults: ComposeRunConfig.Defaults = .init(), initialProvider: AgentProvider? = nil) -> ComposeModel {
        ComposeModel(defaults: UserDefaults(suiteName: "ComposeModeTests.\(UUID())")!,
                     repoBranches: RepoBranchModel(
                        loadBranches: { _ in .init(branches: []) },
                        loadStatus: { _, _ in .init(behind: 0, ahead: 0, diverged: false, hasUpstream: false, localExists: false) },
                        repair: { _, branch in .init(branch: branch) }),
                     loadIssues: { _ in .init(issues: []) }, loadCommands: { _, _ in .init(commands: []) },
                     loadEpics: { _ in .init(epics: [], subIssues: []) }, attachments: attachments, shaping: shaping, coaching: coaching,
                     runDefaults: runDefaults, initialProvider: initialProvider)
    }

    @Test func uploadReportsPartialBytesAndResetsForANewBatch() async throws {
        var pending: [CheckedContinuation<String, any Error>] = []
        var reports: [AttachmentModel.Progress] = []
        let uploads = AttachmentModel(uploadWithProgress: { _, _, report in
            reports.append(report)
            return try await withCheckedThrowingContinuation { pending.append($0) }
        })
        defer { uploads.teardown() }
        uploads.addFiles([.init(name: "first", data: Data(repeating: 1, count: 999))])
        try await eventually { pending.count == 1 }
        await reports[0](333)
        #expect(uploads.progressPercent == 33)
        pending[0].resume(returning: "/first")
        try await eventually { !uploads.uploading }
        uploads.addFiles([.init(name: "second", data: Data([1]))])
        #expect(uploads.progressPercent == 0)
        try await eventually { pending.count == 2 }
        await reports[0](999) // A late callback cannot advance the new transfer.
        #expect(uploads.progressPercent == 0)
        await reports[1](1)
        #expect(uploads.progressPercent == 99)
        pending[1].resume(returning: "/second")
        try await eventually { !uploads.uploading }
        #expect(uploads.progressPercent == 100)
    }

    @Test func oversizedFileIsRejectedBeforeOpeningOrReading() throws {
        var reads = 0
        #expect(throws: AttachmentModel.FileError.tooLarge) {
            try AttachmentModel.readBounded(size: AttachmentModel.maximumFileBytes + 1) { _ in
                reads += 1
                return Data([1])
            }
        }
        #expect(reads == 0)
    }

    @Test func boundedReadRejectsGrowthWithoutAllocatingALimitSizedFixture() throws {
        var remaining = 12
        var largestRequest = 0
        #expect(throws: AttachmentModel.FileError.tooLarge) {
            try AttachmentModel.readBounded(size: 2, limit: 8) { count in
                largestRequest = max(largestRequest, count)
                let count = min(count, remaining)
                remaining -= count
                return Data(repeating: 1, count: count)
            }
        }
        #expect(largestRequest <= 9)
        #expect(remaining == 3)
    }

    @Test func sparseOversizedURLFailsTheAttributeCheck() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        FileManager.default.createFile(atPath: url.path, contents: nil)
        defer { try? FileManager.default.removeItem(at: url) }
        let handle = try FileHandle(forWritingTo: url)
        try handle.truncate(atOffset: UInt64(AttachmentModel.maximumFileBytes + 1))
        try handle.close()
        #expect(throws: AttachmentModel.FileError.tooLarge) { try AttachmentModel.readFile(url) }
    }

    @Test func upload401InvalidatesWithoutASettingsRoundTrip() async throws {
        let credentials = InMemoryCredentialStore()
        try credentials.save(.init(token: "rejected-token", tokenId: "rejected"), for: "upload")
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [ComposeUploadProtocol.self]
        let session = URLSession(configuration: configuration)
        defer { session.invalidateAndCancel() }
        let client = try ShepherdClient(profile: .init(name: "upload", baseURL: URL(string: "http://localhost")!,
                                                       mode: .local, credentialKey: "upload"),
                                        credentials: credentials, urlSession: session)
        let login = Box(false)
        let watcher = Task { for await _ in client.needsLogin { login.value = true; return } }
        defer { watcher.cancel() }
        let uploads = AttachmentModel(client: client)
        defer { uploads.teardown() }
        uploads.addFiles([.init(name: "empty", data: Data())])
        try await eventually { !uploads.uploading }
        #expect(uploads.rows.first?.state == .failed)
        #expect(try credentials.load(for: "upload") == nil)
        try await eventually { login.value }
    }

    @Test func attachmentsDrainSeriallyWithWeightedProgressAndPairedPayload() async throws {
        var calls: [String] = []
        var pending: [CheckedContinuation<String, any Error>] = []
        let uploads = AttachmentModel(upload: { _, name in
            calls.append(name)
            return try await withCheckedThrowingContinuation { pending.append($0) }
        })
        let m = Self.composer(attachments: uploads)
        defer { m.teardown() }
        m.repoPath = "/repo"; m.prompt = "Do work"
        uploads.addFiles([.init(name: "large.txt", data: Data(repeating: 1, count: 999)),
                          .init(name: "small.txt", data: Data([2]))])
        #expect(m.readinessBlocker == "uploading")
        #expect(m.createRequest(baseBranch: "main") == nil)
        try await eventually { pending.count == 1 }
        #expect(calls == ["large.txt"])
        pending[0].resume(returning: "/staged/large")
        try await eventually { pending.count == 2 }
        #expect(uploads.progressPercent == 99)
        #expect(m.createRequest(baseBranch: "main") == nil)
        pending[1].resume(returning: "/staged/small")
        try await eventually { !uploads.hasOutstandingUploads }
        #expect(uploads.progressPercent == 100)
        let request = try #require(m.createRequest(baseBranch: "main"))
        #expect(request.images == ["/staged/large", "/staged/small"])
        #expect(request.attachmentNames == ["large.txt", "small.txt"])
        uploads.remove(uploads.rows[0].id)
        let reduced = try #require(m.createRequest(baseBranch: "main"))
        #expect(reduced.images == ["/staged/small"])
        #expect(reduced.attachmentNames == ["small.txt"])
    }

    @Test func failedUploadKeepsItsRowBlocksSubmitAndRetriesInline() async throws {
        var attempts = 0
        let uploads = AttachmentModel(upload: { _, _ in
            attempts += 1
            if attempts == 1 { throw ShepherdError.badRequest("try again") }
            return "/staged/retried"
        })
        let m = Self.composer(attachments: uploads)
        defer { m.teardown() }
        m.repoPath = "/repo"; m.prompt = "Do work"
        uploads.addFiles([.init(name: "retry.txt", data: Data([1]))])
        try await eventually { uploads.rows.first?.error != nil }
        let id = try #require(uploads.rows.first?.id)
        #expect(uploads.rows.count == 1 && uploads.hasOutstandingUploads)
        #expect(!uploads.inFlight && uploads.hasFailedUploads)
        #expect(m.readinessBlocker == "upload_failed")
        #expect(m.readiness().copy == L.t("newtask_readiness_upload_failed"))
        #expect(uploads.status?.phase == .failed)
        #expect(uploads.status?.line == L.t("newtask_readiness_upload_failed"))
        #expect(m.createRequest(baseBranch: "main") == nil)
        uploads.retry(id); uploads.retry(id)
        try await eventually { !uploads.hasOutstandingUploads }
        #expect(attempts == 2 && uploads.rows.first?.id == id)
        #expect(uploads.rows.first?.error == nil)
        #expect(uploads.status == nil)
        #expect(m.createRequest(baseBranch: "main")?.attachmentNames == ["retry.txt"])
    }

    @Test func statusCountsFilesPercentAndEstimatesFromTheBatchRate() async throws {
        let now = Box(Date(timeIntervalSince1970: 0))
        var pending: [CheckedContinuation<String, any Error>] = []
        var reports: [AttachmentModel.Progress] = []
        let uploads = AttachmentModel(uploadWithProgress: { _, _, report in
            reports.append(report)
            return try await withCheckedThrowingContinuation { pending.append($0) }
        }, clock: { now.value })
        defer { uploads.teardown() }
        uploads.addFiles([.init(name: "a", data: Data(repeating: 1, count: 100)),
                          .init(name: "b", data: Data(repeating: 1, count: 300))])
        try await eventually { pending.count == 1 }
        #expect(uploads.status == UploadStatus(phase: .transferring, current: 1, total: 2, percent: 0))
        await reports[0](100)
        #expect(uploads.status?.percent == 25 && uploads.status?.remainingSeconds == nil)
        #expect(uploads.status?.line == "\(L.t("newtask_upload_file_count", "1", "2")) · "
            + "\(L.t("newtask_upload_percent", "25")) · \(L.t("newtask_upload_eta_calculating"))")
        now.value = Date(timeIntervalSince1970: 2)
        #expect(uploads.status?.remainingSeconds == 6)
        #expect(uploads.status?.line.hasSuffix(L.t("newtask_upload_eta", "00:06")) == true)
        pending[0].resume(returning: "/a")
        try await eventually { pending.count == 2 }
        #expect(uploads.status?.current == 2)
        await reports[1](300)
        #expect(uploads.status?.phase == .finishing)
        #expect(uploads.status?.line == "\(L.t("newtask_upload_file_count", "2", "2")) · \(L.t("newtask_upload_finishing"))")
        pending[1].resume(returning: "/b")
        try await eventually { !uploads.inFlight }
        #expect(uploads.status == nil)
    }

    @Test func remainingTimeReadsLikeTheWebFooter() {
        #expect(UploadStatus.clock(6) == "00:06")
        #expect(UploadStatus.clock(3_725) == "1h 02m")
        #expect(UploadStatus.clock(90_000) == "1d 01h")
    }

    @Test func photoImportReadsAsPreparingAndCountsAsInFlight() throws {
        let uploads = AttachmentModel(upload: { _, _ in "/staged" })
        let m = Self.composer(attachments: uploads)
        defer { m.teardown() }
        m.repoPath = "/repo"; m.prompt = "Do work"
        let stamp = try #require(uploads.beginImport())
        #expect(uploads.inFlight && uploads.status?.phase == .preparing)
        #expect(uploads.status?.line == L.t("native_compose_upload_preparing"))
        #expect(m.readinessBlocker == "uploading" && m.readiness().canQueue)
        uploads.finishImport(nil, error: "cancelled", generation: stamp)
        #expect(!uploads.inFlight && uploads.status == nil && m.readiness().canSubmit)
    }

    @Test func aFailedImportKeepsItsErrorUntilTheNextPick() async throws {
        let uploads = AttachmentModel(upload: { _, name in "/\(name)" })
        defer { uploads.teardown() }
        let stamps = try (0..<3).map { _ in try #require(uploads.beginImport()) }
        #expect(uploads.inFlight && uploads.status?.phase == .preparing)
        uploads.finishImport(nil, error: "boom", generation: stamps[0])
        uploads.finishImport(.init(name: "b", data: Data([2])), error: nil, generation: stamps[1])
        uploads.finishImport(.init(name: "c", data: Data([3])), error: nil, generation: stamps[2])
        #expect(uploads.importError == "boom")
        #expect(uploads.rows.map(\.file.name) == ["b", "c"])
        await uploads.settled()
        #expect(!uploads.inFlight && uploads.importError == "boom")
        _ = try #require(uploads.beginImport())
        #expect(uploads.importError == nil)
    }

    @Test func settledWaitsForTheDrainAnImportOrTeardown() async throws {
        var pending: CheckedContinuation<String, any Error>?
        let uploads = AttachmentModel(upload: { _, _ in try await withCheckedThrowingContinuation { pending = $0 } })
        await uploads.settled()
        uploads.addFiles([.init(name: "a", data: Data([1]))])
        let done = Box(false)
        let drained = Task { await uploads.settled(); done.value = true }
        try await eventually { pending != nil }
        #expect(!done.value)
        pending?.resume(returning: "/a")
        await drained.value
        #expect(done.value && !uploads.inFlight)

        let stamp = try #require(uploads.beginImport())
        let imported = Task { await uploads.settled() }
        for _ in 0..<20 { await Task.yield() }
        uploads.finishImport(nil, error: "cancelled", generation: stamp)
        await imported.value

        pending = nil
        uploads.addFiles([.init(name: "b", data: Data([2]))])
        try await eventually { pending != nil }
        let torn = Task { await uploads.settled() }
        for _ in 0..<20 { await Task.yield() }
        uploads.teardown()
        await torn.value
        pending?.resume(returning: "/late")
    }

    @Test func keepAliveSpansEachDrainExactlyOnce() async throws {
        var pending: CheckedContinuation<String, any Error>?
        let uploads = AttachmentModel(upload: { _, _ in try await withCheckedThrowingContinuation { pending = $0 } })
        let begun = Box(0), released = Box(0)
        uploads.keepAlive = { begun.value += 1; return { released.value += 1 } }
        uploads.addFiles([.init(name: "a", data: Data([1]))])
        uploads.addFiles([.init(name: "b", data: Data([2]))])
        #expect(begun.value == 1 && released.value == 0)
        try await eventually { pending != nil }
        pending?.resume(returning: "/a"); pending = nil
        try await eventually { pending != nil }
        pending?.resume(returning: "/b"); pending = nil
        try await eventually { !uploads.inFlight }
        #expect(begun.value == 1 && released.value == 1)
        uploads.addFiles([.init(name: "c", data: Data([3]))])
        try await eventually { pending != nil }
        #expect(begun.value == 2 && released.value == 1)
        uploads.teardown()
        #expect(released.value == 2)
        pending?.resume(returning: "/late")
        for _ in 0..<20 { await Task.yield() }
        #expect(released.value == 2)
    }

    @Test func retryFailedRequeuesEveryFailedRow() async throws {
        var failing = true
        let uploads = AttachmentModel(upload: { _, name in
            if failing { throw ShepherdError.badRequest("nope") }
            return "/staged/\(name)"
        })
        defer { uploads.teardown() }
        uploads.addFiles([.init(name: "a", data: Data([1])), .init(name: "b", data: Data([2]))])
        try await eventually { uploads.rows.allSatisfy { $0.state == .failed } && !uploads.inFlight }
        failing = false
        uploads.retryFailed()
        try await eventually { !uploads.hasOutstandingUploads }
        #expect(uploads.rows.map(\.path) == ["/staged/a", "/staged/b"])
    }

    @Test func removalAndTeardownFenceLateUploadsAndStopTheQueue() async throws {
        var pending: CheckedContinuation<String, any Error>?
        var calls = 0
        let uploads = AttachmentModel(upload: { _, _ in
            calls += 1
            return try await withCheckedThrowingContinuation { pending = $0 }
        })
        uploads.addFiles([.init(name: "first", data: Data()), .init(name: "second", data: Data())])
        try await eventually { pending != nil }
        #expect(uploads.progressPercent < 100)
        uploads.remove(uploads.rows[0].id)
        uploads.teardown()
        pending?.resume(returning: "/staged/late")
        for _ in 0..<20 { await Task.yield() }
        #expect(calls == 1 && uploads.rows.isEmpty)
        uploads.addFiles([.init(name: "after close", data: Data())])
        #expect(uploads.rows.isEmpty)
    }

    @Test func progressWeightsBytesAndWaitsForZeroByteFiles() async throws {
        var pending: [CheckedContinuation<String, any Error>] = []
        let uploads = AttachmentModel(upload: { _, _ in
            try await withCheckedThrowingContinuation { pending.append($0) }
        })
        defer { uploads.teardown() }
        uploads.addFiles([.init(name: "a", data: Data(repeating: 1, count: 37)),
                          .init(name: "b", data: Data(repeating: 1, count: 63)),
                          .init(name: "empty", data: Data())])
        try await eventually { pending.count == 1 }
        pending[0].resume(returning: "/a")
        try await eventually { pending.count == 2 }
        #expect(uploads.progressPercent == 37)
        pending[1].resume(returning: "/b")
        try await eventually { pending.count == 3 }
        #expect(uploads.progressPercent == 99 && uploads.hasOutstandingUploads)
        pending[2].resume(returning: "/empty")
        try await eventually { !uploads.hasOutstandingUploads }
        #expect(uploads.progressPercent == 100)
    }

    @Test func unreadableFilesStayRetryableAndLatePasteCannotResurrectClosedComposer() async throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("compose-\(UUID()).txt")
        defer { try? FileManager.default.removeItem(at: url) }
        let uploads = AttachmentModel(upload: { _, _ in "/staged/recovered" })
        uploads.addFiles([url])
        try await eventually { uploads.rows.first?.error != nil }
        let id = try #require(uploads.rows.first?.id)
        #expect(uploads.hasOutstandingUploads)
        try Data("recovered".utf8).write(to: url)
        uploads.retry(id)
        try await eventually { !uploads.hasOutstandingUploads }
        #expect(uploads.rows.first?.path == "/staged/recovered")
        let generation = try #require(uploads.beginImport())
        uploads.teardown()
        uploads.finishImport(.init(name: "late", data: Data()), error: nil, generation: generation)
        #expect(uploads.rows.isEmpty && !uploads.hasOutstandingUploads)
    }

    @Test func modeIsDerivedWithResearchThenEpicThenPlainPrecedence() {
        let m = Self.composer()
        defer { m.teardown() }
        for research in [false, true] {
            for epic in [false, true] {
                for plain in [false, true] {
                    m.research = research; m.epicAuthoring = epic; m.plain = plain
                    #expect(m.mode == (research ? .research : epic ? .epic : plain ? .plain : .code))
                    #expect(m.modeLocked == (research || epic || plain))
                    #expect(m.sandboxLocked == (research || epic))
                    #expect(m.shapingOffered == !(research || (plain && !epic)))
                }
            }
        }
    }

    @Test(arguments: ComposeMode.allCases)
    func modeSelectionPinsGuardsAndResetsOnlyAnIncompatibleSandbox(_ next: ComposeMode) {
        let m = Self.composer()
        defer { m.teardown() }
        m.planGateEnabled = true; m.autopilotEnabled = true
        m.sandboxProfile = .autonomous
        m.setMode(next)
        #expect(m.mode == next && m.modeTouched)
        #expect(m.research == (next == .research))
        #expect(m.epicAuthoring == (next == .epic))
        #expect(m.plain == (next == .plain))
        #expect(m.planGateEnabled == (next == .code))
        #expect(m.autopilotEnabled == (next == .code))
        #expect(m.planGateTouched == (next != .code))
        #expect(m.autopilotTouched == (next != .code))
        #expect(m.sandboxProfile == (next == .research || next == .epic ? nil : .autonomous))
    }

    @Test(arguments: [ComposeMode.research, .epic, .plain])
    func returningToCodeNeverRestoresGuards(_ nonCode: ComposeMode) {
        let m = Self.composer()
        defer { m.teardown() }
        m.planGateEnabled = true; m.autopilotEnabled = true
        m.setMode(nonCode); m.setMode(.code)
        #expect(!m.planGateEnabled && m.planGateTouched)
        #expect(!m.autopilotEnabled && m.autopilotTouched)
        #expect(m.mode == .code && m.shapingOffered)
    }

    @Test(arguments: ["/design", "  /design layout", "\n\t/design\nlayout"])
    func designPreselectionFollowsThePromptWithoutTouchingGuards(_ prompt: String) {
        let m = Self.composer()
        defer { m.teardown() }
        m.planGateEnabled = true; m.autopilotEnabled = true
        m.autopilotTouched = true
        m.sandboxProfile = .autonomous
        m.prompt = prompt
        #expect(m.mode == .plain && !m.modeTouched)
        #expect(m.planGateEnabled && !m.planGateTouched)
        #expect(m.autopilotEnabled && m.autopilotTouched)
        #expect(m.sandboxProfile == .autonomous)
        m.prompt = "design a screen"
        #expect(m.mode == .code)
        #expect(m.planGateEnabled && !m.planGateTouched)
        #expect(m.autopilotEnabled && m.autopilotTouched)
    }

    @Test(arguments: ["/designer", "/design-system", "/design/layout", "fix /design", "/Design", ""])
    func designPreselectionRequiresAnExactLeadingCommand(_ prompt: String) {
        let m = Self.composer()
        defer { m.teardown() }
        m.prompt = prompt
        #expect(m.mode == .code && !m.modeTouched)
    }

    @Test(arguments: ComposeMode.allCases)
    func anExplicitModeChoicePermanentlyOverridesDesignPreselection(_ selected: ComposeMode) {
        let m = Self.composer()
        defer { m.teardown() }
        m.prompt = "/design layout"
        #expect(m.mode == .plain)
        m.setMode(selected)
        m.prompt = "ordinary prompt"
        #expect(m.mode == selected)
        m.prompt = "/design something else"
        #expect(m.mode == selected && m.modeTouched)
    }

    @Test func designDoesNotOverrideOtherFlagsOrClearAnUnrelatedPlainFlag() {
        let m = Self.composer()
        defer { m.teardown() }
        m.research = true; m.prompt = "/design layout"
        #expect(m.research && !m.plain)
        m.research = false; m.epicAuthoring = true; m.prompt = "/design epic"
        #expect(m.epicAuthoring && !m.plain)
        m.epicAuthoring = false; m.plain = true; m.prompt = "ordinary prompt"
        #expect(m.plain)
    }

    @Test func guardExplanationUsesTheExistingPerModeCopy() {
        let m = Self.composer()
        defer { m.teardown() }
        #expect(m.guardExplanation == nil)
        m.setMode(.research); #expect(m.guardExplanation == L.t("newtask_guards_none_research"))
        m.setMode(.epic); #expect(m.guardExplanation == L.t("newtask_guards_none_epic"))
        m.setMode(.plain); #expect(m.guardExplanation == L.t("newtask_guards_none_plain"))
        m.setMode(.code); #expect(m.guardExplanation == nil)
    }

    private func model(
        branches: @escaping (String) async throws -> BranchListing = { _ in .init(branches: []) },
        status: @escaping (String, String) async throws -> BranchStatus = { _, _ in
            .init(behind: 0, ahead: 0, diverged: false, hasUpstream: false, localExists: false)
        },
        repair: @escaping (String, String) async throws -> InitEmptyCommitResponse = { _, branch in .init(branch: branch) },
        sleep: @escaping (Duration) async throws -> Void = { _ in }
    ) -> RepoBranchModel {
        RepoBranchModel(loadBranches: branches, loadStatus: status, repair: repair, debounce: sleep)
    }

    private func eventually(_ predicate: () -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(10)
        while !predicate(), ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(1)) }
        #expect(predicate())
    }

    @Test func isolatedComposerListsBranchesWithoutFetchingRefs() async throws {
        var probes = 0
        let m = model(branches: { _ in .init(branches: ["main"]) }, status: { _, _ in
            probes += 1
            return .init(behind: 0, ahead: 0, diverged: false, hasUpstream: false, localExists: true)
        })
        defer { m.teardown() }
        m.allowsStatusProbe = false
        m.selectRepo("/fixture")
        try await eventually { !m.loadingBranches }
        m.baseBranch = "other"
        for _ in 0..<20 { await Task.yield() }
        #expect(m.branches == ["main"])
        #expect(probes == 0 && m.upstream == nil && !m.upstreamLoading)
    }

    @Test func baseChoiceUsesExactWebFallbackOrder() {
        #expect(RepoBranchModel.pickBaseBranch(.init(branches: ["recent"], current: "checkout", _default: "trunk")) == "trunk")
        #expect(RepoBranchModel.pickBaseBranch(.init(branches: ["recent"], current: "checkout")) == "checkout")
        #expect(RepoBranchModel.pickBaseBranch(.init(branches: ["recent"])) == "recent")
        #expect(RepoBranchModel.pickBaseBranch(.init(branches: [])) == "main")
        #expect(RepoBranchModel.pickBaseBranch(.init(branches: ["recent"], current: "", _default: "")) == "")
    }

    @Test func missingBaseRequiresAllFourTerms() async throws {
        for hasBranches in [false, true] {
            for local in [false, true] {
                for upstream in [false, true] {
                    let m = model(branches: { _ in .init(branches: hasBranches ? ["main"] : []) }, status: { _, _ in
                        .init(behind: 0, ahead: 0, diverged: false, hasUpstream: upstream, localExists: local)
                    })
                    #expect(!m.baseMissing)
                    m.selectRepo("/repo")
                    try await eventually { m.upstream != nil }
                    #expect(m.baseMissing == (!hasBranches && !local && !upstream))
                    m.teardown()
                }
            }
        }
    }

    @Test func statusDebounces300msAndDropsLateAnswersEvenAfterReturningToSameBranch() async throws {
        var delays: [Duration] = []
        var sleeps: [CheckedContinuation<Void, Never>] = []
        var statuses: [CheckedContinuation<BranchStatus, Never>] = []
        let m = model(status: { _, _ in await withCheckedContinuation { statuses.append($0) } }, sleep: { duration in
            delays.append(duration)
            await withCheckedContinuation { sleeps.append($0) }
        })
        m.selectRepo("/repo")
        try await eventually { sleeps.count == 1 }
        #expect(delays == [.milliseconds(300)])
        #expect(statuses.isEmpty)
        sleeps[0].resume()
        try await eventually { statuses.count == 1 }
        m.baseBranch = "other"
        try await eventually { sleeps.count == 2 }
        m.baseBranch = "main"
        try await eventually { sleeps.count == 3 }
        sleeps[1].resume(); sleeps[2].resume()
        try await eventually { statuses.count == 2 }
        statuses[1].resume(returning: .init(behind: 2, ahead: 0, diverged: false, hasUpstream: true, localExists: true))
        try await eventually { m.upstream?.behind == 2 }
        statuses[0].resume(returning: .init(behind: 99, ahead: 0, diverged: false, hasUpstream: true, localExists: true))
        // Let the resumed, cancelled task run before observing its guarded write.
        for _ in 0..<20 { await Task.yield() }
        #expect(m.upstream?.behind == 2)
        m.teardown()
    }

    @Test func lateRepoListingAndFailureCannotReplaceCurrentSelection() async throws {
        var pending: CheckedContinuation<BranchListing, any Error>?
        let m = model(branches: { repo in
            if repo == "/slow" { return try await withCheckedThrowingContinuation { pending = $0 } }
            return .init(branches: ["trunk"], _default: "origin-default")
        })
        m.selectRepo("/slow")
        try await eventually { pending != nil }
        m.selectRepo("/fast")
        try await eventually { m.baseBranch == "origin-default" }
        #expect(m.baseOptions == ["origin-default", "trunk"])
        pending?.resume(throwing: ShepherdError.badRequest("late"))
        for _ in 0..<20 { await Task.yield() }
        #expect(m.branches == ["trunk"])
        #expect(m.error == nil)
        m.teardown()
    }

    @Test func repairInvalidatesPreRepairStatusAndRefreshesBranches() async throws {
        var oldStatus: CheckedContinuation<BranchStatus, Never>?
        var repaired = false
        var repairs = 0
        let m = model(branches: { _ in .init(branches: repaired ? ["main"] : []) }, status: { _, _ in
            if !repaired { return await withCheckedContinuation { oldStatus = $0 } }
            return .init(behind: 0, ahead: 0, diverged: false, hasUpstream: false, localExists: true)
        }, repair: { _, branch in repairs += 1; repaired = true; return .init(branch: branch) })
        m.selectRepo("/repo")
        try await eventually { oldStatus != nil }
        await m.repairInitialCommit()
        #expect(repairs == 1)
        #expect(m.branches == ["main"])
        #expect(m.upstream?.localExists == true)
        oldStatus?.resume(returning: .init(behind: 0, ahead: 0, diverged: false, hasUpstream: false, localExists: false))
        for _ in 0..<20 { await Task.yield() }
        #expect(!m.baseMissing)
        #expect(m.upstream?.localExists == true)
        #expect(!m.repairingBase)
        m.teardown()
    }

    @Test func repairRejectsDuplicatesAndLateCompletionAfterRepoChange() async throws {
        var pending: CheckedContinuation<InitEmptyCommitResponse, Never>?
        var calls = 0
        let m = model(repair: { _, _ in calls += 1; return await withCheckedContinuation { pending = $0 } })
        m.selectRepo("/a")
        let first = Task { await m.repairInitialCommit() }
        try await eventually { pending != nil }
        await m.repairInitialCommit()
        #expect(calls == 1)
        m.selectRepo("/b")
        pending?.resume(returning: .init(branch: "stale"))
        await first.value
        #expect(m.repoPath == "/b" && m.baseBranch == "main")
        #expect(!m.repairingBase)
        m.teardown()
    }

    @Test func repairFailureCanBeRetriedAndTeardownDropsLateWork() async throws {
        var calls = 0
        let m = model(repair: { _, branch in
            calls += 1
            if calls == 1 { throw ShepherdError.unprocessable("failed") }
            return .init(branch: branch)
        })
        m.selectRepo("/repo")
        await m.repairInitialCommit()
        #expect(m.error != nil && !m.repairingBase)
        await m.repairInitialCommit()
        #expect(calls == 2 && m.error == nil)
        m.teardown()
        #expect(!m.upstreamLoading)
        #expect(!m.loadingBranches)
    }

    @Test func missingBaseRepairFailureKeepsTheRetryActionAvailable() async throws {
        let m = model(repair: { _, _ in throw ShepherdError.unprocessable("failed") })
        m.selectRepo("/repo")
        try await eventually { m.baseMissing }
        await m.repairInitialCommit()
        #expect(m.baseMissing && m.error != nil && !m.repairingBase)
        m.teardown()
    }

    @Test func teardownFencesLateStatusAndRepairResults() async throws {
        var status: CheckedContinuation<BranchStatus, Never>?
        var repair: CheckedContinuation<InitEmptyCommitResponse, Never>?
        let m = model(status: { _, _ in await withCheckedContinuation { status = $0 } },
                      repair: { _, _ in await withCheckedContinuation { repair = $0 } })
        m.selectRepo("/repo")
        try await eventually { status != nil }
        let task = Task { await m.repairInitialCommit() }
        try await eventually { repair != nil }
        m.teardown()
        status?.resume(returning: .init(behind: 99, ahead: 0, diverged: false, hasUpstream: true, localExists: true))
        repair?.resume(returning: .init(branch: "late"))
        await task.value
        for _ in 0..<20 { await Task.yield() }
        #expect(m.upstream == nil && m.baseBranch == "main")
        #expect(!m.repairingBase && !m.upstreamLoading)
    }

    @Test func lateListingDoesNotOverwriteTypedBaseAndUnknownStatusIsNotMissing() async throws {
        var listing: CheckedContinuation<BranchListing, Never>?
        let m = model(branches: { _ in await withCheckedContinuation { listing = $0 } },
                      status: { _, _ in throw ShepherdError.transport("offline") })
        m.selectRepo("/repo")
        try await eventually { listing != nil }
        m.baseBranch = "typed"
        listing?.resume(returning: .init(branches: [], _default: "trunk"))
        try await eventually { !m.loadingBranches && !m.upstreamLoading }
        #expect(m.baseBranch == "typed" && !m.baseMissing && m.upstream == nil)
        m.teardown()
    }

    @Test func repoActionsWrapAndExcludeHiddenRepos() {
        func repo(_ path: String, hidden: Bool = false) -> Repo {
            .init(name: path, path: path, display: path, realPath: path, isFork: false, hidden: hidden)
        }
        let prefs = UserDefaults(suiteName: "ComposeModelTests.\(UUID())")!
        let m = ComposeModel(defaults: prefs, repoBranches: model(), loadIssues: { _ in .init(issues: []) },
                             loadCommands: { _, _ in .init(commands: []) }, loadEpics: { _ in .init(epics: [], subIssues: []) })
        let repos = [repo("/a"), repo("/hidden", hidden: true), repo("/b")]
        m.cycleRepo(1, repos: repos); #expect(m.repoPath == "/a")
        m.cycleRepo(-1, repos: repos); #expect(m.repoPath == "/b")
        m.cycleRepo(1, repos: repos); #expect(m.repoPath == "/a")
        m.openRepoPicker(); #expect(m.repoBranches.presentedPicker == .repo)
        m.openBranchPicker(); #expect(m.repoBranches.presentedPicker == .branch)
        m.teardown()
    }

    /// #4345: a separate execution effort only with an active plan gate; "same as planning" sends null.
    @Test func executionEffortIsSentOnlyWithAnActivePlanGate() throws {
        let m = Self.composer(runDefaults: .init(effort: "max", executionEffort: "medium"))
        defer { m.teardown() }
        m.repoPath = "/repo"; m.prompt = "Add tests"
        #expect(m.executionEffort == "medium")
        #expect(!m.executionEffortShown)
        #expect(try #require(m.createRequest(baseBranch: "main")).executionEffort == nil)
        m.planGateEnabled = true; m.planGateTouched = true
        #expect(!m.executionEffortShown, "a surface without the picker (macOS) sends nothing")
        #expect(try #require(m.createRequest(baseBranch: "main")).executionEffort == nil)
        m.offersExecutionEffort = true
        #expect(m.executionEffortShown)
        let gated = try #require(m.createRequest(baseBranch: "main"))
        #expect(gated.executionEffort == .medium)
        #expect(gated.effort == .max)
        m.executionEffort = "default"
        #expect(try #require(m.createRequest(baseBranch: "main")).executionEffort == nil)
        m.executionEffort = "low"
        m.setMode(.research)
        #expect(!m.executionEffortShown)
        #expect(try #require(m.createRequest(baseBranch: "main")).executionEffort == nil)
    }

    /// #4345: repo override wins over the global default until the picker is touched; "inherit" and
    /// an older server (nil) fall back; a tier the CLI cannot run resets to "same as planning".
    @Test func executionEffortFollowsRepoGlobalDefaultsAndProviderRules() {
        let m = Self.composer(runDefaults: .init(executionEffort: "high"))
        defer { m.teardown() }
        #expect(m.executionEffort == "high")
        m.applyRepoExecutionEffortDefault(stored: "low")
        #expect(m.executionEffort == "low")
        m.applyRepoExecutionEffortDefault(stored: "inherit")
        #expect(m.executionEffort == "high")
        m.applyRepoExecutionEffortDefault(stored: nil)
        #expect(m.executionEffort == "high")
        m.runDefaults = .init(executionEffort: "default")
        #expect(m.executionEffort == "default")
        m.selectProviderManually(.codex); m.model = "gpt-6-astra"
        m.executionEffort = "ultra"
        #expect(m.executionEffort == "ultra")
        m.selectProviderManually(.claude)
        #expect(m.executionEffort == "default", "Claude offers no ultra tier")
        m.executionEffort = "xhigh"
        m.applyRepoExecutionEffortDefault(stored: "low")
        #expect(m.executionEffort == "xhigh", "a hand-picked tier stays")
    }
}
}

extension CoreSeamTests {
@MainActor @Suite struct ComposeCapacityTests {
    private func limits(_ fields: String = "") throws -> UsageLimits {
        try JSONDecoder().decode(UsageLimits.self, from: Data("""
        {"perModelWeek":[],"stale":false,"calibratedAt":null,"subscriptionOnly":false\(fields)}
        """.utf8))
    }

    @Test func emptyAndOlderServersKeepBothRowsWithoutInventingCodexCapacity() throws {
        for usage in [nil, try limits()] {
            let rows = ComposeCapacity.rows(usage)
            #expect(rows.map(\.provider) == [.claude, .codex])
            #expect(rows.allSatisfy { $0.windows.isEmpty })
            #expect(ComposeCapacity.selected(usage, provider: .claude) == nil)
            #expect(ComposeCapacity.selected(usage, provider: .codex) == nil)
        }
        let usage = try limits(#", "week":{"pct":7,"resetAt":2000}"#)
        #expect(ComposeCapacity.selected(usage, provider: .claude)?.code == "CC·WK")
        #expect(ComposeCapacity.selected(usage, provider: .codex) == nil)
    }

    @Test func hottestWindowClampsPercentagesAndKeepsFiveHourTieOrder() throws {
        let usage = try limits(#", "session5h":{"pct":-10,"resetAt":1000},"week":{"pct":125,"resetAt":2000}"#)
        let row = ComposeCapacity.rows(usage)[0]
        #expect(row.windows.map(\.usedPct) == [0, 100])
        #expect(row.windows.map(\.remainingPct) == [100, 0])
        let hot = try #require(ComposeCapacity.selected(usage, provider: .claude))
        #expect(hot.code == "CC·WK" && hot.window.resetAt == 2000)
        let tied = try limits(#", "session5h":{"pct":50,"resetAt":1000},"week":{"pct":50,"resetAt":2000}"#)
        #expect(ComposeCapacity.selected(tied, provider: .claude)?.code == "CC·5H")
    }

    @Test func observedWinsAsAWholeIncludingEmptyAndPartialObservations() throws {
        let local = #", "session5h":{"pct":99,"resetAt":1000},"week":{"pct":98,"resetAt":2000}"#
        let usage = try limits(local + #", "observed":{"week":{"pct":7,"resetAt":3000,"scrapedAt":1}}"#)
        let hot = try #require(ComposeCapacity.selected(usage, provider: .claude))
        #expect(hot.code == "CC·WK" && hot.window.remainingPct == 93 && hot.window.resetAt == 3000)
        #expect(ComposeCapacity.rows(usage)[0].windows.count == 1)
        #expect(ComposeCapacity.selected(try limits(local + #", "observed":{}"#), provider: .claude) == nil)
    }

    @Test func claudeSnapshotObservationIsFallbackButTopLevelObservationWins() throws {
        let provider = #", "providers":[{"provider":"claude","kind":"limits","perModelWeek":[],"stale":false,"calibratedAt":null,"subscriptionOnly":false,"observed":{"session5h":{"pct":60,"resetAt":1000,"scrapedAt":1}}}]"#
        #expect(ComposeCapacity.selected(try limits(provider), provider: .claude)?.window.usedPct == 60)
        #expect(ComposeCapacity.selected(try limits(provider + #", "observed":{}"#), provider: .claude) == nil)
    }

    @Test func codexUsesOnlyItsTokenSnapshotAndKeepsIndependentStaleness() throws {
        let provider = #", "providers":[{"provider":"codex","kind":"tokens","totalTokens":999,"session5hTokens":10,"weekTokens":20,"updatedAt":null,"stale":true,"session5h":{"pct":2,"resetAt":1000},"week":{"pct":7,"resetAt":2000}}]"#
        let usage = try limits(provider + #", "week":{"pct":98,"resetAt":2000}"#)
        let hot = try #require(ComposeCapacity.selected(usage, provider: .codex))
        #expect(hot.code == "CX·WK" && hot.window.remainingPct == 93 && hot.stale)
        #expect(ComposeCapacity.rows(usage)[1].windows.map(\.key) == ["5H", "WK"])
        #expect(ComposeCapacity.selected(usage, provider: .claude)?.stale == false)
        for changed in [provider.replacingOccurrences(of: "tokens\"", with: "future\""),
                        provider.replacingOccurrences(of: "codex\"", with: "future\"")] {
            #expect(ComposeCapacity.selected(try limits(changed), provider: .codex) == nil)
        }
        let tokensOnly = try limits(#", "providers":[{"provider":"codex","kind":"tokens","totalTokens":999,"session5hTokens":10,"weekTokens":20,"updatedAt":null,"stale":false}]"#)
        #expect(ComposeCapacity.selected(tokensOnly, provider: .codex) == nil)
    }

}
}

/// Walk the actual SwiftUI value tree, expanding ForEach's rendered content instead
/// of inspecting its input models. Keep SDK reflection confined to this test helper.
@MainActor private protocol CapacityForEachContent {
    var capacityChildren: [Any] { get }
}

extension ForEach: CapacityForEachContent where Content: View {
    fileprivate var capacityChildren: [Any] { data.map { content($0) } }
}

@MainActor private func capacityElements<Element>(
    _ type: Element.Type, in value: Any, depth: Int = 0
) -> [Element] {
    if let element = value as? Element { return [element] }
    guard depth < 40 else { return [] }
    if let repeated = value as? any CapacityForEachContent {
        return repeated.capacityChildren.flatMap { capacityElements(type, in: $0, depth: depth + 1) }
    }
    let mirror = Mirror(reflecting: value)
    // Do not enter reference graphs (state, environment storage, color providers).
    guard mirror.displayStyle != .class else { return [] }
    return mirror.children.flatMap { capacityElements(type, in: $0.value, depth: depth + 1) }
}

@MainActor private func expectCapacityTint(_ expected: Color, in view: some View) throws {
    // Derive the tint environment key from SwiftUI itself, not a private key name.
    let reference = capacityElements(_EnvironmentKeyWritingModifier<AnyShapeStyle?>.self,
                                     in: EmptyView().tint(Color.red))
    let key = try #require(reference.first?.keyPath)
    let modifiers = capacityElements(_EnvironmentKeyWritingModifier<AnyShapeStyle?>.self, in: view)
        .filter { $0.keyPath == key }
    #expect(modifiers.count == 1, "The rendered meter must apply exactly one tint")
    let style = try #require(modifiers.first?.value)
    // AnyShapeStyle type-erases Color, but its storage retains SwiftUI's equality.
    // Require that representation explicitly so SDK changes fail visibly.
    let actual = try #require(Mirror(reflecting: style).descendant("storage") as? any Equatable)
    let wanted = try #require(Mirror(reflecting: AnyShapeStyle(expected)).descendant("storage"))
    func equals<T: Equatable>(_ value: T, _ other: Any) -> Bool { value == other as? T }
    let matches = equals(actual, wanted)
    #expect(matches, "The rendered tint must match the severity color")
}

/// Uploads reject a credential; every secondary exchange fails offline.
final class ComposeUploadProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        guard request.url?.path == "/api/uploads" else {
            Issue.record("Upload attempted a secondary request")
            client?.urlProtocol(self, didFailWithError: URLError(.notConnectedToInternet))
            return
        }
        #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer rejected-token")
        let response = HTTPURLResponse(url: request.url!, statusCode: 401, httpVersion: nil,
                                       headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(#"{"error":"unauthorized"}"#.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

/// In-memory HTTP fixture: opening before bootstrap must exercise the sheet's actual onChange.
private final class ComposeBootstrapProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let body: String
        switch request.url?.path {
        case "/api/settings":
            body = #"{"repoRoot":"/repo","repoRootDisplay":"repo","firstRunPending":false,"defaultModel":"opus","defaultCodexModel":"gpt-6-astra","defaultEffort":"ultra","defaultAgentProvider":"codex","authMode":"subscription","operatorLanguage":"en"}"#
        case "/api/repos":
            body = #"{"recentWindowDays":7,"repos":[{"name":"shepherd","path":"/repo","display":"shepherd","realPath":"/repo","isFork":false,"hidden":false}]}"#
        case "/api/sessions": body = "[]"
        default: body = "{}"
        }
        guard let url = request.url, let response = HTTPURLResponse(url: url, statusCode: 200,
            httpVersion: nil, headerFields: ["Content-Type": "application/json"]) else { return }
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

/// Fixture responses for a held close; the header picks the probe and archive outcome, no shared state.
private final class ComposeCloseHeldProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        guard let mode = request.value(forHTTPHeaderField: "X-Close-Fixture"), let url = request.url else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }
        let status: Int, body: String
        switch (request.httpMethod, url.path) {
        case ("GET", "/api/sessions/held-close/leftovers"):
            let leftovers = mode == "leftovers" ? #"[{"kind":"process","name":"vite","port":5173,"key":"vite"}]"# : "[]"
            status = mode == "probe-fails" ? 500 : 200
            body = mode == "probe-fails" ? #"{"error":"probe failed"}"# : #"{"probesUnavailable":false,"leftovers":"# + leftovers + "}"
        case ("DELETE", "/api/sessions/held-close"):
            status = mode == "archive-fails" ? 500 : 200
            body = mode == "archive-fails" ? #"{"error":"teardown failed"}"# : #"{"ok":true}"#
        default:
            client?.urlProtocol(self, didFailWithError: URLError(.unsupportedURL))
            return
        }
        let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: nil,
                                       headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

/// Fixture responses for the production replacement -> store refresh path; no shared state.
private final class ComposeReplacementProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        guard let encoded = request.value(forHTTPHeaderField: "X-Compose-Fixture"),
              let session = Data(base64Encoded: encoded), let url = request.url else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }
        let body: Data
        switch url.path {
        case "/api/sessions/replace-existing/replace":
            body = Data("{\"session\":".utf8) + session + Data("}".utf8)
        case "/api/sessions": body = Data("[".utf8) + session + Data("]".utf8)
        case "/api/settings":
            body = Data(#"{"repoRoot":"/repo","repoRootDisplay":"repo","firstRunPending":false,"defaultModel":"auto","defaultEffort":"default","defaultAgentProvider":"claude","authMode":"subscription","operatorLanguage":"en"}"#.utf8)
        case "/api/repos": body = Data(#"{"recentWindowDays":7,"repos":[]}"#.utf8)
        default:
            client?.urlProtocol(self, didFailWithError: URLError(.unsupportedURL))
            return
        }
        let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil,
                                       headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: body)
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}
