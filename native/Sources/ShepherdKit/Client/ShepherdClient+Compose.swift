import Foundation
import OpenAPIRuntime

public typealias TaskBriefDraft = Components.Schemas.TaskBriefDraft
public typealias ShapeRequest = Components.Schemas.ShapeRequest
public typealias ShapeRound = Components.Schemas.ShapeRound
public typealias ShapeBriefRequest = Components.Schemas.ShapeBriefRequest

public enum ComposeShapeError: Error, Equatable, Sendable {
    case failed(String)
}

public enum ComposeUploadError: Error, Equatable, Sendable {
    case fileTooLarge(String)
}

public typealias BranchListing = Components.Schemas.BranchListing
public typealias BranchStatus = Components.Schemas.BranchStatus
public typealias InitEmptyCommitResponse = Components.Schemas.InitEmptyCommitResponse

public typealias Issue = Components.Schemas.Issue
public typealias IssueFetchAttempt = Components.Schemas.IssueFetchAttempt
public typealias IssueListing = Components.Schemas.IssueListing
public typealias SlashCommandScope = Components.Schemas.SlashCommandScope
public typealias SlashCommandKind = Components.Schemas.SlashCommandKind
public typealias SlashCommand = Components.Schemas.SlashCommand
public typealias CommandListing = Components.Schemas.CommandListing
public typealias EpicSummary = Components.Schemas.EpicSummary
public typealias EpicListing = Components.Schemas.EpicListing
public typealias Epic = Components.Schemas.Epic
public typealias EpicChild = Components.Schemas.EpicChild
// Why an integrated child's settle on its machine is still open, and one a drain lists (#3016).
public typealias RemoteSettleReason = Components.Schemas.RemoteSettleReason
public typealias RemoteSettleReasonKnown = Components.Schemas.RemoteSettleReasonKnown
public typealias RemoteSettlePending = Components.Schemas.RemoteSettlePending
public typealias EpicTiming = Components.Schemas.EpicTiming
public typealias EpicForecast = Components.Schemas.EpicForecast

extension Components.Schemas.SpawnPhase: OpenEnum {}

extension Components.Schemas.ShapeFailure._ErrorPayload: OpenEnum {}
extension Components.Schemas.ShapeUnavailable._ErrorPayload: OpenEnum {}

extension Components.Schemas.IssueFetchTransport: OpenEnum {}

extension Components.Schemas.SlashCommandScope: OpenEnum {}
extension Components.Schemas.SlashCommandKind: OpenEnum {}
extension Components.Schemas.EpicChildState: OpenEnum {}
extension Components.Schemas.EpicRunStatus: OpenEnum {}
extension Components.Schemas.EpicForecastConfidence: OpenEnum {}
extension Components.Schemas.IssueFetchAttempt.ReasonPayload: OpenEnum {}

public typealias ComposeSteer = Components.Schemas.ComposeSteer
public typealias ComposeVariantRequest = Components.Schemas.ComposeVariantRequest
public typealias ComposeReplaceRequest = Components.Schemas.ComposeReplaceRequest
public typealias SessionMoveRequest = Components.Schemas.SessionMoveRequest
public typealias SessionMoveResponse = Components.Schemas.SessionMoveResponse
public typealias ComposeLeftovers = Components.Schemas.ComposeLeftovers

public enum ComposeRecommendationError: Error, Equatable, Sendable {
    case failed(String)
}

extension Components.Schemas.ComposeLeftover.KindPayload: OpenEnum {}

extension ShepherdClient {
    public func steers() async throws -> [ComposeSteer] {
        do {
            switch try await generated.listSteers(.init()) {
            case .ok(let ok): return try ok.body.json
            case .unauthorized: throw ShepherdError.unauthenticated
            case .undocumented(let code, let payload):
                throw await ShepherdError.fromUndocumented(statusCode: code, payload: payload, route: "listSteers")
            }
        } catch { throw ShepherdError.from(error, route: "listSteers") }
    }

