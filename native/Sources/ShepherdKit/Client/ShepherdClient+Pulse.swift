import Foundation

extension ShepherdClient {
    public func steerLog(sessionID: String) async throws -> [Components.Schemas.SteerLogEntry] {
        do {
            switch try await generated.getSessionSteerLog(.init(path: .init(id: sessionID))) {
            case .ok(let ok): return try ok.body.json
            case .unauthorized: throw ShepherdError.unauthenticated
            case .notFound: throw ShepherdError.notFound
            case .undocumented(let status, let payload):
                throw await ShepherdError.fromUndocumented(statusCode: status, payload: payload, route: "getSessionSteerLog")
            }
        } catch { throw ShepherdError.from(error, route: "getSessionSteerLog") }
    }

    /// The server owns cancellation and rerun. A 202 starts it; later failure is an event.
    public func restartCiJob(sessionID: String, job: String) async throws {
        do {
            switch try await generated.restartSessionCiJob(.init(path: .init(id: sessionID), body: .json(.init(job: job)))) {
            case .accepted: return
            case .badRequest(let bad): throw ShepherdError.badRequest(try bad.body.json.error)
            case .unauthorized: throw ShepherdError.unauthenticated
            case .notFound: throw ShepherdError.notFound
            case .conflict(let conflict):
                throw ShepherdError.conflict(code: nil, message: try conflict.body.json.error)
            case .serviceUnavailable(let unavailable):
                throw ShepherdError.serverFailure(status: 503, message: try unavailable.body.json.error)
            case .undocumented(let status, let payload):
                throw await ShepherdError.fromUndocumented(statusCode: status, payload: payload, route: "restartSessionCiJob")
            }
        } catch { throw ShepherdError.from(error, route: "restartSessionCiJob") }
    }
}
