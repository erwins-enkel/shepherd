import SwiftUI
import ShepherdAppCore
import ShepherdKit

/// Shape beside the prompt label (web: NewTask's Shape button): it turns and counts while a round runs.
struct IOSShapeButton: View {
    @Bindable var model: ComposeModel
    let disabled: Bool
    let start: () -> Void

    var body: some View {
        let running = model.shaping.running
        Button(action: start) {
            HStack(spacing: 6) {
                IOSShapeGlyph(turning: running)
                Text(verbatim: (running ? L.t("newtask_shape_running_label") : L.t("newtask_shape_label")).uppercased())
                if running, let startedAt = model.shaping.startedAt {
                    // The ticking time is for the eye; VoiceOver hears the label, not each second.
                    TimelineView(.periodic(from: startedAt, by: 1)) { context in
                        Text(verbatim: ShapeProgress.minuteSecond(context.date.timeIntervalSince(startedAt))).monospacedDigit()
                    }.accessibilityHidden(true)
                }
            }
        }
        .buttonStyle(ComposeControlStyle(accent: running)).font(.system(.caption, design: .monospaced))
        .disabled(disabled || model.shapeBlocker != nil)
        .accessibilityLabel(running ? L.t("newtask_shape_running_label") : L.t("newtask_shape_aria"))
        .accessibilityHint(running ? "" : L.t("newtask_shape_hint"))
        .accessibilityIdentifier("compose.shape")
    }
}

private struct IOSShapeGlyph: View {
    let turning: Bool
    var body: some View {
        Image(systemName: "rays").foregroundStyle(ComposePalette.amber)
            .symbolEffect(.rotate, options: .repeat(.continuous), isActive: turning)
            .accessibilityHidden(true)
    }
}

/// The shaping round below the prompt: running (clock, outline, hints, countdown), failed, or the
/// draft with its questions. No session exists during the round (web: ShapeRound.svelte).
struct IOSShapeRoundPanel: View {
    @Bindable var model: ComposeModel
    let showEngine: () -> Void
    let explain: (RemoteExplanation) -> Void
    let startPlain: () -> Void
    @Environment(\.dynamicTypeSize) private var typeSize

    private var shaping: ShapeRoundModel { model.shaping }

    var body: some View {
        if shaping.visible {
            VStack(alignment: .leading, spacing: 12) {
                head
                engineRow
                if shaping.running, let startedAt = shaping.startedAt {
                    TimelineView(.periodic(from: startedAt, by: 1)) { context in
                        IOSShapeRunning(elapsed: max(0, context.date.timeIntervalSince(startedAt)), startPlain: startPlain)
                    }
                } else if let message = shaping.errorMessage {
                    failure(message)
                }
                if let round = shaping.round, !shaping.running {
                    IOSShapeRoundQuestions(model: shaping, round: round, explain: explain) { answers in
                        Task { await model.useBrief(answers) }
                    }
                }
            }
            .font(.system(.caption, design: .monospaced))
            .padding(12).frame(maxWidth: .infinity, alignment: .leading)
            .background(ComposePalette.panel).clipShape(RoundedRectangle(cornerRadius: 6))
            .overlay(RoundedRectangle(cornerRadius: 6).stroke(shaping.round != nil ? ComposePalette.amber : ComposePalette.line))
            .accessibilityElement(children: .contain)
            .accessibilityLabel(L.t("shape_heading"))
            .accessibilityIdentifier("compose.shape.round")
        }
    }

