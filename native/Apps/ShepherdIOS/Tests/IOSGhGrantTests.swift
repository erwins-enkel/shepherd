import XCTest
import SwiftUI
import Observation
import ShepherdKit
@testable import ShepherdAppCore
@testable import ShepherdIOS

@MainActor
final class IOSGhGrantTests: XCTestCase {
    private func request(_ id: String = "r1") -> Components.Schemas.GhPermissionRequest {
        .init(id: id, permission: .workflows, reason: "Update CI triggers and verification jobs.",
              files: [".github/workflows/ci.yml", ".github/workflows/ios.yml", ".github/workflows/release.yml", ".github/workflows/docs.yml"], createdAt: 1)
    }
    private func event(_ request: Components.Schemas.GhPermissionRequest?, sessionID: String = "a") throws -> ServerEvent {
        .unknown(name: "session:gh-permission-request", payload: try JSONEncoder().encode(
            Components.Schemas.SessionGhPermissionRequestEvent(id: sessionID, request: request)))
    }
    private func settle(_ condition: () -> Bool, file: StaticString = #filePath, line: UInt = #line) async {
        let deadline = ContinuousClock.now + .seconds(15)
        while !condition(), ContinuousClock.now < deadline { await Task.yield() }
        XCTAssertTrue(condition(), file: file, line: line)
    }
    private func model(_ fake: IOSGhGrantRecorder) -> IOSGhGrants {
        .init(operations: .init(snapshot: { try await fake.snapshot() },
            answer: { try await fake.answer($0, $1) }, revoke: { try await fake.revoke($0, $1) }),
            canWrite: { _ in fake.writable }, current: { fake.current })
    }

