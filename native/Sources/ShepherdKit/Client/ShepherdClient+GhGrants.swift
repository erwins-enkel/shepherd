import Foundation

extension ShepherdClient {
    /// A host selects the owning machine through the coordinator's bounded snapshot route.
    public func ghPermissionRequests(host: String? = nil) async throws -> [String: Components.Schemas.GhPermissionRequest] {
        do {
            switch try await generated.listGhPermissionRequests(.init(query: .init(host: host))) {
            case .ok(let ok): return try ok.body.json.additionalProperties
            case .unauthorized: throw ShepherdError.unauthenticated
            case .undocumented(let status, let payload):
                throw await ShepherdError.fromUndocumented(statusCode: status, payload: payload, route: "listGhPermissionRequests")
            }
        } catch { throw ShepherdError.from(error, route: "listGhPermissionRequests") }
    }

    /// A code-less 404 is an already answered request, like web. Coded failures remain errors.
    public func answerGhPermissionRequest(sessionID: String, outcome: Components.Schemas.GhPermissionAnswer.OutcomePayload) async throws {
        do {
            switch try await generated.answerGhPermissionRequest(.init(path: .init(id: sessionID), body: .json(.init(outcome: outcome)))) {
            case .ok: return
            case .badRequest(let bad): throw ShepherdError.badRequest(try bad.body.json.error)
            case .unauthorized: throw ShepherdError.unauthenticated
            case .notFound(let missing):
                let body = try missing.body.json
                guard body.code != nil else { return }
                throw ShepherdError.conflict(code: body.code, message: body.error)
            case .conflict(let conflict): throw ShepherdError.fromConflict(try conflict.body.json)
            case .badGateway(let upstream): throw ShepherdError.fromUpstream(try upstream.body.json)
            case .undocumented(let status, let payload):
                throw await ShepherdError.fromUndocumented(statusCode: status, payload: payload, route: "answerGhPermissionRequest")
            }
        } catch { throw ShepherdError.from(error, route: "answerGhPermissionRequest") }
    }

    public func revokeGhGrant(sessionID: String, permission: String) async throws {
        do {
            switch try await generated.revokeGhGrant(.init(path: .init(id: sessionID, permission: permission))) {
            case .ok: return
            case .badRequest(let bad): throw ShepherdError.badRequest(try bad.body.json.error)
            case .unauthorized: throw ShepherdError.unauthenticated
            case .notFound(let missing):
                let body = try missing.body.json
                throw ShepherdError.conflict(code: body.code, message: body.error)
            case .conflict(let conflict): throw ShepherdError.fromConflict(try conflict.body.json)
            case .badGateway(let upstream): throw ShepherdError.fromUpstream(try upstream.body.json)
            case .serviceUnavailable(let unavailable):
                throw ShepherdError.serverFailure(status: 503, message: try unavailable.body.json.error)
            case .undocumented(let status, let payload):
                throw await ShepherdError.fromUndocumented(statusCode: status, payload: payload, route: "revokeGhGrant")
            }
        } catch { throw ShepherdError.from(error, route: "revokeGhGrant") }
    }
}
