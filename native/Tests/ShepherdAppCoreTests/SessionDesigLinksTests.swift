import Foundation
import ShepherdKit
import Testing

@testable import ShepherdAppCore

extension CoreSeamTests {
struct SessionDesigLinksTests {
    private func session(_ id: String, _ desig: String, machine: String? = nil) -> Session {
        var session = PreviewData.session(id: id, desig: desig)
        session.host = machine.map { SessionHost(instanceId: $0, name: $0, platform: InstancePlatform(known: .macos)) }
        return session
    }

    private func links(_ markdown: String, _ live: [String: String]) throws -> [(String, String)] {
        let text = SessionDesigLinks.linkify(try AttributedString(markdown: markdown), live: live)
        return text.runs.compactMap { run in
            run.link.flatMap(SessionDesigLinks.sessionID).map { (String(text[run.range].characters), $0) }
        }
    }

    @Test func knownDesignationsLinkCaseInsensitivelyAndUnknownStayText() throws {
        let found = try links("See TASK-31, task-31 and TASK-99.", ["TASK-31": "s31"])
        #expect(found.map(\.0) == ["TASK-31", "task-31"])
        #expect(found.map(\.1) == ["s31", "s31"])
    }

    @Test func boundariesCodeAndExistingLinksAreRespected() throws {
        let live = ["TASK-31": "s31"]
        #expect(try links("TASK-311 shepherd/task-31 TASK-31x", live).isEmpty)
        #expect(try links("`TASK-31`", live).isEmpty)
        #expect(try links("```\nTASK-31\n```", live).isEmpty)
        let web = SessionDesigLinks.linkify(try AttributedString(markdown: "[TASK-31](https://example.com)"), live: live)
        #expect(web.runs.compactMap(\.link) == [URL(string: "https://example.com")!])
        #expect(try links("**TASK-31** done", live).map(\.1) == ["s31"])
    }

    @Test func indexOnlyNamesSessionsOnTheChatsOwnMachine() {
        let visible = [session("l7", "TASK-07"), session("m7", "TASK-07", machine: "mac"), session("m8", "TASK-08", machine: "mac")]
        #expect(SessionDesigLinks.index(visible, sameHostAs: session("l1", "TASK-01")) == ["TASK-07": "l7"])
        #expect(SessionDesigLinks.index(visible, sameHostAs: session("m1", "TASK-01", machine: "mac"))
            == ["TASK-07": "m7", "TASK-08": "m8"])
        #expect(SessionDesigLinks.index(visible, sameHostAs: session("p1", "TASK-01", machine: "pi")).isEmpty)
    }

    @Test func sessionURLRoundTripsAndIgnoresOtherSchemes() throws {
        let url = try #require(SessionDesigLinks.url(sessionID: "a b/c"))
        #expect(SessionDesigLinks.sessionID(url) == "a b/c")
        #expect(SessionDesigLinks.sessionID(URL(string: "https://example.com/s1")!) == nil)
    }
}
}
