import Foundation
import Observation
import ShepherdKit

/// One presentation, one issue listing shared by the panel and the prompt's # menu.
@Observable @MainActor
public final class ComposeModel {
    public let coaching: PromptCoachModel
    public let shaping: ShapeRoundModel
    public let attachments: AttachmentModel
    public let repoBranches: RepoBranchModel
    /// Run on, the requirements and the keyed send (#2776).
    public let runOn: RunOnModel
    public var repoPath = "" {
        didSet {
            guard oldValue != repoPath else { return }
            runOn.repo = repoPath.trimmingCharacters(in: .whitespacesAndNewlines)
            shaping.discard()
            repoGuardDefaults = nil
            repoSandboxDefault = nil
            if repoDefaultProvider != nil { repoDefaultProvider = nil; reconcileRunDefaults() }
            if repoExecutionEffortSetting != nil { repoExecutionEffortSetting = nil; reconcileRunDefaults() }
            repoBranches.selectRepo(repoPath)
            generation += 1
            listing = nil; issues = []; commandListings = [:]; commandErrors = [:]; epicParents = []; subIssues = []
            viewer = viewers[repoPath]; issuesFailed = false
            filterAuthor = nil; filterLabels = []; expanded = false; issueQuery = ""
            loading = false
        }
    }
    public var provider: AgentProvider = .claude { didSet {
        if !normalizingRunConfig { providerTouched = true }
        if oldValue != provider { shaping.discard() }
        normalizeRunConfig()
    } }
    public var model = "default" { didSet {
        if !normalizingRunConfig { modelTouched = true; providerTouched = true }
        if oldValue != model { shaping.discard() }
        normalizeRunConfig()
    } }
    public var effort = "default" { didSet {
        if !normalizingRunConfig { effortTouched = true }
        normalizeRunConfig()
    } }
    /// Plan-gated execution effort (#3434): the tier Go switches to; "default" = same as planning
    /// (no switch). Sent only while the plan gate is on.
    public var executionEffort = "default" { didSet {
        if !normalizingRunConfig { executionEffortTouched = true }
        normalizeRunConfig()
    } }
    public var runDefaults: ComposeRunConfig.Defaults { didSet { reconcileRunDefaults() } }
    /// The running epic's CLI a child task starts on (#3449); wins over the repo's CLI.
    public var epicProvider: AgentProvider? { didSet { if oldValue != epicProvider { reconcileRunDefaults() } } }
    /// The repo's pinned CLI (#3449); nil while unloaded or when the repo inherits the global one.
    public private(set) var repoDefaultProvider: AgentProvider?
    /// The CLI an untouched compose preselects: epic → repo → global.
    var preselectedProvider: AgentProvider {
        ComposeRunConfig.preselectProvider(epic: epicProvider, repo: repoDefaultProvider, global: runDefaults.provider)
    }
    /// Whether the picker shows the repo's own CLI, marked "Repo default" as on the web.
    public var showsRepoDefaultProvider: Bool { epicProvider == nil && repoDefaultProvider != nil && provider == repoDefaultProvider }
    @ObservationIgnored private var normalizingRunConfig = false
    private var providerTouched = false
    private var modelTouched = false
    private var effortTouched = false
    private var executionEffortTouched = false
    /// The repo's stored `defaultExecutionEffort` (#3434); nil while unloaded or on an older server.
    private var repoExecutionEffortSetting: String?
    /// Whether this surface shows the execution-effort picker (iOS, #4345). Off, nothing is sent,
    /// so a surface without the picker keeps its old request.
    public var offersExecutionEffort = false
    /// Whether the execution-effort picker applies: only a plan-gated Code task has a Go to switch at.
    public var executionEffortShown: Bool { offersExecutionEffort && planGateEnabled && !modeLocked }
    public var research = false { didSet { if oldValue != research { shaping.discard() } } }
    var epicAuthoring = false { didSet { if oldValue != epicAuthoring { shaping.discard() } } }
    var plain = false { didSet { if oldValue != plain { shaping.discard() } } }
    var repoGuardDefaults: (planGate: Bool, autopilot: Bool)?
    /// The repo's configured profile, which a nil `sandboxProfile` inherits; nil until loaded.
    public var repoSandboxDefault: Components.Schemas.SandboxProfile?
    public var planGateEnabled = false
    public var planGateTouched = false
    public var autopilotEnabled = false
    public var autopilotTouched = false
    public var sandboxProfile: Components.Schemas.SandboxProfile?
    private(set) var modeTouched = false
    private var designPreselected = false
    public var issueQuery = ""
    public var prompt = "" {
        didSet {
            if oldValue != prompt { shaping.discard() }
            updateDesignPreselection()
            if let constraint = providerConstraint, !prompt.contains(constraint.token) {
                providerConstraint = nil
            }
        }
    }
    /// The server's default issue filter (#3021). Without it (previews, tests, a server lacking the
    /// setting) the rules stay in memory for this composer only.
    public var issueFilterSettings: IssueFilterSettingsModel?
    private var localFilterSettings = IssueFilterSettings.defaults
    private var filterAuthor: String? = nil
    private var filterLabels: Set<String> = []
    private var defaultFilter: IssueFilterSettings { issueFilterSettings?.value ?? localFilterSettings }
    /// The default rules come from (and write to) the server; author and labels are view-only.
    public var filter: IssueFilterState {
        get {
            IssueFilterState(settings: defaultFilter,
                             // hideBlocked is server-owned and can change elsewhere: a selection whose
                             // label the picker no longer lists must not keep filtering unseen.
                             author: filterAuthor, labels: filterLabels.intersection(labels))
        }
        set {
            let old = filter
            filterAuthor = newValue.author
            filterLabels = newValue.labels
            if newValue.settings != old.settings {
                if let issueFilterSettings, issueFilterSettings.value != nil {
                    issueFilterSettings.update(newValue.settings.patch(from: old.settings))
                } else {
                    localFilterSettings = newValue.settings
                }
            }
            if newValue.hideBlocked != old.hideBlocked {
                filterLabels.formIntersection(Set(labels))
            }
        }
    }
    public var source: ComposeSource = .issues
    public var showFilters = false
    public var choosingFiles = false
    public var focusTarget = ""
    public var focusRevision = 0
    public func requestFocus(_ target: String) { focusTarget = target; focusRevision += 1 }
    public var expanded = false
    public private(set) var listing: IssueListing?
    private(set) var issues: [Issue] = []
    private var commandListings: [AgentProvider: [SlashCommand]] = [:]
    public var commands: [SlashCommand] { commands(for: provider) }
    public private(set) var viewer: String?
    public private(set) var epicParents: Set<Int> = []
    private(set) var subIssues: Set<Int> = []
    public private(set) var loading = false
    public private(set) var issuesFailed = false
    private var commandErrors: [AgentProvider: String] = [:]
    public var commandsError: String? { commandErrors[provider] }
    public func commandsError(for provider: AgentProvider) -> String? { commandErrors[provider] }
    private(set) var attached: Issue?
    private var attachedRepoPath: String?

