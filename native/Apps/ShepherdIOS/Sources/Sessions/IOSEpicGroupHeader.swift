import SwiftUI
import ShepherdKit
import ShepherdAppCore

/// The blue epic group header: repo · EPIC badge, title · #parent, then run, clock, stage and
/// cues. Blue is the epic hue (the web's EpicGroupHeader); amber stays for work in flight.
struct IOSEpicGroupHeader: View {
    let group: IOSMergedSessionPresentation.EpicGroup
    let summary: EpicSummary?
    var digest: EpicDigest? = nil
    let collapsed: Bool
    var now = 0
    let toggle: () -> Void
    /// The complete identity surface opens detail, including before its digest arrives.
    var open: (() -> Void)? = nil
    var control: IOSEpicControl? = nil
    /// Opens one of this server's sessions — the one a stuck-agent hold names.
    var openSession: ((String) -> Void)? = nil
    /// #4343: the row's Fix sheet is up.
    @State private var fixing = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .top, spacing: 0) {
                Button(action: toggle) {
                    Image(systemName: collapsed ? "chevron.right" : "chevron.down")
                        .foregroundStyle(SessionListStyle.blue).frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }.buttonStyle(.plain)
                    .accessibilityLabel(L.t(collapsed ? "native_ios_epic_expand" : "native_ios_epic_collapse"))
                    .accessibilityIdentifier("herd-epic-toggle-\(group.parentNumber)")
                Button { if let open { open() } else { toggle() } } label: {
                    VStack(alignment: .leading, spacing: 5) {
                        HStack(spacing: 8) {
                            Text(verbatim: group.repoName).foregroundStyle(SessionListStyle.muted).lineLimit(1)
                            Spacer(minLength: 0)
                            badge
                        }
                        if let remote = group.remote { machineLine(remote) }
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            if let title {
                                Text(verbatim: title).sessionFont(weight: .semibold)
                                    .foregroundStyle(SessionListStyle.bright).lineLimit(2)
                            }
                            Text(verbatim: "#\(group.parentNumber)").foregroundStyle(SessionListStyle.blue).fixedSize()
                        }
                        if digest != nil || !group.cues.isEmpty { statusLine }
                        if let sessionlessPaused { sessionlessLine(paused: sessionlessPaused) }
                    }.frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(Rectangle())
                }.buttonStyle(.plain).accessibilityAddTraits(.isHeader)
                    .accessibilityLabel(open == nil
                        ? L.t(collapsed ? "native_ios_epic_expand" : "native_ios_epic_collapse")
                        : L.t("native_ios_epic_detail", String(group.parentNumber)))
                    .accessibilityValue(Text(verbatim: accessibilityValue))
                    .accessibilityIdentifier("herd-epic-open-\(group.parentNumber)")
            }
            if let control, control.writable, let digest {
                // The hold line carries Approve while the drain waits on it; it is not offered twice.
                let actions = IOSEpicPolicy.actions(digest.epic)
                    .filter { $0 != .approve || control.hold?.actions.contains(.approve) != true }
                if !actions.isEmpty {
                    SessionWrappingLayout(spacing: 8) {
                        ForEach(Array(actions.enumerated()), id: \.offset) { _, action in
                            Button { Task { await control.perform(action) } } label: {
                                Text(verbatim: IOSEpicControlCopy.action(action))
                                    .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
                            }.buttonStyle(.plain).foregroundStyle(SessionListStyle.amber)
                                .disabled(control.busy)
                        }
                        if control.busy { ProgressView().accessibilityLabel(L.t("common_loading")) }
                    }.padding(.leading, 44)
                }
            }
            if let control, let text = IOSEpicRowHaltCopy.line(control.halt, blockers: control.autoFix) {
                IOSEpicRowHalt(parent: group.parentNumber, text: text, button: IOSEpicRowHaltCopy.button(control.autoFix),
                    open: { fixing = true }).padding(.leading, 44)
            }
            if let control, let hold = control.hold {
                IOSEpicHoldLine(hold: hold, writable: control.writable, busy: control.busy,
                    perform: { action in Task { await control.resolve(action) } }, open: openSession)
                    .padding(.leading, 44)
            }
            if let error = control?.error {
                Text(verbatim: error).foregroundStyle(SessionListStyle.red).padding(.leading, 44)
            }
        }
        .sessionFont(label: true, weight: .medium)
        .padding(.top, 10).padding(.bottom, 6)
        .overlay(alignment: .top) { Rectangle().fill(SessionListStyle.epicRail).frame(height: 1) }
        .listRowInsets(EdgeInsets(top: 0, leading: 12, bottom: 0, trailing: 10))
        .listRowBackground(SessionListStyle.background).listRowSeparator(.hidden)
        // On the header, not the halt line: the sheet stays up with Undo after the fix clears it.
        .sheet(isPresented: $fixing) { if let control { IOSEpicRowHaltSheet(control: control) } }
    }

    private func machineLine(_ remote: RemoteEpic) -> some View {
        let pause = RemoteSessionCopy.batteryPauseLabel(remote.connection, now: now)
        let offline = RemoteSessionCopy.isDisconnected(remote.connection) && pause == nil
        return SessionWrappingLayout(spacing: 8) {
            Text(verbatim: (offline ? "⚠ " : "") + remote.host.name)
                .padding(.horizontal, 6).padding(.vertical, 2)
                .overlay { RoundedRectangle(cornerRadius: 2).stroke(SessionListStyle.muted, lineWidth: 1) }
            Text(verbatim: pause ?? RemoteSessionCopy.stateLabel(remote.connection))
        }
        .foregroundStyle(offline ? Color.orange : SessionListStyle.muted)
    }

    /// "Running · no agent active here" for a drain-found group without child sessions (#4072).
    private var sessionlessPaused: Bool? {
        guard group.sessionless else { return nil }
        return (digest?.epic.run.status.rawValue ?? summary?.status.rawValue) == "paused"
    }

    private var sessionlessStatus: String? {
        sessionlessPaused.map { L.t($0 ? "epic_sessionless_paused" : "epic_sessionless_running") }
    }

    private func sessionlessLine(paused: Bool) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 8) {
                Text(verbatim: L.t("epic_group_cue_no_agent"))
                    .padding(.horizontal, 6).padding(.vertical, 2)
                    .overlay { RoundedRectangle(cornerRadius: 2).stroke(SessionListStyle.muted, lineWidth: 1) }
                    .fixedSize()
                    .accessibilityIdentifier("herd-epic-no-agent-\(group.parentNumber)")
                Text(verbatim: sessionlessStatus ?? "").lineLimit(1)
            }
            if !collapsed, paused {
                Text(verbatim: L.t("epic_sessionless_reason_paused")).fixedSize(horizontal: false, vertical: true)
            }
        }
        .foregroundStyle(SessionListStyle.muted)
    }

    private var held: Bool { control?.hold?.tone == .halt }

    private var title: String? {
        (digest?.epic.parentTitle ?? summary?.parentTitle).map(EpicText.displayTitle)
    }

    private var counts: (merged: Int, total: Int)? {
        if let digest { return (merged: digest.merged, total: digest.total) }
        return summary.map { (merged: $0.merged, total: $0.total) }
    }

    private var badgeText: String {
        counts.map { L.t("epic_badge", String($0.merged), String($0.total)) } ?? L.t("upnext_pill_epic").uppercased()
    }

    private var tones: [EpicMeterTone] {
        digest?.meter ?? counts.map { EpicMeter.tones(merged: $0.merged, total: $0.total) } ?? []
    }

    private var badge: some View {
        Text(verbatim: badgeText).monospacedDigit().fixedSize()
            .padding(.bottom, 5)
            .overlay(alignment: .bottom) { IOSEpicMeter(tones: tones) }
            .padding(.horizontal, 7).padding(.vertical, 4)
            .foregroundStyle(SessionListStyle.blue)
            .overlay { RoundedRectangle(cornerRadius: 2).stroke(SessionListStyle.blue, lineWidth: 1) }
    }

    private var statusLine: some View {
        HStack(spacing: 8) {
            if let chip = digest.flatMap({ IOSEpicCopy.runChip($0.epic, held: held) }) { IOSEpicRunChip(text: chip) }
            if let clock = digest.flatMap({ IOSEpicCopy.clock($0.epic, now: now) }) { Text(verbatim: clock) }
            if let stage = digest.flatMap(IOSEpicCopy.stage) { Text(verbatim: stage) }
            Spacer(minLength: 0)
            IOSEpicCueChips(cues: group.cues)
        }
        .foregroundStyle(SessionListStyle.muted)
        .lineLimit(1)
    }

    /// The complete announcement also carries cues while the group is collapsed.
    var accessibilityValue: String {
        let counts: [(Int, StaticString)] = [
            (group.cues.ciFailed, "epic_group_cue_ci_failed"),
            (group.cues.needsRework, "epic_group_cue_changes_requested"),
            (group.cues.mergeBlocked, "epic_group_cue_merge_blocked"),
            (group.cues.ready, "epic_group_cue_ready"),
            (group.cues.blocked, "epic_group_cue_blocked")
        ]
        let cues = counts.compactMap { count, key in count > 0 ? L.t(key, String(count)) : nil }
        let details = [group.repoName, group.remote?.host.name,
            group.remote.map { RemoteSessionCopy.batteryPauseLabel($0.connection, now: now)
                ?? RemoteSessionCopy.stateLabel($0.connection) }, digest?.epic.parentTitle ?? summary?.parentTitle, badgeText,
            digest.flatMap { IOSEpicCopy.runChip($0.epic, held: held) },
            digest.flatMap { IOSEpicCopy.clock($0.epic, now: now) }, digest.flatMap(IOSEpicCopy.stage),
            control?.hold.map { "\($0.what) \($0.text)" },
            control.flatMap { IOSEpicRowHaltCopy.line($0.halt, blockers: $0.autoFix) }.map { L.t("epic_row_halt_lead") + " " + $0 },
            sessionlessStatus]
            .compactMap { $0 }
        return (details + cues).joined(separator: ", ")
    }
}
