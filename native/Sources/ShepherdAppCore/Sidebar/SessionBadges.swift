import SwiftUI
import ShepherdKit

/// Display values only; server data always comes from generated contract types.
public struct SessionBadgeMarker: Identifiable, Equatable {
    public let id: String
    public let text: String
    public let tint: Color
    public var symbol: String? = nil
}

public struct SessionBadge: Identifiable, Equatable {
    public init(id: String, text: String, tint: Color, url: URL? = nil, markers: [SessionBadgeMarker] = [],
        linkLabel: String? = nil) {
        self.id = id; self.text = text; self.tint = tint; self.url = url; self.markers = markers
        self.linkLabel = linkLabel
    }
    public let id: String
    public let text: String
    public let tint: Color
    public var url: URL? = nil
    public var markers: [SessionBadgeMarker] = []
    /// Set when the badge is meant to be a tappable link to `url`; names that link for VoiceOver.
    public var linkLabel: String? = nil
}

public enum SessionBadges {
    /// Pre-provider sessions were Claude. Compute over the entire visible list, not each group.
    public static func showsCli(for sessions: [Session]) -> Bool {
        Set(sessions.map { ($0.agentProvider ?? .claude).rawValue }).count > 1
    }

    public static func items(
        for session: Session, block: BlockReason?, git: GitState? = nil,
        verdict: ReviewVerdict? = nil, reviewing: Bool = false, showCli: Bool = false,
        now: Int = 0, repoAutopilotDefault: Bool? = nil, keepsPrNumber: Bool = false
    ) -> [SessionBadge] {
        var items: [SessionBadge] = []
        if showCli {
            items.append(.init(id: "cli", text: session.agentProvider == .codex
                ? L.t("clibadge_label_codex") : L.t("clibadge_label_claude"), tint: .secondary))
        }
        if session.research == true {
            items.append(.init(id: "research", text: L.t("research_badge_label"), tint: .purple))
        }
        if session.terminal == true {
            items.append(.init(id: "terminal", text: L.t("terminal_badge_label"), tint: .secondary))
        }
        if let issue = issue(session, git: git) { items.append(issue) }
        if let pr = pr(git, keepsNumber: keepsPrNumber) { items.append(pr) }
        if let critic = critic(verdict, reviewing: reviewing, now: now) { items.append(critic) }
        if let kind = HerdPartition.quotaKind(block), let text = quotaLabel(kind) {
            items.append(.init(id: "quota", text: text, tint: .orange))
        }
        if let autopilot = autopilot(session, reviewing: reviewing, repoDefault: repoAutopilotDefault) {
            items.append(autopilot)
        }
        if session.sandboxDegraded == true {
            items.append(.init(id: "sandbox", text: L.t("session_sandbox_degraded_label"), tint: .orange))
        } else if session.sandboxApplied == .autonomous {
            let degraded = session.additionalProperties.value["egressDegraded"] as? Bool == true
            items.append(.init(id: "sandbox", text: degraded
                ? L.t("session_sandbox_egress_degraded_label") : L.t("session_sandbox_autonomous_label"),
                tint: degraded ? .orange : .secondary))
        } else if session.sandboxApplied == .standard {
            items.append(.init(id: "sandbox", text: L.t("session_sandbox_standard_label"), tint: .secondary))
        } else if session.sandboxApplied == .trusted, session.auto {
            items.append(.init(id: "sandbox", text: L.t("session_sandbox_unconfined_label"), tint: .orange))
        }
        if let status = status(session, git: git, reviewing: reviewing, now: now) { items.append(status) }
        if !session.manualSteps.isEmpty {
            items.append(.init(id: "manual-steps", text: L.t("unitrow_manual_steps", "\(session.manualSteps.count)"), tint: .yellow))
        }
        return items
    }

    public static func safeURL(_ candidates: String?...) -> URL? {
        for candidate in candidates {
            guard let candidate, let url = URL(string: candidate),
                ["https", "http"].contains(url.scheme?.lowercased() ?? ""),
                let host = url.host, !host.isEmpty else { continue }
            return url
        }
        return nil
    }

    public static func issue(_ session: Session, git: GitState?) -> SessionBadge? {
        guard let number = session.issueNumber else { return nil }
        // Session's open contract preserves launch/archived metadata without a second wire type.
        let launch = session.additionalProperties.value["launchMetadata"] as? [String: any Sendable]
        let issue = launch?["issue"] as? [String: any Sendable]
        let url = safeURL(issue?["url"] as? String, git?.issueUrl,
            session.additionalProperties.value["issueUrl"] as? String)
        return .init(id: "issue", text: L.t("issuebadge_label", "\(number)"), tint: .secondary, url: url)
    }

    static func ci(_ git: GitState) -> SessionBadgeMarker? {
        guard git.state.known == .open else { return nil }
        switch git.checks.known {
        case .success:
            return .init(id: "ci", text: L.t("activity_ci_success"), tint: .green, symbol: "checkmark.circle.fill")
        case .pending:
            return .init(id: "ci", text: L.t("activity_ci_pending"), tint: .orange, symbol: "clock.fill")
        case .failure:
            return .init(id: "ci", text: L.t("activity_ci_failure"), tint: .red, symbol: "xmark.circle.fill")
        case nil:
            // Unknown wire values remain visible; known `none` alone suppresses the dot.
            return .init(id: "ci", text: L.t("gitrail_ci_status", git.checks.rawValue), tint: .secondary, symbol: "questionmark.circle")
        case .some(.none): return nil
        }
    }