    public func saveSteers(_ steers: [ComposeSteer]) async throws -> [ComposeSteer] {
        do {
            switch try await generated.saveSteers(.init(body: .json(steers.map { .init(id: $0.id, label: $0.label, text: $0.text, emoji: $0.emoji, inSteerBar: $0.inSteerBar, onIssues: $0.onIssues, repos: $0.repos, agentProviders: $0.agentProviders) }))) {
            case .ok(let ok): return try ok.body.json
            case .badRequest(let bad): throw ShepherdError.badRequest(try bad.body.json.error)
            case .unauthorized: throw ShepherdError.unauthenticated
            case .undocumented(let code, let payload):
                throw await ShepherdError.fromUndocumented(statusCode: code, payload: payload, route: "saveSteers")
            }
        } catch { throw ShepherdError.from(error, route: "saveSteers") }
    }

    public func startVariant(id: String, choice: ComposeVariantRequest) async throws -> Session {
        do {
            switch try await generated.startVariant(.init(path: .init(id: id), body: .json(choice))) {
            case .created(let ok): return try ok.body.json.session
            case .badRequest(let bad): throw ShepherdError.badRequest(try bad.body.json.error)
            case .unauthorized: throw ShepherdError.unauthenticated
            case .notFound: throw ShepherdError.notFound
            case .conflict(let bad): throw ShepherdError.fromConflict(try bad.body.json)
            case .badGateway(let bad): throw ShepherdError.fromUpstream(try bad.body.json)
            case .undocumented(let code, let payload):
                throw await ShepherdError.fromUndocumented(statusCode: code, payload: payload, route: "startVariant")
            }
        } catch { throw ShepherdError.from(error, route: "startVariant") }
    }

    public func replaceSessionAgent(id: String, choice: ComposeReplaceRequest) async throws -> Session {
        do {
            switch try await generated.replaceSessionAgent(.init(path: .init(id: id), body: .json(choice))) {
            case .ok(let ok): return try ok.body.json.session
            case .badRequest(let bad): throw ShepherdError.badRequest(try bad.body.json.error)
            case .unauthorized: throw ShepherdError.unauthenticated
            case .notFound: throw ShepherdError.notFound
            case .conflict(let bad): throw ShepherdError.fromConflict(try bad.body.json)
            case .badGateway(let bad): throw ShepherdError.fromUpstream(try bad.body.json)
            case .undocumented(let code, let payload):
                throw await ShepherdError.fromUndocumented(statusCode: code, payload: payload, route: "replaceSessionAgent")
            }
        } catch { throw ShepherdError.from(error, route: "replaceSessionAgent") }
    }

    /// A hold and a completed move both carry an outcome. Preserve failure codes so callers
    /// can distinguish refused moves from an unanswered dispatch, which must not be replayed.
    public func moveSession(id: String, request: SessionMoveRequest) async throws -> SessionMoveResponse {
        do {
            switch try await generated.moveSession(.init(path: .init(id: id), body: .json(request))) {
            case .ok(let ok): return try ok.body.json
            case .created(let created): return try created.body.json
            case .badRequest(let bad): throw ShepherdError.badRequest(try bad.body.json.error)
            case .unauthorized: throw ShepherdError.unauthenticated
            case .notFound: throw ShepherdError.notFound
            case .conflict(let bad): throw ShepherdError.fromConflict(try bad.body.json)
            case .unprocessableContent(let bad):
                // Move's 422 is a coded refusal. Keep other routes' code-less 422 mapping intact.
                let body = try bad.body.json
                throw ShepherdError.conflict(code: body.code, message: body.error)
            case .badGateway(let bad): throw ShepherdError.fromUpstream(try bad.body.json)
            case .gatewayTimeout(let bad): throw ShepherdError.fromUpstream(try bad.body.json)
            case .undocumented(let code, let payload):
                throw await ShepherdError.fromUndocumented(statusCode: code, payload: payload, route: "moveSession")
            }
        } catch { throw ShepherdError.from(error, route: "moveSession") }
    }

