import Foundation
import Observation
import ShepherdAppCore
import ShepherdKit

/// Pins a sheet's requests to the server activation that opened it.
@MainActor @Observable
final class IOSCodexSpeedControl: Identifiable {
    let id = UUID()
    let owner: AppModel
    let store: SessionStore
    let sessionID: String?
    private let activation: Int
    var control: CodexSpeedControl!
    var current: Bool { owner.store === store && owner.activationGeneration == activation }
    var writable: Bool {
        current && owner.allowsTerminalInput && owner.liveRequestAudit == nil
            && (sessionID.map { store.canOperateSession(id: $0) && session?.host == nil } ?? true)
    }
    var session: Session? { sessionID.flatMap { store.visibleSession(id: $0) } }
    var configured: Components.Schemas.CodexSpeed {
        if let sessionID { return store.visibleSession(id: sessionID)?.codexSpeed ?? .codex }
        return store.settings?.defaultCodexSpeed == .fast ? .fast : .codex
    }
    init(owner: AppModel, store: SessionStore, sessionID: String? = nil) {
        self.owner = owner; self.store = store; self.sessionID = sessionID
        activation = owner.activationGeneration
        control = CodexSpeedControl(value: configured, session: sessionID != nil,
            loadOptions: { [weak self] in
                guard let self, self.current else { throw ShepherdError.cancelled }
                // The coordinator does not forward the Codex speed routes yet.
                if self.session?.host != nil { return .init(fastUnavailable: "unknown") }
                let result = try await store.client.getCodexSpeedOptions(sessionID: sessionID)
                guard self.current else { throw ShepherdError.cancelled }
                return result
            }, save: { [weak self] speed in
                guard let self, self.writable else { throw ShepherdError.forbidden }
                if let sessionID {
                    let result = try await store.client.putSessionCodexSpeed(id: sessionID, speed: speed)
                    guard self.current, !Task.isCancelled else { throw ShepherdError.cancelled }
                    store.acceptSessionCodexSpeed(result)
                    return result.codexSpeed ?? self.configured
                }
                let result = try await store.client.patchSettings(body: .init(defaultCodexSpeed: speed == .fast ? .fast : .codex))
                guard self.current, !Task.isCancelled else { throw ShepherdError.cancelled }
                let acknowledged = result.defaultCodexSpeed ?? (speed == .fast ? .fast : .codex)
                store.acceptDefaultCodexSpeed(acknowledged)
                return acknowledged == .fast ? .fast : .codex
            })
    }
}
