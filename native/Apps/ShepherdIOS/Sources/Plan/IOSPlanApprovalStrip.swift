import SwiftUI
import ShepherdAppCore
import ShepherdKit

/// ExitPlanMode (#4325, web: `PlanApprovalStrip.svelte`): the agent waits on plan approval. The
/// plan arrives as data on the terminal block; it is untrusted agent text, so it renders verbatim —
/// no Markdown, no links. Approval stays in the terminal, where the dialog's options are live.
/// This is not the Plan tab's plan-gate review.
struct IOSPlanApprovalStrip: View {
    let plan: PendingPlan
    /// Fixtures render the plan without a ScrollView, which ImageRenderer cannot draw.
    var fixture = false
    /// The plan whose text is shown; a new plan dialog starts collapsed again.
    @State private var openFor: String?
    @Environment(\.dynamicTypeSize) private var typeSize

    init(plan: PendingPlan, fixture: Bool = false, open: Bool = false) {
        self.plan = plan
        self.fixture = fixture
        _openFor = State(initialValue: open ? plan.toolUseId : nil)
    }

    private var open: Bool { openFor == plan.toolUseId }

    var body: some View {
        VStack(spacing: 0) {
            // Large type stacks the toggle under the copy so neither is squeezed into a column.
            let layout = typeSize.isAccessibilitySize
                ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8)) : AnyLayout(HStackLayout(spacing: 10))
            layout {
                HStack(spacing: 10) {
                    Image(systemName: "checkmark.seal").foregroundStyle(SessionListStyle.amber)
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(verbatim: L.t("plan_banner_title"))
                            .font(.system(.caption, design: .monospaced).weight(.semibold))
                            .foregroundStyle(IOSTerminalStyle.ink)
                        Text(verbatim: L.t("plan_banner_sub")).font(.system(.caption2, design: .monospaced))
                            .foregroundStyle(SessionListStyle.muted)
                    }.frame(maxWidth: .infinity, alignment: .leading)
                }
                Button(L.t(open ? "plan_banner_hide" : "plan_banner_show")) {
                    openFor = open ? nil : plan.toolUseId
                }
                .buttonStyle(IOSPlanButtonStyle())
                .accessibilityIdentifier("plan-approval-toggle")
            }
            .padding(.horizontal, 12).padding(.vertical, 6)
            if open {
                if fixture { planText } else {
                    // Bounded so the terminal's dialog keys below stay on screen.
                    ScrollView { planText }.frame(maxHeight: 320).scrollBounceBehavior(.basedOnSize)
                }
            }
        }
        .background(IOSTerminalStyle.panel)
        .overlay(alignment: .bottom) { Rectangle().fill(IOSTerminalStyle.line).frame(height: 1) }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("plan-approval-strip")
    }

    private var planText: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(verbatim: plan.plan)
                .font(.system(.footnote, design: .monospaced))
                .foregroundStyle(IOSTerminalStyle.ink)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityIdentifier("plan-approval-text")
            if plan.truncated {
                Text(verbatim: L.t("plan_banner_truncated"))
                    .font(.system(.caption, design: .monospaced))
                    .foregroundStyle(SessionListStyle.muted)
                    .accessibilityIdentifier("plan-approval-truncated")
            }
        }
        .padding(.horizontal, 12).padding(.bottom, 10)
    }
}
