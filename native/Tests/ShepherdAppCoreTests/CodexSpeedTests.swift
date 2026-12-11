import Foundation
import ShepherdKit
import Testing
@testable import ShepherdAppCore

extension CoreSeamTests {
@Suite @MainActor struct CodexSpeedTests {
    @Test func reasonsTiersAndLaunchLabelsMatchWeb() {
        for (reason, key): (String, StaticString) in [("version", "codex_speed_unavailable_version"), ("login", "codex_speed_unavailable_login"),
                              ("disabled", "codex_speed_unavailable_policy"), ("sandboxed", "codex_speed_sandboxed"),
                              ("model", "codex_speed_unavailable_model"), ("future", "codex_speed_unavailable_unknown")] {
            #expect(CodexSpeedCopy.reason(reason) == L.t(key))
        }
        #expect(CodexSpeedCopy.reason(nil) == L.t("codex_speed_unavailable_unknown"))
        for (tier, key): (String, StaticString) in [("priority", "codex_speed_fast"), ("fast", "codex_speed_fast"), ("default", "codex_speed_standard"), ("ultrafast", "codex_speed_ultrafast")] {
            #expect(CodexSpeedCopy.observedLabel(tier) == L.t(key))
        }
        #expect(CodexSpeedCopy.observedLabel("future") == "future")
        #expect(CodexSpeedCopy.observedLabel("") == L.t("codex_speed_unknown"))
        #expect(CodexSpeedCopy.observedLabel(nil) == L.t("codex_speed_unknown"))
        #expect(CodexSpeedCopy.launchLabel(.fast) == L.t("codex_speed_fast"))
        #expect(CodexSpeedCopy.launchLabel(.standard) == L.t("codex_speed_standard"))
        #expect(CodexSpeedCopy.launchLabel(nil) == L.t("codex_speed_inherit"))
    }
    @Test func observationMustBelongToLatestLaunch() {
        let launch = Components.Schemas.CodexSpeedLaunch(applied: .fast, startedAt: 10)
        let old = Components.Schemas.CodexSpeedObservation(tier: "default", at: 9)
        let current = Components.Schemas.CodexSpeedObservation(tier: "priority", at: 10)
        let newest = Components.Schemas.CodexSpeedObservation(tier: "ultrafast", at: 11)
        #expect(CodexSpeedCopy.observation(launch: nil, stored: current, live: newest) == nil)
        #expect(CodexSpeedCopy.observation(launch: launch, stored: old) == nil)
        #expect(CodexSpeedCopy.observation(launch: launch, stored: current) == current)
        #expect(CodexSpeedCopy.observation(launch: launch, stored: current, live: newest) == newest)
        #expect(CodexSpeedCopy.observation(launch: launch, stored: newest, live: current) == newest)
        #expect(CodexSpeedCopy.observation(launch: launch, stored: current, live: .init(tier: nil, at: 10))?.tier == nil)
    }
    @Test func notesKeepRefusalPendingAndFallbackSeparate() {
        var session = PreviewData.session(); session.codexSpeed = .standard
        #expect(CodexSpeedCopy.statusNotes(session: session, value: .standard, options: nil) == [L.t("codex_speed_pending")])
        session.status = .init(known: .archived)
        #expect(CodexSpeedCopy.statusNotes(session: session, value: .standard, options: nil) == [L.t("codex_speed_pending_archived")])
        session.codexStandardBlocked = true
        #expect(CodexSpeedCopy.statusNotes(session: session, value: .standard, options: nil) == [L.t("codex_speed_standard_refused")])
        session.codexStandardBlocked = false
        #expect(CodexSpeedCopy.statusNotes(session: session, value: .standard, options: .init(standardAvailable: false)) == [L.t("codex_speed_standard_refused")])
        #expect(CodexSpeedCopy.statusNotes(session: session, value: .standard, options: .init(fastUnavailable: "sandboxed")).isEmpty)
        session.codexSpeedLaunch = .init(applied: .codex, reason: "model", startedAt: 10)
        #expect(CodexSpeedCopy.statusNotes(session: session, value: .fast, options: nil) == [L.t("codex_speed_pending_archived"), L.t("codex_speed_fallback", CodexSpeedCopy.reason("model"))])
        #expect(CodexSpeedCopy.statusNotes(session: session, value: .codex, options: nil).isEmpty)
    }
    @Test func controlLoadsAvailabilityAndPreservesSavedValueOnErrors() async {
        var error: ShepherdError?
        let control = CodexSpeedControl(value: .codex, session: true,
            loadOptions: { .init(standardAvailable: false) }, save: { value in
                if let error { throw error }; return value
            })
        #expect(!control.isEnabled(.fast)); #expect(!control.isEnabled(.standard)); #expect(control.isEnabled(.codex))
        await control.load()
        #expect(control.isEnabled(.fast)); #expect(control.isEnabled(.standard))
        await control.select(.fast)
        #expect(control.value == .fast); #expect(!control.busy); #expect(control.failure == nil)
        error = .conflict(code: "model", message: "server wording")
        await control.select(.standard)
        #expect(control.value == .fast); #expect(control.failure == CodexSpeedCopy.reason("model"))
        error = .forbidden
        await control.select(.codex)
        #expect(control.value == .fast); #expect(control.failure == L.t("native_error_forbidden"))
        error = .transport("offline")
        await control.select(.codex)
        #expect(control.failure == L.t("codex_speed_save_failed"))
        control.synchronize(.standard)
        #expect(control.value == .standard)
    }
    @Test func controlFailsClosedAndDefaultNeverOffersStandard() async {
        let failed = CodexSpeedControl(value: .codex, session: true,
            loadOptions: { throw ShepherdError.transport("offline") }, save: { $0 })
        await failed.load()
        #expect(failed.options?.fastUnavailable == "unknown")
        #expect(!failed.isEnabled(.fast)); #expect(failed.isEnabled(.standard))
        var writes = 0
        let sandbox = CodexSpeedControl(value: .codex, session: true,
            loadOptions: { .init(fastUnavailable: "sandboxed") }, save: { writes += 1; return $0 })
        await sandbox.load(); await sandbox.select(.fast); await sandbox.select(.standard)
        #expect(!sandbox.isEnabled(.standard)); #expect(writes == 0)
        let defaults = CodexSpeedControl(value: .codex, session: false, loadOptions: { .init() }, save: { $0 })
        await defaults.load(); await defaults.select(.standard)
        #expect(!defaults.isEnabled(.standard)); #expect(defaults.value == .codex)
    }
    @Test func controlSerializesSaves() async throws {
        var resume: CheckedContinuation<Components.Schemas.CodexSpeed, Never>?
        var writes = 0
        let control = CodexSpeedControl(value: .codex, session: true, loadOptions: { .init() }, save: { value in
            writes += 1
            return await withCheckedContinuation { resume = $0 }
        })
        await control.load()
        let first = Task { await control.select(.fast) }
        let deadline = ContinuousClock.now.advanced(by: .seconds(10))
        while resume == nil && ContinuousClock.now < deadline { await Task.yield() }
        let pending = try #require(resume)
        #expect(control.busy)
        await control.select(.codex)
        #expect(writes == 1)
        pending.resume(returning: .fast)
        await first.value
        #expect(control.value == .fast); #expect(!control.busy)
    }
}
}
