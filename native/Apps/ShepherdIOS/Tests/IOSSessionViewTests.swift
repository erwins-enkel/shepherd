import XCTest
import SwiftUI
import UIKit
@testable import ShepherdAppCore
import ShepherdKit
@testable import ShepherdIOS

@MainActor
final class IOSSessionViewTests: XCTestCase {
    /// #3887: a clean terminal is a bare shell — no Chat tab, and the Chat start tab (or a
    /// "Show in Chat" reveal) lands on the terminal. An agent session keeps Chat first.
    func testCleanTerminalDropsChatAndOpensOnTerminal() {
        var shell = PreviewData.session(id: "shell")
        shell.terminal = true
        let agent = PreviewData.session(id: "agent")
        typealias Content = IOSSessionDetailContent<EmptyView>
        XCTAssertEqual(Content.tabs(session: shell, hasPlan: false), [.terminal, .activity, .info])
        XCTAssertEqual(Content.tabs(session: agent, hasPlan: true), IOSSessionDetailTab.allCases)
        func content(_ session: Session) -> Content {
            Content(session: session, model: DetailModel(loaders: .stubbed()),
                terminal: IOSTerminalPresentation(session: TerminalSessionModel(sessionID: session.id, reply: { _ in },
                    makeAttachment: { _, _ in fatalError("No PTY in a tab test") }), reply: { _ in }),
                allowsInput: true, fontSize: .constant(12),
                surface: EmptyView())
        }
        XCTAssertEqual(content(shell).shownTab, .terminal)
        XCTAssertEqual(content(agent).shownTab, .chat)
        XCTAssertFalse(IOSRemoteSessionDetailView.offersChat(shell))
        XCTAssertTrue(IOSRemoteSessionDetailView.offersChat(agent))
    }

    func testOwedNavigationLabelHas44PointMinimumAtDefaultAndLargeType() {
        for category in [UIContentSizeCategory.large, .accessibilityExtraExtraExtraLarge] {
            let parent = UIViewController()
            let host = UIHostingController(rootView: IOSOwedNavigationLabel(title: "TASK · Title"))
            parent.addChild(host)
            parent.setOverrideTraitCollection(UITraitCollection(preferredContentSizeCategory: category), forChild: host)
            host.loadViewIfNeeded()
            let size = host.sizeThatFits(in: CGSize(width: 320, height: 1000))
            XCTAssertGreaterThanOrEqual(size.height, 44)
            XCTAssertGreaterThanOrEqual(size.width, 44)
        }
    }

    /// #3998: an uncertain handoff with gaps stays one line until opened, then wraps its notes and
    /// gaps inside a phone width instead of clipping them.
    func testProviderHandoffStripExpandsToWrappedNotesAndGaps() {
        let handoff = ProviderHandoffStatus(id: "h1", phase: .init(known: .uncertain), sourceProvider: .claude,
            targetProvider: .codex, gaps: ["git:dirty", "plan:changed"], omitted: 0)
        let copy = ProviderHandoffCopy(handoff)
        func height(expanded: Bool) -> CGFloat {
            let host = UIHostingController(rootView: IOSProviderHandoffStrip(copy: copy, expanded: expanded))
            host.loadViewIfNeeded()
            return host.sizeThatFits(in: CGSize(width: 320, height: 2000)).height
        }
        let collapsed = height(expanded: false)
        XCTAssertGreaterThanOrEqual(collapsed, 32)
        XCTAssertLessThan(collapsed, 60)
        XCTAssertGreaterThan(height(expanded: true), collapsed * 3)
    }

    /// #4289: the progress strip wraps its copy at large type instead of truncating it.
    func testProgressStripWrapsAtLargeType() {
        let strip = ProgressStripRules.Strip.autoMerge(code: "rebase_cap", operatorOwned: true)
        let text = ProgressStripRules.text(strip, sha: nil, handedBack: false)
        func height(_ size: DynamicTypeSize) -> CGFloat {
            let host = UIHostingController(rootView: IOSProgressStripContent(strip: strip, text: text)
                .environment(\.dynamicTypeSize, size))
            host.loadViewIfNeeded()
            return host.sizeThatFits(in: CGSize(width: 320, height: 2000)).height
        }
        let regular = height(.large)
        XCTAssertGreaterThanOrEqual(regular, 32)
        XCTAssertGreaterThan(height(.accessibility5), regular * 2)
    }

    func testPhoneMovesLiveLensesAndReposToBottomAndPanelLensesToMenu() {
        for sizeClass: UserInterfaceSizeClass? in [.compact, nil] {
            let layout = IOSSessionListLayout(sizeClass: sizeClass)
            XCTAssertTrue(layout.bottomBar)
            XCTAssertFalse(layout.repoRail)
            XCTAssertEqual(layout.stripLenses, [.next, .all, .ready])
            XCTAssertEqual(layout.menuLenses, [.done, .owed])
            XCTAssertEqual(Set(layout.stripLenses + layout.menuLenses), Set(HerdLens.allCases))
        }
    }

