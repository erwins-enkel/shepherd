import SwiftUI
import ShepherdAppCore
import ShepherdKit

/// One roster row, mirroring the PWA's SubagentFanout: the Agent call's task name leads, the
/// agent type follows as a secondary label; without a task name the agent type is the title.
struct IOSSubagentRow: Equatable, Identifiable {
    let id: String
    let title: String
    let agentType: String?
    let live: Bool
    let startedAt: Int
    let endedAt: Int?

    init(_ entry: SubagentEntry) {
        id = entry.agentId
        let name = entry.description?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        title = name.isEmpty ? entry.agentType : name
        agentType = name.isEmpty ? nil : entry.agentType
        live = entry.endedAt == nil
        startedAt = entry.startedAt
        endedAt = entry.endedAt
    }

    /// Live entries first, then finished ones, each in the server's insertion order.
    static func rows(_ roster: [SubagentEntry]) -> [IOSSubagentRow] {
        let rows = roster.map(IOSSubagentRow.init)
        return rows.filter(\.live) + rows.filter { !$0.live }
    }

    /// `m:ss`, or `h:mm:ss` from one hour, like the web. Negative spans (clock skew) clamp to 0.
    static func duration(ms: Int) -> String {
        let total = max(0, ms / 1000)
        let (h, m, s) = (total / 3600, total / 60 % 60, total % 60)
        return h > 0 ? String(format: "%d:%02d:%02d", h, m, s) : String(format: "%d:%02d", m, s)
    }

    func duration(now: Int) -> String {
        Self.duration(ms: (endedAt ?? now) - startedAt)
    }
}

/// The session's sub-agent roster above the Activity feed (#4291). Hidden while the session has
/// none; the roster comes from HerdSignals, keyed by session id, so it never crosses sessions.
struct IOSSubagentSection: View {
    let sessionID: String
    @Environment(AppModel.self) private var app

    private var rows: [IOSSubagentRow] {
        IOSSubagentRow.rows(app.extension(HerdSignals.self)?.subagents[sessionID] ?? [])
    }

    var body: some View {
        let rows = rows
        if !rows.isEmpty {
            Section {
                ForEach(rows) { row in
                    if row.live {
                        TimelineView(.periodic(from: .now, by: 1)) { context in
                            IOSSubagentRowView(row: row, now: Int(context.date.timeIntervalSince1970 * 1000))
                        }
                    } else {
                        IOSSubagentRowView(row: row, now: row.endedAt ?? row.startedAt)
                    }
                }
            } header: {
                HStack {
                    Text(verbatim: L.t("subagents_section_title"))
                    Spacer()
                    Text(verbatim: L.t("subagents_live_count", String(rows.filter(\.live).count)))
                        .monospacedDigit()
                }
                .accessibilityElement(children: .combine)
            }
            .accessibilityIdentifier("detail-subagents")
        }
    }
}

private struct IOSSubagentRowView: View {
    let row: IOSSubagentRow
    let now: Int
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let status = L.t(row.live ? "subagent_status_live" : "subagent_status_done")
        let duration = row.duration(now: now)
        let stack = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
            : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 8))
        stack {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(systemName: "circle.fill")
                    .font(.caption2)
                    .foregroundStyle(row.live ? IOSTerminalStyle.amber : IOSTerminalStyle.muted)
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: row.title)
                        .fixedSize(horizontal: false, vertical: true)
                    if let agentType = row.agentType {
                        Text(verbatim: agentType)
                            .font(.caption.monospaced())
                            .foregroundStyle(IOSTerminalStyle.muted)
                    }
                }
            }
            if !typeSize.isAccessibilitySize { Spacer(minLength: 0) }
            HStack(spacing: 8) {
                Text(verbatim: status)
                    .foregroundStyle(row.live ? IOSTerminalStyle.amber : IOSTerminalStyle.muted)
                Text(verbatim: duration).monospacedDigit().foregroundStyle(IOSTerminalStyle.muted)
            }
            .font(.caption)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel([row.title, row.agentType, status, duration].compactMap { $0 }.joined(separator: ", "))
        .accessibilityIdentifier("subagent-row")
    }
}
