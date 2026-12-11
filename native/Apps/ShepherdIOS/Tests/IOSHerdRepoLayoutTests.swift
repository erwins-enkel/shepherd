import XCTest
import SwiftUI
import ShepherdKit
@testable import ShepherdAppCore
@testable import ShepherdIOS

@MainActor
final class IOSHerdRepoLayoutTests: XCTestCase {
    private func session(_ id: String, repo: String = "/repos/app", status: SessionStatusKnown = .idle) -> Session {
        var session = PreviewData.session(id: id, desig: "TASK-\(id)", status: .init(known: status))
        session.repoPath = repo
        return session
    }
    private func source(_ name: String = "studio", sessions: [Session], stages: [String: HerdStage] = [:]) -> IOSMergedSessionPresentation.Source {
        let sidebar = SidebarModel(reads: .stub, now: { 1_800_000_000_000 })
        sidebar.install(sessions: sessions)
        sidebar.gitStage = { stages[$0.id] }
        let profile = ServerProfile(name: name, baseURL: URL(string: "https://\(name).fixture.invalid")!,
            mode: .remote, credentialKey: name)
        return .init(profile: profile, groups: sidebar.groups, sessions: sessions,
            rendered: sessions.map(sidebar.rendered), git: [:], finished: [], owed: [])
    }

    func testIdleTallyExcludesSessionsWaitingForMerge() {
        let src = source(sessions: [session("idle"), session("green"), session("ready")],
            stages: ["green": .awaitingMerge, "ready": .ready])
        let snapshot = IOSMergedSessionPresentation.merge([src], selectedRepos: [])
        XCTAssertEqual(snapshot.tallies.idle, 1)
        XCTAssertEqual(snapshot.tallies.total, 3)
    }

    private func mirror(_ id: String, repo: String = "/remote/app", status: SessionStatusKnown = .running,
                        merge: Bool = false) -> Session {
        var copy = session(id, repo: repo, status: status)
        copy.host = SessionHost(instanceId: "remote-id", name: "MacBook", platform: .init(known: .macos))
        copy.connection = SessionConnection(state: .init(known: .connected), since: 1)
        copy.readyToMerge = merge
        return copy
    }

    func testStatusClassificationUsesRenderedStatusBeforeStage() {
        for stage in [HerdStage.awaitingMerge, .ready] {
            XCTAssertEqual(IOSHerdStatus.of(rendered: .init(known: .idle), stage: stage), .merge)
            XCTAssertEqual(IOSHerdStatus.of(rendered: .init(known: .done), stage: stage), .merge)
            XCTAssertEqual(IOSHerdStatus.of(rendered: .init(known: .running), stage: stage), .running)
            XCTAssertEqual(IOSHerdStatus.of(rendered: .init(known: .blocked), stage: stage), .blocked)
        }
        XCTAssertEqual(IOSHerdStatus.of(rendered: .init(known: .idle), stage: .active), .idle)
        XCTAssertNil(IOSHerdStatus.of(rendered: .init(known: .done), stage: .active))
        XCTAssertNil(IOSHerdStatus.of(rendered: .init(known: .archived), stage: .ready))
        XCTAssertNil(IOSHerdStatus.of(rendered: .init(unknown: "future"), stage: .ready))
        let row = IOSMergedSessionPresentation.Row(profile: source(sessions: []).profile,
            session: session("working", status: .running), stage: .ready, status: .running)
        XCTAssertNil(row.stageTagKey)
    }

