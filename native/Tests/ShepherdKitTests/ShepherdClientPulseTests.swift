import Foundation
import Testing
@testable import ShepherdKit

@Suite(.timeLimit(.minutes(1)))
struct ShepherdClientPulseTests {
    @Test func steerLogAndRestartUseSessionRoutesAndJobBody() async throws {
        let server = FakeShepherdServer(); defer { server.tearDown() }
        server.on("GET", "/api/sessions/a/steer-log") { _ in
            FakeResponse(body: Data(#"[{"ts":1,"kind":"ci_fix","headSha":"head"}]"#.utf8))
        }
        server.on("POST", "/api/sessions/a/ci/restart") { request in
            let body = try #require(request.body)
            let json = try #require(JSONSerialization.jsonObject(with: body) as? [String: String])
            #expect(json == ["job": "verify / tests"])
            return FakeResponse(statusCode: 202, body: Data(#"{"ok":true}"#.utf8))
        }
        let client = try ShepherdClientMergeTests().client(server)
        let log = try await client.steerLog(sessionID: "a")
        #expect(log.count == 1)
        #expect(log.first?.headSha == "head")
        try await client.restartCiJob(sessionID: "a", job: "verify / tests")
        #expect(server.requests().map(\.method) == ["GET", "POST"])
    }

    @Test func restartMapsUnsupportedAndOtherFailures() async throws {
        for (status, expected) in [(400, ShepherdError.badRequest("refused")),
                                  (401, .unauthenticated), (404, .notFound),
                                  (409, .conflict(code: nil, message: "refused"))] {
            let server = FakeShepherdServer(); defer { server.tearDown() }
            server.on("POST", "/api/sessions/a/ci/restart") { _ in
                FakeResponse(statusCode: status, body: Data(#"{"error":"refused"}"#.utf8))
            }
            await #expect(throws: expected) {
                try await ShepherdClientMergeTests().client(server).restartCiJob(sessionID: "a", job: "tests")
            }
        }
    }

    @Test func gitDecodesTypedJobs() throws {
        let git = try JSONDecoder().decode(GitState.self, from: Data(#"{"state":"open","checks":"pending","deployConfigured":false,"jobs":[{"name":"tests","state":"pending","startedAt":1,"typicalMs":60000}]}"#.utf8))
        #expect(git.jobs?.first?.typicalMs == 60000)
    }
}
