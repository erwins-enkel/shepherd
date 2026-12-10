import Foundation
import Observation
import ShepherdKit
import SwiftUI

/// State belongs to one sheet. Closing it fences even a cancellation-insensitive transport.
@Observable @MainActor
public final class ComposeActions {
    public enum Action: String, Identifiable {
        case variant, replace, recommend, close, steers
        public var id: String { rawValue }
        public var title: String {
            switch self {
            case .variant: L.t("experiment_variant_title")
            case .replace: L.t("experiment_replace_title")
            case .recommend: L.t("recommend_title")
            case .close: L.t("native_archive_confirm_title")
            case .steers: L.t("steerseditor_title")
            }
        }
    }

    public var provider: AgentProvider { didSet {
        if provider != oldValue { model = "default"; effort = "default" }
    } }
    public var model = "default" { didSet {
        if !efforts.contains(effort) { effort = "default" }
    } }
    public var effort = "default"
    public var handoff: ComposeReplaceRequest.HandoffModePayload = .resume
    public var steers: [ComposeSteer] = []
    public var leftovers: ComposeLeftovers?
    public var reap: Set<String> = []
    public var recommendation: String?
    public var loaded = false
    public private(set) var busy = false
    public private(set) var error: String?
    private var generation = 0
    private var active = true

    public init(provider: AgentProvider) { self.provider = provider }
    public var efforts: [String] { ["default"] + ComposeRunConfig.providerEfforts(provider, model: model) }
    public var variantRequest: ComposeVariantRequest {
        .init(agentProvider: provider, model: model == "default" ? nil : model,
              effort: effort == "default" ? nil : effort)
    }
    public var replaceRequest: ComposeReplaceRequest {
        .init(agentProvider: provider, model: model == "default" ? nil : model,
              effort: effort == "default" ? nil : effort, handoffMode: handoff)
    }
    public var canSaveSteers: Bool {
        steers.count <= Self.maxSteers && steers.allSatisfy(Self.isValidSteer)
    }
    public static let maxSteers = 40
    public static func isValidSteer(_ steer: ComposeSteer) -> Bool {
        let label = steer.label.trimmingCharacters(in: .whitespacesAndNewlines)
        let text = steer.text.trimmingCharacters(in: .whitespacesAndNewlines)
        return !label.isEmpty && label.utf16.count <= 60 && !text.isEmpty && text.utf16.count <= 4000
            && (steer.inSteerBar || steer.onIssues)
    }

    @discardableResult
    public func run<Value: Sendable>(operation: () async throws -> Value, apply: (Value) -> Void,
                              isCurrent: () -> Bool, failureCopy: ((any Error) -> String)? = nil) async -> Bool {
        guard active, !busy, isCurrent() else { return false }
        let stamp = generation
        busy = true; error = nil
        defer { if generation == stamp { busy = false } }
        do {
            let result = try await operation()
            guard active, generation == stamp, isCurrent(), !Task.isCancelled else { return false }
            apply(result)
            return true
        } catch {
            guard active, generation == stamp, isCurrent(), !Task.isCancelled else { return false }
            self.error = failureCopy?(error) ?? Self.message(error)
            return false
        }
    }

    /// Replace keeps the ID. A sessionNew event cannot update an already-populated store.
    /// Refresh through the store so buffered status/ready events retain their ordering.
    @discardableResult
    public func replace(id: String, choice: ComposeReplaceRequest, store: SessionStore,
                 select: (Session) -> Void, isCurrent: () -> Bool) async -> Bool {
        await replace(id: id, choice: choice, operation: { id, choice in
            let stamp = generation
            let session = try await store.client.replaceSessionAgent(id: id, choice: choice)
            guard active, generation == stamp, isCurrent(), !Task.isCancelled else {
                throw ShepherdError.cancelled
            }
            try await store.refresh()
            return session
        }, select: select, isCurrent: isCurrent)
    }

    /// The same replacement path with an injected transport, for iOS command ownership.
    /// The live operation refreshes the store just as the store overload above does.
    /// The request carries a `requestId` the server dedupes on: a transport failure keeps it, so
    /// confirming the same choice again (even from a reopened sheet) retries the same handoff
    /// instead of starting a second one; any server answer settles it (#3998).
    @discardableResult
    public func replace(id: String, choice: ComposeReplaceRequest,
                        operation: (String, ComposeReplaceRequest) async throws -> Session,
                        select: (Session) -> Void, isCurrent: () -> Bool,
                        failureCopy: ((any Error) -> String)? = nil) async -> Bool {
        var request = choice
        let requestID = choice.requestId ?? Self.replaceRequestID(sessionID: id, choice: choice)
        request.requestId = requestID
        return await run(operation: {
            do {
                let session = try await operation(id, request)
                Self.settleReplaceRequest(sessionID: id, requestID: requestID)
                return session
            } catch {
                switch error as? ShepherdError {
                case .transport?, .cancelled?: break
                default: Self.settleReplaceRequest(sessionID: id, requestID: requestID)
                }
                throw error
            }
        }, apply: select, isCurrent: isCurrent, failureCopy: failureCopy)
    }

    /// Unsettled replace requests per session, keyed by the choice they were made for (web:
    /// `provider-handoff.ts`). A different choice is a deliberate new action with a new ID.
    private static var replaceRequests: [String: (choice: String, id: String)] = [:]

    static func replaceRequestID(sessionID: String, choice: ComposeReplaceRequest) -> String {
        let key = [choice.agentProvider?.rawValue ?? "", choice.model ?? "", choice.effort ?? "",
                   (choice.handoffMode ?? .resume).rawValue].joined(separator: "\u{1F}")
        if let pending = replaceRequests[sessionID], pending.choice == key { return pending.id }
        let id = UUID().uuidString
        replaceRequests[sessionID] = (key, id)
        return id
    }

    static func settleReplaceRequest(sessionID: String, requestID: String) {
        if replaceRequests[sessionID]?.id == requestID { replaceRequests[sessionID] = nil }
    }

    public static func matchesSelection(sessionID: String?, selectedID: String?) -> Bool {
        sessionID == nil || sessionID == selectedID
    }

    /// A held close is its own confirmation: with nothing left to reap it archives at once. The
    /// close sheet still asks when leftovers remain, or when the probe failed and it has to read
    /// them itself.
    /// - Returns: whether the close sheet has to open.
    public static func closeHeld(_ session: Session, store: SessionStore, command: SessionCommandState,
                                 isCurrent: () -> Bool) async -> Bool {
        var asks = false
        await command.run({
            guard let listing = try? await store.client.sessionLeftovers(id: session.id),
                  listing.leftovers.isEmpty else { asks = true; return }
            try await store.archive(id: session.id)
            if session.host == nil { store.apply(.sessionArchived(.init(id: session.id))) }
        }, failureCopy: { L.t("native_archive_failed", $0) }, isCurrent: isCurrent)
        return asks && isCurrent()
    }

    public func teardown() { active = false; generation += 1; busy = false }

    private static func message(_ error: any Error) -> String {
        if case ComposeRecommendationError.failed(let slug) = error {
            switch slug {
            case "no-history": return L.t("recommend_err_no_history")
            case "spawn-failed": return L.t("recommend_err_spawn_failed")
            case "timeout": return L.t("recommend_err_timeout")
            case "unavailable": return L.t("recommend_err_unavailable")
            default: return L.t("native_actions_failed", slug)
            }
        }
        return L.t("native_actions_failed", String(describing: error))
    }
}