    func testStatusFilterNarrowsLifecycleEpicAndMirrorWithoutChangingCounts() {
        var child = session("epic-merge", status: .done)
        child.epicParent = 7; child.issueNumber = 8; child.auto = true
        var otherChild = session("epic-idle")
        otherChild.epicParent = 7; otherChild.issueNumber = 9
        var src = source(sessions: [session("idle"), session("merge"), session("busy", status: .running), child, otherChild],
            stages: ["merge": .awaitingMerge, child.id: .ready])
        src.remote = [mirror("remote-merge", status: .idle, merge: true), mirror("remote-busy")]
        let all = IOSMergedSessionPresentation.merge([src], selectedRepos: [])
        let filtered = IOSMergedSessionPresentation.merge([src], selectedRepos: [], statusFilter: .merge)
        XCTAssertEqual(filtered.groups.flatMap(\.rows).map(\.session.id), ["merge", "remote-merge"])
        XCTAssertEqual(filtered.epicGroups.flatMap(\.rows).map(\.session.id), [child.id])
        XCTAssertEqual(filtered.tallies.merge, 3)
        XCTAssertEqual(filtered.tallies.idle, 2)
        XCTAssertEqual(filtered.tallies.active, 2)
        XCTAssertEqual(filtered.tallies.total, all.tallies.total)
        XCTAssertEqual(filtered.originCounts, all.originCounts)
        let drain = IOSMergedSessionPresentation.merge([src], selectedRepos: [], origin: .drain, statusFilter: .merge)
        XCTAssertTrue(drain.groups.isEmpty)
        XCTAssertEqual(drain.epicGroups.flatMap(\.rows).map(\.session.id), [child.id])
        XCTAssertEqual(drain.originCounts, all.originCounts)
        let none = IOSMergedSessionPresentation.merge([src], selectedRepos: [], statusFilter: .blocked)
        XCTAssertTrue(none.groups.isEmpty); XCTAssertTrue(none.epicGroups.isEmpty)
        XCTAssertEqual(none.tallies.merge, 3)
    }

    func testRenderedUpgradeAndCollidingIDsStayScopedToTheirServer() {
        var a = source("studio", sessions: [session("same", status: .blocked)], stages: ["same": .ready])
        var rendered = a.sessions[0]; rendered.status = .init(known: .running)
        a = .init(profile: a.profile, groups: a.groups, sessions: a.sessions, rendered: [rendered], git: [:], finished: [], owed: [])
        let b = source("laptop", sessions: [session("same")], stages: ["same": .ready])
        let snapshot = IOSMergedSessionPresentation.merge([a, b], selectedRepos: [], statusFilter: .merge)
        XCTAssertEqual(snapshot.tallies.active, 1); XCTAssertEqual(snapshot.tallies.merge, 1)
        XCTAssertEqual(snapshot.groups.flatMap(\.rows).map(\.profile.id), [b.profile.id])
    }

    func testRepoSectionsCombineNamesPreserveStagesAndCountEpicMembersAbove() {
        var child = session("child", repo: "/studio/zebra", status: .blocked)
        child.epicParent = 7; child.issueNumber = 8
        let a = source("studio", sessions: [session("green", repo: "/studio/zebra"),
            session("busy", repo: "/studio/zebra", status: .running), child,
            session("apple", repo: "/studio/apple")], stages: ["green": .awaitingMerge])
        var b = source("laptop", sessions: [session("idle", repo: "/laptop/zebra"),
            session("epic-only", repo: "/laptop/above")])
        var epicOnly = b.sessions[1]; epicOnly.epicParent = 10; epicOnly.issueNumber = 11
        b = source("laptop", sessions: [b.sessions[0], epicOnly])
        b.remote = [mirror("remote-local", repo: "/mirror/zebra"), mirror("remote-only", repo: "/mirror/bear")]
        let sections = IOSMergedSessionPresentation.repoSections(IOSMergedSessionPresentation.merge([a, b], selectedRepos: []))
        XCTAssertEqual(sections.map(\.name), ["above", "apple", "bear", "zebra"])
        XCTAssertEqual(sections.map(\.key), ["above", "apple", "remote:bear", "zebra"])
        let zebra = sections.last!
        XCTAssertEqual(zebra.rows.last?.session.id, "green")
        XCTAssertEqual(zebra.rows.last?.stage, .awaitingMerge)
        XCTAssertEqual(Set(zebra.rows.map(\.session.id)), ["busy", "idle", "remote-local", "green"])
        XCTAssertEqual(zebra.above, 1)
        XCTAssertEqual(zebra.counts[.running], 2); XCTAssertEqual(zebra.counts[.idle], 1)
        XCTAssertEqual(zebra.counts[.blocked], 1); XCTAssertEqual(zebra.counts[.merge], 1)
        XCTAssertEqual(sections[0].above, 1); XCTAssertTrue(sections[0].rows.isEmpty)
        let filtered = IOSMergedSessionPresentation.repoSections(IOSMergedSessionPresentation.merge([a, b], selectedRepos: [], statusFilter: .merge))
        XCTAssertEqual(filtered.map(\.name), ["zebra"])
        XCTAssertEqual(filtered[0].counts[.merge], 1); XCTAssertEqual(filtered[0].above, 0)
        XCTAssertEqual(filtered[0].rows[0].stageTagKey.map { L.t($0) }, L.t("topbar_merge_label"))
    }

