import Foundation
import Testing
@testable import ShepherdKit

@Suite(.timeLimit(.minutes(1)))
struct ShepherdClientReviewFeedbackTests {
    @Test func pendingAndDismissUseContractRoutes() async throws {
        let server = FakeShepherdServer(); defer { server.tearDown() }
        server.on("GET", "/api/review-feedback/pending") { request in
            #expect(request.query == "host=mac")
            return FakeResponse(body: Data(#"{"a":{"items":[],"autoPaused":true}}"#.utf8))
        }
        server.on("POST", "/api/sessions/a/review-feedback/dismiss") { request in
            let body = try #require(request.body)
            #expect(try JSONSerialization.jsonObject(with: body) as? [String: [String]] == ["ids": ["rc:1"]])
            return FakeResponse(body: Data(#"{"ok":true}"#.utf8))
        }
        let client = try ShepherdClientMergeTests().client(server)
        #expect(try await client.pendingReviewFeedback(host: "mac")["a"]?.autoPaused == true)
        try await client.dismissReviewFeedback(sessionID: "a", ids: ["rc:1"])
        #expect(server.requests().map(\.method) == ["GET", "POST"])
    }

    @Test func sendSuccessCarriesOnlySelectedIDs() async throws {
        let server = FakeShepherdServer(); defer { server.tearDown() }
        server.on("POST", "/api/sessions/a/review-feedback/send") { request in
            let body = try #require(request.body)
            #expect(try JSONSerialization.jsonObject(with: body) as? [String: [String]] == ["ids": ["rc:2", "ic:3"]])
            return FakeResponse(body: Data(#"{"sent":true}"#.utf8))
        }
        let refusal = try await ShepherdClientMergeTests().client(server)
            .sendReviewFeedback(sessionID: "a", ids: ["rc:2", "ic:3"])
        #expect(refusal == nil)
        #expect(server.requests().count == 1)
    }

    @Test func sendConflictReturnsEveryRefusalAndNormalizesUnknown() async throws {
        for reason in ["not_running", "no_pr", "pr_closed", "nothing_pending", "busy", "failed", "future_reason"] {
            let server = FakeShepherdServer(); defer { server.tearDown() }
            server.on("POST", "/api/sessions/a/review-feedback/send") { _ in
                FakeResponse(statusCode: 409, body: Data("{\"sent\":false,\"reason\":\"\(reason)\"}".utf8))
            }
            let refusal = try await ShepherdClientMergeTests().client(server).sendReviewFeedback(sessionID: "a", ids: ["rc:1"])
            #expect(refusal?.rawValue == (reason == "future_reason" ? "failed" : reason))
            #expect(server.requests().count == 1, "A refusal must never retry the POST")
        }
    }

    @Test func writeFailuresThrowAndDoNotRetry() async throws {
        for action in ["send", "dismiss"] {
            for (status, error) in [(400, ShepherdError.badRequest("refused")), (401, .unauthenticated), (404, .notFound)] {
                let server = FakeShepherdServer(); defer { server.tearDown() }
                server.on("POST", "/api/sessions/a/review-feedback/\(action)") { _ in
                    FakeResponse(statusCode: status, body: Data(#"{"error":"refused"}"#.utf8))
                }
                let client = try ShepherdClientMergeTests().client(server)
                await #expect(throws: error) {
                    if action == "send" { _ = try await client.sendReviewFeedback(sessionID: "a", ids: ["rc:1"]) }
                    else { try await client.dismissReviewFeedback(sessionID: "a", ids: ["rc:1"]) }
                }
                #expect(server.requests().count == 1)
            }
        }
    }
}