    public struct ProviderConstraint: Equatable {
        public let token: String
        public let provider: AgentProvider
    }
    public private(set) var providerConstraint: ProviderConstraint? { didSet { normalizeRunConfig() } }
    @ObservationIgnored private let fetchIssues: (String) async throws -> IssueListing
    @ObservationIgnored private let fetchCommands: (String, AgentProvider) async throws -> CommandListing
    @ObservationIgnored private let fetchEpics: (String) async throws -> EpicListing
    private var generation = 0
    private var loadedGeneration: Int?
    private var commandGenerations: [AgentProvider: Int] = [:]
    private var viewers: [String: String] = [:]

    public convenience init(client: ShepherdClient, defaults: UserDefaults = .standard,
                     runDefaults: ComposeRunConfig.Defaults = .init(),
                     initialModel: String? = nil, initialEffort: String? = nil, initialProvider: AgentProvider? = nil) {
        self.init(defaults: defaults, repoBranches: RepoBranchModel(client: client), loadIssues: { try await client.issues(repoPath: $0) },
                  loadCommands: { try await client.commands(repoPath: $0, provider: $1) },
                  loadEpics: { try await client.epics(repoPath: $0) }, attachments: AttachmentModel(client: client), shaping: ShapeRoundModel(client: client), coaching: PromptCoachModel(client: client),
                  runDefaults: runDefaults, initialModel: initialModel, initialEffort: initialEffort, initialProvider: initialProvider,
                  runOn: RunOnModel(client: client))
    }