    public func sessionLeftovers(id: String) async throws -> ComposeLeftovers {
        do {
            switch try await generated.sessionLeftovers(.init(path: .init(id: id))) {
            case .ok(let ok): return try ok.body.json
            case .unauthorized: throw ShepherdError.unauthenticated
            case .undocumented(let code, let payload):
                throw await ShepherdError.fromUndocumented(statusCode: code, payload: payload, route: "sessionLeftovers")
            }
        } catch { throw ShepherdError.from(error, route: "sessionLeftovers") }
    }

    public func recommendPrompt(id: String, provider: AgentProvider, model: String) async throws -> String {
        do {
            switch try await longRunning.recommendPrompt(.init(path: .init(id: id), body: .json(.init(provider: provider, model: model)))) {
            case .ok(let ok): return try ok.body.json.prompt
            case .badRequest(let bad): throw ShepherdError.badRequest(try bad.body.json.error)
            case .unauthorized: throw ShepherdError.unauthenticated
            case .unprocessableContent(let bad): throw ComposeRecommendationError.failed(try bad.body.json.error)
            case .serviceUnavailable(let bad): throw ComposeRecommendationError.failed(try bad.body.json.error)
            case .undocumented(let code, let payload):
                throw await ShepherdError.fromUndocumented(statusCode: code, payload: payload, route: "recommendPrompt")
            }
        } catch let error as ComposeRecommendationError { throw error }
        catch { throw ShepherdError.from(error, route: "recommendPrompt") }
    }

    /// Correlation is a header: held tasks must never persist a stale spawn id in their body.
    /// `idempotencyKey` makes the submission run at most once (#2761); the composer sends one while
    /// the machine choice is active, and the same one again only for an unanswered send (#2776).
    /// A refusal about the machine (#2772) throws `MachineRefusal`.
    public func createSession(_ request: CreateSessionRequest, spawnID: String,
                              idempotencyKey: String? = nil) async throws -> CreateOutcome {
        do {
            switch try await generated.createSession(.init(
                headers: .init(xShepherdSpawnId: spawnID, idempotencyKey: idempotencyKey), body: .json(request))) {
            case .created(let created): return .created(try created.body.json)
            case .ok(let ok): return .held(try ok.body.json)
            case .badRequest(let bad): throw ShepherdError.badRequest(try bad.body.json.error)
            case .unauthorized: throw ShepherdError.unauthenticated
            // afterSession names no task (after_not_found, #2589).
            case .notFound: throw ShepherdError.notFound
            case .conflict(let conflict): throw ShepherdError.fromConflict(try conflict.body.json)
            case .unprocessableContent(let bad):
                let body = try bad.body.json
                if let refusal = MachineRefusal(body) { throw refusal }
                throw ShepherdError.unprocessable(body.error)
            case .badGateway(let bad):
                let body = try bad.body.json
                // An attachment did not reach the machine (#2766): its code names the cause.
                if body.code == "remote_upload_failed" { throw ShepherdError.fromUpstream(body) }
                throw ShepherdError.upstreamFailure(body.error)
            // A task sent to a connected machine got no answer (remote_dispatch_unknown, #2763).
            case .gatewayTimeout(let timeout): throw ShepherdError.fromUpstream(try timeout.body.json)
            case .undocumented(let code, let payload):
                throw await ShepherdError.fromUndocumented(statusCode: code, payload: payload, route: "createSession")
            }
        } catch let error as MachineRefusal { throw error }
        catch { throw ShepherdError.from(error, route: "createSession") }
    }

    public func cancelSpawn(id: String) async throws -> Bool {
        do {
            switch try await generated.cancelSpawn(.init(path: .init(id: id))) {
            case .ok(let ok): return try ok.body.json.canceled
            case .badRequest(let bad): throw ShepherdError.badRequest(try bad.body.json.error)
            case .unauthorized: throw ShepherdError.unauthenticated
            case .notFound: throw ShepherdError.notFound
            case .undocumented(let code, let payload):
                throw await ShepherdError.fromUndocumented(statusCode: code, payload: payload, route: "cancelSpawn")
            }
        } catch { throw ShepherdError.from(error, route: "cancelSpawn") }
    }

