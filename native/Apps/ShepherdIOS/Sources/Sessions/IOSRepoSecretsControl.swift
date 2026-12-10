import Foundation
import Observation
import ShepherdAppCore
import ShepherdKit

/// Per-repo task-agent secrets (#4122) on the settings' server activation (web: `AgentSecrets.svelte`).
/// The server never returns a value; a typed value lives only in `value` / `replaceValue` until
/// its save succeeds, then it is cleared. Values are never logged or put into error copy.
@MainActor @Observable
final class IOSRepoSecretsControl {
    typealias List = (ShepherdClient, String) async throws -> [RepoSecret]
    typealias Put = (ShepherdClient, String, String, String) async throws -> Void
    typealias Delete = (ShepherdClient, String, String) async throws -> Void

    let settings: IOSRepoSettingsControl
    @ObservationIgnored private let list: List
    @ObservationIgnored private let put: Put
    @ObservationIgnored private let delete: Delete
    var secrets: [RepoSecret] = []
    var loadFailed = false
    var busy = false
    /// Inline validation of the add form.
    var error: String?
    /// The last write's outcome, success or refusal (web: the toast).
    var notice: String?
    var noticeIsError = false
    var name = ""
    var value = ""
    /// The secret whose inline replace field is open; one at a time.
    var replacing: String?
    var replaceValue = ""

    /// The server's name rule; reserved names stay the server's call.
    static let namePattern = #/[A-Za-z_][A-Za-z0-9_]{0,63}/#

    var writable: Bool { settings.writable }

    init(settings: IOSRepoSettingsControl,
         list: @escaping List = { try await $0.repoSecrets(repo: $1) },
         put: @escaping Put = { try await $0.putRepoSecret(repo: $1, name: $2, value: $3) },
         delete: @escaping Delete = { try await $0.deleteRepoSecret(repo: $1, name: $2) }) {
        self.settings = settings; self.list = list; self.put = put; self.delete = delete
    }

    private var client: ShepherdClient? { settings.current ? settings.owner.store?.client : nil }

    func load() async {
        guard let client else { return }
        do {
            let value = try await list(client, settings.path)
            guard settings.current, !Task.isCancelled else { return }
            secrets = value; loadFailed = false
        } catch { if settings.current, !Task.isCancelled { loadFailed = true } }
    }

    /// One trailing line break is dropped, as on the web; the server strips the rest.
    static func isEmptyValue(_ value: String) -> Bool {
        var trimmed = value
        if trimmed.hasSuffix("\r\n") { trimmed.removeLast(2) } else if trimmed.hasSuffix("\n") { trimmed.removeLast() }
        return trimmed.isEmpty
    }

    func add() async {
        let secret = name.trimmingCharacters(in: .whitespacesAndNewlines)
        if secret.wholeMatch(of: Self.namePattern) == nil { error = L.t("automation_secrets_err_name"); return }
        if secrets.contains(where: { $0.name == secret }) { error = L.t("automation_secrets_err_exists"); return }
        if Self.isEmptyValue(value) { error = L.t("automation_secrets_err_value"); return }
        error = nil
        if await save(secret, value) { name = ""; value = "" }
    }

    func openReplace(_ secret: String) { replaceValue = ""; replacing = secret }
    func closeReplace() { replaceValue = ""; replacing = nil }

    func replace(_ secret: String) async {
        if Self.isEmptyValue(replaceValue) { show(L.t("automation_secrets_err_value"), error: true); return }
        if await save(secret, replaceValue) { closeReplace() }
    }

    func remove(_ secret: String) async {
        guard writable, !busy, let client else { return }
        busy = true
        defer { busy = false }
        do {
            try await delete(client, settings.path, secret)
            guard settings.current else { return }
            secrets.removeAll { $0.name == secret }
            show(L.t("automation_secrets_deleted", secret), error: false)
            await load()
        } catch {
            if settings.current { show(Self.writeError(error, secret: secret, fallback: "automation_secrets_delete_failed"), error: true) }
        }
    }

    private func save(_ secret: String, _ raw: String) async -> Bool {
        guard writable, !busy, let client else { return false }
        busy = true
        defer { busy = false }
        do {
            try await put(client, settings.path, secret, raw)
            guard settings.current else { return false }
            show(L.t("automation_secrets_saved", secret), error: false)
            await load()
            return true
        } catch {
            if settings.current { show(Self.writeError(error, secret: secret, fallback: "automation_secrets_save_failed"), error: true) }
            return false
        }
    }

    private func show(_ message: String, error: Bool) { notice = message; noticeIsError = error }

    /// Copy for a refused write, keyed by the server's stable code — never the value.
    static func writeError(_ error: any Error, secret: String, fallback: StaticString) -> String {
        switch error as? ShepherdError {
        case .badRequest("invalid-name"): L.t("automation_secrets_err_name")
        case .badRequest("reserved-name"): L.t("automation_secrets_err_reserved", secret)
        case .badRequest("invalid-value"): L.t("automation_secrets_err_invalid_value", secret)
        case .badRequest("too-many"): L.t("automation_secrets_err_too_many")
        case .forbidden: L.t("automation_secrets_err_scope")
        case .serverFailure(status: 503, _): L.t("automation_secrets_err_unavailable")
        default: L.t(fallback, secret)
        }
    }
}
