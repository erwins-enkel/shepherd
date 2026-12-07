import SwiftUI
import UIKit
import ShepherdAppCore
import ShepherdKit

extension EnvironmentValues {
    /// "Show in Chat" for the artifact rows (#3879): switches to the Chat tab and scrolls to the
    /// call with this tool-use id. Nil where the detail has no Chat to switch to.
    @Entry var iosShowArtifactInChat: ((String?) -> Void)? = nil
}

/// What the artifact menus offer beyond opening, copying and sharing (#3879). Each is nil where
/// it does not apply: no Chat to switch to, or no writes allowed.
struct IOSArtifactActions {
    var showInChat: ((String?) -> Void)?
    var hide: (() -> Void)?
}

/// The artifact menu (#3879, web `ArtifactMenu.svelte`), shared by the card's ⋯ and the merge
/// card's "◆ N ARTIFACTS" row: the earlier artifacts to open directly, the shown one's link,
/// share and Chat jump, then hide.
struct IOSArtifactMenuContent: View {
    /// Shown artifacts, newest first; the first is the one the card shows.
    let artifacts: [SessionArtifact]
    let actions: IOSArtifactActions
    /// The merge card's ⋯ names the artifact in its labels, since it also holds PR actions.
    var namesArtifact = false
    @Environment(\.openURL) private var openURL

    var body: some View {
        if artifacts.count > 1 {
            Section(L.t("native_ios_artifact_earlier")) {
                ForEach(Array(artifacts.dropFirst().enumerated()), id: \.offset) { _, earlier in
                    if let url = ArtifactRowRules.url(earlier) {
                        Button { openURL(url) } label: {
                            // Agent data: text only.
                            Text(verbatim: earlier.title)
                            Text(verbatim: ArtifactRowRules.facts(earlier))
                        }
                        .accessibilityLabel(ArtifactRowRules.accessibilityLabel(earlier))
                        .accessibilityIdentifier("artifact-menu-earlier")
                    }
                }
            }
        }
        if let shown = artifacts.first, let url = ArtifactRowRules.url(shown) {
            Section {
                Button(L.t("artifactrow_copy"), systemImage: "doc.on.doc") { UIPasteboard.general.string = shown.url }
                    .accessibilityIdentifier("artifact-card-copy")
                ShareLink(item: url) { Label(L.t("native_ios_artifact_share"), systemImage: "square.and.arrow.up") }
                    .accessibilityIdentifier("artifact-card-share")
                if let showInChat = actions.showInChat {
                    Button(L.t(namesArtifact ? "artifactrow_pr_menu_show" : "artifactrow_show_in_chat"),
                           systemImage: "bubble.left.and.text.bubble.right") { showInChat(shown.toolUseId) }
                        .accessibilityIdentifier("artifact-menu-show-in-chat")
                }
            }
            if let hide = actions.hide {
                Section {
                    Button(L.t(namesArtifact ? "artifactrow_pr_menu_hide" : "artifactrow_hide"), systemImage: "eye.slash", action: hide)
                        .accessibilityIdentifier("artifact-menu-hide")
                }
            }
        }
    }
}

/// The artifact card above the steer capsule (#3878), iOS's `viewport/ArtifactRow.svelte`: the
/// newest artifact the agent published on claude.ai. It takes the merge card's place while the
/// session has no PR and shares its shape. With several artifacts its ⋯ lists the earlier ones (#3879).
struct IOSArtifactCard: View {
    /// Shown artifacts, newest first (`ArtifactRowRules.shown`); the card shows the first.
    let artifacts: [SessionArtifact]
    var actions = IOSArtifactActions()
    var rendersStaticFixture = false
    private var artifact: SessionArtifact { artifacts[0] }
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.openURL) private var openURL

    var body: some View {
        if !artifacts.isEmpty, let url = ArtifactRowRules.url(artifact) {
            Group {
                if dynamicTypeSize.isAccessibilitySize {
                    // Large text: everything stacks, nothing truncates.
                    VStack(alignment: .leading, spacing: 8) {
                        summary
                        ViewThatFits(in: .horizontal) {
                            HStack(spacing: 8) { moreMenu; open(url) }
                            VStack(alignment: .leading, spacing: 8) { moreMenu; open(url) }
                        }
                    }
                } else {
                    HStack(spacing: 8) {
                        summary
                        Spacer(minLength: 0)
                        moreMenu
                        open(url)
                    }
                }
            }
            .foregroundStyle(SessionListStyle.ink)
            .padding(.leading, 14).padding(.trailing, 8).padding(.vertical, 8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background { cardBackground }
            .padding(.horizontal, 10).padding(.top, 6)
            .tint(SessionListStyle.blue)
            .accessibilityElement(children: .contain)
            .accessibilityLabel(L.t("artifactrow_aria"))
            .accessibilityIdentifier("artifact-card")
        }
    }

    private var summary: some View {
        VStack(alignment: .leading, spacing: 3) {
            Label {
                Text(verbatim: L.t("artifactrow_label").uppercased())
            } icon: { Image(systemName: "diamond.fill").accessibilityHidden(true) }
                .sessionFont(label: true, weight: .semibold).foregroundStyle(SessionListStyle.blue)
                .fixedSize(horizontal: false, vertical: true)
            // Agent data: text only.
            Text(verbatim: artifact.title)
                .sessionFont().foregroundStyle(SessionListStyle.bright)
                .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
                .fixedSize(horizontal: false, vertical: dynamicTypeSize.isAccessibilitySize)
                .accessibilityIdentifier("artifact-card-title")
            TimelineView(.everyMinute) { context in
                Text(verbatim: ArtifactRowRules.cardFacts(artifact, count: artifacts.count, now: context.date))
                    .sessionFont(label: true).foregroundStyle(SessionListStyle.muted)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("artifact-card-facts")
            }
        }
    }

    private func open(_ url: URL) -> some View {
        Button { openURL(url) } label: {
            Label(L.t("native_ios_artifact_open"), systemImage: "arrow.up.right")
                .fixedSize(horizontal: false, vertical: true)
        }
        .buttonStyle(IOSActionButtonStyle(tint: SessionListStyle.blue, minHeight: 48))
        .accessibilityLabel(ArtifactRowRules.accessibilityLabel(artifact))
        .accessibilityHint(L.t("native_ios_artifact_open_hint"))
        .accessibilityIdentifier("artifact-card-open")
    }

    @ViewBuilder private var moreMenu: some View {
        if rendersStaticFixture { moreLabel }
        else {
            Menu {
                IOSArtifactMenuContent(artifacts: artifacts, actions: actions)
            } label: { moreLabel }
                .accessibilityLabel(L.t("artifactrow_more_aria"))
                .accessibilityIdentifier("artifact-card-menu")
        }
    }

    private var moreLabel: some View {
        Image(systemName: "ellipsis").frame(width: 44, height: 44).contentShape(Rectangle())
            .foregroundStyle(SessionListStyle.ink)
    }

    /// The merge card's shape: panel, 1 pt line, shadow, glass on iOS 26.
    @ViewBuilder private var cardBackground: some View {
        let shape = RoundedRectangle(cornerRadius: 22)
        if #available(iOS 26.0, *), !rendersStaticFixture {
            shape.fill(SessionListStyle.panel.opacity(0.7)).glassEffect(.regular, in: shape)
        } else { shape.fill(SessionListStyle.panel) }
        shape.stroke(SessionListStyle.line)
            .shadow(color: SessionListStyle.background.opacity(0.45), radius: 8, y: 4)
    }
}