    public func shapeTask(_ request: ShapeRequest) async throws -> ShapeRound {
        do {
            switch try await longRunning.shapeTask(.init(body: .json(request))) {
            case .ok(let ok): return try ok.body.json
            case .badRequest(let bad): throw ShepherdError.badRequest(try bad.body.json.error)
            case .unauthorized: throw ShepherdError.unauthenticated
            case .unprocessableContent(let bad): throw ComposeShapeError.failed(try bad.body.json.error.rawValue)
            case .serviceUnavailable(let bad): throw ComposeShapeError.failed(try bad.body.json.error.rawValue)
            case .undocumented(let statusCode, let payload):
                throw await ShepherdError.fromUndocumented(statusCode: statusCode, payload: payload, route: "shapeTask")
            }
        } catch let error as ComposeShapeError { throw error }
        catch { throw ShepherdError.from(error, route: "shapeTask") }
    }

    /// Optional coaching must never block composing, including on cancellation or a newer server.
    public func shapeHint(prompt: String) async -> Bool {
        guard !Task.isCancelled else { return false }
        do {
            switch try await generated.shapeHint(.init(body: .json(.init(prompt: prompt)))) {
            case .ok(let ok):
                let hint = try ok.body.json.hint
                return !Task.isCancelled && hint?.known == .prescribing
            default: return false
            }
        } catch { return false }
    }

    public func shapeBrief(_ request: ShapeBriefRequest) async throws -> String {
        do {
            switch try await generated.shapeBrief(.init(body: .json(request))) {
            case .ok(let ok): return try ok.body.json.brief
            case .badRequest(let bad): throw ShepherdError.badRequest(try bad.body.json.error)
            case .unauthorized: throw ShepherdError.unauthenticated
            case .undocumented(let statusCode, let payload):
                throw await ShepherdError.fromUndocumented(statusCode: statusCode, payload: payload, route: "shapeBrief")
            }
        } catch { throw ShepherdError.from(error, route: "shapeBrief") }
    }

    /// Pre-session staging only: never attaches to, or creates, a live session.
    /// Reports file bytes consumed by the streaming transport, excluding multipart framing.
    /// Buffered bytes are not a server acknowledgement: callers must cap progress below 100%
    /// until this method returns successfully. Uses this client's usual auth and credential store.
    public func uploadFile(
        data: Data, filename: String, sessionID: String? = nil,
        progress: @escaping @Sendable (Int) async -> Void = { _ in }
    ) async throws -> Components.Schemas.UploadResponse {
        do {
            let file = HTTPBody(ComposeUploadBytes(data: data, progress: progress),
                                length: .known(Int64(data.count)), iterationBehavior: .single)
            // RFC 7578 percent-encoding also prevents newlines becoming multipart headers.
            let filename = filename.replacingOccurrences(of: "%", with: "%25")
                .replacingOccurrences(of: "\r", with: "%0D").replacingOccurrences(of: "\n", with: "%0A")
                .replacingOccurrences(of: "\"", with: "%22")
            let body: MultipartBody<Operations.UploadFile.Input.Body.MultipartFormPayload> = [
                .file(.init(payload: .init(body: file), filename: filename))
            ]
            switch try await generated.uploadFile(.init(query: .init(session: sessionID), body: .multipartForm(body))) {
            case .ok(let ok): return try ok.body.json
            case .badRequest(let bad): throw ShepherdError.badRequest(try bad.body.json.error)
            case .unauthorized: throw ShepherdError.unauthenticated
            case .notFound: throw ShepherdError.notFound
            case .contentTooLarge(let bad): throw ComposeUploadError.fileTooLarge(try bad.body.json.error)
            case .undocumented(let statusCode, let payload):
                throw await ShepherdError.fromUndocumented(statusCode: statusCode, payload: payload, route: "uploadFile")
            }
        } catch let error as ComposeUploadError { throw error }
        catch { throw ShepherdError.from(error, route: "uploadFile") }
    }

