import Foundation
import Testing
@testable import ShepherdKit

@Suite("Completed epics client", .timeLimit(.minutes(1)))
struct CompletedEpicsClientTests {
    private func client(_ server: FakeShepherdServer) throws -> ShepherdClient {
        let credentials = InMemoryCredentialStore()
        try credentials.save(.init(token: "fixture", tokenId: "fixture"), for: "completed")
        return try ShepherdClient(profile: .init(name: "fixture", baseURL: server.baseURL, mode: .local,
            credentialKey: "completed"), credentials: credentials, urlSession: server.urlSession())
    }

    @Test func acknowledgeEncodesTargetAndPreservesConflict() async throws {
        let server = FakeShepherdServer(); defer { server.tearDown() }
        server.stub("POST", "/api/epics/completed/acknowledge", status: 200, json: Data(#"{"ok":true}"#.utf8))
        let api = try client(server)
        try await api.acknowledgeCompletedEpic(repo: "/repo space", parent: 3856)
        let request = try #require(server.requests().first)
        let target = try JSONDecoder().decode(Components.Schemas.CompletedEpicTarget.self, from: #require(request.body))
        #expect(target.repo == "/repo space" && target.parent == 3856)
        server.stub("POST", "/api/epics/completed/acknowledge", status: 409, json: try Fixtures.errorJSON("not a succeeded epic"))
        await #expect(throws: ShepherdError.conflict(code: nil, message: "not a succeeded epic")) {
            try await api.acknowledgeCompletedEpic(repo: "/repo space", parent: 3856)
        }
    }

    @Test func historyEncodesOptionalRepoAndRecognisesMissingRoute() async throws {
        let server = FakeShepherdServer(); defer { server.tearDown() }
        server.stub("GET", "/api/epics/history", status: 200, json: Data("[]".utf8))
        let api = try client(server)
        #expect(try await api.epicHistory().isEmpty)
        #expect(server.requests().last?.query == nil || server.requests().last?.query == "")
        #expect(try await api.epicHistory(repo: "/repo space").isEmpty)
        let query = URLComponents(string: "http://fake/?\(server.requests().last?.query ?? "")")?.queryItems
        #expect(query?.first { $0.name == "repo" }?.value == "/repo space")
        server.stub("GET", "/api/epics/history", status: 404, json: try Fixtures.errorJSON("not found"))
        await #expect(throws: ShepherdError.notFound) { _ = try await api.epicHistory() }
    }
}