    /// `defaults` is no longer read: the issue filter lives on the server (#3021).
    init(defaults: UserDefaults, repoBranches: RepoBranchModel, loadIssues: @escaping (String) async throws -> IssueListing,
         loadCommands: @escaping (String, AgentProvider) async throws -> CommandListing,
         loadEpics: @escaping (String) async throws -> EpicListing, attachments: AttachmentModel? = nil,
         shaping: ShapeRoundModel? = nil, coaching: PromptCoachModel? = nil,
         runDefaults: ComposeRunConfig.Defaults = .init(), initialModel: String? = nil, initialEffort: String? = nil,
         initialProvider: AgentProvider? = nil, runOn: RunOnModel? = nil) {
        self.coaching = coaching ?? PromptCoachModel(hint: { _ in false })
        self.shaping = shaping ?? ShapeRoundModel(shape: { _ in throw ShepherdError.cancelled },
                                                 brief: { _ in throw ShepherdError.cancelled })
        self.runOn = runOn ?? RunOnModel(reads: .inactive)
        self.runDefaults = runDefaults
        self.attachments = attachments ?? AttachmentModel(upload: { _, _ in throw ShepherdError.cancelled })
        self.repoBranches = repoBranches
        fetchIssues = loadIssues; fetchCommands = loadCommands; fetchEpics = loadEpics
        provider = initialProvider ?? runDefaults.provider
        let safeInitial = initialModel.map {
            ComposeRunConfig.isFable($0) && !runDefaults.fableAvailable ? "default" : $0
        }
        model = safeInitial ?? ComposeRunConfig.preselectModel(runDefaults.model(for: provider), provider: provider,
                                                               fableAvailable: runDefaults.fableAvailable)
        effort = initialEffort ?? ComposeRunConfig.preselectEffort(runDefaults.effort)
        executionEffort = ComposeRunConfig.preselectEffort(runDefaults.executionEffort)
        normalizeRunConfig()
        modelTouched = initialModel != nil
        providerTouched = initialProvider != nil || initialModel != nil
        effortTouched = initialEffort != nil
        executionEffortTouched = false
    }

    /// Bootstrap and reconnect may deliver defaults after the sheet is already visible.
    private func reconcileRunDefaults() {
        normalizingRunConfig = true
        if !providerTouched { provider = providerConstraint?.provider ?? preselectedProvider }
        if !modelTouched {
            model = ComposeRunConfig.modelForManualProviderChange(provider, defaults: runDefaults)
        }
        if !effortTouched { effort = ComposeRunConfig.preselectEffort(runDefaults.effort) }
        if !executionEffortTouched {
            executionEffort = ComposeRunConfig.preselectEffort(ComposeRunConfig.executionEffortSetting(
                repo: repoExecutionEffortSetting, global: runDefaults.executionEffort))
        }
        normalizingRunConfig = false
        normalizeRunConfig()
    }

    /// Apply the loaded repo's stored `agentProvider` (#3449). An untouched compose re-derives CLI,
    /// model and effort; a hand-picked CLI stays.
    public func applyRepoProviderDefault(stored: String?) {
        let pinned = ComposeRunConfig.repoPinnedProvider(stored)
        guard pinned != repoDefaultProvider else { return }
        repoDefaultProvider = pinned
        reconcileRunDefaults()
    }

    /// Apply the loaded repo's stored `defaultExecutionEffort` (#3434). An untouched picker
    /// re-derives: the repo override wins, "inherit" or absent (older server) falls to the global.
    public func applyRepoExecutionEffortDefault(stored: String?) {
        guard stored != repoExecutionEffortSetting else { return }
        repoExecutionEffortSetting = stored
        reconcileRunDefaults()
    }

