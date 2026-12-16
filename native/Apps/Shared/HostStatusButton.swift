import SwiftUI
import ShepherdKit
import ShepherdAppCore

/// Each instance is scoped to one server store; switching servers discards its snapshot.
struct HostStatusButton: View {
    let store: SessionStore
    var serverName: String?
    @State private var showingDetails = false
    #if os(macOS)
    // Share the store's poll across the header, cards and all windows.
    @Environment(AppModel.self) private var app
    private var snapshot: Components.Schemas.HeavySlotSnapshot? { app.extension(HeavySlotModel.self)?.snapshot }
    private var failed: Bool { app.extension(HeavySlotModel.self)?.failed == true }
    #else
    @Environment(\.scenePhase) private var scenePhase
    @State private var snapshot: Components.Schemas.HeavySlotSnapshot?
    @State private var failed = false
    #endif

    init(store: SessionStore, serverName: String? = nil) {
        self.store = store
        self.serverName = serverName
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if snapshot?.enabled == true || failed {
                Button { showingDetails = true } label: {
                    hostTimeline { context in
                        HostStatusChipLabel(snapshot: snapshot, serverName: serverName, now: context.date)
                    }
                    #if os(iOS)
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                    #endif
                }
                .tint(snapshot?.brake.active == true ? .red : .accentColor)
                .accessibilityIdentifier("host-status-button")
            }
        }
        .sheet(isPresented: $showingDetails) {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    VStack(alignment: .leading) {
                        Text(verbatim: L.t("heavyslot_popover_title")).font(.headline)
                        if let serverName { Text(verbatim: serverName).font(.caption).foregroundStyle(.secondary) }
                    }
                    Spacer()
                    Button(L.t("common_close")) { showingDetails = false }
                }
                if failed {
                    Text(verbatim: L.t("native_host_unavailable")).foregroundStyle(.secondary)
                } else if let snapshot {
                    HostStatusDetails(snapshot: snapshot, sessions: store.sessions)
                }
            }
            .padding()
            .frame(minWidth: 280, idealWidth: 440, maxWidth: 560)
            #if os(macOS)
            .frame(minHeight: 320, idealHeight: 520)
            #endif
            .presentationDetents([.medium, .large])
        }
        #if !os(macOS)
        .task(id: scenePhase) {
            guard scenePhase == .active else { return }
            while !Task.isCancelled {
                do {
                    let value = try await store.client.heavySlot()
                    try Task.checkCancellation()
                    snapshot = value
                    failed = false
                } catch {
                    guard !Task.isCancelled else { return }
                    snapshot = nil
                    failed = true
                }
                do { try await Task.sleep(for: .seconds(5)) } catch { return }
            }
        }
        #endif
    }
}

@MainActor
private func hostTimeline<Content: View>(
    @ViewBuilder content: @escaping (TimelineViewDefaultContext) -> Content
) -> some View {
    #if os(macOS)
    VisualTimeline(cadence: .periodic(1), content: content)
    #else
    TimelineView(.periodic(from: .now, by: 1), content: content)
    #endif
}

private typealias Model = CheckSlotModel

private extension CheckSlotModel.Status {
    var isFree: Bool { if case .free = self { true } else { false } }
}

private func nowMs(_ date: Date) -> Int { Int(date.timeIntervalSince1970 * 1000) }

/// The status in a few words: "2 free", "full", "blocked · 18 s".
private func statusShort(_ status: Model.Status) -> String {
    switch status {
    case let .free(n): L.t("heavyslot_free", String(n))
    case .full: L.t("heavyslot_full")
    case let .brake(_, leftMs, _):
        leftMs.map { "\(L.t("heavyslot_blocked")) · \(L.t("heavyslot_seconds", String(Model.secondsLeft($0))))" }
            ?? L.t("heavyslot_blocked")
    }
}

/// The chip: one shape per slot, then whether a check can start now and how many wait.
private struct HostStatusChipLabel: View {
    let snapshot: Components.Schemas.HeavySlotSnapshot?
    let serverName: String?
    let now: Date

    var body: some View {
        if let snapshot {
            let status = Model.status(snapshot, nowMs: nowMs(now))
            Label {
                HStack(spacing: 6) {
                    Text(verbatim: [serverName, L.t("heavyslot_label")].compactMap { $0 }.joined(separator: " · "))
                    SlotPips(snapshot: snapshot)
                    Text(verbatim: statusShort(status))
                        .foregroundStyle(status.isFree ? Color.green : Color.primary)
                        .monospacedDigit()
                    if !snapshot.waiters.isEmpty {
                        Text(verbatim: "· \(L.t("heavyslot_queue")) \(snapshot.waiters.count)")
                    }
                }
            } icon: { Image(systemName: snapshot.brake.active ? "exclamationmark.triangle" : "server.rack") }
            .accessibilityLabel(Text(verbatim: [serverName, L.t("heavyslot_chip_aria_status", statusShort(status),
                String(snapshot.holders.count), String(snapshot.capacity), String(snapshot.waiters.count))]
                .compactMap { $0 }.joined(separator: ": ")))
        } else {
            Label {
                Text(verbatim: [serverName, L.t("heavyslot_label")].compactMap { $0 }.joined(separator: " · "))
            } icon: { Image(systemName: "server.rack") }
        }
    }
}