    /// A fetch failure is a successful listing with `error`, not a transport error.
    public func issues(repoPath: String) async throws -> IssueListing {
        do {
            switch try await generated.listIssues(.init(query: .init(repo: repoPath))) {
            case .ok(let ok): return try ok.body.json
            case .badRequest(let bad): throw ShepherdError.badRequest(try bad.body.json.error)
            case .unauthorized: throw ShepherdError.unauthenticated
            case .undocumented(let statusCode, let payload):
                throw await ShepherdError.fromUndocumented(statusCode: statusCode, payload: payload, route: "listIssues")
            }
        } catch { throw ShepherdError.from(error, route: "listIssues") }
    }

    public func commands(repoPath: String, provider: AgentProvider) async throws -> CommandListing {
        do {
            switch try await generated.listCommands(.init(query: .init(repo: repoPath, provider: provider))) {
            case .ok(let ok): return try ok.body.json
            case .badRequest(let bad): throw ShepherdError.badRequest(try bad.body.json.error)
            case .unauthorized: throw ShepherdError.unauthenticated
            case .undocumented(let statusCode, let payload):
                throw await ShepherdError.fromUndocumented(statusCode: statusCode, payload: payload, route: "listCommands")
            }
        } catch { throw ShepherdError.from(error, route: "listCommands") }
    }

    public func epics(repoPath: String) async throws -> EpicListing {
        do {
            switch try await generated.listEpics(.init(query: .init(repo: repoPath))) {
            case .ok(let ok): return try ok.body.json
            case .badRequest(let bad): throw ShepherdError.badRequest(try bad.body.json.error)
            case .unauthorized: throw ShepherdError.unauthenticated
            case .undocumented(let statusCode, let payload):
                throw await ShepherdError.fromUndocumented(statusCode: statusCode, payload: payload, route: "listEpics")
            }
        } catch { throw ShepherdError.from(error, route: "listEpics") }
    }

    /// Epics led by connected machines. Older servers and repo-restricted tokens have none.
    public func remoteEpics() async throws -> [RemoteEpic] {
        do {
            switch try await generated.listRemoteEpics(.init()) {
            case .ok(let ok): return try ok.body.json.epics
            case .unauthorized: throw ShepherdError.unauthenticated
            case .undocumented(let statusCode, let payload):
                if statusCode == 403 || statusCode == 404 { return [] }
                throw await ShepherdError.fromUndocumented(statusCode: statusCode, payload: payload, route: "listRemoteEpics")
            }
        } catch { throw ShepherdError.from(error, route: "listRemoteEpics") }
    }

    public func epic(repoPath: String, parent: Int) async throws -> Epic {
        do {
            switch try await generated.getEpic(.init(query: .init(repo: repoPath, parent: parent))) {
            case .ok(let ok): return try ok.body.json
            case .badRequest(let bad): throw ShepherdError.badRequest(try bad.body.json.error)
            case .unauthorized: throw ShepherdError.unauthenticated
            case .notFound: throw ShepherdError.notFound
            case .serviceUnavailable(let value): throw ShepherdError.fromUpstream(try value.body.json)
            case .undocumented(let statusCode, let payload):
                throw await ShepherdError.fromUndocumented(statusCode: statusCode, payload: payload, route: "getEpic")
            }
        } catch { throw ShepherdError.from(error, route: "getEpic") }
    }

    /// Starts, pauses or edits one epic. A saved run whose graph disappeared is re-read;
    /// callers always receive an Epic, never a fabricated copy of the pre-write state.
    public func updateEpic(repoPath: String, parent: Int, patch: Components.Schemas.EpicRunPatch,
                           requeueLeader: Bool = false) async throws -> Epic {
        do {
            switch try await generated.patchEpicRun(.init(query: .init(repo: repoPath, parent: parent,
                requeueLeader: requeueLeader ? ._1 : nil), body: .json(patch))) {
            case .ok(let ok):
                switch try ok.body.json {
                case .Epic(let epic): return epic
                case .Ok: return try await epic(repoPath: repoPath, parent: parent)
                }
            case .badRequest(let bad): throw ShepherdError.badRequest(try bad.body.json.error)
            case .unauthorized: throw ShepherdError.unauthenticated
            case .conflict(let value): throw ShepherdError.fromConflict(try value.body.json)
            case .unprocessableContent(let bad): throw ShepherdError.unprocessable(try bad.body.json.error)
            case .serviceUnavailable(let value): throw ShepherdError.fromUpstream(try value.body.json)
            case .undocumented(let statusCode, let payload):
                throw await ShepherdError.fromUndocumented(statusCode: statusCode, payload: payload, route: "patchEpicRun")
            }
        } catch { throw ShepherdError.from(error, route: "patchEpicRun") }
    }