    func discardSubmittedDraft() {
        prompt = ""
        removeIssue()
        attachments.teardown()
        shaping.discard()
    }

    /// Correct validity at every mutation and again at submit, even if no picker was mounted.
    func normalizeRunConfig() {
        guard !normalizingRunConfig else { return }
        normalizingRunConfig = true
        defer { normalizingRunConfig = false }
        let normalized = ComposeRunConfig.normalizeRunConfig(provider: provider, model: model, effort: effort,
                                                              defaults: runDefaults, constraint: providerConstraint?.provider)
        if provider != normalized.provider { provider = normalized.provider }
        if model != normalized.model { model = normalized.model }
        if effort != normalized.effort { effort = normalized.effort }
        // A tier the CLI/model cannot run falls back to "same as planning", like the web.
        if executionEffort != "default",
           !ComposeRunConfig.providerEfforts(provider, model: model).contains(executionEffort) {
            executionEffort = "default"
        }
    }

    public func selectProviderManually(_ provider: AgentProvider) {
        guard allowsProvider(provider) else { return }
        providerTouched = true
        modelTouched = false
        normalizingRunConfig = true
        self.provider = provider
        model = ComposeRunConfig.modelForManualProviderChange(provider, defaults: runDefaults)
        normalizingRunConfig = false
        normalizeRunConfig()
    }

    /// Derived from the three wire flags; a stored enum would be a second source of truth.
    public var mode: ComposeMode {
        if research { return .research }
        if epicAuthoring { return .epic }
        if plain { return .plain }
        return .code
    }

    public var modeLocked: Bool { research || epicAuthoring || plain }
    public var sandboxLocked: Bool { research || epicAuthoring }
    public var shapingOffered: Bool { mode == .code || mode == .epic }

    public var shapeBlocker: String? {
        ShapeRoundModel.blocker(running: shaping.running || shaping.composing, mode: mode,
                                repoPath: repoPath, prompt: prompt)
    }

    /// Driven by the iOS view's onChange; Mac composers never start passive coaching.
    public var promptCoachKey: PromptCoachModel.Input {
        .init(prompt: prompt.trimmingCharacters(in: .whitespacesAndNewlines),
              applies: shapingOffered && shapeBlocker == nil && !shaping.visible)
    }

    public func promptCoachChanged() {
        let input = promptCoachKey
        coaching.update(prompt: input.prompt, applies: input.applies)
    }

    public func startShaping() async {
        normalizeRunConfig()
        guard shapeBlocker == nil else { return }
        await shaping.start(.init(repoPath: repoPath, prompt: prompt, provider: provider,
                                  model: model == "default" ? nil : model),
                            engine: ShapeProgress.engineLabel(provider: provider, model: model))
    }

    public func useBrief(_ answers: [RawAnswer]) async {
        if let brief = await shaping.useBrief(answers) { prompt = brief }
    }

    public var guardExplanation: String? {
        switch mode {
        case .code: nil
        case .research: L.t("newtask_guards_none_research")
        case .epic: L.t("newtask_guards_none_epic")
        case .plain: L.t("newtask_guards_none_plain")
        }
    }

    /// Leaving Code forces both guards off and marks them touched: the wire must carry false,
    /// so a repo default cannot re-enable a plan gate on a task that has no plan.
    /// Returning to Code deliberately does not restore guards the operator never agreed to.
    public func setMode(_ next: ComposeMode) {
        modeTouched = true
        guard next != mode else { return }
        research = next == .research
        epicAuthoring = next == .epic
        plain = next == .plain
        guard next != .code else { return }
        planGateEnabled = false
        planGateTouched = true
        autopilotEnabled = false
        autopilotTouched = true
        if sandboxLocked, sandboxProfile == .autonomous { sandboxProfile = nil }
    }