    private var head: some View {
        let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8)) : AnyLayout(HStackLayout(spacing: 8))
        return layout {
            if shaping.errorMessage == nil { IOSShapeGlyph(turning: shaping.running) }
            Text(verbatim: L.t("shape_heading")).font(.system(.subheadline, design: .monospaced).weight(.semibold))
                .foregroundStyle(ComposePalette.bright).accessibilityAddTraits(.isHeader)
            if let round = shaping.round, !shaping.running {
                Text(verbatim: L.t("shape_questions_count", String(round.block.questions.count))).foregroundStyle(ComposePalette.muted)
            }
            if !typeSize.isAccessibilitySize { Spacer(minLength: 4) }
            Button(shaping.running ? L.t("common_cancel") : L.t("shape_discard")) { shaping.discard() }
                .buttonStyle(ComposeControlStyle()).accessibilityIdentifier("compose.shape.discard")
        }
    }

    /// The CLI and model this round runs on; a tap opens the engine sheet, ⓘ explains a change.
    @ViewBuilder private var engineRow: some View {
        let engine = shaping.engineLabel
        if !engine.isEmpty {
            HStack(spacing: 6) {
                Button(action: showEngine) {
                    HStack(spacing: 6) {
                        Image(systemName: "terminal").accessibilityHidden(true)
                        Text(verbatim: "\(engine) ▾").lineLimit(typeSize.isAccessibilitySize ? nil : 1)
                    }
                }.buttonStyle(ComposeControlStyle())
                    .accessibilityLabel(L.t("shape_engine_aria", engine))
                    .accessibilityIdentifier("compose.shape.engine")
                Button { explain(ShapeProgress.engineExplanation(engine)) } label: {
                    Image(systemName: "info.circle").frame(width: 44, height: 44)
                }.buttonStyle(.plain).foregroundStyle(ComposePalette.muted)
                    .accessibilityLabel(L.t("native_compose_shape_engine_info"))
                    .accessibilityIdentifier("compose.shape.engine.info")
            }
        }
    }

    @ViewBuilder private func failure(_ message: String) -> some View {
        Text(verbatim: message).foregroundStyle(ComposePalette.red).fixedSize(horizontal: false, vertical: true)
            .accessibilityIdentifier("compose.shape.error")
        if shaping.errorRecoverable {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) { retryButton; plainButton }
                VStack(alignment: .leading, spacing: 8) { retryButton; plainButton }
            }
        }
    }

    private var retryButton: some View {
        Button(L.t("shape_retry")) { Task { await model.startShaping() } }
            .buttonStyle(ComposeControlStyle(accent: true)).accessibilityIdentifier("compose.shape.retry")
    }

    private var plainButton: some View {
        Button(L.t("shape_start_plain"), action: startPlain)
            .buttonStyle(ComposeControlStyle()).accessibilityIdentifier("compose.shape.plain")
    }
}

/// One tick of the running round. Only the wait's phase is announced (three times a round at most);
/// the clock, the outline and the bar are hidden from VoiceOver.
private struct IOSShapeRunning: View {
    let elapsed: TimeInterval
    let startPlain: () -> Void
    @State private var tipOffset = 0
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var wait: ShapeWait { ShapeProgress.wait(elapsed) }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            IOSShapeBar()
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(verbatim: ShapeProgress.waitCopy(wait)).foregroundStyle(wait == .closing ? ComposePalette.amber : ComposePalette.ink)
                    .fixedSize(horizontal: false, vertical: true).frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityIdentifier("compose.shape.status")
                Text(verbatim: ShapeProgress.clock(elapsed)).monospacedDigit()
                    .foregroundStyle(wait == .closing ? ComposePalette.amber : ComposePalette.muted)
                    .accessibilityHidden(true).accessibilityIdentifier("compose.shape.clock")
            }
            if wait == .closing {
                Button(L.t("shape_start_plain"), action: startPlain)
                    .buttonStyle(ComposeControlStyle()).accessibilityIdentifier("compose.shape.plain")
            }
            skeleton
            tips
        }
        .onChange(of: wait) { _, wait in AccessibilityNotification.Announcement(ShapeProgress.waitCopy(wait)).post() }
    }

    private var skeleton: some View {
        let rows: [(String, [CGFloat])] = [
            (L.t("shape_s_problem"), [0.62, 0.24]), (L.t("shape_s_outcome"), [0.44, 0.30]),
            (L.t("shape_s_constraints"), [0.28, 0.38]), (L.t("shape_s_nongoals"), [0.36]),
        ]
        return VStack(alignment: .leading, spacing: 6) {
            Text(verbatim: L.t("shape_skeleton_label").uppercased()).font(.system(.caption2, design: .monospaced))
                .tracking(1.2).foregroundStyle(ComposePalette.faint)
            ForEach(Array(rows.enumerated()), id: \.offset) { index, row in
                VStack(alignment: .leading, spacing: 3) {
                    Text(verbatim: row.0).foregroundStyle(ComposePalette.muted)
                    GeometryReader { geometry in
                        HStack(spacing: 6) {
                            ForEach(Array(row.1.enumerated()), id: \.offset) { _, fraction in
                                Capsule().fill(ComposePalette.panel2).frame(width: geometry.size.width * fraction)
                            }
                        }
                    }.frame(height: 6)
                        .opacity(reduceMotion ? 0.8 : ((Int(elapsed) + index) % 2 == 0 ? 1 : 0.45))
                        .animation(reduceMotion ? nil : .easeInOut(duration: 1), value: Int(elapsed))
                }
            }
        }.accessibilityHidden(true)
    }

    private var tips: some View {
        let index = ShapeProgress.tipIndex(elapsed, offset: tipOffset)
        return VStack(alignment: .leading, spacing: 6) {
            Text(verbatim: L.t("shape_tips_label").uppercased()).font(.system(.caption2, design: .monospaced))
                .tracking(1.2).foregroundStyle(ComposePalette.faint).accessibilityAddTraits(.isHeader)
            Text(verbatim: ShapeProgress.tip(index)).foregroundStyle(ComposePalette.ink)
                .fixedSize(horizontal: false, vertical: true).accessibilityIdentifier("compose.shape.tip")
            HStack(spacing: 4) {
                Button { tipOffset -= 1 } label: { Image(systemName: "chevron.left").frame(width: 44, height: 44) }
                    .accessibilityLabel(L.t("shape_tip_prev_aria"))
                Text(verbatim: "\(index + 1)/\(ShapeProgress.tipCount)").monospacedDigit().foregroundStyle(ComposePalette.muted)
                    .accessibilityHidden(true)
                Button { tipOffset += 1 } label: { Image(systemName: "chevron.right").frame(width: 44, height: 44) }
                    .accessibilityLabel(L.t("shape_tip_next_aria"))
            }.buttonStyle(.plain).foregroundStyle(ComposePalette.ink)
        }
    }
}

