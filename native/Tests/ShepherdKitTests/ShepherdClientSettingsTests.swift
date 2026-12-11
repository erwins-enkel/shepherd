import Foundation
import Testing
@testable import ShepherdKit
struct ShepherdClientSettingsTests {
    func client(_ server: FakeShepherdServer, session: URLSession? = nil) throws -> ShepherdClient {
        try ShepherdClient(profile: .init(name: "fixture", baseURL: server.baseURL, mode: .local),
            credentials: InMemoryCredentialStore(), urlSession: session ?? server.urlSession())
    }
    @Test func patchSendsOnlyOneSetting() async throws {
        let server = FakeShepherdServer(); defer { server.tearDown() }
        server.on("PATCH", "/api/settings") { request in
            let data = try #require(request.body)
            let body = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
            #expect(body.count == 1); #expect(body["reducedPushMode"] as? Bool == true)
            return FakeResponse(body: Data(#"{"reducedPushMode":true}"#.utf8))
        }
        #expect(try await client(server).patchSettings(body: .init(reducedPushMode:true)).reducedPushMode == true)
    }
    @Test(.timeLimit(.minutes(1))) func patchSettingsMapsForbiddenAndConflict() async throws {
        let server = FakeShepherdServer(); defer { server.tearDown() }
        server.on("PATCH", "/api/settings") { _ in
            FakeResponse(statusCode: 403, body: Data(#"{"error":"operator_session_required"}"#.utf8))
        }
        await #expect(throws: ShepherdError.forbidden) {
            _ = try await client(server).patchSettings(body: .init(defaultCodexSpeed: .fast))
        }
        server.on("PATCH", "/api/settings") { _ in
            FakeResponse(statusCode: 409, body: Data(#"{"error":"Fast unavailable","code":"model"}"#.utf8))
        }
        await #expect(throws: ShepherdError.conflict(code: "model", message: "Fast unavailable")) {
            _ = try await client(server).patchSettings(body: .init(defaultCodexSpeed: .fast))
        }
    }
    @Test(.timeLimit(.minutes(1))) func codexSpeedRoutesAndReturnedSelection() async throws {
        let server = FakeShepherdServer(); defer { server.tearDown() }
        server.on("GET", "/api/settings/codex-speed") { _ in
            FakeResponse(body: Data(#"{"fastUnavailable":null}"#.utf8))
        }
        server.on("GET", "/api/sessions/s1/codex-speed") { _ in
            FakeResponse(body: Data(#"{"fastUnavailable":"model","standardAvailable":false}"#.utf8))
        }
        server.on("PUT", "/api/sessions/s1/codex-speed") { request in
            let data = try #require(request.body)
            let body = try #require(JSONSerialization.jsonObject(with: data) as? [String: String])
            #expect(body == ["speed": "fast"])
            var session = Fixtures.session(id: "s1"); session.codexSpeed = .fast
            return FakeResponse(body: try Fixtures.json(session))
        }
        let client = try client(server)
        #expect(try await client.getCodexSpeedOptions(sessionID: nil).fastUnavailable == nil)
        #expect(try await client.getCodexSpeedOptions(sessionID: "s1").standardAvailable == false)
        #expect(try await client.putSessionCodexSpeed(id: "s1", speed: .fast).codexSpeed == .fast)
    }
    @Test(.timeLimit(.minutes(1))) func codexSpeedMapsForbiddenConflictAndMissingSession() async throws {
        let server = FakeShepherdServer(); defer { server.tearDown() }
        for path in ["/api/settings/codex-speed", "/api/sessions/s1/codex-speed"] {
            server.on("GET", path) { _ in FakeResponse(statusCode: 403, body: Data(#"{"error":"operator_session_required"}"#.utf8)) }
        }
        let client = try client(server)
        for id: String? in [nil, "s1"] {
            await #expect(throws: ShepherdError.forbidden) { _ = try await client.getCodexSpeedOptions(sessionID: id) }
        }
        server.on("PUT", "/api/sessions/s1/codex-speed") { _ in FakeResponse(statusCode: 403, body: Data(#"{"error":"operator_session_required"}"#.utf8)) }
        await #expect(throws: ShepherdError.forbidden) { _ = try await client.putSessionCodexSpeed(id: "s1", speed: .fast) }
        server.on("PUT", "/api/sessions/s1/codex-speed") { _ in FakeResponse(statusCode: 409, body: Data(#"{"error":"Fast unavailable","code":"model"}"#.utf8)) }
        await #expect(throws: ShepherdError.conflict(code: "model", message: "Fast unavailable")) { _ = try await client.putSessionCodexSpeed(id: "s1", speed: .fast) }
        server.on("GET", "/api/sessions/s1/codex-speed") { _ in FakeResponse(statusCode: 404, body: Data(#"{"error":"not found"}"#.utf8)) }
        await #expect(throws: ShepherdError.notFound) { _ = try await client.getCodexSpeedOptions(sessionID: "s1") }
        server.on("PUT", "/api/sessions/s1/codex-speed") { _ in FakeResponse(statusCode: 404, body: Data(#"{"error":"not found"}"#.utf8)) }
        await #expect(throws: ShepherdError.notFound) { _ = try await client.putSessionCodexSpeed(id: "s1", speed: .fast) }
        server.on("PUT", "/api/sessions/s1/codex-speed") { _ in FakeResponse(statusCode: 400, body: Data(#"{"error":"invalid speed"}"#.utf8)) }
        await #expect(throws: ShepherdError.badRequest("invalid speed")) { _ = try await client.putSessionCodexSpeed(id: "s1", speed: .fast) }
    }
    @Test func adminUsesCookieWithoutBearerAndAnotherJarCannotSeeIt() async throws {
        let server = FakeShepherdServer(); defer { server.tearDown() }
        server.on("POST", "/api/login") { request in
            #expect(request.headers["Authorization"] == nil)
            return FakeResponse(headers: ["Content-Type":"application/json", "Set-Cookie":"shepherd_session=fixture; Path=/; HttpOnly"], body: Data(#"{"ok":true}"#.utf8))
        }
        server.on("GET", "/api/access-tokens") { request in
            #expect(request.headers["Authorization"] == nil)
            let cookie = request.headers["Cookie"]
            return cookie?.contains("shepherd_session=fixture") == true
                ? FakeResponse(body: Data(#"{"tokens":[]}"#.utf8))
                : FakeResponse(statusCode: 401, body: Data(#"{"error":"unauthorized"}"#.utf8))
        }
        let admin = try client(server)
        try await admin.loginForTokenAdministration(password: "fixture")
        #expect(try await admin.listAccessTokens().tokens.isEmpty)
        let other = try client(server)
        await #expect(throws: ShepherdError.unauthenticated) { _ = try await other.listAccessTokens() }
    }
    @Test(.timeLimit(.minutes(1))) func repoConfigPushFailurePreservesTheServerError() async throws {
        let server = FakeShepherdServer(); defer { server.tearDown() }
        server.on("PUT", "/api/repo-config") { _ in FakeResponse(statusCode: 502,
            body: Data(#"{"error":"Could not save repository rules","code":"repo_config_write_failed"}"#.utf8)) }
        await #expect(throws: ShepherdError.upstreamFailure(code: "repo_config_write_failed", message: "Could not save repository rules")) {
            _ = try await client(server).putRepoConfig(repo: "/fixture", body: .init(maxAuto: 4))
        }
    }
    @Test func roles502IsNotDecodedAsGenericError() async throws {
        let server = FakeShepherdServer(); defer { server.tearDown() }
        server.on("PUT", "/api/repo-roles") { _ in FakeResponse(statusCode:502,
            body:Data(#"{"roles":{"reviewer":null,"merger":null},"me":null,"pushError":"push rejected"}"#.utf8)) }
        await #expect(throws: ShepherdError.upstreamFailure(code:nil,message:"push rejected")) {
            _ = try await client(server).putRepoRoles(repo:"/fixture", body:.values(reviewer:nil,merger:nil))
        }
    }
}
