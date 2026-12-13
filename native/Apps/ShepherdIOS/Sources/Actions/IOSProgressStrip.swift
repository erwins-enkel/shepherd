import SwiftUI
import ShepherdAppCore
import ShepherdKit

extension EnvironmentValues {
    /// False on the detail tabs that share the inline actions but not the progress strip
    /// (Activity, Info, Plan): the web shows it on Chat and Terminal only (`bottom-strip.ts`).
    @Entry var iosShowsProgressStrip = true
}

/// Review, CI and full auto-merge progress above Chat and Terminal (#4289, web #3911's bottom
/// strip). Part of the inline actions, so both tabs show the same strip with the web's priority
/// (`ProgressStripRules`); the other tabs hide it via `iosShowsProgressStrip`. It sits in the
/// layout above the content, never over the composer.
struct IOSProgressStrip: View {
    let session: Session
    @Bindable var state: IOSSessionActionState
    let git: GitState?
    let verdict: ReviewVerdict?
    let reviewing: Bool
    let planReviewing: Bool
    let mergeCard: Bool
    @Environment(\.iosShowsProgressStrip) private var shows

    var body: some View {
        if shows, session.status.known != .archived {
            // The pulse strip's overdue verdict moves with the clock; follow it at the same pace.
            TimelineView(.periodic(from: .now, by: 15)) { context in
                if let strip = strip(now: context.date) {
                    IOSProgressStripContent(strip: strip,
                        text: ProgressStripRules.text(strip, sha: git?.headSha, handedBack: session.autopilotPaused))
                }
            }
            // One read per session state: a tab switch rebuilds this view but sends nothing again.
            .task(id: needsAutoAddress) { if needsAutoAddress { await state.loadRepoAutoAddress() } }
        }
    }

    private var waitCode: String? {
        ProgressStripRules.waitCode(state.mergeModel.snapshot.automation, sessionID: session.id)
    }
    private var needsAutoAddress: Bool { (reviewing && !planReviewing) || waitCode == "changes_requested" }

    private func strip(now: Date) -> ProgressStripRules.Strip? {
        let pulse = !reviewing && IOSPulseActions.verdict(session: session, git: git, steers: state.steerLog,
            nowMs: now.timeIntervalSince1970 * 1000) != nil
        return ProgressStripRules.strip(sessionID: session.id, git: git, criticReviewing: reviewing,
            planReviewing: planReviewing, verdict: verdict, autoAddressOn: state.repoAutoAddress, pulseShown: pulse,
            automation: state.mergeModel.snapshot.automation, handedBack: session.autopilotPaused, mergeCard: mergeCard)
    }
}

/// Separate content so tests can render one strip without the clock.
struct IOSProgressStripContent: View {
    let strip: ProgressStripRules.Strip
    let text: String

    var body: some View {
        Label {
            Text(verbatim: text).foregroundStyle(SessionListStyle.bright)
                .fixedSize(horizontal: false, vertical: true)
        } icon: {
            Image(systemName: symbol).foregroundStyle(tint).accessibilityHidden(true)
        }
        .font(.system(.caption, design: .monospaced))
        .padding(.horizontal, 12).padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(tint.opacity(0.08))
        .overlay(alignment: .leading) { Rectangle().fill(tint).frame(width: 2) }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.updatesFrequently)
        .accessibilityIdentifier(identifier)
    }

    private var symbol: String {
        switch strip {
        case .review: "gearshape"
        case .ci: "gearshape.2"
        case .autoMerge: "arrow.triangle.merge"
        }
    }
    private var tint: Color {
        switch strip {
        case .review(let watch): watch ? SessionListStyle.muted : SessionListStyle.amber
        case .ci: SessionListStyle.amber
        case .autoMerge(_, let operatorOwned): operatorOwned ? SessionListStyle.amber : SessionListStyle.blue
        }
    }
    private var identifier: String {
        switch strip {
        case .review: "progress-strip-review"
        case .ci: "progress-strip-ci"
        case .autoMerge: "progress-strip-automerge"
        }
    }
}
