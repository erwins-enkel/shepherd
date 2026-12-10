import SwiftUI
import ShepherdAppCore
import ShepherdKit

struct IOSBuildQueueStepEditor: View {
    let step: BuildStep
    let number: Int
    var app: AppModel? = nil
    var fixture = false
    let save: (String, String) -> Void
    let move: (Int) -> Void
    let remove: () -> Void
    let first: Bool
    let last: Bool
    @State private var title = ""
    @State private var detail = ""
    @State private var titleRecording = false
    @State private var detailRecording = false

    init(step: BuildStep, number: Int, app: AppModel? = nil, fixture: Bool = false,
         save: @escaping (String, String) -> Void, move: @escaping (Int) -> Void,
         remove: @escaping () -> Void, first: Bool, last: Bool) {
        self.step = step; self.number = number; self.app = app; self.fixture = fixture
        self.save = save; self.move = move; self.remove = remove; self.first = first; self.last = last
        _title = State(initialValue: step.title); _detail = State(initialValue: step.detail)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(verbatim: "\(number)").foregroundStyle(SessionListStyle.muted)
                Spacer()
                control("arrow.up", L.t("buildqueue_move_up_aria"), disabled: first) { move(-1) }
                control("arrow.down", L.t("buildqueue_move_down_aria"), disabled: last) { move(1) }
                control("trash", L.t("buildqueue_remove_aria"), action: remove)
            }
            IOSBuildQueueField(text: $title, label: L.t("buildqueue_step_title_aria"), app: app, fixture: fixture, recording: $titleRecording)
            IOSBuildQueueField(text: $detail, label: L.t("buildqueue_step_detail_placeholder"), app: app, fixture: fixture, recording: $detailRecording)
            Button(L.t("common_save")) { save(title.trimmingCharacters(in: .whitespacesAndNewlines), detail) }
                .buttonStyle(IOSPlanButtonStyle())
                .disabled(titleRecording || detailRecording || !IOSBuildQueuePresentation.valid(title: title, detail: detail) || (title == step.title && detail == step.detail))
        }
        .onAppear { title = step.title; detail = step.detail }
        .onChange(of: step.title) { _, value in title = value }
        .onChange(of: step.detail) { _, value in detail = value }
    }
    private func control(_ icon: String, _ label: String, disabled: Bool = false, action: @escaping () -> Void) -> some View {
        Button(action: action) { Image(systemName: icon).frame(width: 44, height: 44).contentShape(Rectangle()) }
            .buttonStyle(.plain).accessibilityLabel(label).disabled(disabled)
    }
}

/// Shared voice capture appends to the field; saving a step remains explicit.
struct IOSBuildQueueField: View {
    @Binding var text: String
    let label: String
    var app: AppModel? = nil
    var fixture = false
    @Binding var recording: Bool
    @Environment(\.isEnabled) private var enabled
    @Environment(\.scenePhase) private var scenePhase
    @State private var dictation: IOSDictationSession?
    @State private var accepting = false

    init(text: Binding<String>, label: String, app: AppModel? = nil, fixture: Bool = false,
         recording: Binding<Bool> = .constant(false)) {
        _text = text; self.label = label; self.app = app; self.fixture = fixture
        _recording = recording
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .top) {
                Group {
                    if fixture {
                        Text(verbatim: text.isEmpty ? label : text).frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    } else {
                        TextField(label, text: $text, axis: .vertical).frame(minHeight: 44).accessibilityLabel(label)
                    }
                }.padding(.horizontal, 8).background(SessionListStyle.background)
                    .overlay { RoundedRectangle(cornerRadius: 2).stroke(SessionListStyle.line) }
                if let dictation {
                    HoldToTalkButton(voice: dictation.voice, compact: true, plainCompact: true,
                        enabled: enabled && dictation.voice.state != .finalizing,
                        canBegin: { enabled && app?.allowsTerminalInput == true })
                }
            }
            if let dictation, dictation.voice.active {
                TranscriptPreview(voice: dictation.voice, audioEngine: dictation.engine)
            }
        }
        .onAppear { prepare() }
        .onChange(of: dictation?.voice.active) { _, value in recording = value == true }
        .onChange(of: enabled) { _, enabled in
            if !enabled { dictation?.voice.cancel() }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase != .active { if dictation?.voice.capturing == true { dictation?.voice.finalize() }
                else if dictation?.voice.state == .arming { dictation?.voice.cancel() } }
        }
        .onDisappear { recording = false; accepting = false; dictation?.engine.stopWhisperProbe(); dictation?.voice.teardown(); dictation = nil }
    }
    private func prepare() {
        guard !fixture, dictation == nil, let app, app.allowsTerminalInput,
              app.liveRequestAudit == nil, let store = app.store else { return }
        accepting = true
        let generation = app.activationGeneration
        dictation = IOSDictationSession(client: store.client, defaults: app.composerDefaults,
            context: [], whisperStatus: app.extension(IOSTerminalController.self)?.whisperStatus,
            getText: { text }, setText: { [weak app, weak store] value in
                guard accepting, enabled, let app, app.allowsTerminalInput,
                      app.store === store, app.activationGeneration == generation else { return }
                text = value
            })
        dictation?.engine.probeWhisper()
    }
}
