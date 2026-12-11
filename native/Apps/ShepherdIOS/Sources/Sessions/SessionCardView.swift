import SwiftUI
import ShepherdAppCore
import ShepherdKit

struct SessionCardView: View {
    let card: IOSSessionListPresentation.Card
    var selected = false
    var serverName: String?
    var rowID: String?
    /// The member's place in its epic; nil outside an epic group or before the epic loaded.
    var chain: EpicChain? = nil
    /// Only Repo layout needs the lifecycle cue that its section heading cannot convey.
    var stageTag: String? = nil
    var stageTagTint = SessionListStyle.muted
    /// Integrated into its epic (#3016): the note, which explains itself on tap.
    var integrated: IntegratedChildNote? = nil
    let select: () -> Void
    @State private var explanation: IOSExplanation?
    @Environment(AppModel.self) private var app: AppModel?
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.openURL) private var openURL
    /// The color of the machine a mirrored session runs on, while its link is up (#3055).
    private var machine: Color? {
        guard let host = card.session.host, !RemoteSessionCopy.isDisconnected(card.session.connection) else { return nil }
        return SessionListStyle.machineTint(host.instanceId)
    }

    var body: some View {
        Button(action: select) {
            VStack(alignment: .leading, spacing: 6) {
                if typeSize.isAccessibilitySize {
                    VStack(alignment: .leading, spacing: 5) {
                        HStack(alignment: .top, spacing: 10) { status; title }
                        promptAndSummary
                        SessionBadgeFlow(badges: card.badges, machine: machine)
                        HStack { Spacer(); age }
                    }
                } else {
                    HStack(alignment: .top, spacing: 10) {
                        status.frame(width: 12).padding(.top, 4)
                        VStack(alignment: .leading, spacing: 5) { title; promptAndSummary }
                        VStack(alignment: .trailing, spacing: 5) {
                            SessionBadgeFlow(badges: card.badges, machine: machine, stacked: true)
                            age
                        }
                        .fixedSize(horizontal: true, vertical: true)
                    }
                }
                if let stageTag {
                    Text(verbatim: stageTag).sessionFont(label: true).foregroundStyle(stageTagTint)
                        .padding(.leading, typeSize.isAccessibilitySize ? 0 : 22)
                }
                if let integrated {
                    IOSIntegratedNoteButton(note: integrated) { explanation = IOSExplanation(explanation: integrated.explanation) }
                        .padding(.leading, typeSize.isAccessibilitySize ? 0 : 22)
                }
                if reviewCount > 0 {
                    Text(verbatim: IOSReviewFeedback.countLabel(reviewCount))
                        .sessionFont(label: true).foregroundStyle(SessionListStyle.amber)
                        .padding(.leading, typeSize.isAccessibilitySize ? 0 : 22)
                }
                if !card.heartbeat.isEmpty { heartbeat.padding(.leading, 22) }
                if let chain {
                    IOSEpicChainStrip(chain: chain)
                        .padding(.leading, typeSize.isAccessibilitySize ? 0 : 22)
                }
                ViewThatFits(in: .horizontal) {
                    HStack(alignment: .center) { metadata; Spacer(minLength: 6); progress }
                    VStack(alignment: .leading, spacing: 5) { metadata; progress }
                }
                .padding(.leading, typeSize.isAccessibilitySize ? 0 : 22)
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(selected ? SessionListStyle.selected : SessionListStyle.panel)
            .overlay { Rectangle().stroke(selected ? SessionListStyle.brightLine : SessionListStyle.line, lineWidth: 1) }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: accessibilityLabel))
        .accessibilityHint(L.t(card.opensPlan
            ? "native_ios_plan_open_hint" : "native_ios_open_session_hint"))
        .accessibilityIdentifier("session-row-\(rowID ?? card.id)")
        // The row hides its children from VoiceOver, so badge links (#4282) surface as actions.
        .accessibilityActions {
            ForEach(card.badges.filter { $0.linkLabel != nil && $0.url != nil }) { badge in
                Button(badge.linkLabel ?? "") { if let url = badge.url { openURL(url) } }
            }
            if let integrated {
                Button(integrated.explanation.title) { explanation = IOSExplanation(explanation: integrated.explanation) }
            }
        }
        .sheet(item: $explanation) { item in IOSExplanationSheet(explanation: item.explanation) { explanation = nil } }
    }

    @ViewBuilder private var promptAndSummary: some View {
        if !card.session.prompt.isEmpty {
            Text(verbatim: card.session.prompt)
                .sessionFont().foregroundStyle(SessionListStyle.ink)
                .lineLimit(typeSize.isAccessibilitySize ? nil : 1)
                .fixedSize(horizontal: false, vertical: true)
        }
        if let summary = card.summary {
            Text(verbatim: summary).sessionFont(label: true)
                .foregroundStyle(SessionListStyle.muted)
                .lineLimit(typeSize.isAccessibilitySize ? nil : 1)
        }
    }

    private var heartbeat: some View {
        HStack(spacing: 2) {
            ForEach(card.heartbeat) { cell in
                Rectangle()
                    .fill(cell.level == 0 ? SessionListStyle.line : cell.error ? SessionListStyle.red : SessionListStyle.amber.opacity(cell.newest ? 1 : Double(cell.level) / 5 + 0.2))
                    .frame(maxWidth: .infinity).frame(height: 10)
                    .overlay { if cell.error { Rectangle().stroke(SessionListStyle.bright, lineWidth: 1) } }
            }
        }
        .accessibilityHidden(true)
        .accessibilityIdentifier("herd-heartbeat")
    }

    private var title: some View {
        Text(verbatim: card.session.name).sessionFont(weight: .semibold)
            .foregroundStyle(SessionListStyle.bright)
            .lineLimit(typeSize.isAccessibilitySize ? nil : 1)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
    private var age: some View {
        Text(verbatim: card.age).sessionFont(label: true).monospacedDigit()
            .foregroundStyle(SessionListStyle.ink).fixedSize()
    }
    private var metadata: some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(verbatim: card.metadata).sessionFont(label: true)
                .foregroundStyle(SessionListStyle.muted).fixedSize(horizontal: false, vertical: true)
            if let serverName { IOSServerHint(name: serverName) }
        }
    }

    @ViewBuilder private var status: some View {
        if card.progress.terminal != nil {
            Circle().stroke(SessionListStyle.slate, lineWidth: 2).frame(width: 8, height: 8)
        } else if card.displayed.readyToMerge {
            Image(systemName: "checkmark").foregroundStyle(SessionListStyle.green)
        } else if card.displayed.status.known == .blocked {
            Image(systemName: "exclamationmark.circle.fill").foregroundStyle(SessionListStyle.red)
        } else if card.displayed.status.known == .done {
            Circle().stroke(SessionListStyle.slate, lineWidth: 2).frame(width: 8, height: 8)
        } else {
            Circle().fill(card.displayed.status.known == .running ? SessionListStyle.amber : SessionListStyle.slate)
                .frame(width: 8, height: 8)
        }
    }

    private var progress: some View {
        HStack(spacing: 3) {
            ForEach(card.progress.segments) { segment in
                RoundedRectangle(cornerRadius: 1)
                    .fill(segment.isHollow ? .clear : SessionListStyle.badgeTint(segment.color))
                    .frame(width: 10, height: segment.height)
                    .overlay {
                        RoundedRectangle(cornerRadius: 1)
                            .stroke(SessionListStyle.badgeTint(segment.color), lineWidth: segment.outlineWidth)
                    }
            }
        }
        .fixedSize()
    }

    private var reviewCount: Int { app?.extension(ReviewFeedbackModel.self)?.items(for: card.session.id, host: card.session.host?.instanceId).count ?? 0 }

    private var accessibilityLabel: String {
        [card.session.desig, card.session.name, stageTag ?? "",
         card.progress.terminal != nil ? card.progress.accessibilityLabel
            : card.displayed.readyToMerge ? L.t("status_ready_to_merge") : SessionStatusStyle.label(card.displayed.status),
         L.t("native_ios_session_age", card.age), card.session.prompt, card.summary ?? "",
         card.badges.map { ([$0.text] + $0.markers.map(\.text)).joined(separator: ", ") }.joined(separator: ", "),
         card.metadata, serverName.map { L.t("native_ios_server_hint", $0) } ?? "", card.progress.accessibilityLabel,
         card.heartbeat.isEmpty ? "" : L.t("heartbeat_pop_intro") + ": " +
            (card.heartbeat.contains { $0.error } ? L.t("heartbeat_legend_error_label")
                : card.heartbeat.contains { $0.level > 0 } ? L.t("heartbeat_legend_active_label") : L.t("heartbeat_legend_idle_label")),
         integrated?.label ?? "",
         reviewCount > 0 ? IOSReviewFeedback.countLabel(reviewCount) : "",
         chain.map(IOSEpicChainStrip.accessibilityText) ?? ""]
            .filter { !$0.isEmpty }.joined(separator: ". ")
    }
}