    /// A suggestion follows the leading command until the operator makes an explicit choice.
    /// Only plain moves here; editing the command away must preserve the Code guard preferences.
    private func updateDesignPreselection() {
        guard !modeTouched else { return }
        let wantsPlain = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
            .range(of: #"^/design(\s|$)"#, options: .regularExpression) != nil
        if wantsPlain, mode == .code {
            plain = true
            designPreselected = true
        } else if !wantsPlain, designPreselected {
            plain = false
            designPreselected = false
            reapplyRepoGuardDefaults()
        }
    }

    public func loadSources() async {
        guard !repoPath.isEmpty, loadedGeneration != generation else { return }
        let mine = generation, repo = repoPath
        loadedGeneration = mine
        loading = true
        async let issueLoad: Void = loadIssueListing(repo, generation: mine)
        async let epicLoad: Void = loadEpicListing(repo, generation: mine)
        async let commandLoad: Void = loadCommands()
        _ = await (issueLoad, epicLoad, commandLoad)
        if mine == generation { loading = false }
    }

    private func loadIssueListing(_ repo: String, generation mine: Int) async {
        do {
            let result = try await fetchIssues(repo)
            guard mine == generation else { return }
            listing = result; issues = result.issues; issuesFailed = result.error != nil
            // A failed fetch must not evict a viewer cached for THIS repo.
            if !issuesFailed { viewers[repo] = result.viewer; viewer = result.viewer }
        } catch {
            guard mine == generation else { return }
            issuesFailed = true
        }
    }

    private func loadEpicListing(_ repo: String, generation mine: Int) async {
        do {
            let result = try await fetchEpics(repo)
            guard mine == generation else { return }
            epicParents = Set(result.epics.map(\.parentIssueNumber)); subIssues = Set(result.subIssues)
        } catch { /* Best effort: absent epic data leaves the sub-issue filter open. */ }
    }

    public func commands(for provider: AgentProvider) -> [SlashCommand] { commandListings[provider] ?? [] }

    public func commandProvider(at caret: String.Index) -> AgentProvider {
        switch Self.trigger(in: prompt, caret: caret)?.symbol {
        case "/": .claude
        case "$": .codex
        default: provider
        }
    }

    /// Cache separately per engine: a $ menu may load Codex while the panel stays on Claude.
    public func loadCommands(provider requestedProvider: AgentProvider? = nil) async {
        let repo = repoPath, engine = requestedProvider ?? provider, mine = generation
        guard !repo.isEmpty, commandGenerations[engine] != mine else { return }
        commandGenerations[engine] = mine
        commandErrors[engine] = nil
        do {
            let result = try await fetchCommands(repo, engine)
            guard mine == generation else { return }
            commandListings[engine] = result.commands
        } catch {
            guard mine == generation else { return }
            commandErrors[engine] = ShepherdErrorCopy.message(error)
        }
    }

    public func teardown() {
        coaching.teardown()
        shaping.teardown()
        repoBranches.teardown()
        attachments.teardown()
        generation += 1
    }

    public func openRepoPicker() { repoBranches.presentedPicker = .repo }
    public func openBranchPicker() { repoBranches.presentedPicker = .branch }
    public func cycleRepo(_ direction: Int, repos: [Repo]) {
        let visible = repos.filter { !$0.hidden }
        guard !visible.isEmpty else { return }
        let next: Int
        if let index = visible.firstIndex(where: { $0.path == repoPath }) {
            next = (index + (direction < 0 ? -1 : 1) + visible.count) % visible.count
        } else {
            next = direction < 0 ? visible.count - 1 : 0
        }
        repoPath = visible[next].path
    }

    public var openCount: Int? { listing?.slug != nil && !issuesFailed ? issues.count : nil }
    public var activeIssue: Issue? { attachedRepoPath == repoPath ? attached : nil }
    public var filteredIssues: (visible: [Issue], emptiedBy: IssueFilter.Stage?) {
        IssueFilter.apply(issues, viewer: viewer, epicParents: epicParents, subIssues: subIssues, state: filter,
                          repo: issueFilterSettings?.repoContext(for: repoPath) ?? .init())
    }
    /// Why the filters left nothing, when they did.
    public var filteredEmptyMessage: String? {
        filteredIssues.emptiedBy?.message(scope: filter.scope)
    }
    public var authors: [String] { Array(Set(issues.compactMap(\.author))).sorted { $0.localizedCaseInsensitiveCompare($1) == .orderedAscending } }
    public var labels: [String] {
        Array(Set(issues.flatMap(\.labels))).filter {
            $0 != "shepherd:active" && (!defaultFilter.hideBlocked || !IssueFilter.isBlocked($0))
        }.sorted { $0.localizedCaseInsensitiveCompare($1) == .orderedAscending }
    }

    public func pickIssue(_ issue: Issue) {
        attached = issue; attachedRepoPath = repoPath
        if prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            prompt = L.t("newtask_issue_prompt_template", String(issue.number), issue.title)
        }
    }
    public func removeIssue() { attached = nil; attachedRepoPath = nil }
    public func pickIssueFromSearch(_ issue: Issue, caret: String.Index) {
        if let trigger = Self.trigger(in: prompt, caret: caret), trigger.symbol == "#" {
            prompt.removeSubrange(trigger.range)
        }
        pickIssue(issue)
    }
    public func issueMatches(_ query: String) -> [Issue] {
        Array(issues.filter { String($0.number).hasPrefix(query) || $0.title.localizedCaseInsensitiveContains(query) || query.isEmpty }.prefix(20))
    }