/// One shape per slot, readable without color: filled while held, a ring while free, struck
/// through while the brake blocks it. Past eight slots they are counted instead.
private struct SlotPips: View {
    let snapshot: Components.Schemas.HeavySlotSnapshot

    var body: some View {
        if snapshot.capacity > 8 {
            Text(verbatim: "\(snapshot.holders.count)/\(snapshot.capacity)").monospacedDigit()
        } else {
            HStack(spacing: 2) {
                ForEach(Array(Model.cells(snapshot).enumerated()), id: \.offset) { _, kind in SlotPip(kind: kind) }
            }
            .accessibilityHidden(true)
        }
    }
}

private struct SlotPip: View {
    let kind: Model.CellKind

    var body: some View {
        let (symbol, color): (String, Color) = switch kind {
        case .held: ("circle.fill", .orange)
        case .free: ("circle", .green)
        case .blocked: ("circle.slash", .red)
        }
        Image(systemName: symbol)
            .imageScale(.small)
            .foregroundStyle(color)
            .accessibilityHidden(true)
    }
}

/// The details' first block: can a heavy check start now and, when it can't, why and until when.
private struct SlotStatusCard: View {
    let snapshot: Components.Schemas.HeavySlotSnapshot

    var body: some View {
        hostTimeline { context in
            let status = Model.status(snapshot, nowMs: nowMs(context.date))
            let (glyph, color): (String, Color) = switch status {
            case .free: ("checkmark.circle", .green)
            case .full: ("circle.lefthalf.filled", .orange)
            case .brake: ("nosign", .red)
            }
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 8) {
                    Image(systemName: glyph)
                    .foregroundStyle(color)
                    .accessibilityHidden(true)
                    Text(verbatim: title(status)).fontWeight(.semibold)
                    Spacer(minLength: 0)
                    if case let .brake(_, leftMs?, _) = status {
                        Text(verbatim: L.t("heavyslot_status_left", String(Model.secondsLeft(leftMs))))
                            .font(.body.monospacedDigit()).foregroundStyle(.red)
                    }
                }
                if let note = note(status) { Text(verbatim: note).font(.callout) }
                if let hold = Model.holdProgress(status) {
                    HStack(spacing: 8) {
                        ProgressView(value: Double(hold.done), total: Double(max(1, hold.total)))
                            .tint(.secondary)
                            .accessibilityHidden(true)
                        Text(verbatim: L.t("heavyslot_hold_progress", String(hold.done), String(hold.total)))
                            .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                    }
                }
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(color.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
            .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(color.opacity(0.5)))
            .accessibilityElement(children: .combine)
        }
        .accessibilityIdentifier("host-status-slot-status")
    }

    private func title(_ status: Model.Status) -> String {
        switch status {
        case .free: L.t("heavyslot_status_free")
        case .full: L.t("heavyslot_status_full")
        case .brake: L.t("heavyslot_status_blocked")
        }
    }

    /// Why the status is what it is, when the title alone doesn't say. An older server that names
    /// no cause gets the title alone rather than a guessed reason.
    private func note(_ status: Model.Status) -> String? {
        switch status {
        case .free: return nil
        case let .full(waiting):
            return waiting > 0 ? L.t("heavyslot_status_full_waiting", String(waiting)) : L.t("heavyslot_status_full_next")
        case .brake(.hold, _, _): return L.t("heavyslot_status_hold")
        case .brake(.ram, _, _):
            guard let ram = Model.ramGauge(snapshot), let min = ram.minBytes else { return nil }
            return L.t("heavyslot_status_ram", HostStatusFormat.bytes(ram.freeBytes), HostStatusFormat.bytes(min))
        case .brake(.pressure, _, _):
            guard let psi = Model.psiGauge(snapshot) else { return nil }
            return L.t("heavyslot_status_pressure", psi.value.formatted(), psi.limit.formatted())
        case .brake(nil, _, _): return nil
        }
    }
}

/// A bar cut at the brake line: grey used, solid red used past the line, green still free before
/// it, hatched red the brake zone.
private struct ZoneBar: View {
    let zones: Model.Zones