    public func approveEpicNext(repoPath: String, parent: Int) async throws -> Epic {
        do {
            switch try await generated.approveEpicNext(.init(query: .init(repo: repoPath, parent: parent))) {
            case .ok(let ok):
                switch try ok.body.json {
                case .Epic(let epic): return epic
                case .Ok: return try await epic(repoPath: repoPath, parent: parent)
                }
            case .badRequest(let bad): throw ShepherdError.badRequest(try bad.body.json.error)
            case .unauthorized: throw ShepherdError.unauthenticated
            case .serviceUnavailable(let value): throw ShepherdError.fromUpstream(try value.body.json)
            case .undocumented(let statusCode, let payload):
                throw await ShepherdError.fromUndocumented(statusCode: statusCode, payload: payload, route: "approveEpicNext")
            }
        } catch { throw ShepherdError.from(error, route: "approveEpicNext") }
    }

    /// #3101 "Continue anyway" for the running epic's base hold (`base` = stale/conflict,
    /// `predecessor` = unlanded predecessor). A refusal carries the server's `reason` as its code.
    public func overrideEpicBaseHold(repoPath: String, parent: Int,
                                     kind: Operations.OverrideEpicBaseHold.Input.Query.KindPayload) async throws {
        do {
            switch try await generated.overrideEpicBaseHold(.init(query: .init(repo: repoPath, parent: parent, kind: kind))) {
            case .ok: return
            case .badRequest(let bad): throw ShepherdError.badRequest(try bad.body.json.error)
            case .unauthorized: throw ShepherdError.unauthenticated
            case .notFound: throw ShepherdError.notFound
            case .badGateway(let bad):
                let body = try bad.body.json
                throw ShepherdError.upstreamFailure(code: body.reason, message: body.error)
            case .serviceUnavailable(let value): throw ShepherdError.fromUpstream(try value.body.json)
            case .undocumented(let statusCode, let payload):
                throw await ShepherdError.fromUndocumented(statusCode: statusCode, payload: payload, route: "overrideEpicBaseHold")
            }
        } catch { throw ShepherdError.from(error, route: "overrideEpicBaseHold") }
    }

    /// #3101: dispatches a base-rework agent for a conflict-held running epic. 409 carries
    /// `busy` / `not-conflicting` as the conflict code.
    public func reworkEpicBase(repoPath: String, parent: Int) async throws {
        do {
            switch try await generated.reworkEpicBase(.init(query: .init(repo: repoPath, parent: parent))) {
            case .accepted: return
            case .badRequest(let bad): throw ShepherdError.badRequest(try bad.body.json.error)
            case .unauthorized: throw ShepherdError.unauthenticated
            case .notFound: throw ShepherdError.notFound
            case .conflict(let value):
                let body = try value.body.json
                throw ShepherdError.conflict(code: body.reason, message: body.error)
            case .badGateway(let bad):
                let body = try bad.body.json
                throw ShepherdError.upstreamFailure(code: body.reason, message: body.error)
            case .serviceUnavailable(let value): throw ShepherdError.fromUpstream(try value.body.json)
            case .undocumented(let statusCode, let payload):
                throw await ShepherdError.fromUndocumented(statusCode: statusCode, payload: payload, route: "reworkEpicBase")
            }
        } catch { throw ShepherdError.from(error, route: "reworkEpicBase") }
    }