    func testTalliesRetainMergeClassificationWhenPanelLensesHaveNoGroups() throws {
        var src = source(sessions: [session("green"), session("review"), session("ready", status: .done)])
        let git = try JSONDecoder().decode(GitState.self, from: Data("""
        {"state":"open","checks":"success","deployConfigured":false}
        """.utf8))
        var ready = src.sessions[2]; ready.readyToMerge = true
        src = .init(profile: src.profile, groups: [], sessions: [src.sessions[0], src.sessions[1], ready],
            rendered: [src.sessions[0], src.sessions[1], ready], git: ["green": git, "review": git],
            finished: [], owed: [], reviewing: ["review"])
        for lens in [HerdLens.next, .owed, .ready] {
            let snapshot = IOSMergedSessionPresentation.merge([src], selectedRepos: [], lens: lens)
            XCTAssertEqual(snapshot.tallies.merge, 2)
            XCTAssertEqual(snapshot.tallies.idle, 1)
        }
    }

    func testWaitingStageTagsReuseWebCopy() {
        let profile = source(sessions: []).profile
        for (stage, key) in [(HerdStage.waitingOnReviewer, "herd_stage_name_waiting_reviewer"),
                             (.waitingOnMerger, "herd_stage_name_waiting_merger")] {
            let row = IOSMergedSessionPresentation.Row(profile: profile, session: session("waiting"), stage: stage)
            XCTAssertEqual(row.stageTagKey.map { String(describing: $0) }, key)
        }
    }

    func testRenderRepoControlsAtCompactAndAccessibilityWidths() throws {
        let directory = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent("../../../../.superpowers/ios-4231").standardizedFileURL
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        var section = IOSMergedSessionPresentation.RepoSection(key: "long-repo", name: "a-long-repository-name-that-wraps")
        section.above = 3
        section.counts = [.running: 12, .idle: 234, .blocked: 5, .merge: 67]
        for (name, width, size) in [("compact", 320.0, DynamicTypeSize.large),
                                    ("accessibility", 390.0, .accessibility3)] {
            let renderer = ImageRenderer(content: VStack(alignment: .leading, spacing: 8) {
                IOSHerdTallies(tallies: .init(active: 12, idle: 234, blocked: 5, merge: 67, total: 318),
                    status: .merge, pick: { _ in })
                IOSHerdGroupBar(layout: .constant(.repo), status: .merge, showSwitch: true, clear: {})
                IOSHerdRepoSections(sections: [section], collapsed: [], status: .merge,
                    toggle: { _ in }, pickStatus: { _ in }, card: { _ in EmptyView() },
                    mirroredCard: { _ in EmptyView() })
            }.padding(.vertical, 8).frame(width: width)
                .environment(\.dynamicTypeSize, size)
                .background(SessionListStyle.background).preferredColorScheme(.dark))
            renderer.scale = 2
            let image = try XCTUnwrap(renderer.uiImage)
            try XCTUnwrap(image.pngData()).write(to: directory.appendingPathComponent("repo-controls-\(name).png"))
        }
    }

    func testLayoutAndCollapsedReposPersistButStatusFilterDoesNot() throws {
        let launch = try IOSLaunchEnvironment(configuration: .init(isIsolated: true))
        let catalogue = launch.makeModel(activeProfileKey: "catalogue")
        func hub() -> IOSServerHub {
            IOSServerHub(defaults: launch.defaults, catalogue: catalogue) { _ in
                launch.makeModel(activeProfileKey: "unused")
            }
        }
        let first = hub()
        XCTAssertEqual(first.herdLayout, .stage); XCTAssertTrue(first.collapsedRepos.isEmpty)
        first.herdLayout = .repo
        first.toggleRepoCollapsed("app"); first.toggleRepoCollapsed("remote:bear")
        first.pickStatus(.merge); XCTAssertEqual(first.statusFilter, .merge)
        first.pickStatus(.merge); XCTAssertNil(first.statusFilter)
        first.pickStatus(.idle)
        let restored = hub()
        XCTAssertEqual(restored.herdLayout, .repo)
        XCTAssertEqual(restored.collapsedRepos, ["app", "remote:bear"])
        XCTAssertNil(restored.statusFilter)
        restored.toggleRepoCollapsed("app")
        XCTAssertEqual(hub().collapsedRepos, ["remote:bear"])
    }
}
