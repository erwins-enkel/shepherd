import SwiftUI
import ShepherdAppCore
import ShepherdKit

struct IOSEpicChildSheet: View {
    let control: IOSEpicControl
    let digest: EpicDigest
    let child: EpicChild
    let session: IOSEpicJump?
    let created: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var composing = false
    var body: some View {
        NavigationStack {
            ScrollView {
                IOSEpicChildContent(repo: control.repoLabel, digest: digest, child: child, writable: control.writable,
                    start: { composing = true }, session: session.map { jump in .init(task: jump.task, machine: jump.machine) { jump.open(); dismiss() } })
            }.background(SessionListStyle.background)
                .navigationTitle(Text(verbatim: "#\(child.number)"))
                .navigationBarTitleDisplayMode(.inline)
                .toolbar { ToolbarItem(placement: .confirmationAction) { Button(L.t("common_close")) { dismiss() } } }
        }.presentationDetents([.large]).preferredColorScheme(.dark).tint(SessionListStyle.amber)
            .sheet(isPresented: $composing) {
                IOSEpicChildComposer(control: control, child: child, close: { composing = false }, created: { id in
                    composing = false; created(id)
                })
            }
    }
}

struct IOSEpicChildContent: View {
    /// Named with the number so same-numbered issues of different repos stay apart (#4066).
    var repo: String?
    let digest: EpicDigest
    let child: EpicChild
    var writable = true
    var start: () -> Void = {}
    var session: IOSEpicJump?
    @State private var description = false
    @State private var expanded = false
    @State private var explanation: IOSExplanation?
    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            HStack(alignment: .top) {
                Text(verbatim: L.t("native_ios_epic_step", String(child.order + 1), String(digest.total)))
                    .foregroundStyle(SessionListStyle.muted)
                Spacer(minLength: 0)
                IOSEpicRunChip(text: IOSEpicCopy.state(child))
            }.sessionFont(label: true)
            if let repo {
                Text(verbatim: "\(repo) #\(child.number)").sessionFont(label: true).foregroundStyle(SessionListStyle.muted)
                    .fixedSize(horizontal: false, vertical: true).accessibilityIdentifier("epic-child-repo")
            }
            Text(verbatim: child.title).sessionFont(weight: .semibold).foregroundStyle(SessionListStyle.bright)
            if let host = child.elsewhere?.host { IOSEpicMachineBadge(host: host) }
            if let open = child.remoteSettle {
                // #3016: integrated, but its session on that machine is not settled there yet.
                let note = IntegratedChildNote(parentIssueNumber: digest.epic.parentIssueNumber, host: open.host, settle: open.reason)
                IOSIntegratedNoteButton(note: note) { explanation = IOSExplanation(explanation: note.explanation) }
            }
            if let chain = digest.chain(child.number) { IOSEpicChainStrip(chain: chain) }
            if let session {
                if let task = session.task {
                    IOSEpicActionButton(title: L.t("native_ios_epic_open_task", task), icon: "terminal", action: session.open)
                        .accessibilityLabel(Text(verbatim: L.t("native_ios_epic_open_task_a11y", task, session.machine)))
                } else {
                    IOSEpicActionButton(title: L.t("native_ios_epic_open_session"), icon: "terminal", action: session.open)
                }
            } else if let elsewhere = child.elsewhere, elsewhere.sessionId == nil {
                Text(verbatim: L.t("native_ios_epic_machine_pending", elsewhere.host.name))
                    .sessionFont(label: true).foregroundStyle(SessionListStyle.muted)
            } else if child.sessionId != nil || child.elsewhere != nil {
                Text(verbatim: L.t("native_ios_epic_session_unavailable")).sessionFont(label: true).foregroundStyle(SessionListStyle.muted)
            } else if writable, IOSEpicPolicy.canStart(child) {
                IOSEpicActionButton(title: L.t(child.isReady ? "native_ios_epic_start_child" : "native_ios_epic_start_anyway"), icon: "play", action: start)
            }
            if let url = IOSEpicPolicy.prURL(child), let number = child.prNumber ?? child.elsewhere?.prNumber {
                link(L.t("native_ios_epic_open_pr", String(number)), url: url)
            }
            if let url = URL(string: child.url), ["http", "https"].contains(url.scheme ?? "") {
                link(L.t("native_ios_epic_open_issue"), url: url)
            }
            DisclosureGroup(L.t("native_ios_epic_description"), isExpanded: $description) {
                VStack(alignment: .leading, spacing: 10) {
                    Text(verbatim: expanded ? child.body : String(child.body.prefix(600)))
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if child.body.count > 600 {
                        Button(L.t(expanded ? "native_ios_epic_less" : "native_ios_epic_more")) { expanded.toggle() }.frame(minHeight: 44)
                    }
                }.sessionFont(label: true).padding(.top, 10)
            }.sessionFont(label: true)
        }.padding(16).foregroundStyle(SessionListStyle.ink)
            .sheet(item: $explanation) { item in IOSExplanationSheet(explanation: item.explanation) { explanation = nil } }
    }
    private func link(_ title: String, url: URL) -> some View {
        Link(destination: url) {
            Label(title, systemImage: "arrow.up.right.square").sessionFont(label: true)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        }.foregroundStyle(SessionListStyle.blue)
    }
}

/// The machine a child runs on elsewhere, in its machine's colour (the web's `MachineBadge`).
struct IOSEpicMachineBadge: View {
    let host: SessionHost
    var body: some View {
        let tint = SessionListStyle.machineTint(host.instanceId)
        HStack(spacing: 5) {
            Circle().fill(tint).frame(width: 6, height: 6)
            Text(verbatim: host.name).lineLimit(1)
        }.sessionFont(label: true).foregroundStyle(tint)
            .padding(.horizontal, 6).padding(.vertical, 2)
            .overlay { RoundedRectangle(cornerRadius: 2).stroke(tint.opacity(0.6), lineWidth: 1) }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text(verbatim: L.t("epic_machine_label") + ": " + host.name))
    }
}

/// The existing composer handles issue attachment, branches, shaping and explicit submission.
private struct IOSEpicChildComposer: View {
    let control: IOSEpicControl
    let child: EpicChild
    let close: () -> Void
    let created: (String) -> Void
    @State private var model: ComposeModel?
    var body: some View {
        ZStack {
            ComposePalette.bg.ignoresSafeArea()
            if let store = control.owner.store, let model {
                IOSComposeContent(app: control.owner, store: store, activation: control.owner.activationGeneration,
                    model: model, fixtureCurrent: { control.current && control.writable }, close: close, onCreated: created)
                    .environment(control.owner)
            }
        }.task {
            guard model == nil, control.writable, let store = control.owner.store else { return }
            let value = ComposeModel(client: store.client, defaults: control.owner.composerDefaults,
                runDefaults: ComposeRunConfig.defaults(from: store.settings))
            value.issueFilterSettings = control.owner.extension(IssueFilterSettingsModel.self)
            value.epicProvider = control.digest?.epic.run.agentProvider
            value.repoPath = control.group.repoPath
            value.pickIssue(IOSEpicPolicy.issue(child))
            model = value
        }.presentationDetents([.large]).preferredColorScheme(.dark)
    }
}
