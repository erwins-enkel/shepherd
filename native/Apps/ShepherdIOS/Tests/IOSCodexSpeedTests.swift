import XCTest
import SwiftUI
import UIKit
import ShepherdKit
@testable import ShepherdAppCore
@testable import ShepherdIOS

@MainActor
final class IOSCodexSpeedTests: XCTestCase {
    func testStripVisibleOnlyForCodexSessionsWithSpeedField() {
        var session = PreviewData.session(agentProvider: .codex)
        XCTAssertFalse(IOSCodexSpeedStrip.isVisible(session))
        session.codexSpeed = .fast
        XCTAssertTrue(IOSCodexSpeedStrip.isVisible(session))
        func height(_ session: Session) -> CGFloat {
            let host = UIHostingController(rootView: IOSCodexSpeedStrip(session: session))
            host.loadViewIfNeeded()
            return host.sizeThatFits(in: CGSize(width: 320, height: 1000)).height
        }
        XCTAssertGreaterThanOrEqual(height(session), 44)
        session.agentProvider = .claude
        XCTAssertFalse(IOSCodexSpeedStrip.isVisible(session))
        XCTAssertEqual(height(session), 0)
        session.agentProvider = .codex; session.codexSpeed = nil
        XCTAssertEqual(height(session), 0)
    }
    func testMirroredStripRemainsVisibleWhenMachineDisconnects() {
        var session = PreviewData.session(agentProvider: .codex); session.codexSpeed = .fast
        session.host = .init(instanceId: "machine", name: "Mac", platform: .init(known: .macos))
        for connected in [true, false] {
            session.connection = .init(state: .init(known: connected ? .connected : .disconnected), since: 1)
            XCTAssertTrue(IOSCodexSpeedStrip.isVisible(session))
        }
    }
    func testMirroredControlsNeverRequestUnsupportedRoutesAndLocalReadOnlyBlocksSaves() async throws {
        let launch = try IOSLaunchEnvironment(configuration: .init(isIsolated: true))
        let app = launch.makeModel(activeProfileKey: "codex-speed", persistsProfileCatalogue: false)
        defer { app.deactivate() }
        app.liveRequestAudit = nil; app.allowsTerminalInput = true
        app.makeClient = { profile, credentials, _ in
            let configuration = URLSessionConfiguration.ephemeral
            configuration.protocolClasses = [IOSMultiServerFixtureTransport.self]
            return try ShepherdClient(profile: profile, credentials: credentials,
                urlSession: URLSession(configuration: configuration), requestAttempts: 1)
        }
        let profile = try app.addRemoteProfile(name: "speed",
            address: "https://speed-\(UUID().uuidString.lowercased()).multi.fixture.invalid")
        try launch.credentials.save(.init(token: "fixture", tokenId: "fixture"), for: profile.credentialKey)
        var session = PreviewData.session(id: "speed", agentProvider: .codex); session.codexSpeed = .fast
        session.host = .init(instanceId: "machine", name: "Mac", platform: .init(known: .macos))
        session.connection = .init(state: .init(known: .connected), since: 1)
        IOSMultiServerFixtureTransport.set([session], for: profile.baseURL)
        await app.activate(profile)
        let deadline = ContinuousClock.now.advanced(by: .seconds(15))
        while app.store?.hasLoadedSessions != true && ContinuousClock.now < deadline { await Task.yield() }
        let store = try XCTUnwrap(app.store)
        XCTAssertTrue(store.hasLoadedSessions)
        for connected in [true, false] {
            session.connection = .init(state: .init(known: connected ? .connected : .disconnected), since: 1)
            store.acceptSession(session)
            let target = IOSCodexSpeedControl(owner: app, store: store, sessionID: session.id)
            XCTAssertTrue(target.current)
            XCTAssertEqual(store.canOperateSession(id: session.id), connected)
            XCTAssertTrue(IOSCodexSpeedStrip.isVisible(try XCTUnwrap(target.session)))
            XCTAssertFalse(target.writable)
            await target.control.load(); await target.control.select(.codex)
            XCTAssertEqual(target.control.options?.fastUnavailable, "unknown")
            XCTAssertEqual(target.control.failure, L.t("native_error_forbidden"))
        }
        var local = PreviewData.session(id: "local-speed", agentProvider: .codex); local.codexSpeed = .fast
        store.acceptSession(local)
        let target = IOSCodexSpeedControl(owner: app, store: store, sessionID: local.id)
        XCTAssertTrue(target.writable)
        app.liveRequestAudit = ReadOnlyRequestAudit()
        XCTAssertFalse(target.writable)
        await target.control.select(.codex)
        XCTAssertEqual(target.control.failure, L.t("native_error_forbidden"))
        XCTAssertFalse(IOSMultiServerFixtureTransport.requests(at: profile.baseURL).contains { $0.hasSuffix("/codex-speed") })
        app.deactivate()
        XCTAssertFalse(target.current); XCTAssertFalse(target.writable)
    }
    func testStripReportsObservationInsteadOfSavedSelection() {
        var session = PreviewData.session(agentProvider: .codex)
        session.codexSpeed = .fast
        session.codexSpeedLaunch = .init(applied: .standard, startedAt: 10)
        session.codexSpeedObserved = .init(tier: "default", at: 11)
        XCTAssertEqual(IOSCodexSpeedStrip.summary(session), L.t("codex_speed_effective", L.t("codex_speed_standard")))
        XCTAssertEqual(IOSCodexSpeedStrip.summary(session, live: .init(tier: "priority", at: 12)), L.t("codex_speed_effective", L.t("codex_speed_fast")))
        session.codexSpeedLaunch = .init(applied: .fast, startedAt: 12)
        XCTAssertEqual(IOSCodexSpeedStrip.summary(session), L.t("codex_speed_effective", L.t("codex_speed_unknown")))
    }
    func testStripWrapsAtAccessibilityTypeSizes() {
        var session = PreviewData.session(agentProvider: .codex); session.codexSpeed = .fast
        session.codexSpeedLaunch = .init(applied: .fast, startedAt: 10)
        session.codexSpeedObserved = .init(tier: "future tier with a longer name", at: 11)
        let host = UIHostingController(rootView: IOSCodexSpeedStrip(session: session).environment(\.dynamicTypeSize, .accessibility5))
        host.loadViewIfNeeded()
        let size = host.sizeThatFits(in: CGSize(width: 320, height: 2000))
        // SwiftUI rounds the measured width outward to a physical display pixel.
        let pixel = 1 / max(host.traitCollection.displayScale, 1)
        XCTAssertLessThanOrEqual(size.width, 320 + pixel)
        XCTAssertGreaterThan(size.height, 44)
    }
}
