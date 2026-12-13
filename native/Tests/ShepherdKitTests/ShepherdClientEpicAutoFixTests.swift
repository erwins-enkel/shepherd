import Foundation
import Testing
@testable import ShepherdKit

@Suite("ShepherdClient epic auto-fix", .timeLimit(.minutes(1)))
struct ShepherdClientEpicAutoFixTests {
    private let blockers = #"{"agentProvider":"codex","causes":[{"code":"sandbox_provider_unconfined","scope":"epic","detail":"codex","fix":{"changes":{"agentProvider":"claude"},"enabled":true,"checks":[{"id":"cli","ok":true}]}},{"code":"sandbox_future","scope":"planet","detail":"x"}],"options":[{"id":"autonomous_claude","changes":{"sandboxProfile":"autonomous","agentProvider":"claude"},"enabled":true,"checks":[{"id":"bwrap","ok":true}]},{"id":"trusted","changes":{"sandboxProfile":"trusted"},"enabled":false,"why":"remote_https","checks":[{"id":"remote_https","ok":false}]}],"preselect":"autonomous_claude"}"#
    private func client(_ server: FakeShepherdServer, audit: ReadOnlyRequestAudit? = nil) throws -> ShepherdClient {
        let credentials = InMemoryCredentialStore()
        try credentials.save(.init(token: "fixture", tokenId: "fixture"), for: "autofix")
        return try ShepherdClient(profile: .init(name: "fixture", baseURL: server.baseURL, mode: .local,
            credentialKey: "autofix"), credentials: credentials, urlSession: server.urlSession(), readOnlyAudit: audit)
    }
    private func object(_ data: Data?) throws -> NSDictionary {
        let data = try #require(data)
        return try #require(JSONSerialization.jsonObject(with: data) as? NSDictionary)
    }

    @Test func readsTheModelAndKeepsUnknownCodes() async throws {
        let server = FakeShepherdServer(); defer { server.tearDown() }
        server.stub("GET", "/api/epic/auto-fix", status: 200, json: Data(blockers.utf8))
        let model = try await client(server).epicAutoFix(repoPath: "/repo space", parent: 100)
        #expect(model.causes.count == 2 && model.options.count == 2 && model.preselect == "autonomous_claude")
        #expect(model.causes[1].code.value2 == "sandbox_future")
        let query = URLComponents(string: "http://fake/?\(server.requests()[0].query ?? "")")?.queryItems
        #expect(query?.first { $0.name == "repo" }?.value == "/repo space")
        #expect(query?.first { $0.name == "parent" }?.value == "100")
    }

    @Test func applyKeepsPreviousNullsVerbatimAndUndoSendsThemBack() async throws {
        let server = FakeShepherdServer(); defer { server.tearDown() }
        server.stub("POST", "/api/epic/auto-fix", status: 200, json: Data(
            #"{"previous":{"sandboxProfile":"inherit","agentProvider":null,"model":null,"effort":null},"blockers":\#(blockers)}"#.utf8))
        let client = try client(server)
        let outcome = try await client.applyEpicAutoFix(repoPath: "/repo c++ space", parent: 100, .option("autonomous_claude"))
        #expect(outcome.blockers.options.count == 2)
        let previous = try object(outcome.undo.json)
        #expect(previous["agentProvider"] is NSNull && previous["model"] is NSNull && previous["effort"] is NSNull)
        #expect(previous["sandboxProfile"] as? String == "inherit")
        _ = try await client.applyEpicAutoFix(repoPath: "/repo c++ space", parent: 100, .restore(outcome.undo))
        _ = try await client.applyEpicAutoFix(repoPath: "/repo c++ space", parent: 100, .cause("sandbox_interactive"))
        let requests = server.requests()
        #expect(requests.map(\.method) == ["POST", "POST", "POST"])
        #expect(try object(requests[0].body) == ["option": "autonomous_claude"])
        #expect(try object(requests[1].body) == ["restore": previous])
        #expect(try object(requests[2].body) == ["cause": "sandbox_interactive"])
        #expect(requests[0].headers.first { $0.key.lowercased() == "authorization" }?.value == "Bearer fixture")
        #expect(requests[0].query?.contains("parent=100") == true)
        let repo = URLComponents(string: "http://fake/?\(requests[0].query ?? "")")?.queryItems?.first { $0.name == "repo" }?.value
        #expect(repo == "/repo c++ space", "A + in the repo path survives the server's form decoding")
        let url = try #require(ShepherdClient.epicAutoFixURL(base: server.baseURL, repoPath: "/repo c++ space", parent: 100))
        #expect(url.query(percentEncoded: true)?.contains("repo=/repo%20c%2B%2B%20space") == true)
        #expect(URLComponents(url: url, resolvingAgainstBaseURL: false)?.percentEncodedQuery?.contains("+") == false)
    }

    @Test func refusalsMapAndReadOnlyLaunchesNeverPost() async throws {
        for (status, expected) in [(409, ShepherdError.conflict(code: nil, message: "option unavailable")),
                                   (400, .badRequest("option unavailable")), (401, .unauthenticated),
                                   (503, .upstreamFailure(code: nil, message: "option unavailable"))] {
            let server = FakeShepherdServer(); defer { server.tearDown() }
            server.stub("POST", "/api/epic/auto-fix", status: status, json: try Fixtures.errorJSON("option unavailable"))
            let client = try client(server)
            await #expect(throws: expected) { _ = try await client.applyEpicAutoFix(repoPath: "/r", parent: 1, .option("trusted")) }
        }
        let server = FakeShepherdServer(); defer { server.tearDown() }
        server.stub("POST", "/api/epic/auto-fix", status: 200, json: Data(#"{"previous":{},"blockers":{}}"#.utf8))
        await #expect(throws: ShepherdError.self) { _ = try await client(server).applyEpicAutoFix(repoPath: "/r", parent: 1, .option("trusted")) }
        let audit = ReadOnlyRequestAudit()
        await #expect(throws: (any Error).self) {
            _ = try await client(server, audit: audit).applyEpicAutoFix(repoPath: "/r", parent: 1, .option("trusted"))
        }
        #expect(audit.counts.rejected == 1)
        #expect(server.requests().count == 1, "The read-only launch never reached the server")
    }
}