    var body: some View {
        GeometryReader { geo in
            let parts = [(Zone.used, zones.used), (.over, zones.over), (.free, zones.free), (.reserve, zones.reserve)]
                .filter { $0.1 > 0 }
            let width = max(0, geo.size.width - CGFloat(max(0, parts.count - 1)) * 2)
            HStack(spacing: 2) {
                ForEach(parts, id: \.0) { zone, share in
                    ZoneSwatch(zone: zone).frame(width: max(2, width * share))
                }
            }
        }
        .frame(height: 8)
        .accessibilityHidden(true)
    }
}

private enum Zone: Hashable { case used, over, free, reserve }

private struct ZoneSwatch: View {
    let zone: Zone

    var body: some View {
        switch zone {
        case .used: Rectangle().fill(Color.secondary.opacity(0.45))
        case .over: Rectangle().fill(Color.red)
        case .free: Rectangle().fill(Color.green.opacity(0.7))
        case .reserve:
            Canvas { context, size in
                context.fill(Path(CGRect(origin: .zero, size: size)), with: .color(.red.opacity(0.15)))
                var stripes = Path()
                var x = -size.height
                while x < size.width {
                    stripes.move(to: CGPoint(x: x, y: size.height))
                    stripes.addLine(to: CGPoint(x: x + size.height, y: 0))
                    x += 5
                }
                context.stroke(stripes, with: .color(.red.opacity(0.65)), lineWidth: 2)
            }
            .clipped()
        }
    }
}

private struct HostStatusDetails: View {
    let snapshot: Components.Schemas.HeavySlotSnapshot
    let sessions: [Session]

