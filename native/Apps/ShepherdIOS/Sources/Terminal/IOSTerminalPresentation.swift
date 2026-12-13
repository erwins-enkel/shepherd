import Foundation
import Observation
import ShepherdAppCore
import ShepherdKit
import UIKit

/// iOS owns visibility and scene suspension; the shared model owns the PTY.
/// A renderer must be mounted before attaching so the initial replay is never lost.
@MainActor
@Observable
final class IOSTerminalPresentation {
    private(set) var navigator: CleanTerminalNavigator?
    private(set) var navigationNotice: String?
    @ObservationIgnored private var noticeTask: Task<Void, Never>?
    @ObservationIgnored private var renderOutput: ((Data) -> Void)?
    @ObservationIgnored private var renderHighlight: ((TerminalPoint?, TerminalPoint?, Int) -> Void)?

    let session: TerminalSessionModel
    let allowsInput: Bool
    let sessionID: String
    var connection: IOSTerminalConnection?
    var isUnreachable: Bool {
        connection?.unreachable ?? IOSTerminalConnection.isUnreachable(phase: session.phase)
    }
    var inputLocked: Bool { isUnreachable || (connection.map { $0.retry.phase != .connected } ?? false) }

    func lockWriting() {
        let draft = session.promptText
        voice?.cancel()
        session.promptText = draft
        closeWriting()
        pickingAttachment = false
    }
    let attachments: AttachmentModel?
    var writing = false
    var writingWantsKeyboard = false
    func openWriting(focus: Bool) {
        guard !inputLocked else { return }
        writingWantsKeyboard = focus; writing = true
    }
    func closeWriting() { writing = false; writingWantsKeyboard = false }
    var clipboard = IOSClipboardVisibility()
    /// The open select-text sheet; closing it sends nothing to the terminal.
    var textSelection: IOSTerminalTextSelection?
    @ObservationIgnored var readBufferText: (@MainActor () -> String)?
    func openTextSelection() {
        guard let text = readBufferText?() else { return }
        textSelection = IOSTerminalTextSelection(text: text)
    }
    var hasDraft: Bool {
        !session.promptText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || attachments?.rows.isEmpty == false
    }
    var showsWriting: Bool { writing || voice?.active == true }
    var canAttach: Bool { canRecordReply && actionState?.allowsWrites != false && attachments != nil }

    private(set) var followsTail = true
    private(set) var isAttached = false
    private(set) var replying = false
    private(set) var replyError: String?
    /// A Claude selection dialog is on screen (see `IOSTerminalDialog`).
    private(set) var dialogOpen = false
    /// Codex's question footer is on screen: the key that opens its picker.
    private(set) var codexQuestions: IOSCodexQuestions.Shortcut?
    /// Claude's dim follow-up suggestion on the empty prompt (see `IOSTerminalSuggestion`).
    private(set) var suggestion: String?
    /// Tab accepts the suggestion; a dialog's caret row is never one.
    var offersSuggestion: Bool { suggestion != nil && !dialogOpen && canSendInput }
    /// Text typed into Claude's input box but not yet sent (see `IOSTerminalSuggestion.draft`).
    private(set) var terminalDraft: String?
    /// Enter submits the terminal's draft; a local draft has its own send button.
    var offersSubmit: Bool { terminalDraft != nil && !dialogOpen && canSendInput && !hasDraft }
    private(set) var voice: DictationController?
    private(set) var audioEngine: IOSDictationEngine?
    @ObservationIgnored private let readActions: () -> IOSSessionActionState?
    @ObservationIgnored private let makeDictation: (() -> IOSDictationSession?)?
    private var reattachPending = false
    private var lastServerStatus: SessionStatus?
    @ObservationIgnored private let reply: @Sendable (String) async throws -> Void
    @ObservationIgnored var scrollToTail: (@MainActor () -> Void)?
    private var visible = false
    private var active = false
    /// Wheel lines the operator scrolled up in the agent's own view (see `agentScrolled`).
    private var agentScrollDepth = 0
    private var rendererReady = false
    private var cols = 80
    private var rows = 24
    private var generation = 0

    init(session: TerminalSessionModel, sessionID: String = "", allowsInput: Bool = true,
         cleanTerminal: Bool = false, serverVersion: String? = nil,
         attachments: AttachmentModel? = nil,
         actions: @escaping () -> IOSSessionActionState? = { nil },
         dictation: (() -> IOSDictationSession?)? = nil,
         reply: @escaping @Sendable (String) async throws -> Void) {
        self.session = session
        self.sessionID = sessionID
        self.allowsInput = allowsInput
        self.attachments = attachments
        self.reply = reply
        readActions = actions
        makeDictation = dictation
        if cleanTerminal && allowsInput && CleanTerminalNavigator.cleanTerminalControlSupported(serverVersion: serverVersion) {
            navigator = CleanTerminalNavigator(send: { [weak session] in session?.sendControl($0) },
                paint: { [weak self] in self?.renderOutput?(Data($0.utf8)) },
                highlight: { [weak self] in self?.renderHighlight?($0, $1, $2) },
                onScroll: { [weak self] in self?.followsTail = !$0 },
                onError: { [weak self] error in
                    self?.showNavigationNotice(L.t(error == .stale ? "terminal_selection_changed" : "terminal_navigation_unavailable"))
                }, copy: { text in
                    UIPasteboard.general.string = text
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                })
        }
    }