    /// `keepsNumber` (iOS, #4282 — web #3859) keeps a merged/closed PR's number in the label and
    /// marks a numbered PR's safe URL as a link; without a number there is no link.
    public static func pr(_ git: GitState?, keepsNumber: Bool = false) -> SessionBadge? {
        guard let git else { return nil }
        let number = keepsNumber ? git.number : nil
        let text: String
        let tint: Color
        let linkLabel: String?
        switch git.state.known {
        case .open:
            text = L.t("prbadge_open", "\(git.number ?? 0)"); tint = .secondary
            linkLabel = number.map { L.t("native_ios_epic_open_pr", "\($0)") }
        case .merged:
            text = number.map { L.t("prbadge_merged_pr", "\($0)") } ?? L.t("prbadge_merged"); tint = .secondary
            linkLabel = number.map { L.t("prbadge_merged_open_label", "\($0)") }
        case .closed:
            text = number.map { L.t("prbadge_closed_pr", "\($0)") } ?? L.t("prbadge_closed")
            tint = .secondary.opacity(0.65)
            linkLabel = number.map { L.t("prbadge_closed_open_label", "\($0)") }
        default: return nil
        }
        var markers: [SessionBadgeMarker] = []
        if let ci = ci(git) { markers.append(ci) }
        if let review = git.latestReview {
            let key: StaticString
            let color: Color
            switch review.state.known {
            case .approved: key = "prbadge_review_approved"; color = .green
            case .commented: key = "prbadge_review_comment"; color = .blue
            default: key = "prbadge_review_changes"; color = .orange
            }
            markers.append(.init(id: "review", text: L.t(key), tint: color))
        }
        if git.state.known == .open, git.isDraft == true {
            markers.append(.init(id: "draft", text: L.t("prbadge_draft"), tint: .secondary))
        }
        switch HerdClassifier.prReadinessBlock(git) {
        case .behind: markers.append(.init(id: "stale", text: L.t("prbadge_behind"), tint: .orange))
        case .conflict: markers.append(.init(id: "stale", text: L.t("prbadge_conflict"), tint: .orange))
        default: break
        }
        let url = safeURL(git.url)
        return .init(id: "pr", text: text, tint: tint, url: url, markers: markers,
            linkLabel: url == nil ? nil : linkLabel)
    }

    static func critic(_ verdict: ReviewVerdict?, reviewing: Bool, now: Int) -> SessionBadge? {
        guard reviewing || verdict != nil else { return nil }
        // CriticBadge.rawView: a streak REPLACES the verdict/reviewing label.
        // Only a stalled streak yields to an in-flight re-review.
        if let verdict, verdict.addressRound > 0 {
            let status = HerdClassifier.addressStallStatus(verdict, now: now)
            if status != .stalled || !reviewing {
                let text: String
                switch status {
                case .round: text = L.t("criticbadge_round", "\(min(verdict.addressRound, verdict.addressCap))", "\(verdict.addressCap)")
                case .final: text = L.t("criticbadge_final")
                case .stalled: text = L.t("criticbadge_stalled")
                }
                return .init(id: "critic", text: text, tint: status == .stalled ? .red : .orange)
            }
        }
        let text: String
        let tint: Color
        if reviewing { text = L.t("criticbadge_reviewing"); tint = .orange }
        else {
            switch verdict?.decision.known {
            case .changesRequested: text = L.t("criticbadge_changes"); tint = .orange
            case .commented: text = L.t("criticbadge_commented"); tint = .blue
            default: text = L.t("criticbadge_error"); tint = .secondary.opacity(0.65)
            }
        }
        return .init(id: "critic", text: text, tint: tint)
    }

    static func autopilot(_ session: Session, reviewing: Bool, repoDefault: Bool? = nil) -> SessionBadge? {
        guard !reviewing else { return nil }
        if session.autopilotPaused {
            return .init(id: "needs-you", text: L.t("session_autopilot_paused_label"), tint: .orange)
        }
        if session.autopilotComplete {
            return .init(id: "autopilot", text: L.t("session_autopilot_complete_label"), tint: .green)
        }
        let launch = session.additionalProperties.value["codexLaunchId"] as? String
        if (session.autopilotEnabled ?? repoDefault) == true, session.agentProvider == .codex,
            launch?.isEmpty != false || session.providerSessionId?.isEmpty != false,
            session.research != true {
            return .init(id: "autopilot", text: L.t("session_autopilot_unavailable_label"), tint: .secondary)
        }
        return nil
    }

    static func status(_ session: Session, git: GitState?, reviewing: Bool, now: Int) -> SessionBadge? {
        // UnitRowRight's row predicate intentionally has NO !isReworkRunning term: the row
        // receives only `reviewing`, unlike the lifecycle classifier's richer HerdContext.
        if let git, git.state.known == .open,
            HerdClassifier.checksCleared(git.checks, noCi: git.noCi ?? false),
            session.status.known != .running, session.status.known != .blocked, !reviewing {
            if let block = git.reviewBlock {
                return .init(id: "status", text: L.t("unitrow_changes_requested", block.reviewer), tint: .orange)
            }
            if git.mergeStateStatus?.known == .blocked {
                return .init(id: "status", text: L.t("unitrow_merge_blocked"), tint: .orange)
            }
        }
        if HerdPartition.isMerging(session, now: now) {
            return .init(id: "status", text: L.t("status_merging"), tint: .orange)
        }
        if session.readyToMerge {
            return .init(id: "status", text: L.t("status_ready_to_merge"), tint: .green)
        }
        return nil
    }

    private static func quotaLabel(_ kind: BlockReason.QuotaKindPayload.Value1Payload) -> String? {
        switch kind {
        case .rework: L.t("unitrow_quota_rework")
        case .review: L.t("unitrow_quota_review")
        case .error: L.t("unitrow_quota_error")
        case .plan: nil
        @unknown default: nil
        }
    }
}
