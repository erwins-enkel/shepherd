import Foundation
import ShepherdAppCore
import ShepherdKit

/// What the "decommission all merged" confirmation warns about, derived from each server's
/// clear-merged preview for exactly the rows the operator chose (#4069, web #3694/#3752): a blind
/// machine outside the batch raises nothing, and an unknown leftover count never reads as zero.
struct IOSClearMergedCaution: Equatable {
    /// Leftover subprocesses the batch would take down, counted where a preview answered.
    var leftovers = 0
    /// This server can't detect running processes for its own sessions in the batch (single server).
    var here = false
    /// Machines (or, with several servers, servers) that can't detect running processes.
    var blind: [String] = []
    /// Connected machines that gave the preview no usable answer; their sessions aren't covered.
    var unanswered: [String] = []
    /// Servers whose preview failed: no process check can be claimed for their sessions.
    var unchecked: [String] = []

    /// `previews` holds each server's preview by profile id; a missing entry means the request failed.
    static func derive(_ rows: [IOSMergedSessionPresentation.Row], previews: [UUID: ClearMergedPreview],
                       multiServer: Bool) -> IOSClearMergedCaution {
        var caution = IOSClearMergedCaution()
        func add(_ name: String, to list: inout [String]) { if !list.contains(name) { list.append(name) } }
        for row in rows {
            guard let preview = previews[row.profile.id] else {
                add(row.profile.name, to: &caution.unchecked); continue
            }
            caution.leftovers += preview.leftoversById?.additionalProperties[row.session.id] ?? 0
            if let host = row.session.host {
                // An older server without per-machine detail: only the overall flag can speak.
                guard let machines = preview.machines else {
                    if preview.probesUnavailable { add(host.name, to: &caution.blind) }
                    continue
                }
                let machine = machines.first { $0.instanceId == host.instanceId }
                if let machine, machine.ok {
                    if machine.probesUnavailable == true { add(host.name, to: &caution.blind) }
                } else {
                    add(host.name, to: &caution.unanswered)
                }
            } else if preview.localProbesUnavailable ?? preview.probesUnavailable {
                if multiServer { add(row.profile.name, to: &caution.blind) } else { caution.here = true }
            }
        }
        return caution
    }

    /// The caution lines, most consequential first; empty when nothing needs saying.
    var lines: [String] {
        var lines: [String] = []
        if !unchecked.isEmpty { lines.append(L.t("native_ios_clearmerged_preview_failed", unchecked.joined(separator: ", "))) }
        if leftovers > 0 { lines.append(L.t("clearmerged_leftovers", String(leftovers))) }
        if here { lines.append(L.t("clearmerged_probes_unavailable")) }
        if !blind.isEmpty { lines.append(L.t("clearmerged_probes_unavailable_machines", blind.joined(separator: ", "))) }
        if !unanswered.isEmpty { lines.append(L.t("toast_clear_merged_unchecked", unanswered.joined(separator: ", "))) }
        return lines
    }

    /// The dialog's message: the batch description followed by the caution lines.
    static func message(count: Int, caution: IOSClearMergedCaution) -> String {
        ([L.t("clearmerged_desc", String(count))] + caution.lines).joined(separator: "\n\n")
    }
}
