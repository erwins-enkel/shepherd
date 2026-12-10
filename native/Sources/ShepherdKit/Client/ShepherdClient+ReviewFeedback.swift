import Foundation

public typealias ReviewFeedbackItem = Components.Schemas.ReviewFeedbackItem
public typealias ReviewFeedbackPending = Components.Schemas.ReviewFeedbackPending
public typealias ReviewFeedbackSendRefusal = Components.Schemas.ReviewFeedbackSendRefusal

extension Components.Schemas.ReviewFeedbackSendRefusal: OpenEnum {}
extension Components.Schemas.ReviewFeedbackItem.KindPayload: OpenEnum {}
extension Components.Schemas.ReviewFeedbackItem.ReviewStatePayload: OpenEnum {}

extension ShepherdClient {
    /// Local snapshot only: the current contract has no host query. Mirrored feedback comes
    /// from validated relayed frames, and must not be replaced by this map.
    public func pendingReviewFeedback() async throws -> [String: ReviewFeedbackPending] {
        do {
            switch try await generated.listPendingReviewFeedback(.init()) {
            case .ok(let ok): return try ok.body.json.additionalProperties
            case .unauthorized: throw ShepherdError.unauthenticated
            case .undocumented(let status, let payload):
                throw await ShepherdError.fromUndocumented(statusCode: status, payload: payload, route: "listPendingReviewFeedback")
            }
        } catch { throw ShepherdError.from(error, route: "listPendingReviewFeedback") }
    }

    /// Nil means delivered; a refusal leaves the pending items intact. Events, never this
    /// response, own removal (a successful send may leave overflow pending).
    public func sendReviewFeedback(sessionID: String, ids: [String]) async throws -> ReviewFeedbackSendRefusal? {
        do {
            switch try await generated.sendReviewFeedback(.init(path: .init(id: sessionID), body: .json(.init(ids: ids)))) {
            case .ok(let ok):
                let result = try ok.body.json
                return result.sent ? nil : Self.reviewFeedbackRefusal(result.reason)
            case .conflict(let conflict): return Self.reviewFeedbackRefusal(try conflict.body.json.reason)
            case .badRequest(let bad): throw ShepherdError.badRequest(try bad.body.json.error)
            case .unauthorized: throw ShepherdError.unauthenticated
            case .notFound: throw ShepherdError.notFound
            case .undocumented(let status, let payload):
                throw await ShepherdError.fromUndocumented(statusCode: status, payload: payload, route: "sendReviewFeedback")
            }
        } catch { throw ShepherdError.from(error, route: "sendReviewFeedback") }
    }

    private static func reviewFeedbackRefusal(_ reason: ReviewFeedbackSendRefusal?) -> ReviewFeedbackSendRefusal {
        guard let reason, reason.known != nil else { return .init(known: .failed) }
        return reason
    }

    public func dismissReviewFeedback(sessionID: String, ids: [String]) async throws {
        do {
            switch try await generated.dismissReviewFeedback(.init(path: .init(id: sessionID), body: .json(.init(ids: ids)))) {
            case .ok: return
            case .badRequest(let bad): throw ShepherdError.badRequest(try bad.body.json.error)
            case .unauthorized: throw ShepherdError.unauthenticated
            case .notFound: throw ShepherdError.notFound
            case .undocumented(let status, let payload):
                throw await ShepherdError.fromUndocumented(statusCode: status, payload: payload, route: "dismissReviewFeedback")
            }
        } catch { throw ShepherdError.from(error, route: "dismissReviewFeedback") }
    }
}
