import SwiftUI
import ShepherdAppCore
import ShepherdKit

/// A session's CLI handoff (#3987) under the detail header: one line with the phase, expanding to
/// the route, why automatic work waits and the context gaps. Web: `ProviderHandoffStatus.svelte`.
struct IOSProviderHandoffStrip: View {
    let copy: ProviderHandoffCopy
    @State var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button { expanded.toggle() } label: {
                HStack(spacing: 6) {
                    Image(systemName: symbol).foregroundStyle(color).accessibilityHidden(true)
                    Text(verbatim: copy.summary).lineLimit(expanded ? nil : 1)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Image(systemName: expanded ? "chevron.up" : "chevron.down").accessibilityHidden(true)
                }.contentShape(Rectangle())
            }
            .buttonStyle(.plain).frame(minHeight: 32)
            .accessibilityValue(Text(verbatim: copy.partial ? L.t("handoff_partial") : ""))
            .accessibilityIdentifier("handoff-strip")
            if expanded {
                Text(verbatim: copy.route)
                ForEach(copy.notes, id: \.self) { Text(verbatim: $0) }
                if copy.partial {
                    Text(verbatim: L.t("handoff_partial")).foregroundStyle(IOSTerminalStyle.amber)
                    Text(verbatim: L.t("handoff_gaps")).fontWeight(.semibold)
                    ForEach(copy.gaps, id: \.self) { gap in
                        HStack(alignment: .firstTextBaseline, spacing: 6) {
                            Text(verbatim: "•").accessibilityHidden(true)
                            Text(verbatim: gap)
                        }
                    }
                }
            }
        }
        .font(.system(.caption)).foregroundStyle(IOSTerminalStyle.muted)
        .fixedSize(horizontal: false, vertical: true)
        .padding(.horizontal, 12).padding(.vertical, 4)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(IOSTerminalStyle.panel)
    }

    private var symbol: String {
        switch copy.tone {
        case .quiet: "arrow.triangle.swap"
        case .attention: copy.partial ? "exclamationmark.circle" : "hourglass"
        case .warning: "exclamationmark.triangle.fill"
        }
    }
    private var color: Color {
        switch copy.tone {
        case .quiet: IOSTerminalStyle.muted
        case .attention: IOSTerminalStyle.amber
        case .warning: SessionListStyle.red
        }
    }
}