    func testBootstrapAppliesRequestClearAndArchiveIncludingMirroredEvents() async throws {
        let fake = IOSGhGrantRecorder(); fake.rows = ["a": request()]
        let model = model(fake); defer { model.teardown() }
        await model.refresh()
        XCTAssertEqual(model.requests["a"]?.id, "r1")
        try model.receive(event(nil))
        XCTAssertNil(model.requests["a"])
        let host = SessionHost(instanceId: "b", name: "Machine B", platform: .init(known: .macos))
        model.receive(.mirrored(host: host, event: try event(request("remote"))))
        XCTAssertEqual(model.requests["a"]?.id, "remote")
        let archive = try JSONDecoder().decode(ServerEvent.self, from: Data(#"{"event":"session:archived","data":{"id":"a"}}"#.utf8))
        model.receive(.mirrored(host: host, event: archive))
        XCTAssertNil(model.requests["a"])
        XCTAssertTrue(fake.answers.isEmpty, "Neither snapshot nor event can grant automatically")
    }

    func testEventInvalidatesInFlightSnapshotAndSchedulesTrailingRead() async throws {
        let fake = IOSGhGrantRecorder(); fake.rows = ["a": request()]; fake.holdSnapshot = true
        let model = model(fake); defer { model.teardown() }
        let read = Task { await model.refresh() }
        await settle { fake.pendingSnapshot != nil }
        try model.receive(event(nil))
        fake.rows = [:]; fake.holdSnapshot = false
        fake.pendingSnapshot?.resume(returning: ["a": request()]); fake.pendingSnapshot = nil
        await read.value
        await settle { fake.reads >= 2 }
        XCTAssertNil(model.requests["a"], "An old bootstrap must not resurrect an answered request")
    }

    func testReconnectAndRemoteSessionsReloadTheSnapshot() async {
        let fake = IOSGhGrantRecorder(); fake.rows = ["a": request()]
        let model = model(fake); defer { model.teardown() }
        let connection = IOSGhGrantConnection()
        model.watchConnection { connection.read() }
        await settle { fake.reads == 1 }
        connection.state = .connecting
        // The watcher must see the drop itself, or `.live → .live` would read as no reconnect.
        await settle { connection.seen.last == .connecting }
        fake.rows = [:]; connection.state = .live
        await settle { fake.reads >= 2 && model.requests.isEmpty }
        fake.rows = ["a": request("remote-refresh")]
        model.receive(.unknown(name: "remote:sessions", payload: Data("{}".utf8)))
        await settle { model.requests["a"]?.id == "remote-refresh" }
    }

    func testSuccessfulAndStaleAnswersClearBut409KeepsRequestAndServerText() async {
        let fake = IOSGhGrantRecorder(); fake.rows = ["a": request()]
        let model = model(fake); defer { model.teardown() }
        await model.refresh()
        fake.failure = .conflict(code: "installation-lacks-permission", message: "Enable workflows in the App installation.")
        await model.answer(sessionID: "a", requestID: "r1", outcome: .granted)
        XCTAssertEqual(model.requests["a"]?.id, "r1")
        XCTAssertEqual(model.errors["a"], "Enable workflows in the App installation.")
        XCTAssertFalse(model.busy.contains("a"))
        fake.rows = ["a": request("replacement")]
        await model.refresh()
        XCTAssertNil(model.errors["a"], "A new request cannot inherit an old refusal")
        try? model.receive(event(request()))
        fake.failure = nil // Kit normalizes a code-less stale 404 to this successful return.
        await model.answer(sessionID: "a", requestID: "r1", outcome: .denied)
        XCTAssertNil(model.requests["a"])
        XCTAssertNil(model.errors["a"])
    }

    func testReadOnlyAndReplacedConfirmationBlockAllWrites() async throws {
        let fake = IOSGhGrantRecorder(); fake.rows = ["a": request()]; fake.writable = false
        let model = model(fake); defer { model.teardown() }
        await model.refresh()
        await model.answer(sessionID: "a", requestID: "r1", outcome: .granted)
        await model.revoke(sessionID: "a", permission: "workflows")
        XCTAssertEqual(model.requests["a"]?.id, "r1")
        XCTAssertFalse(model.allowsWrites("a"))
        XCTAssertTrue(fake.answers.isEmpty); XCTAssertTrue(fake.revocations.isEmpty)
        fake.writable = true
        try model.receive(event(request("replacement")))
        await model.answer(sessionID: "a", requestID: "r1", outcome: .granted)
        XCTAssertTrue(fake.answers.isEmpty, "A confirmation for a previous request must not widen a new credential")
    }

    func testBusyAnswerAndNewRequestRaceCannotClearTheNewRequest() async throws {
        let fake = IOSGhGrantRecorder(); fake.rows = ["a": request()]; fake.holdAnswer = true
        let model = model(fake); defer { model.teardown() }
        await model.refresh()
        let answer = Task { await model.answer(sessionID: "a", requestID: "r1", outcome: .granted) }
        await settle { fake.pendingAnswer != nil }
        XCTAssertTrue(model.busy.contains("a"))
        await model.answer(sessionID: "a", requestID: "r1", outcome: .denied)
        await model.revoke(sessionID: "a", permission: "workflows")
        XCTAssertEqual(fake.answers.count, 1); XCTAssertTrue(fake.revocations.isEmpty)
        try model.receive(event(request("replacement")))
        fake.pendingAnswer?.resume(); fake.pendingAnswer = nil
        await answer.value
        XCTAssertEqual(model.requests["a"]?.id, "replacement")
    }

    func testRevokeFailureFallbackAndTeardownFenceLateWork() async {
        let fake = IOSGhGrantRecorder(); fake.rows = ["a": request()]
        let model = model(fake)
        await model.refresh()
        fake.failure = .upstreamFailure(code: "mint-failed", message: "GitHub could not rotate the token.")
        await model.revoke(sessionID: "a", permission: "workflows")
        XCTAssertEqual(model.errors["a"], "GitHub could not rotate the token.")
        XCTAssertEqual(fake.revocations, ["a:workflows"])
        XCTAssertEqual(IOSGhGrants.failure(URLError(.timedOut), fallback: "gh_grant_revoke_failed"), L.t("gh_grant_revoke_failed"))
        fake.failure = nil; fake.holdSnapshot = true
        let read = Task { await model.refresh() }
        await settle { fake.pendingSnapshot != nil }
        model.teardown()
        fake.pendingSnapshot?.resume(returning: fake.rows); fake.pendingSnapshot = nil
        await read.value
        XCTAssertTrue(model.requests.isEmpty)
        await model.answer(sessionID: "a", requestID: "r1", outcome: .granted)
        XCTAssertTrue(fake.answers.isEmpty)
    }

    func testLiveExtensionsKeepServerClientsAndMirroredSessionOwnership() async throws {
        let launch = try IOSLaunchEnvironment(configuration: .init(isIsolated: true))
        var apps: [AppModel] = []
        defer { apps.forEach { $0.deactivate() } }
        for name in ["first", "second"] {
            let app = launch.makeModel(activeProfileKey: name, persistsProfileCatalogue: false)
            app.liveRequestAudit = nil; app.allowsTerminalInput = true
            app.makeClient = { profile, credentials, _ in
                let configuration = URLSessionConfiguration.ephemeral
                configuration.protocolClasses = [IOSMultiServerFixtureTransport.self]
                return try ShepherdClient(profile: profile, credentials: credentials,
                    urlSession: URLSession(configuration: configuration), requestAttempts: 1)
            }
            let profile = try app.addRemoteProfile(name: name,
                address: "https://\(name)-\(UUID().uuidString.lowercased()).multi.fixture.invalid")
            try launch.credentials.save(.init(token: "fixture-token", tokenId: "fixture"), for: profile.credentialKey)
            IOSMultiServerFixtureTransport.set([PreviewData.session(id: "a")], for: profile.baseURL)
            await app.activate(profile); apps.append(app)
        }
        let first = try XCTUnwrap(apps[0].extension(IOSGhGrants.self))
        let second = try XCTUnwrap(apps[1].extension(IOSGhGrants.self))
        await settle { apps.allSatisfy { $0.store?.hasLoadedSessions == true } }
        apps[0].store?.apply(try event(request()))
        apps[1].store?.apply(try event(request()))
        await settle { first.requests["a"] != nil && second.requests["a"] != nil }
        apps[0].liveRequestAudit = ReadOnlyRequestAudit()
        await first.answer(sessionID: "a", requestID: "r1", outcome: .granted)
        XCTAssertNotNil(first.requests["a"], "The live read-only gate must stop writes before the client")
        apps[0].liveRequestAudit = nil
        // The fixture returns a code-less 404, exercising Kit's stale-answer normalization
        // through the production model rather than simulating a successful closure.
        await first.answer(sessionID: "a", requestID: "r1", outcome: .denied)
        XCTAssertNil(first.requests["a"])
        XCTAssertNotNil(second.requests["a"])
        let firstURL = try XCTUnwrap(apps[0].activeProfile?.baseURL)
        let secondURL = try XCTUnwrap(apps[1].activeProfile?.baseURL)
        let answerPath = "/api/sessions/a/gh-permission-request"
        XCTAssertTrue(IOSMultiServerFixtureTransport.requests(at: firstURL).contains(answerPath))
        XCTAssertFalse(IOSMultiServerFixtureTransport.requests(at: secondURL).contains(answerPath))
        var remote = PreviewData.session(id: "mirrored")
        remote.host = .init(instanceId: "machine-b", name: "Machine B", platform: .init(known: .macos))
        remote.connection = .init(state: .init(known: .connected), since: 1)
        // The coordinator lists the mirrored session like a real server, so a snapshot load still
        // in flight replays the buffered mirrored frame against it instead of dropping it (#4498).
        IOSMultiServerFixtureTransport.set([PreviewData.session(id: "a"), remote], for: secondURL)
        let store = try XCTUnwrap(apps[1].store)
        // A load whose GET predates the line above could still install the old list. The first
        // refresh may join that load; the second is a fresh read that supersedes it.
        try await store.refresh(); try await store.refresh()
        store.acceptSession(remote)
        // `acceptSession` triggers a grant re-read whose fixture snapshot lists no request for the
        // mirrored session; landing after the event it would replace it (#4498). Hand the model the
        // frame its mirrored event tap delivers and answer with no suspension in between, so only
        // the answer's routing is under test.
        second.receive(try event(request("remote"), sessionID: remote.id))
        XCTAssertEqual(second.requests[remote.id]?.id, "remote")
        await second.answer(sessionID: remote.id, requestID: "remote", outcome: .denied)
        XCTAssertTrue(IOSMultiServerFixtureTransport.requests(at: secondURL).contains("/api/sessions/mirrored/gh-permission-request"))
        XCTAssertFalse(IOSMultiServerFixtureTransport.requests(at: firstURL).contains("/api/sessions/mirrored/gh-permission-request"))
    }

    func testRenderStripAndChipFixtures() async throws {
        let directory = URL(fileURLWithPath: "/private/tmp/claude-501/s/938440807932/scratchpad/renders")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let fake = IOSGhGrantRecorder(); fake.rows = ["a": request()]
        let model = model(fake); defer { model.teardown() }
        await model.refresh()
        for writable in [true, false] {
            fake.writable = writable
            let view = VStack(alignment: .leading, spacing: 16) {
                IOSGhGrantChip(sessionID: "a", grant: .init(permission: .workflows, grantedAt: 1, grantedBy: "token:iPhone"), model: model)
                IOSGhPermissionStripContent(sessionID: "a", request: request(), model: model)
            }.padding(16).frame(width: 390).background(SessionListStyle.background)
                .preferredColorScheme(.dark)
            let renderer = ImageRenderer(content: view); renderer.scale = 2
            let png = try XCTUnwrap(renderer.uiImage?.pngData())
            XCTAssertGreaterThan(png.count, 5_000)
            try png.write(to: directory.appendingPathComponent("gh-grants-strip-chip\(writable ? "" : "-read-only").png"))
        }
    }
}

@MainActor
private final class IOSGhGrantRecorder {
    var rows: [String: Components.Schemas.GhPermissionRequest] = [:]
    var reads = 0
    var answers: [String] = []
    var revocations: [String] = []
    var writable = true
    var current = true
    var failure: ShepherdError?
    var holdSnapshot = false
    var pendingSnapshot: CheckedContinuation<[String: Components.Schemas.GhPermissionRequest], Never>?
    var holdAnswer = false
    var pendingAnswer: CheckedContinuation<Void, Never>?
    func snapshot() async throws -> [String: Components.Schemas.GhPermissionRequest] {
        reads += 1
        if holdSnapshot { return await withCheckedContinuation { pendingSnapshot = $0 } }
        return rows
    }
    func answer(_ id: String, _ outcome: Components.Schemas.GhPermissionAnswer.OutcomePayload) async throws {
        answers.append(id + ":" + outcome.rawValue)
        if let failure { throw failure }
        if holdAnswer { await withCheckedContinuation { pendingAnswer = $0 } }
    }
    func revoke(_ id: String, _ permission: String) async throws {
        revocations.append(id + ":" + permission)
        if let failure { throw failure }
    }
}

@Observable @MainActor
private final class IOSGhGrantConnection {
    var state: ConnectionState = .live
    @ObservationIgnored var seen: [ConnectionState] = []
    func read() -> ConnectionState { seen.append(state); return state }
}
