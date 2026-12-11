import XCTest
import SwiftUI
import UIKit
@testable import ShepherdAppCore
import ShepherdKit
@testable import ShepherdIOS

@MainActor
final class IOSSessionViewTests: XCTestCase {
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