    /// Snapshots bypass outputArrived: only live PTY bytes dirty the navigation state.
    func bindRenderer(output: @escaping (Data) -> Void,
                      highlight: @escaping (TerminalPoint?, TerminalPoint?, Int) -> Void = { _, _, _ in }) {
        renderOutput = output; renderHighlight = highlight
        session.onControl = { [weak self] in self?.navigator?.handleControl($0) }
        session.onOutput = { [weak self] bytes in
            guard let self, self.navigator?.outputArrived() != true else { return }
            self.renderOutput?(bytes)
        }
    }

    private func showNavigationNotice(_ text: String) {
        noticeTask?.cancel()
        navigationNotice = text
        UIAccessibility.post(notification: .announcement, argument: text)
        noticeTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(4))
            guard !Task.isCancelled else { return }
            self?.navigationNotice = nil
        }
    }

    var canSendInput: Bool { !inputLocked && allowsInput && actionState?.allowsWrites != false && isAttached && session.phase == .live }
    var canSubmitReply: Bool {
        canSendInput && !replying && !session.promptBusy && voice?.active != true &&
            attachments?.hasOutstandingUploads != true && hasDraft
    }

    var actionState: IOSSessionActionState? { readActions() }
    var showsReplyBar: Bool { allowsInput }
    var canRecordReply: Bool { visible && active && rendererReady && canSendInput && !replying && !session.promptBusy }
    var canResume: Bool {
        allowsInput && session.phase == .ended(.gone)
            && actionState?.allowsWrites == true && actionState?.actions.contains(.resume) == true
    }

    func resume() async {
        guard canResume, let state = actionState, !state.busy else { return }
        await state.execute(.resume)
        guard state.allowsWrites, state.error == nil, state.outcome.note?.tone == .success else { return }
        requestReattach()
    }

    /// Also recover an ended terminal when the session-actions rail resumes it.
    func serverSessionChanged(_ value: SessionStatus) {
        defer { lastServerStatus = value }
        if let previous = lastServerStatus, previous.known != .running, value.known == .running,
           session.phase == .ended(.gone) { requestReattach() }
    }

    func resumeSucceeded() { requestReattach() }

    private func requestReattach() {
        guard session.phase == .ended(.gone) else { return }
        reattachPending = true
        if isAttached { reattachPending = false; session.takeOver() }
    }

    func prepareDictation() {
        guard allowsInput, voice == nil, let dictation = makeDictation?() else { return }
        audioEngine = dictation.engine
        voice = dictation.voice
        audioEngine?.probeWhisper()
    }

    // Fixture injection uses the same production controller and text destination.
    func installVoice(_ voice: DictationController) { self.voice = voice }

    func suspendDictation() {
        if voice?.capturing == true { voice?.finalize() }
        else if voice?.state == .arming { voice?.cancel() }
    }

    func teardown() {
        connection?.retry.setRunning(false)
        rendererUnmounted()
        attachments?.teardown()
        voice?.teardown()
        audioEngine?.stopWhisperProbe()
    }

    func sendKey(_ key: IOSTerminalKey) { sendSequence(key.sequence) }

    func sendSequence(_ sequence: String) {
        guard canSendInput else { return }
        session.send(Data(sequence.utf8))
    }

    /// The on-screen Return in the vertical draft field types "\n" instead of firing `onSubmit`.
    /// Strip one typed newline and report whether to send; pasted newlines stay.
    func consumeTypedReturn(previous old: String) -> Bool {
        let new = session.promptText
        guard new.count == old.count + 1 else { return false }
        let kept = zip(old, new).prefix { $0 == $1 }.count
        let at = new.index(new.startIndex, offsetBy: kept)
        guard new[at] == "\n", new[new.index(after: at)...] == old.dropFirst(kept) else { return false }
        session.promptText = old
        return canSubmitReply
    }

    /// Report success only to the attachment that submitted the draft.
    /// Reply state belongs to this session, independently of the PTY attachment.
    /// Keep the submitted draft until success so suspension cannot discard it.
    func submitReply() async -> Bool {
        guard canSubmitReply else { return false }
        let mine = generation
        let draft = session.promptText
        let rows = attachments?.rows ?? []
        let text = IOSAttachmentPaste.reply(paths: rows.compactMap { row in
            row.path.map { IOSAttachmentPaste.path($0, filename: row.file.name) }
        }, draft: draft)
        replying = true
        replyError = nil
        defer { replying = false }
        do {
            try await reply(text)
            if session.promptText == draft { session.promptText = "" }
            rows.forEach { attachments?.remove($0.id) }
            return mine == generation
        } catch {
            replyError = L.t("native_terminal_prompt_failed", ShepherdErrorCopy.message(error))
            return false
        }
    }

    /// A saved steer travels the same reply route as a typed draft, but it never
    /// touches the draft, and like web's SteerBar it does not need an attached PTY.
    var canSendSteer: Bool { !inputLocked && allowsInput && !replying && actionState?.allowsWrites != false }

    func sendSteer(_ text: String) async -> Bool {
        guard canSendSteer, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        replying = true
        replyError = nil
        defer { replying = false }
        do {
            try await reply(text)
            return true
        } catch {
            replyError = L.t("native_terminal_prompt_failed", ShepherdErrorCopy.message(error))
            return false
        }
    }

    func visibilityChanged(visible: Bool, active: Bool) {
        self.visible = visible
        self.active = active
        if !visible || !active { suspendDictation() }
        reconcile()
    }

    func rendererMounted(cols: Int, rows: Int) {
        self.cols = max(1, cols)
        self.rows = max(1, rows)
        rendererReady = true
        reconcile()
    }

    func rendererUnmounted() {
        suspendDictation()
        rendererReady = false
        dialogOpen = false
        codexQuestions = nil
        suggestion = nil
        terminalDraft = nil
        reconcile()
        navigator?.reset()
        noticeTask?.cancel(); noticeTask = nil; navigationNotice = nil
        renderOutput = nil; renderHighlight = nil
        session.onControl = nil
        session.onOutput = nil
        session.onClear = nil
        scrollToTail = nil
    }

    func resize(cols: Int, rows: Int) {
        guard cols > 0, rows > 0, self.cols != cols || self.rows != rows else { return }
        navigator?.cancel()
        self.cols = cols
        self.rows = rows
        if isAttached { session.resize(cols: cols, rows: rows) }
    }

    /// Only a user scroll changes follow state. Output and layout are not scroll intent.
    func userScrolled(position: Double, canScroll: Bool) {
        guard navigator?.isEnabled != true else { return }
        followsTail = !canScroll || position >= 1
    }

    /// Claude Code tracks the mouse and repaints its own scrolled transcript, so the local
    /// view never moves: count the forwarded wheel lines instead, like the web terminal's
    /// gesture accumulator. Returns false once scrolling down reaches the live tail,
    /// which ends a coasting flick.
    func agentScrolled(lines: Int) -> Bool {
        agentScrollDepth = max(0, agentScrollDepth + lines)
        followsTail = agentScrollDepth == 0
        return lines > 0 || agentScrollDepth > 0
    }

    func resetAgentScroll() {
        agentScrollDepth = 0
        followsTail = true
    }

    func jumpToTail() {
        if let navigator, navigator.isEnabled { navigator.bottom(); return }
        // The agent owns that scroll: Ctrl+End is Claude's jump-to-latest shortcut,
        // the same lever the web terminal sends.
        if agentScrollDepth > 0, canSendInput { session.send(Data("\u{1b}[1;5F".utf8)) }
        resetAgentScroll()
        scrollToTail?()
    }

    func replayWillBegin() {
        navigator?.reset()
        resetAgentScroll()
        dialogOpen = false
        codexQuestions = nil
        suggestion = nil
        terminalDraft = nil
    }

    /// The renderer's visible rows after output settled. Assigns only on change, so steady
    /// output does not invalidate the views that swap on it.
    func screenChanged(_ rows: [String], suggestion: String? = nil, draft: String? = nil) {
        let open = IOSTerminalDialog.isOpen(rows)
        if open != dialogOpen { dialogOpen = open }
        let questions = IOSCodexQuestions.shortcut(rows)
        if questions != codexQuestions { codexQuestions = questions }
        if suggestion != self.suggestion { self.suggestion = suggestion }
        if draft != terminalDraft { terminalDraft = draft }
    }

    /// The reply bar presents a photo, file or camera picker. Presenting takes the draft's focus
    /// and closes writing, but the bar that owns the picker must stay mounted until it returns.
    var pickingAttachment = false

    /// An open dialog is answered from the key row until ⌨ or dictation opens the writing
    /// state; closing it (keyboard down, sent) returns to the keys.
    var answersWithKeys: Bool { dialogOpen && !showsWriting && !pickingAttachment }

    /// The surface's bottom line is the prompt only at the tail; scrolled back it is history.
    var promptSummonsWriting: Bool { followsTail && !showsWriting && !dialogOpen }

    private func reconcile() {
        let shouldAttach = visible && active && rendererReady
        guard shouldAttach != isAttached else { return }
        generation += 1
        isAttached = shouldAttach
        if shouldAttach {
            if reattachPending {
                reattachPending = false
                session.takeOver()
            }
            // Foreground entry creates a new attachment and replays scrollback too.
            // The core clears on a socket reattach; clear here for a fresh instance.
            switch session.phase {
            case .superseded, .ended: break
            case .idle, .connecting, .live:
                replayWillBegin()
                session.onClear?()
            }
            session.attach(cols: cols, rows: rows)
        } else {
            navigator?.reset()
            session.detach()
        }
    }
}