struct SessionBadgeFlow: View {
    let badges: [SessionBadge]
    /// Paints the machine badge in its machine's color, a dot and an outline (the web's `MachineBadge`).
    var machine: Color? = nil
    var stacked = false
    var body: some View {
        if stacked {
            VStack(alignment: .trailing, spacing: 4) { badgeItems }
        } else {
            SessionWrappingLayout(spacing: 4) { badgeItems }
        }
    }
    private var badgeItems: some View {
        ForEach(badges) { badge in
            if let url = badge.url, let label = badge.linkLabel {
                // A nested Link takes the tap, so opening the PR does not select the session (#4282).
                Link(destination: url) { chip(badge) }
                    .buttonStyle(.plain)
                    .accessibilityLabel(Text(verbatim: label))
                    .accessibilityIdentifier("session-badge-link-\(badge.id)")
            } else {
                chip(badge).accessibilityLabel(Text(verbatim: badge.text))
            }
        }
    }
    private func chip(_ badge: SessionBadge) -> some View {
        let machine = badge.id == "machine" ? self.machine : nil
        return HStack(spacing: 4) {
            if let machine { Circle().fill(machine).frame(width: 5, height: 5) }
            Text(verbatim: badge.text.uppercased())
            ForEach(badge.markers) { marker in
                if let symbol = marker.symbol {
                    Image(systemName: symbol).foregroundStyle(SessionListStyle.badgeTint(marker.tint))
                } else {
                    Text(verbatim: marker.text).foregroundStyle(SessionListStyle.badgeTint(marker.tint))
                }
            }
        }
        .sessionFont(label: true, weight: .medium)
        .foregroundStyle(SessionListStyle.badgeTint(badge.tint))
        .padding(.horizontal, 5).padding(.vertical, 2)
        .overlay { RoundedRectangle(cornerRadius: 2).stroke(machine ?? SessionListStyle.badgeTint(badge.tint), lineWidth: 0.5) }
    }
}