    /// Grants (or revokes) the logged operator override of the bootstrap drain hold (#3105).
    /// 409 while the repo is not in active project bootstrap.
    public func overrideRepoBootstrap(repoPath: String, on: Bool) async throws {
        do {
            switch try await generated.overrideRepoBootstrap(.init(query: .init(repo: repoPath), body: .json(.init(on: on)))) {
            case .ok: return
            case .badRequest(let bad): throw ShepherdError.badRequest(try bad.body.json.error)
            case .unauthorized: throw ShepherdError.unauthenticated
            case .conflict(let value): throw ShepherdError.fromConflict(try value.body.json)
            case .undocumented(let statusCode, let payload):
                throw await ShepherdError.fromUndocumented(statusCode: statusCode, payload: payload, route: "overrideRepoBootstrap")
            }
        } catch { throw ShepherdError.from(error, route: "overrideRepoBootstrap") }
    }

    public func branches(repoPath: String) async throws -> BranchListing {
        do {
            switch try await generated.listBranches(.init(query: .init(repo: repoPath))) {
            case .ok(let ok): return try ok.body.json
            case .badRequest(let bad): throw ShepherdError.badRequest(try bad.body.json.error)
            case .unauthorized: throw ShepherdError.unauthenticated
            case .undocumented(let statusCode, let payload):
                throw await ShepherdError.fromUndocumented(statusCode: statusCode, payload: payload, route: "listBranches")
            }
        } catch { throw ShepherdError.from(error, route: "listBranches") }
    }

    public func branchStatus(repoPath: String, branch: String) async throws -> BranchStatus {
        do {
            switch try await generated.getBranchStatus(.init(query: .init(repo: repoPath, branch: branch))) {
            case .ok(let ok): return try ok.body.json
            case .badRequest(let bad): throw ShepherdError.badRequest(try bad.body.json.error)
            case .unauthorized: throw ShepherdError.unauthenticated
            case .undocumented(let statusCode, let payload):
                throw await ShepherdError.fromUndocumented(statusCode: statusCode, payload: payload, route: "getBranchStatus")
            }
        } catch { throw ShepherdError.from(error, route: "getBranchStatus") }
    }

    public func initEmptyCommit(repoPath: String, branch: String) async throws -> InitEmptyCommitResponse {
        do {
            switch try await generated.initEmptyCommit(.init(body: .json(.init(repo: repoPath, branch: branch)))) {
            case .ok(let ok): return try ok.body.json
            case .badRequest(let bad): throw ShepherdError.badRequest(try bad.body.json.error)
            case .unauthorized: throw ShepherdError.unauthenticated
            case .unprocessableContent(let bad): throw ShepherdError.unprocessable(try bad.body.json.error)
            case .undocumented(let statusCode, let payload):
                throw await ShepherdError.fromUndocumented(statusCode: statusCode, payload: payload, route: "initEmptyCommit")
            }
        } catch { throw ShepherdError.from(error, route: "initEmptyCommit") }
    }

}

/// Pull-driven chunks keep progress paced by URLSessionTransport's streaming backpressure.
/// Report the previous chunk only when the consumer resumes, never while preparing the body.
struct ComposeUploadBytes: AsyncSequence, Sendable {
    typealias Element = ArraySlice<UInt8>
    let data: Data
    let progress: @Sendable (Int) async -> Void

    func makeAsyncIterator() -> AsyncIterator { AsyncIterator(data: data, progress: progress) }

    struct AsyncIterator: AsyncIteratorProtocol {
        let data: Data
        let progress: @Sendable (Int) async -> Void
        private var offset = 0
        private var reported = 0

        init(data: Data, progress: @escaping @Sendable (Int) async -> Void) {
            self.data = data
            self.progress = progress
        }

        mutating func next() async throws -> Element? {
            try Task.checkCancellation()
            if offset > reported {
                await progress(offset)
                reported = offset
            }
            try Task.checkCancellation()
            guard offset < data.count else { return nil }
            let chunk = ArraySlice(data.dropFirst(offset).prefix(64 * 1024))
            offset += chunk.count
            return chunk
        }
    }
}
