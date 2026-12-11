import SwiftUI
import ShepherdAppCore
import ShepherdKit

/// #3016: the note on integrated epic work — its epic and, on another machine, how its settle
/// there stands. Warn tone when the operator has to act, quiet otherwise; a tap explains it.
/// DRIFT: mirrors the web's `IntegratedChildNote.svelte`.
struct IOSIntegratedNoteButton: View {
    let note: IntegratedChildNote
    let explain: () -> Void

    var body: some View {
        Button(action: explain) {
            HStack(alignment: .firstTextBaseline, spacing: 4) {
                Image(systemName: note.tone == .warn ? "exclamationmark.circle" : "arrow.triangle.merge")
                Text(verbatim: note.label).fixedSize(horizontal: false, vertical: true)
                Image(systemName: "info.circle").foregroundStyle(SessionListStyle.muted)
            }
            .sessionFont(label: true)
            .foregroundStyle(note.tone == .warn ? SessionListStyle.amber : SessionListStyle.muted)
            .frame(minHeight: 28, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(verbatim: note.label))
        .accessibilityHint(Text(verbatim: note.explanation.title))
        .accessibilityIdentifier("integrated-note")
    }
}

/// #3016: an integrated child whose session on another machine is still to settle there, but no
/// listed row carries — its session is not mirrored here (not loaded yet, or gone there). The
/// repo's drain reports it, so it outlives the epic's record. DRIFT: mirrors `PendingSettleRow.svelte`.
struct IOSPendingSettleRow: View {
    let settle: PendingSettle
    @State private var explanation: IOSExplanation?

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
                IOSEpicMachineBadge(host: settle.host)
                Text(verbatim: "#\(settle.issueNumber)").sessionFont(label: true).foregroundStyle(SessionListStyle.muted)
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text(verbatim: settle.accessibilityLabel))
            IOSIntegratedNoteButton(note: settle.note) { explanation = IOSExplanation(explanation: settle.note.explanation) }
        }
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityIdentifier("pending-settle-\(settle.host.instanceId)-\(settle.sessionId)")
        .sheet(item: $explanation) { item in IOSExplanationSheet(explanation: item.explanation) { explanation = nil } }
    }
}
