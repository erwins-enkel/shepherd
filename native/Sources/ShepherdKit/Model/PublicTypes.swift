import Foundation

// Short names for the generated schemas the app uses constantly. These are
// typealiases, not wrappers: there is still exactly one definition of each
// type, and it still comes from the contract.

public typealias Session = Components.Schemas.Session
public typealias Settings = Components.Schemas.Settings
public typealias Repo = Components.Schemas.Repo
public typealias RepoList = Components.Schemas.RepoList
public typealias HeldTask = Components.Schemas.HeldTask
public typealias SessionStatus = Components.Schemas.SessionStatus
public typealias CreateSessionRequest = Components.Schemas.CreateSessionRequest
public typealias AgentProvider = Components.Schemas.AgentProvider
public typealias Effort = Components.Schemas.Effort
public typealias Health = Components.Schemas.Health
// Sessions mirrored from connected machines (#2762) and the identity GET /api/instance reports.
public typealias SessionHost = Components.Schemas.SessionHost
public typealias SessionConnection = Components.Schemas.SessionConnection
public typealias RemoteSessionsEvent = Components.Schemas.RemoteSessionsEvent
public typealias InstanceIdentity = Components.Schemas.InstanceIdentity
public typealias InstancePlatform = Components.Schemas.InstancePlatform
// A session's in-progress or held CLI handoff (#3987).
public typealias ProviderHandoffStatus = Components.Schemas.ProviderHandoffStatus

// The closed enum each named open enum splits off (see OpenEnum.swift).
// Switch on `<wrapper>.known` and get one of these back.
public typealias SessionStatusKnown = Components.Schemas.SessionStatusKnown
public typealias HerdrStateKnown = Components.Schemas.HerdrStateKnown
public typealias SessionArchiveReasonKnown = Components.Schemas.SessionArchiveReasonKnown
public typealias ExperimentRoleKnown = Components.Schemas.ExperimentRoleKnown
public typealias EventNameKnown = Components.Schemas.EventNameKnown
public typealias InstancePlatformKnown = Components.Schemas.InstancePlatformKnown

// Hand-written public types. These are declared in the files named below, not
// aliased here — a typealias of a type to itself does not compile — but they are
// listed so this file stays the single index of ShepherdKit's public surface:
//
//   Model/SessionStore.swift      SessionStore, ConnectionState
//   Model/ServerProfile.swift     ServerProfile, ServerProfile.Mode, ServerProfileError
//   Model/ShepherdError.swift     ShepherdError
//   Client/ShepherdClient.swift   ShepherdClient, CreateOutcome
//   Client/ProfileSetup.swift     ProfileSetup
//   Credentials/                  CredentialStore, StoredCredential,
//                                 KeychainCredentialStore, InMemoryCredentialStore,
//                                 KeychainError
//   Realtime/ServerEvent.swift    ServerEvent, PresenceFrame
//   Realtime/EventStream.swift    EventStream
//   Model/OpenEnum.swift          OpenEnum
//   Logging.swift                 ShepherdLog
// An artifact the agent published on claude.ai (#3875).
public typealias SessionArtifact = Components.Schemas.SessionArtifact

// Epics led by connected machines; their checkout paths belong to those machines.
public typealias RemoteEpic = Components.Schemas.RemoteEpic
public typealias RemoteEpicList = Components.Schemas.RemoteEpicList
public typealias RemoteEpicsEvent = Components.Schemas.RemoteEpicsEvent

extension RemoteEpic {
    public var epic: Epic { value1 }
    public var host: SessionHost { value2.host }
    public var connection: SessionConnection { value2.connection }
    public var remoteSlug: String? { value2.remoteSlug }
}
