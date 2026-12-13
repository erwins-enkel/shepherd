import XCTest
import ShepherdKit
@testable import ShepherdAppCore
@testable import ShepherdIOS

/// #4069: the clear-merged confirmation cautions only for the rows the operator chose.
@MainActor
final class IOSClearMergedCautionTests: XCTestCase {
    private let studio = ServerProfile(name: "studio", baseURL: URL(string: "https://studio.fixture.invalid")!, mode: .remote, credentialKey: "studio")
    private let laptop = ServerProfile(name: "laptop", baseURL: URL(string: "https://laptop.fixture.invalid")!, mode: .remote, credentialKey: "laptop")

    private func row(_ id: String, on profile: ServerProfile, machine: (id: String, name: String)? = nil) -> IOSMergedSessionPresentation.Row {
        var session = PreviewData.session(id: id, desig: "TASK-\(id)", status: .init(known: .done))
        if let machine { session.host = SessionHost(instanceId: machine.id, name: machine.name, platform: InstancePlatform(known: .macos)) }
        return .init(profile: profile, session: session, mirrored: machine != nil)
    }
    private func preview(_ json: String) throws -> ClearMergedPreview {
        try JSONDecoder().decode(ClearMergedPreview.self, from: Data(json.utf8))
    }

    func testOnlyTheChosenRowsBlindMachineIsNamed() throws {
        let p = try preview("""
        {"ids":["a","m1","m2"],"leftovers":5,"leftoversById":{"a":2,"m1":3},"probesUnavailable":true,
         "localProbesUnavailable":false,
         "machines":[{"instanceId":"mac1","name":"MacBook","ok":true,"ids":["m1"],"probesUnavailable":false},
                     {"instanceId":"mac2","name":"Blind Mac","ok":true,"ids":["m2"],"probesUnavailable":true}]}
        """)
        let chosen = [row("a", on: studio), row("m1", on: studio, machine: ("mac1", "MacBook"))]
        let caution = IOSClearMergedCaution.derive(chosen, previews: [studio.id: p], multiServer: false)
        XCTAssertEqual(caution, IOSClearMergedCaution(leftovers: 5))
        XCTAssertEqual(caution.lines, [L.t("clearmerged_leftovers", "5")])

        let withBlind = chosen + [row("m2", on: studio, machine: ("mac2", "Blind Mac"))]
        let named = IOSClearMergedCaution.derive(withBlind, previews: [studio.id: p], multiServer: false)
        XCTAssertEqual(named.blind, ["Blind Mac"])
        XCTAssertFalse(named.here)
        XCTAssertTrue(named.lines.contains(L.t("clearmerged_probes_unavailable_machines", "Blind Mac")))
    }

    func testBlindHostCautionsWithoutClaimingZeroLeftovers() throws {
        let p = try preview(#"{"ids":["a"],"leftovers":0,"leftoversById":{},"probesUnavailable":true,"localProbesUnavailable":true,"machines":[]}"#)
        let single = IOSClearMergedCaution.derive([row("a", on: studio)], previews: [studio.id: p], multiServer: false)
        XCTAssertEqual(single, IOSClearMergedCaution(here: true))
        XCTAssertEqual(single.lines, [L.t("clearmerged_probes_unavailable")])
        XCTAssertFalse(single.lines.contains(L.t("clearmerged_leftovers", "0")))
        // With several servers "this host" is ambiguous: the server is named instead.
        let several = IOSClearMergedCaution.derive([row("a", on: studio)], previews: [studio.id: p], multiServer: true)
        XCTAssertEqual(several, IOSClearMergedCaution(blind: ["studio"]))
    }

    func testUnansweredMachineAndFailedPreviewAreNamedNeverReadAsSafe() throws {
        let p = try preview("""
        {"ids":["a"],"leftovers":0,"probesUnavailable":false,"localProbesUnavailable":false,
         "machines":[{"instanceId":"mac1","name":"MacBook","ok":false,"reason":"timeout","ids":[]}]}
        """)
        let rows = [row("a", on: studio), row("m1", on: studio, machine: ("mac1", "MacBook")), row("b", on: laptop)]
        let caution = IOSClearMergedCaution.derive(rows, previews: [studio.id: p], multiServer: true)
        XCTAssertEqual(caution, IOSClearMergedCaution(unanswered: ["MacBook"], unchecked: ["laptop"]))
        XCTAssertEqual(caution.lines, [L.t("native_ios_clearmerged_preview_failed", "laptop"),
                                       L.t("toast_clear_merged_unchecked", "MacBook")])
        XCTAssertEqual(IOSClearMergedCaution.message(count: 3, caution: caution),
                       ([L.t("clearmerged_desc", "3")] + caution.lines).joined(separator: "\n\n"))
    }

    func testOlderServerWithoutPerMachineDetailFallsBackToTheOverallFlag() throws {
        let p = try preview(#"{"ids":["a","m1"],"leftovers":0,"probesUnavailable":true}"#)
        let caution = IOSClearMergedCaution.derive([row("a", on: studio), row("m1", on: studio, machine: ("mac1", "MacBook"))],
                                                  previews: [studio.id: p], multiServer: false)
        XCTAssertEqual(caution, IOSClearMergedCaution(here: true, blind: ["MacBook"]))
    }
}