    public struct Trigger {
        public let symbol: String
        public let query: String
        let range: Range<String.Index>
    }
    public static func trigger(in text: String, caret: String.Index) -> Trigger? {
        let before = String(text[..<caret])
        for pattern in [#"(^|\s)(#)([^\s#]*)$"#, #"(^|\s)([/\$])(\S*)$"#] {
            guard let regex = try? NSRegularExpression(pattern: pattern),
                  let match = regex.firstMatch(in: before, range: NSRange(before.startIndex..., in: before)),
                  let symbolRange = Range(match.range(at: 2), in: text),
                  let queryRange = Range(match.range(at: 3), in: text) else { continue }
            return Trigger(symbol: String(text[symbolRange]), query: String(text[queryRange]), range: symbolRange.lowerBound..<caret)
        }
        return nil
    }
    public static func commandMatches(_ commands: [SlashCommand], query: String) -> [SlashCommand] {
        let query = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let insertable = commands
        return insertable.filter { $0.name.lowercased().hasPrefix(query) }
            + insertable.filter {
                !$0.name.lowercased().hasPrefix(query)
                    && ($0.name.lowercased().contains(query) || $0.description.lowercased().contains(query))
            }
    }

    public static func isInsertable(_ command: SlashCommand) -> Bool {
        guard let invocations = command.invocations else { return true }
        return invocations.additionalProperties.values.contains { !$0.isEmpty }
    }

    @discardableResult
    public func pickCommand(_ command: SlashCommand, caret: String.Index? = nil) -> String.Index {
        let trigger = caret.flatMap { Self.trigger(in: prompt, caret: $0) }
        let providers = command.providers.flatMap { $0.isEmpty ? nil : $0 } ?? [.claude]
        let preferred: AgentProvider = trigger?.symbol == "$" ? .codex : trigger?.symbol == "/" ? .claude : provider
        let selected = providers.contains(preferred) ? preferred : providers[0]
        // An explicit map is authoritative. Plugin rows may have no invocation at all.
        if let invocations = command.invocations,
           invocations.additionalProperties[selected.rawValue]?.isEmpty != false {
            return caret ?? prompt.endIndex
        }
        providerConstraint = nil
        provider = selected
        let name = command.invocationName ?? command.name
        let token = command.invocations?.additionalProperties[provider.rawValue] ?? (provider == .codex ? "$" : "/") + name
        let insertionOffset: Int
        if let trigger {
            let head = String(prompt[..<trigger.range.lowerBound]), tail = String(prompt[trigger.range.upperBound...])
            if provider == .claude {
                prompt = token + " " + (head + tail).trimmingCharacters(in: .whitespacesAndNewlines)
                insertionOffset = token.count + 1
            } else {
                prompt = head + token + " " + tail.drop(while: \.isWhitespace)
                insertionOffset = head.count + token.count + 1
            }
        } else {
            prompt = token + " "
            insertionOffset = prompt.count
        }
        providerConstraint = providers.count == 1 ? ProviderConstraint(token: token, provider: provider) : nil
        return prompt.index(prompt.startIndex, offsetBy: insertionOffset)
    }
    public func allowsProvider(_ provider: AgentProvider) -> Bool {
        providerConstraint == nil || providerConstraint?.provider == provider
    }
    var readinessBlocker: String? { readiness().blocker }

