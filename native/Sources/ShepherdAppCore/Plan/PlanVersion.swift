import Foundation
import ShepherdKit

/// The plan on screen. Go releases exactly the one with this `hash` (#4814); mirrors ui `plan-version.ts`.
public struct PlanVersion: Equatable, Sendable {
    public enum State: Sendable {
        /// What the reviewer read.
        case reviewed
        /// The live file, edited since the approval.
        case changed
        /// The live file before any review.
        case draft
        /// Nothing to show.
        case none
    }
    /// How the read of the live file stands.
    public enum Live: Sendable { case loading, loaded, missing, failed }

    /// One finished read of the live plan file.
    struct Read: Sendable {
        enum Result: Sendable { case loaded(PlanSnapshot), missing, failed }
        /// `planHash` of the gate at that time, nil without one: a later verdict makes the read stale.
        let gateHash: String?
        let result: Result
    }

    public let state: State
    public let text: String
    public let hash: String?
    public let live: Live

    /// Whether the live plan is worth reading: Go starts it, or nothing is reviewed yet.
    static func readsLive(session: Session, gate: PlanGate?) -> Bool {
        session.planPhase?.known == .planning && session.status.known != .archived && gate?.approved != false
    }

    /// A pending, missing or failed read falls back to the reviewed text and its hash, so a Go sent
    /// from there is refused by the server when the file has changed.
    /// The web shows nothing while the read is pending. Here every Go needs a confirmation for the text
    /// on screen (`PlanTabActions`): an open question is dropped when the text changes, and a retry of a
    /// withheld Go asks again.
    static func shown(session: Session, gate: PlanGate?, read: Read?) -> PlanVersion {
        let current = read.flatMap { read in
            readsLive(session: session, gate: gate) && read.gateHash == gate?.planHash ? read.result : nil
        }
        var file: PlanSnapshot?
        let live: Live
        switch current {
        case .loaded(let snapshot)?: file = snapshot; live = .loaded
        case .missing?: live = .missing
        case .failed?: live = .failed
        case nil: live = .loading
        }
        if let file, file.planHash != gate?.planHash {
            return .init(state: gate == nil ? .draft : .changed, text: file.plan, hash: file.planHash, live: live)
        }
        guard let gate else { return .init(state: .none, text: "", hash: nil, live: live) }
        return .init(state: .reviewed, text: gate.plan, hash: gate.planHash, live: live)
    }
}
