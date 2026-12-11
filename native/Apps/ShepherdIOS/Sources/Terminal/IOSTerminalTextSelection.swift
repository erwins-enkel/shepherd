import ShepherdAppCore
import SwiftTerm
import SwiftUI
import UIKit

/// A plain-text snapshot of the terminal for native selection, like the web's touch
/// select sheet (`TerminalSelectSheet.svelte`). Not live: output keeps streaming behind it.
struct IOSTerminalTextSelection: Identifiable, Equatable {
    let id = UUID()
    let text: String

    /// Scrollback plus screen as text, ported from `bufferText` in `ui/src/lib/terminalSelection.ts`:
    /// a soft-wrapped row continues its logical line, TUI padding is trimmed and the blank
    /// rows below the last output are dropped.
    static func text(_ terminal: SwiftTerm.Terminal) -> String {
        var lines: [String] = []
        var row = terminal.buffer.totalLinesTrimmed
        while let line = terminal.getScrollInvariantLine(row: row) {
            let next = terminal.getScrollInvariantLine(row: row + 1)
            // Trim only a logical line's last row: a wrapped row's edge cell may be a word gap.
            let text = line.translateToString(trimRight: next?.isWrapped != true, skipNullCellsFollowingWide: true,
                characterProvider: { let character = $0.getCharacter(); return character == "\0" ? " " : character })
            if line.isWrapped, !lines.isEmpty { lines[lines.count - 1] += text } else { lines.append(text) }
            row += 1
        }
        let trimmed = lines.map { String($0.reversed().drop { $0 == " " || $0 == "\t" }.reversed()) }
        return Array(trimmed.reversed().drop { $0.isEmpty }.reversed()).joined(separator: "\n")
    }
}

/// Read-only text with the system's selection handles, magnifier and Copy menu. Only an
/// explicit Copy reaches the pasteboard; nothing here is sent to the terminal or opened.
struct IOSTerminalSelectSheet: View {
    let selection: IOSTerminalTextSelection
    let fontSize: Double
    let done: () -> Void

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 0) {
                Text(L.t("viewport_select_text_hint"))
                    .font(.footnote).foregroundStyle(IOSTerminalStyle.muted)
                    .padding(.horizontal, 12).padding(.vertical, 8)
                IOSSelectableText(text: selection.text, fontSize: fontSize)
            }
            .background(IOSTerminalStyle.background)
            .navigationTitle(L.t("viewport_select_text"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(L.t("viewport_select_text_done"), action: done)
                        .accessibilityIdentifier("terminal-select-done")
                }
            }
        }
        .accessibilityIdentifier("terminal-select-sheet")
    }
}

struct IOSSelectableText: UIViewRepresentable {
    let text: String
    let fontSize: Double

    func makeUIView(context: Context) -> UITextView {
        let view = UITextView()
        view.isEditable = false
        view.isSelectable = true
        view.dataDetectorTypes = []
        view.backgroundColor = IOSTerminalStyle.nativeBackground
        view.textColor = IOSTerminalStyle.nativeInk
        view.font = .monospacedSystemFont(ofSize: CGFloat(fontSize), weight: .regular)
        view.textContainerInset = .init(top: 6, left: 6, bottom: 6, right: 6)
        view.text = text
        view.accessibilityIdentifier = "terminal-select-text"
        // Open on the latest output, where the terminal was showing.
        DispatchQueue.main.async {
            view.layoutIfNeeded()
            view.scrollRangeToVisible(NSRange(location: (view.text as NSString).length, length: 0))
        }
        return view
    }

    func updateUIView(_ view: UITextView, context: Context) {}
}
