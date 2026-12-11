import SwiftUI
import ShepherdAppCore
import ShepherdKit

struct IOSPulseActionStrip: View {
    let session: Session
    @Bindable var state: IOSSessionActionState
    let git: GitState?
    var activity: SessionActivitySignal?
    var reviewing = false

    var body: some View {
        if !reviewing, session.status.known != .archived {
            TimelineView(.periodic(from: .now, by: 15)) { context in
                IOSPulseActionStripContent(session: session, state: state,
                    kind: IOSPulseActions.verdict(session: session, git: git, steers: state.steerLog,
                        nowMs: context.date.timeIntervalSince1970 * 1000),
                    polling: session.status.known == .running ? activity?.ciPolling : nil, now: context.date)
                    .onChange(of: context.date, initial: true) { _, now in state.updatePulse(now: now) }
            }
            .task(id: state.steerLog.count) {
                if case .looping = state.pulse(now: .now) { await state.loadRepoAutopilot() }
            }
        }
    }
}

/// Mirrored detail has its own chrome. Keep the same read-only strip and session feedback there.
struct IOSRemotePulseActionStrip: View {
    let session: Session
    @Environment(AppModel.self) private var app
    var body: some View {
        if let controller = app.extension(IOSSessionActions.self) {
            let state = controller.state(for: session)
            IOSPulseActionStrip(session: session, state: state, git: MergeInputs.git(app)[session.id],
                activity: app.extension(HerdSignals.self)?.activity[session.id],
                reviewing: MergeInputs.reviewing(app, session.id))
            if state.error != nil {
                IOSActionFeedback(error: state.error, note: nil, busy: false).padding(12)
            }
        }
    }
}

/// Separate content lets ImageRenderer capture the production strip without a live clock.
struct IOSPulseActionStripContent: View {
    let session: Session
    @Bindable var state: IOSSessionActionState
    let kind: IOSPulseKind?
    var polling: Components.Schemas.SessionActivitySignal.CiPollingPayload?
    let now: Date
    @Environment(\.openURL) private var openURL

    var body: some View {
        if kind != nil || polling != nil {
            VStack(alignment: .leading, spacing: 6) {
                if let kind {
                    Text(verbatim: title(kind)).foregroundStyle(tint).fontWeight(.semibold)
                    Text(verbatim: summary(kind)).foregroundStyle(SessionListStyle.bright)
                    actions(kind)
                    // A mirrored session's own note covers it; its writes also lock on a disconnect (#4290).
                    if session.host != nil {
                        Text(verbatim: L.t("native_ios_pulse_remote")).foregroundStyle(SessionListStyle.muted)
                    } else if !state.allowsWrites {
                        Text(verbatim: L.t("native_ios_actions_read_only")).foregroundStyle(SessionListStyle.muted)
                    }
                }
                if let polling {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(verbatim: L.t("pulse_section_polling") + " · " + L.t("pulse_polling_row",
                            String(polling.polls), IOSPulseActions.tokens(polling.inputTokens)))
                            .foregroundStyle(SessionListStyle.amber)
                        Text(verbatim: L.t("pulse_polling_note")).foregroundStyle(SessionListStyle.muted)
                    }.accessibilityIdentifier("pulse-polling")
                }
            }
            .font(.system(.caption, design: .monospaced))
            .fixedSize(horizontal: false, vertical: true)
            .padding(12).frame(maxWidth: .infinity, alignment: .leading)
            .background(tint.opacity(0.08))
            .overlay(alignment: .leading) { Rectangle().fill(tint).frame(width: 2) }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("pulse-strip")
            .confirmationDialog(L.t("pulseactions_rerun_confirm"), isPresented: Binding(
                get: { state.restartConfirmation != nil },
                set: { if !$0 { state.restartConfirmation = nil } }), titleVisibility: .visible) {
                    if let job = state.restartConfirmation {
                        Button(L.t("pulseactions_rerun_confirm"), role: .destructive) {
                            Task { await state.confirmCiRestart(confirmedJob: job) }
                        }
                    }
                }
        }
    }

    private var tint: Color {
        if case .looping = kind { return SessionListStyle.red }
        return SessionListStyle.amber
    }
    private func title(_ kind: IOSPulseKind) -> String {
        switch kind {
        case .overdue: L.t("pulse_title_ci_overdue")
        case .looping: L.t("pulse_title_looping")
        }
    }
    private func summary(_ kind: IOSPulseKind) -> String {
        switch kind {
        case .looping(let count): L.t("pulse_summary_looping", String(count))
        case .overdue(let job): L.t("pulse_summary_overdue", IOSPulseActions.shortName(job.name),
            String(max(0, Int(((now.timeIntervalSince1970 * 1000 - Double(job.startedAt ?? 0)) / 60_000).rounded()))),
            IOSPulseActions.typicalMinutes(job.typicalMs ?? 0))
        }
    }
    @ViewBuilder private func actions(_ kind: IOSPulseKind) -> some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 12) { buttons(kind) }
            VStack(alignment: .leading, spacing: 4) { buttons(kind) }
        }.buttonStyle(.plain).foregroundStyle(tint)
    }
    @ViewBuilder private func buttons(_ kind: IOSPulseKind) -> some View {
        switch kind {
        case .overdue(let job):
            if let url = IOSPulseActions.safeRunURL(job.url) {
                Button { openURL(url) } label: {
                    Label(L.t("pulseactions_open_run"), systemImage: "arrow.up.right").frame(minHeight: 44)
                }.disabled(state.busy).accessibilityIdentifier("pulse-open-run")
            }
            Button { state.requestCiRestart(job: job.name) } label: {
                Text(verbatim: L.t(state.isRestarting(job: job.name, now: now)
                    ? "pulseactions_rerun_busy" : "pulseactions_rerun")).frame(minHeight: 44)
            }.disabled(!state.pulseAllowsWrites || state.isRestarting(job: job.name, now: now))
                .accessibilityIdentifier("pulse-rerun")
        case .looping:
            if state.autopilot {
                Button { Task { await state.takeOverPulse() } } label: {
                    Text(verbatim: L.t("pulseactions_take_over")).frame(minHeight: 44)
                }.disabled(!state.pulseAllowsWrites).accessibilityIdentifier("pulse-take-over")
            }
            if session.status.known == .running {
                Button { Task { await state.stopPulse() } } label: {
                    Text(verbatim: L.t("pulseactions_stop")).frame(minHeight: 44)
                }.disabled(!state.pulseAllowsWrites).accessibilityIdentifier("pulse-stop")
            }
        }
    }
}
