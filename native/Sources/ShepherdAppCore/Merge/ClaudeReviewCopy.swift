import Foundation

/// Claude Code Review replaces the Critic (#4147, iOS #4188): what the per-repo switch costs and
/// what merges wait for. DRIFT: the web says the same in `automation_claudereview_detail`.
public enum ClaudeReviewCopy {
    public static func explanation() -> RemoteExplanation {
        RemoteExplanation(
            title: L.t("automation_claudereview_name"),
            summary: L.t("native_ios_claudereview_tip_summary"),
            sections: [
                .init(label: L.t("native_ios_claudereview_tip_cost_label"), text: L.t("native_ios_claudereview_tip_cost")),
                .init(label: L.t("native_ios_claudereview_tip_merge_label"), text: L.t("native_ios_claudereview_tip_merge")),
                .init(label: L.t("native_ios_claudereview_tip_fallback_label"),
                      text: L.t("native_ios_claudereview_tip_fallback")),
                .init(label: L.t("native_ios_claudereview_tip_requires_label"),
                      text: L.t("native_ios_claudereview_tip_requires")),
            ])
    }
}
