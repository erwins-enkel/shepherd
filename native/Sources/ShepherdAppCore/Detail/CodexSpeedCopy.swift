import ShepherdKit

/// Shared copy and selection rules from CodexSpeedSelect and SessionStatusBar on the web.
public enum CodexSpeedCopy {
    public static func reason(_ reason: String?) -> String {
        switch reason {
        case "version": L.t("codex_speed_unavailable_version")
        case "login": L.t("codex_speed_unavailable_login")
        case "disabled": L.t("codex_speed_unavailable_policy")
        case "sandboxed": L.t("codex_speed_sandboxed")
        case "model": L.t("codex_speed_unavailable_model")
        default: L.t("codex_speed_unavailable_unknown")
        }
    }

    public static func observedLabel(_ tier: String?) -> String {
        switch tier {
        case "priority", "fast": L.t("codex_speed_fast")
        case "default": L.t("codex_speed_standard")
        case "ultrafast": L.t("codex_speed_ultrafast")
        case nil, "": L.t("codex_speed_unknown")
        default: tier ?? L.t("codex_speed_unknown")
        }
    }

    public static func launchLabel(_ speed: Components.Schemas.CodexSpeed?) -> String {
        switch speed {
        case .fast: L.t("codex_speed_fast")
        case .standard: L.t("codex_speed_standard")
        default: L.t("codex_speed_inherit")
        }
    }

    /// Live wins ties, just as on the web. Observations from an earlier process are stale.
    public static func observation(launch: Components.Schemas.CodexSpeedLaunch?,
        stored: Components.Schemas.CodexSpeedObservation?, live: Components.Schemas.CodexSpeedObservation? = nil
    ) -> Components.Schemas.CodexSpeedObservation? {
        guard let launch else { return nil }
        let latest = if let live, live.at >= (stored?.at ?? 0) { live } else { stored }
        guard let latest, latest.at >= launch.startedAt else { return nil }
        return latest
    }

    public static func statusNotes(session: Session, value: Components.Schemas.CodexSpeed,
        options: Components.Schemas.CodexSpeedOptions?) -> [String] {
        let sandboxed = options?.fastUnavailable == "sandboxed"
        var notes: [String] = []
        if !sandboxed && value == .standard && (session.codexStandardBlocked == true || options?.standardAvailable == false) {
            notes.append(L.t("codex_speed_standard_refused"))
        } else if !sandboxed && (session.codexSpeedLaunch?.applied ?? .codex) != value {
            notes.append(L.t(session.status.known == .archived ? "codex_speed_pending_archived" : "codex_speed_pending"))
        }
        if value == .fast, let reason = session.codexSpeedLaunch?.reason {
            notes.append(L.t("codex_speed_fallback", Self.reason(reason)))
        }
        return notes
    }
}
