import Foundation
import Testing
@testable import ShepherdKit

@Suite(.timeLimit(.minutes(1)))
struct ShepherdClientRepoSecretsTests {
    @Test func listSaveAndDeleteUseRepoQueryAndNeverReadAValue() async throws {
        let server = FakeShepherdServer(); defer { server.tearDown() }
        server.on("GET", "/api/repo-secrets") { request in
            #expect(request.query?.contains("repo=%2Frepos%2Fapp") == true || request.query?.contains("repo=/repos/app") == true)
            return FakeResponse(body: Data(#"{"secrets":[{"name":"NPM_TOKEN","updatedAt":1700000000000,"lastInjectedAt":null}]}"#.utf8))
        }
        server.on("PUT", "/api/repo-secrets") { request in
            let body = try #require(request.body)
            let json = try #require(JSONSerialization.jsonObject(with: body) as? [String: String])
            #expect(json == ["name": "NPM_TOKEN", "value": "s3cret"])
            return FakeResponse(body: Data(#"{"name":"NPM_TOKEN","updatedAt":1700000000001}"#.utf8))
        }
        server.on("DELETE", "/api/repo-secrets") { request in
            #expect(request.query?.contains("name=NPM_TOKEN") == true)
            return FakeResponse(body: Data(#"{"deleted":true}"#.utf8))
        }
        let client = try ShepherdClientMergeTests().client(server)
        let secrets = try await client.repoSecrets(repo: "/repos/app")
        #expect(secrets.map(\.name) == ["NPM_TOKEN"])
        #expect(secrets.first?.lastInjectedAt == nil)
        try await client.putRepoSecret(repo: "/repos/app", name: "NPM_TOKEN", value: "s3cret")
        try await client.deleteRepoSecret(repo: "/repos/app", name: "NPM_TOKEN")
        #expect(server.requests().map(\.method) == ["GET", "PUT", "DELETE"])
    }

    @Test func refusalsKeepTheServerCode() async throws {
        for (status, expected) in [(400, ShepherdError.badRequest("reserved-name")), (401, .unauthenticated),
                                  (403, .forbidden), (503, .serverFailure(status: 503, message: "reserved-name"))] {
            let server = FakeShepherdServer(); defer { server.tearDown() }
            server.on("PUT", "/api/repo-secrets") { _ in
                FakeResponse(statusCode: status, body: Data(#"{"error":"reserved-name"}"#.utf8))
            }
            await #expect(throws: expected) {
                try await ShepherdClientMergeTests().client(server).putRepoSecret(repo: "/r", name: "PATH", value: "x")
            }
        }
    }
}