/// Indeterminate: the server sends no progress, so the bar only shows that the round is alive.
private struct IOSShapeBar: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        TimelineView(.animation(minimumInterval: 1.0 / 30, paused: reduceMotion)) { context in
            let phase = reduceMotion ? 0.5 : context.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 1.6) / 1.6
            GeometryReader { geometry in
                let width = geometry.size.width
                ZStack(alignment: .leading) {
                    Capsule().fill(ComposePalette.line)
                    Capsule().fill(ComposePalette.amber).frame(width: width * 0.3).offset(x: width * 1.3 * phase - width * 0.3)
                }.clipShape(Capsule())
            }
        }.frame(height: 3).accessibilityHidden(true)
    }
}

/// The draft and the questions only the operator can settle; the answers become the brief.
private struct IOSShapeRoundQuestions: View {
    @Bindable var model: ShapeRoundModel
    let round: ShapeRound
    let explain: (RemoteExplanation) -> Void
    let useBrief: ([RawAnswer]) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            verdictHeader
            section(L.t("shape_s_problem"), lines: [round.draft.problem])
            section(L.t("shape_s_outcome"), lines: [round.draft.outcome])
            section(L.t("shape_s_constraints"), lines: round.draft.constraints)
            section(L.t("shape_s_nongoals"), lines: round.draft.nonGoals)
            ForEach(Array(round.block.questions.enumerated()), id: \.offset) { _, question in
                VStack(alignment: .leading, spacing: 6) {
                    Text(verbatim: question.prompt).foregroundStyle(ComposePalette.bright).fixedSize(horizontal: false, vertical: true)
                    input(question).disabled(model.composing)
                }
            }
            HStack(spacing: 8) {
                Button(L.t("shape_use_brief")) { useBrief(model.answers) }
                    .buttonStyle(ComposeControlStyle(accent: true)).disabled(!model.canUseBrief)
                    .accessibilityIdentifier("compose.shape.useBrief")
                if model.composing { ProgressView() }
            }
        }
    }

    @ViewBuilder private var verdictHeader: some View {
        if let style = ShapeVerdictCopy.style(round.verdict) {
            HStack(alignment: .top, spacing: 8) {
                VStack(alignment: .leading, spacing: 6) {
                    Text(verbatim: ShapeVerdictCopy.label(style).uppercased())
                        .foregroundStyle(style == .prescribing ? ComposePalette.amber : ComposePalette.green)
                        .padding(.horizontal, 6).padding(.vertical, 2)
                        .overlay(RoundedRectangle(cornerRadius: 2).stroke(style == .prescribing ? ComposePalette.amber : ComposePalette.green))
                    if let line = ShapeVerdictCopy.missingLine(round.verdict) {
                        Text(verbatim: line).foregroundStyle(ComposePalette.muted)
                    }
                }
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel([ShapeVerdictCopy.label(style), ShapeVerdictCopy.missingLine(round.verdict)].compactMap { $0 }.joined(separator: ". "))
                Button { explain(ShapeVerdictCopy.explanation) } label: {
                    Image(systemName: "info.circle").frame(width: 44, height: 44)
                }.buttonStyle(.plain).foregroundStyle(ComposePalette.muted)
                    .accessibilityLabel(L.t("shape_verdict_tip_title"))
                    .accessibilityIdentifier("compose.shape.verdict.info")
            }.accessibilityIdentifier("compose.shape.verdict")
        }
    }

    @ViewBuilder private func section(_ label: String, lines: [String]) -> some View {
        let visible = lines.filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        if !visible.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: label.uppercased()).font(.system(.caption2, design: .monospaced)).tracking(1.2)
                    .foregroundStyle(ComposePalette.faint).accessibilityAddTraits(.isHeader)
                ForEach(Array(visible.enumerated()), id: \.offset) { _, line in
                    Text(verbatim: visible.count > 1 ? "· \(line)" : line).textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
    }

    @ViewBuilder private func input(_ question: PlanQuestion) -> some View {
        let options = Array((question.options ?? []).enumerated())
        switch question.kind.known {
        case .single:
            ForEach(options, id: \.offset) { index, option in
                choice(option, selected: model.single[question.id] == index, multi: false) { model.single[question.id] = index }
            }
        case .multi:
            ForEach(options, id: \.offset) { index, option in
                let selected = model.multi[question.id, default: []].contains(index)
                choice(option, selected: selected, multi: true) {
                    if selected { model.multi[question.id, default: []].remove(index) }
                    else { model.multi[question.id, default: []].insert(index) }
                }
            }
        case .freeform:
            TextField(text: Binding(get: { model.freeform[question.id, default: ""] }, set: { model.freeform[question.id] = $0 }),
                      axis: .vertical) { Text(verbatim: question.prompt) }
                .lineLimit(2...6).padding(10).background(ComposePalette.panel2)
                .clipShape(RoundedRectangle(cornerRadius: 6)).overlay(RoundedRectangle(cornerRadius: 6).stroke(ComposePalette.line))
                .accessibilityLabel(question.prompt)
        case nil:
            // A newer question kind stays visible but never gets an invented answer.
            EmptyView()
        }
    }

    private func choice(_ option: String, selected: Bool, multi: Bool, toggle: @escaping () -> Void) -> some View {
        Button(action: toggle) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(systemName: multi ? (selected ? "checkmark.square.fill" : "square") : (selected ? "largecircle.fill.circle" : "circle"))
                    .foregroundStyle(selected ? ComposePalette.amber : ComposePalette.muted).accessibilityHidden(true)
                Text(verbatim: option).fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }.frame(minHeight: 44).contentShape(Rectangle())
        }.buttonStyle(.plain)
            .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

/// Quiet coaching in Shape's slot. The operator chooses Shape; this row never edits the prompt.
struct IOSPromptCoachHint: View {
    let explain: (RemoteExplanation) -> Void

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            Text(verbatim: L.t("newtask_coach_hint"))
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            Button { explain(PromptCoachModel.explanation) } label: {
                Image(systemName: "info.circle").frame(width: 44, height: 44)
            }.buttonStyle(.plain).accessibilityLabel(L.t("newtask_coach_tip_title"))
                .accessibilityIdentifier("compose.coach.info")
        }
        .font(.system(.caption, design: .monospaced)).foregroundStyle(ComposePalette.muted)
        .padding(.leading, 10)
        .overlay(alignment: .leading) { Rectangle().fill(ComposePalette.amber).frame(width: 2) }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("compose.coach.hint")
    }
}
