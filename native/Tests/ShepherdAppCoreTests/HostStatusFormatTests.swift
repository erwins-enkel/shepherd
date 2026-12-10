import Foundation
import Testing
@testable import ShepherdAppCore

struct HostStatusFormatTests {
    @Test func absentMetricsStayUnknownRatherThanZero() {
        #expect(HostStatusFormat.bytes(nil) == "—")
        #expect(HostStatusFormat.percent(nil) == "—")
        #expect(HostStatusFormat.bytes(0) != "—")
    }

    @Test func smallPressureReadingsAreRetained() {
        #expect(HostStatusFormat.percent(0.03) != HostStatusFormat.percent(0))
    }
}

struct CheckSlotModelTests {
    private func snapshot(
        capacity: Int = 2, holders: Int = 0, waiters: Int = 0, brake: String = #"{"active":false,"reason":null}"#,
        pressure: String = #""ramAvailableBytes":null,"ramTotalBytes":null,"memFullAvg10":null,"memBrakeThreshold":null"#
    ) throws -> CheckSlotModel.Snapshot {
        let holderJSON = (0..<holders).map { #"{"sessionId":"h\#($0)","command":"swift test","startedAt":1000,"rssBytes":null}"# }
        let waiterJSON = (0..<waiters).map { #"{"sessionId":"w\#($0)","position":\#($0 + 1),"reason":"slot"}"# }
        return try JSONDecoder().decode(CheckSlotModel.Snapshot.self, from: Data(#"""
        {"enabled":true,"capacity":\#(capacity),
         "holders":[\#(holderJSON.joined(separator: ","))],"waiters":[\#(waiterJSON.joined(separator: ","))],
         "brake":\#(brake),
         "pressure":{\#(pressure),"swapUsedBytes":null,"swapTotalBytes":null,"cpuSomeAvg10":null},
         "memoryBySource":{"agentsBytes":null,"foreignBytes":null,"foreignTop":[]},"lastResults":[]}
        """#.utf8))
    }

    @Test func freeFullAndBrakedSlotsEachGetTheirStatusAndCells() throws {
        let free = try snapshot(holders: 1)
        #expect(CheckSlotModel.status(free, nowMs: 0) == .free(1))
        #expect(CheckSlotModel.cells(free) == [.held, .free])

        let full = try snapshot(holders: 2, waiters: 3)
        #expect(CheckSlotModel.status(full, nowMs: 0) == .full(waiting: 3))
        #expect(CheckSlotModel.cells(full) == [.held, .held])

        let braked = try snapshot(holders: 1, brake: #"{"active":true,"reason":"memory","cause":"memory_available","releaseAt":null}"#)
        #expect(CheckSlotModel.status(braked, nowMs: 0) == .brake(cause: .ram, leftMs: nil, holdMs: nil))
        #expect(CheckSlotModel.cells(braked) == [.held, .blocked])
        let psi = try snapshot(brake: #"{"active":true,"reason":"memory","cause":"memory_pressure"}"#)
        #expect(CheckSlotModel.status(psi, nowMs: 0) == .brake(cause: .pressure, leftMs: nil, holdMs: nil))
    }

    @Test func releaseHoldCountsDownFromReleaseAt() throws {
        let s = try snapshot(brake: #"{"active":true,"reason":"memory","cause":"memory_available","releaseAt":30000,"releaseHoldMs":30000}"#)
        let status = CheckSlotModel.status(s, nowMs: 11_500)
        #expect(status == .brake(cause: .hold, leftMs: 18_500, holdMs: 30_000))
        #expect(CheckSlotModel.secondsLeft(18_500) == 19)
        #expect(CheckSlotModel.holdProgress(status)! == (11, 30))
        #expect(CheckSlotModel.status(s, nowMs: 40_000) == .brake(cause: .hold, leftMs: 0, holdMs: 30_000))
    }

    @Test func olderServerBrakeStaysUnknownInsteadOfInventingARelease() throws {
        let s = try snapshot(brake: #"{"active":true,"reason":"memory"}"#,
                             pressure: #""ramAvailableBytes":1024,"ramTotalBytes":4096,"memFullAvg10":2,"memBrakeThreshold":null"#)
        let status = CheckSlotModel.status(s, nowMs: 5000)
        #expect(status == .brake(cause: nil, leftMs: nil, holdMs: nil))
        #expect(CheckSlotModel.holdProgress(status) == nil)
        let ram = try #require(CheckSlotModel.ramGauge(s))
        #expect(ram.minBytes == nil && ram.usableBytes == nil && ram.short == false)
        #expect(ram.zones == CheckSlotModel.Zones(used: 0.75, limit: 1))
        #expect(ram.zones.free == 0.25 && ram.zones.reserve == 0)
        #expect(CheckSlotModel.psiGauge(s) == nil)
    }

    @Test func ramBarSplitsUsedUsableAndBrakeZone() throws {
        let ok = try #require(CheckSlotModel.ramGauge(try snapshot(
            pressure: #""ramAvailableBytes":2048,"ramTotalBytes":4096,"ramMinAvailableBytes":1024,"memFullAvg10":null,"memBrakeThreshold":null"#)))
        #expect(ok.usableBytes == 1024 && !ok.short)
        #expect(ok.zones == .init(used: 0.5, limit: 0.75))
        #expect(ok.zones.free == 0.25 && ok.zones.reserve == 0.25 && ok.zones.over == 0)

        let short = try #require(CheckSlotModel.ramGauge(try snapshot(
            pressure: #""ramAvailableBytes":512,"ramTotalBytes":4096,"ramMinAvailableBytes":1024,"memFullAvg10":null,"memBrakeThreshold":null"#)))
        #expect(short.short && short.usableBytes == 0)
        #expect(short.zones.over == 0.125 && short.zones.free == 0)
    }

    @Test func pressureBarIsCutAtItsLimit() throws {
        let s = try snapshot(pressure: #""ramAvailableBytes":null,"ramTotalBytes":null,"memFullAvg10":15,"memBrakeThreshold":10"#)
        let psi = try #require(CheckSlotModel.psiGauge(s))
        #expect(psi.over && psi.limit == 10)
        #expect(abs(psi.zones.over - 1.0 / 3) < 1e-9 && psi.zones.reserve < 1e-9)
    }
}
