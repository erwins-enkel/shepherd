import Observation
import ShepherdKit

/// A speed picker's network-independent state. Platform adapters own permission and store updates.
@Observable @MainActor
public final class CodexSpeedControl {
    public private(set) var options: Components.Schemas.CodexSpeedOptions?
    public private(set) var busy = false
    public private(set) var failure: String?
    public private(set) var saved: Components.Schemas.CodexSpeed?
    private var configured: Components.Schemas.CodexSpeed
    private let session: Bool
    private let loadOptions: @MainActor () async throws -> Components.Schemas.CodexSpeedOptions
    private let save: @MainActor (Components.Schemas.CodexSpeed) async throws -> Components.Schemas.CodexSpeed
    private var loadGeneration = 0

    public init(value: Components.Schemas.CodexSpeed, session: Bool,
        loadOptions: @escaping @MainActor () async throws -> Components.Schemas.CodexSpeedOptions,
        save: @escaping @MainActor (Components.Schemas.CodexSpeed) async throws -> Components.Schemas.CodexSpeed) {
        configured = value; self.session = session; self.loadOptions = loadOptions; self.save = save
    }

    public var value: Components.Schemas.CodexSpeed { saved ?? configured }
    public var availabilityNote: String? {
        guard let options else { return L.t("codex_speed_checking") }
        return options.fastUnavailable.map(CodexSpeedCopy.reason)
    }
    public func isEnabled(_ speed: Components.Schemas.CodexSpeed) -> Bool {
        switch speed {
        case .codex: true
        case .standard: session && options != nil && options?.fastUnavailable != "sandboxed"
        case .fast: options != nil && options?.fastUnavailable == nil
        }
    }
    public func synchronize(_ value: Components.Schemas.CodexSpeed) {
        guard configured != value else { return }
        configured = value; saved = nil
    }
    public func load() async {
        loadGeneration += 1
        let generation = loadGeneration
        options = nil
        do {
            let result = try await loadOptions()
            guard generation == loadGeneration, !Task.isCancelled else { return }
            options = result
        } catch {
            guard generation == loadGeneration, !Task.isCancelled else { return }
            options = .init(fastUnavailable: "unknown")
        }
    }
    public func select(_ speed: Components.Schemas.CodexSpeed) async {
        guard !busy, isEnabled(speed) else { return }
        busy = true; failure = nil
        defer { busy = false }
        do {
            let result = try await save(speed)
            guard !Task.isCancelled else { return }
            saved = result
        } catch {
            guard !Task.isCancelled else { return }
            if case ShepherdError.conflict(let code, _) = error { failure = CodexSpeedCopy.reason(code) }
            else if error as? ShepherdError == .forbidden { failure = L.t("native_error_forbidden") }
            else { failure = L.t("codex_speed_save_failed") }
        }
    }
}