    func testTouchWideRetainsAllTopLensesAndResizeKeepsPanelSelectionAndRepoFilter() {
        let wide = IOSSessionListLayout(sizeClass: .regular)
        XCTAssertFalse(wide.bottomBar)
        XCTAssertTrue(wide.repoRail)
        XCTAssertEqual(wide.stripLenses, HerdLens.allCases)
        XCTAssertTrue(wide.menuLenses.isEmpty)
        let sidebar = SidebarModel(reads: .stub, now: { 1_800_000_000_000 })
        sidebar.lens = .owed
        sidebar.install(sessions: [PreviewData.session()])
        let repo = sidebar.chips.first!.path
        sidebar.toggleRepo(repo, additive: false)
        let phone = IOSSessionListLayout(sizeClass: .compact)
        XCTAssertTrue(phone.menuLenses.contains(sidebar.lens))
        XCTAssertTrue(wide.stripLenses.contains(sidebar.lens))
        XCTAssertEqual(sidebar.lens, .owed)
        XCTAssertEqual(sidebar.activeRepos, [repo])
    }

    func testActivityStatesAndServerOrdering() {
        XCTAssertEqual(ActivityView.phase(for: .loading), .loading)
        XCTAssertEqual(ActivityView.phase(for: .failed("offline")), .failed("offline"))
        XCTAssertEqual(ActivityView.phase(for: .ready([])), .empty(L.t("activity_empty")))
        let entry = ActivityEntry(ts: 1, tool: "Read", summary: "a", status: .init(known: .ok))
        XCTAssertEqual(ActivityView.phase(for: .ready([entry])), .content)
    }
    /// #4291: the task name leads with the agent type as a suffix; without one the agent type
    /// is the title. Live rows sort first, and durations clamp clock skew like the web.
    func testSubagentRowsUseTaskNamesWithAgentTypeFallback() {
        let rows = IOSSubagentRow.rows([
            SubagentEntry(agentId: "done", agentType: "Explore", startedAt: 0, endedAt: 3_725_000, description: "Map the herd"),
            SubagentEntry(agentId: "live", agentType: "general-purpose", startedAt: 1_000, description: "  "),
        ])
        XCTAssertEqual(rows.map(\.id), ["live", "done"])
        XCTAssertEqual(rows[0].title, "general-purpose")
        XCTAssertNil(rows[0].agentType)
        XCTAssertTrue(rows[0].live)
        XCTAssertEqual(rows[0].duration(now: 62_000), "1:01")
        XCTAssertEqual(rows[0].duration(now: 0), "0:00")
        XCTAssertEqual(rows[1].title, "Map the herd")
        XCTAssertEqual(rows[1].agentType, "Explore")
        XCTAssertFalse(rows[1].live)
        XCTAssertEqual(rows[1].duration(now: 0), "1:02:05")
    }
    func testDetailIdentityChangesBetweenModels() {
        let first = DetailModel(loaders: .stubbed())
        let second = DetailModel(loaders: .stubbed())
        XCTAssertNotEqual(DetailTaskKey(session: "same", model: first), DetailTaskKey(session: "same", model: second))
        XCTAssertEqual(SessionStatusStyle.label(.init(unknown: "future")), "FUTURE")
    }
    func testFailedForegroundActivityRetriesOnLiveRecovery() async {
        var reads = 0
        var loaders = DetailModel.Loaders.stubbed()
        loaders.activity = { _ in
            reads += 1
            if reads == 1 { throw ShepherdError.unauthenticated }
            return []
        }
        let detail = DetailModel(loaders: loaders)
        let recovery = IOSVisibleActivityRecovery(detail: detail, selectedID: { "s1" }, isCurrent: { true })
        await recovery.reloadVisibleActivityIfNeeded()
        XCTAssertNotNil(detail.activity["s1"]?.failure)
        await recovery.reloadVisibleActivityIfNeeded()
        XCTAssertEqual(detail.activity["s1"], .ready([]))
        XCTAssertEqual(reads, 2)
    }
    func testSupersededActivationCannotRecover() async {
        var reads = 0
        var loaders = DetailModel.Loaders.stubbed()
        loaders.activity = { _ in reads += 1; return [] }
        let detail = DetailModel(loaders: loaders)
        let recovery = IOSVisibleActivityRecovery(detail: detail, selectedID: { "s1" }, isCurrent: { false })
        await recovery.reloadVisibleActivityIfNeeded()
        XCTAssertEqual(reads, 0)
    }

}
