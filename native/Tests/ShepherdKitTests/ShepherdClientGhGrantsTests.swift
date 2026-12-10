import Foundation
import Testing
@testable import ShepherdKit

@Suite(.timeLimit(.minutes(1)))
struct ShepherdClientGhGrantsTests {
    @Test func snapshotAnswerAndRevokeUseTypedRoutes() async throws {
        let server = FakeShepherdServer(); defer { server.tearDown() }
        server.on("GET", "/api/gh-permission-requests") { request in
            #expect(request.query == "host=machine-b")
            return FakeResponse(body: Data(#"{"a":{"id":"r1","permission":"workflows","reason":"Fix CI","files":[".github/workflows/ci.yml"],"createdAt":1}}"#.utf8))
        }
        server.on("POST", "/api/sessions/a/gh-permission-request") { request in
            let json = try JSONSerialization.jsonObject(with: #require(request.body)) as? [String: String]
            #expect(json == ["outcome": "granted"])
            return FakeResponse(body: Data(#"{"ok":true}"#.utf8))
        }
        server.stub("DELETE", "/api/sessions/a/gh-grants/workflows", status: 200, json: Data(#"{"ok":true}"#.utf8))
        let client = try ShepherdClientMergeTests().client(server)
        #expect(try await client.ghPermissionRequests(host: "machine-b")["a"]?.id == "r1")
        try await client.answerGhPermissionRequest(sessionID: "a", outcome: .granted)
        try await client.revokeGhGrant(sessionID: "a", permission: "workflows")
        #expect(server.requests().map(\.method) == ["GET", "POST", "DELETE"])
    }

    @Test func staleAnswerIsDoneButCodedFailuresPreserveDetails() async throws {
        let server = FakeShepherdServer(); defer { server.tearDown() }
        let client = try ShepherdClientMergeTests().client(server)
        let path = "/api/sessions/a/gh-permission-request"
        server.stub("POST", path, status: 404, json: Data(#"{"error":"already answered"}"#.utf8))
        try await client.answerGhPermissionRequest(sessionID: "a", outcome: .denied)
        for (status, expected) in [(400, ShepherdError.badRequest("refused")),
                                  (401, .unauthenticated),
                                  (404, .conflict(code: "not-found", message: "refused")),
                                  (409, .conflict(code: "installation-lacks-permission", message: "refused")),
                                  (502, .upstreamFailure(code: "mint-failed", message: "refused"))] {
            let code = status == 404 ? "not-found" : status == 502 ? "mint-failed" : "installation-lacks-permission"
            server.stub("POST", path, status: status, json: Data("{\"error\":\"refused\",\"code\":\"\(code)\"}".utf8))
            await #expect(throws: expected) {
                try await client.answerGhPermissionRequest(sessionID: "a", outcome: .granted)
            }
        }
    }

    @Test func revokeNeverTreats404AsSuccess() async throws {
        let server = FakeShepherdServer(); defer { server.tearDown() }
        let client = try ShepherdClientMergeTests().client(server)
        for (status, expected) in [(400, ShepherdError.badRequest("refused")), (401, .unauthenticated),
                                  (404, .conflict(code: "not-granted", message: "refused")),
                                  (409, .conflict(code: "not-granted", message: "refused")),
                                  (502, .upstreamFailure(code: "not-granted", message: "refused")),
                                  (503, .serverFailure(status: 503, message: "refused"))] {
            server.stub("DELETE", "/api/sessions/a/gh-grants/workflows", status: status,
                        json: Data(#"{"error":"refused","code":"not-granted"}"#.utf8))
            await #expect(throws: expected) { try await client.revokeGhGrant(sessionID: "a", permission: "workflows") }
        }
    }

    @Test @MainActor func grantEventsPatchLocalAndMirroredSessions() throws {
        let server = FakeShepherdServer(); defer { server.tearDown() }
        let store = SessionStore(client: try ShepherdClientMergeTests().client(server), events: nil)
        store.acceptSession(Fixtures.session(id: "local"))
        var remote = Fixtures.session(id: "remote")
        remote.host = .init(instanceId: "b", name: "B", platform: .init(known: .macos))
        store.acceptSession(remote)
        for id in ["local", "remote"] {
            let frame = ServerEvent.unknown(name: "session:gh-grants", payload: Data("{\"id\":\"\(id)\",\"ghGrants\":[{\"permission\":\"workflows\",\"grantedAt\":1,\"grantedBy\":\"operator\"}]}".utf8))
            store.apply(id == "local" ? frame : .mirrored(host: remote.host!, event: frame))
            #expect(store.visibleSession(id: id)?.ghGrants?.count == 1)
        }
    }
}