    private func name(_ id: String) -> String {
        sessions.first { $0.id == id }?.name ?? L.t("heavyslot_unknown_session")
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                SlotStatusCard(snapshot: snapshot)
                slots
                section("heavyslot_queue") {
                    if snapshot.waiters.isEmpty { Text(verbatim: L.t("heavyslot_queue_empty")) }
                    ForEach(snapshot.waiters.sorted { $0.position < $1.position }, id: \.sessionId) { waiter in
                        Text(verbatim: name(waiter.sessionId))
                        Text(verbatim: L.t(waiter.reason == .pressure ? "heavyslot_strip_wait_pressure" : "heavyslot_strip_wait", String(waiter.position)))
                            .foregroundStyle(.secondary)
                    }
                }
                section("heavyslot_pressure") {
                    ram
                    pressure
                    let p = snapshot.pressure
                    row("heavyslot_swap_row", "\(HostStatusFormat.bytes(p.swapUsedBytes)) / \(HostStatusFormat.bytes(p.swapTotalBytes))")
                    row("heavyslot_cpu_psi", HostStatusFormat.percent(p.cpuSomeAvg10))
                }
                section("heavyslot_source") {
                    row("heavyslot_source_agents", HostStatusFormat.bytes(snapshot.memoryBySource.agentsBytes))
                    row("heavyslot_source_foreign", HostStatusFormat.bytes(snapshot.memoryBySource.foreignBytes))
                    ForEach(snapshot.memoryBySource.foreignTop.indices, id: \.self) { i in
                        let process = snapshot.memoryBySource.foreignTop[i]
                        LabeledContent { Text(verbatim: HostStatusFormat.bytes(process.bytes)) } label: { Text(verbatim: process.name) }
                    }
                }
                if !snapshot.lastResults.isEmpty {
                    section("heavyslot_last_results") {
                        ForEach(snapshot.lastResults, id: \.sessionId) { result in
                            Text(verbatim: name(result.sessionId)).fontWeight(.medium)
                            Text(verbatim: result.stale ? L.t("heavyslot_result_stale") : resultLabel(result.result))
                            if result.stale { Text(verbatim: L.t("heavyslot_result_stale_hint")).font(.caption) }
                            Text(verbatim: result.head.map { String($0.prefix(7)) } ?? "—").font(.caption.monospaced())
                            DisclosureGroup(L.t("heavyslot_command_expand")) {
                                Text(verbatim: result.command).font(.caption.monospaced()).textSelection(.enabled)
                            }
                        }
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .accessibilityIdentifier("host-status-details")
    }

    /// Every slot in order: the held ones with their check, then the free ones — blocked while the
    /// brake holds.
    private var slots: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
                Text(verbatim: L.t("heavyslot_slots")).font(.headline).accessibilityAddTraits(.isHeader)
                Spacer()
                Text(verbatim: L.t("settings_machines_slot_held", String(snapshot.holders.count), String(snapshot.capacity)))
                    .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
            }
            ForEach(snapshot.holders.indices, id: \.self) { i in
                let holder = snapshot.holders[i]
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    SlotPip(kind: .held)
                    VStack(alignment: .leading, spacing: 4) {
                        Text(verbatim: name(holder.sessionId)).fontWeight(.medium)
                        hostTimeline { context in
                            let seconds = max(0, Int(context.date.timeIntervalSince1970) - holder.startedAt / 1000)
                            Text(verbatim: "\(seconds / 60):\(String(format: "%02d", seconds % 60)) · \(HostStatusFormat.bytes(holder.rssBytes))")
                                .foregroundStyle(.secondary).monospacedDigit()
                        }
                        DisclosureGroup(L.t("heavyslot_command_expand")) {
                            Text(verbatim: holder.command).font(.caption.monospaced()).textSelection(.enabled)
                        }
                    }
                }
            }
            let cells = Model.cells(snapshot)
            ForEach(snapshot.holders.count..<cells.count, id: \.self) { i in
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    SlotPip(kind: cells[i])
                    VStack(alignment: .leading, spacing: 2) {
                        Text(verbatim: L.t("heavyslot_slot_free", String(i + 1))).fontWeight(.medium)
                        Text(verbatim: L.t(cells[i] == .blocked ? "heavyslot_slot_blocked" : "heavyslot_slot_ready"))
                            .font(.caption).foregroundStyle(cells[i] == .blocked ? Color.red : Color.secondary)
                    }
                }
                .accessibilityElement(children: .combine)
            }
        }
    }

    /// RAM against the brake: how much is free, the bar cut at the brake line and its legend.
    @ViewBuilder private var ram: some View {
        let gauge = Model.ramGauge(snapshot)
        gaugeHead("heavyslot_ram_row", bad: gauge?.short,
                  value: gauge.map { L.t("heavyslot_ram_free", HostStatusFormat.bytes($0.freeBytes)) } ?? "—",
                  detail: gauge.map { L.t("heavyslot_of_total", HostStatusFormat.bytes($0.totalBytes)) })
        if let gauge {
            ZoneBar(zones: gauge.zones)
            VStack(alignment: .leading, spacing: 2) {
                legend(.used, L.t("heavyslot_legend_used", HostStatusFormat.bytes(gauge.usedBytes)))
                if gauge.short, let min = gauge.minBytes {
                    legend(.over, L.t("heavyslot_legend_over", HostStatusFormat.bytes(min - gauge.freeBytes)))
                } else if let usable = gauge.usableBytes {
                    legend(.free, L.t("heavyslot_legend_usable", HostStatusFormat.bytes(usable)))
                }
                if let min = gauge.minBytes { legend(.reserve, L.t("heavyslot_legend_reserve", HostStatusFormat.bytes(min))) }
            }
            .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
        }
    }

    /// Memory pressure against its brake limit; without a limit (macOS has no PSI) just the reading.
    @ViewBuilder private var pressure: some View {
        let gauge = Model.psiGauge(snapshot)
        gaugeHead("heavyslot_mem_psi", bad: gauge?.over, value: HostStatusFormat.percent(snapshot.pressure.memFullAvg10),
                  detail: gauge.map { L.t("heavyslot_mem_psi_limit", $0.limit.formatted()) })
        if let gauge { ZoneBar(zones: gauge.zones) }
    }

    /// A gauge's heading with its readout: ✓/✕ for whether it holds the brake, then the value.
    private func gaugeHead(_ key: StaticString, bad: Bool?, value: String, detail: String?) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            if let bad {
                Image(systemName: bad ? "xmark" : "checkmark").foregroundStyle(bad ? Color.red : Color.green)
                    .accessibilityHidden(true)
            }
            Text(verbatim: L.t(key))
            Spacer()
            Text(verbatim: value).monospacedDigit().foregroundStyle(bad == true ? Color.red : bad == false ? Color.green : Color.primary)
            if let detail { Text(verbatim: detail).font(.caption.monospacedDigit()).foregroundStyle(.secondary) }
        }
        .accessibilityElement(children: .combine)
    }

    private func legend(_ zone: Zone, _ text: String) -> some View {
        HStack(spacing: 5) {
            ZoneSwatch(zone: zone).frame(width: 8, height: 8).accessibilityHidden(true)
            Text(verbatim: text)
        }
    }

    private func resultLabel(_ result: Components.Schemas.HeavySlotSnapshot.LastResultsPayloadPayload.ResultPayload) -> String {
        switch result {
        case .passed: L.t("heavyslot_result_passed")
        case .failed: L.t("heavyslot_result_failed")
        case .aborted: L.t("heavyslot_result_aborted")
        }
    }

    private func section<Content: View>(_ key: StaticString, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(verbatim: L.t(key)).font(.headline).accessibilityAddTraits(.isHeader)
            content()
        }
    }

    private func row(_ key: StaticString, _ value: String) -> some View {
        LabeledContent { Text(verbatim: value).monospacedDigit() } label: { Text(verbatim: L.t(key)) }
    }
}