/// Wrap rather than crop or horizontally hide attention badges at larger text sizes.
struct SessionWrappingLayout: Layout {
    let spacing: CGFloat
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        arrange(subviews, width: proposal.width ?? .infinity).size
    }
    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let layout = arrange(subviews, width: bounds.width)
        for (index, point) in layout.points.enumerated() {
            let size = subviews[index].sizeThatFits(ProposedViewSize(width: bounds.width, height: nil))
            subviews[index].place(at: CGPoint(x: bounds.minX + point.x, y: bounds.minY + point.y),
                proposal: ProposedViewSize(size))
        }
    }
    private func arrange(_ subviews: Subviews, width: CGFloat) -> (size: CGSize, points: [CGPoint]) {
        var x: CGFloat = 0, y: CGFloat = 0, rowHeight: CGFloat = 0, maxWidth: CGFloat = 0
        var points: [CGPoint] = []
        for subview in subviews {
            let size = subview.sizeThatFits(ProposedViewSize(width: width, height: nil))
            if x > 0, x + size.width > width { x = 0; y += rowHeight + spacing; rowHeight = 0 }
            points.append(CGPoint(x: x, y: y))
            maxWidth = max(maxWidth, x + size.width)
            x += size.width + spacing
            rowHeight = max(rowHeight, size.height)
        }
        return (CGSize(width: maxWidth, height: y + rowHeight), points)
    }
}
