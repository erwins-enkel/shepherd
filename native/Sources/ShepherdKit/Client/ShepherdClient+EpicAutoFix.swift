import Foundation

public typealias EpicAutoBlockers = Components.Schemas.EpicAutoBlockers

/// What `POST /api/epic/auto-fix` wrote over, exactly as the server answered it — the body Undo
/// sends back as `restore`. Kept verbatim: an epic that inherits its CLI answers
/// `agentProvider: null`, which the generated `EpicAutoFixState` would decode as "absent" and Undo
/// would then leave the new CLI in place.
public struct EpicAutoFixUndo: Sendable, Equatable {
  public let json: Data
  public init(json: Data) { self.json = json }
}

/// One `POST /api/epic/auto-fix` body (#3453): a fix the model offers, one cause's own fix, or Undo.
public enum EpicAutoFixAction: Sendable, Equatable {
  case option(String)
  case cause(String)
  case restore(EpicAutoFixUndo)
}

/// The answer to an applied fix: what Undo writes back and the model after the write.
public struct EpicAutoFixOutcome: Sendable {
  public let undo: EpicAutoFixUndo
  public let blockers: EpicAutoBlockers
  public init(undo: EpicAutoFixUndo, blockers: EpicAutoBlockers) {
    self.undo = undo; self.blockers = blockers
  }
}

extension ShepherdClient {
  /// The auto-fix route with its query. URLComponents leaves "+" alone, and the server's
  /// URLSearchParams reads it as a space — so a repo path with "+" is escaped by hand.
  static func epicAutoFixURL(base: URL, repoPath: String, parent: Int) -> URL? {
    guard var components = URLComponents(url: base.appendingPathComponent("api/epic/auto-fix"), resolvingAgainstBaseURL: false)
    else { return nil }
    components.queryItems = [.init(name: "repo", value: repoPath), .init(name: "parent", value: String(parent))]
    let query = components.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
    components.percentEncodedQuery = query
    return components.url
  }

  /// `GET /api/epic/auto-fix`: what keeps the epic's children from starting unattended and the
  /// fixes that would start them — alike for a leading, queued or not-started epic.
  public func epicAutoFix(repoPath: String, parent: Int) async throws -> EpicAutoBlockers {
    do {
      switch try await generated.getEpicAutoFix(.init(query: .init(repo: repoPath, parent: parent))) {
      case .ok(let ok): return try ok.body.json
      case .badRequest(let bad): throw ShepherdError.badRequest(try bad.body.json.error)
      case .unauthorized: throw ShepherdError.unauthenticated
      case .serviceUnavailable(let value): throw ShepherdError.fromUpstream(try value.body.json)
      case .undocumented(let statusCode, let payload):
        throw await ShepherdError.fromUndocumented(statusCode: statusCode, payload: payload, route: "getEpicAutoFix")
      }
    } catch { throw ShepherdError.from(error, route: "getEpicAutoFix") }
  }

  /// `POST /api/epic/auto-fix`. A 409 (`ShepherdError.conflict`) means the model no longer offers
  /// that fix enabled and nothing was written.
  ///
  /// Hand-built because the generated client cannot spell or keep `previous` faithfully (see
  /// `EpicAutoFixUndo`). It carries the same bearer and passes the read-only audit like the
  /// generated routes — but like `createTerminalSession` it does not clear the stored credential on
  /// a 401.
  public func applyEpicAutoFix(repoPath: String, parent: Int, _ action: EpicAutoFixAction) async throws -> EpicAutoFixOutcome {
    let route = "applyEpicAutoFix"
    do {
      try readOnlyAudit?.record(method: .post, operationID: route)
      guard let url = Self.epicAutoFixURL(base: profile.baseURL, repoPath: repoPath, parent: parent) else {
        throw ShepherdError.fromUndocumented(statusCode: 0, route: route)
      }
      var request = URLRequest(url: url)
      request.httpMethod = "POST"
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      request.setValue("application/json", forHTTPHeaderField: "Accept")
      if let token = currentToken() { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
      let body: [String: Any]
      switch action {
      case .option(let id): body = ["option": id]
      case .cause(let code): body = ["cause": code]
      case .restore(let undo): body = ["restore": try JSONSerialization.jsonObject(with: undo.json)]
      }
      request.httpBody = try JSONSerialization.data(withJSONObject: body, options: [.sortedKeys])
      let (data, response) = try await longRunningURLSession.data(for: request)
      guard let http = response as? HTTPURLResponse else { throw ShepherdError.fromUndocumented(statusCode: 0, route: route) }
      switch http.statusCode {
      case 200:
        guard let object = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let previous = object["previous"] as? [String: Any], !previous.isEmpty,
              let blockers = object["blockers"] as? [String: Any] else {
          throw ShepherdError.contractMismatch(route: route, underlying: "malformed auto-fix answer")
        }
        return EpicAutoFixOutcome(
          undo: .init(json: try JSONSerialization.data(withJSONObject: previous, options: [.sortedKeys])),
          blockers: try JSONDecoder().decode(EpicAutoBlockers.self, from: JSONSerialization.data(withJSONObject: blockers)))
      case 400: throw ShepherdError.badRequest(try JSONDecoder().decode(Components.Schemas._Error.self, from: data).error)
      case 401: throw ShepherdError.unauthenticated
      case 409: throw ShepherdError.fromConflict(try JSONDecoder().decode(Components.Schemas._Error.self, from: data))
      case 503: throw ShepherdError.fromUpstream(try JSONDecoder().decode(Components.Schemas._Error.self, from: data))
      default: throw ShepherdError.fromUndocumented(statusCode: http.statusCode, body: data, route: route)
      }
    } catch { throw ShepherdError.from(error, route: route) }
  }
}
