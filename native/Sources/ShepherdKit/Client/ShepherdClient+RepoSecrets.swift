import Foundation

public typealias RepoSecret = Components.Schemas.RepoSecret

/// Per-repo task-agent secrets (#4122). Machine-local and operator-only: the server lists names
/// and timestamps and never returns a value; a written value travels once, in the PUT body.
extension ShepherdClient {
    public func repoSecrets(repo: String) async throws -> [RepoSecret] {
        do {
            switch try await generated.getRepoSecrets(.init(query: .init(repo: repo))) {
            case .ok(let value): return try value.body.json.secrets
            case .badRequest(let value): throw ShepherdError.badRequest(try value.body.json.error)
            case .unauthorized: throw ShepherdError.unauthenticated
            case .serviceUnavailable(let value):
                throw ShepherdError.serverFailure(status: 503, message: try value.body.json.error)
            case .undocumented(let status, let payload):
                throw await ShepherdError.fromUndocumented(statusCode: status, payload: payload, route: "getRepoSecrets")
            }
        } catch { throw ShepherdError.from(error, route: "getRepoSecrets") }
    }

    /// Adds or replaces one secret. A refusal's `badRequest` text is the server's stable code
    /// (`invalid-name`, `reserved-name`, `invalid-value`, `too-many`).
    public func putRepoSecret(repo: String, name: String, value: String) async throws {
        do {
            switch try await generated.putRepoSecret(.init(query: .init(repo: repo), body: .json(.init(name: name, value: value)))) {
            case .ok: return
            case .badRequest(let bad): throw ShepherdError.badRequest(try bad.body.json.error)
            case .unauthorized: throw ShepherdError.unauthenticated
            case .serviceUnavailable(let unavailable):
                throw ShepherdError.serverFailure(status: 503, message: try unavailable.body.json.error)
            case .undocumented(let status, let payload):
                throw await ShepherdError.fromUndocumented(statusCode: status, payload: payload, route: "putRepoSecret")
            }
        } catch { throw ShepherdError.from(error, route: "putRepoSecret") }
    }

    public func deleteRepoSecret(repo: String, name: String) async throws {
        do {
            switch try await generated.deleteRepoSecret(.init(query: .init(repo: repo, name: name))) {
            case .ok: return
            case .badRequest(let bad): throw ShepherdError.badRequest(try bad.body.json.error)
            case .unauthorized: throw ShepherdError.unauthenticated
            case .serviceUnavailable(let unavailable):
                throw ShepherdError.serverFailure(status: 503, message: try unavailable.body.json.error)
            case .undocumented(let status, let payload):
                throw await ShepherdError.fromUndocumented(statusCode: status, payload: payload, route: "deleteRepoSecret")
            }
        } catch { throw ShepherdError.from(error, route: "deleteRepoSecret") }
    }
}