    func createRequest(baseBranch: String) -> CreateSessionRequest? {
        normalizeRunConfig()
        guard readiness().canSubmit, allowsProvider(provider) else { return nil }
        let effectivePrompt: String
        if prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, let issue = activeIssue {
            effectivePrompt = L.t("newtask_issue_prompt_template", String(issue.number), issue.title)
        } else { effectivePrompt = prompt }
        var request = CreateSessionRequest(repoPath: repoPath, baseBranch: baseBranch, prompt: effectivePrompt, agentProvider: provider)
        request.model = model == "default" ? nil : model
        request.effort = effort == "default" ? nil : Effort(rawValue: effort)
        // #3434: null/absent = no switch at Go ("same as planning"); only a plan-gated task sends a tier.
        request.executionEffort = executionEffortShown && executionEffort != "default"
            ? Effort(rawValue: executionEffort) : nil
        if !attachments.rows.isEmpty {
            request.images = attachments.rows.compactMap(\.path)
            request.attachmentNames = attachments.rows.map { $0.file.name }
        }
        request.research = research
        request.epicAuthoring = epicAuthoring
        request.plain = plain
        // Automatic /design preselection leaves preferences untouched but still sends no guards.
        request.planGateEnabled = modeLocked ? false : (planGateTouched ? planGateEnabled : nil)
        request.autopilotEnabled = modeLocked ? false : (autopilotTouched ? autopilotEnabled : nil)
        request.sandboxProfile = sandboxLocked && sandboxProfile == .autonomous ? nil : sandboxProfile
        if let issue = activeIssue {
            request.issueRef = .init(number: issue.number, url: issue.url, title: issue.title, body: issue.body)
        }
        // Automatic sends no machine (#2776): the server places the task by the same rules
        // wherever it is submitted. Only an override names one.
        if runOn.available {
            if let id = runOn.pickedID { request.target = .init(instanceId: id) }
            if !runOn.requirements.isEmpty { request.requirements = runOn.requirements.map(Capability.init(id:)) }
        }
        return request
    }

    // MARK: - Run on (#2776)

    /// The task as its requirements are read from it: the prompt and the attached issue.
    public var deriveText: RunOnModel.DeriveText {
        RunOnModel.DeriveText(prompt: prompt, issueTitle: activeIssue?.title, issueBody: activeIssue?.body)
    }

    /// `.task(id:)` key of the placement preview: the repo, the chips and the pick.
    public var placementKey: RunOnModel.PreviewKey { runOn.previewKey }

    /// `.task(id:)` key of reading the requirements: the repo, the task text and whether reading
    /// applies — the preview may say so only after the last edit.
    public var deriveKey: RunOnModel.DeriveTrigger {
        RunOnModel.DeriveTrigger(key: runOn.deriveKey(deriveText), applies: runOn.deriveApplies)
    }

    public func refreshPlacement() async { await runOn.refreshPreview() }

    public func deriveRequirements() async { await runOn.derive(deriveText) }

    /// What was read from the task as it is now, while it is the server's to read.
    public var derivation: RequirementsDerivation? {
        runOn.deriveApplies ? runOn.derivation(for: deriveText) : nil
    }

    /// The requirements are still being read: nothing starts before the answer.
    public var requirementsPending: Bool { runOn.requirementsPending(deriveText) }
}
