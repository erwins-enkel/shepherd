#if os(macOS)
import Foundation
import Testing
@testable import ShepherdKit

@Suite(.serialized, .timeLimit(.minutes(1))) struct LocalUpdateTests {
  private func script(_ body: String) throws -> (URL, LocalServerEnvironment) {
    let home = try makeTempHome().resolvingSymlinksInPath()
    let environment = LocalServerEnvironment(home: home, pathEntries: ["/usr/bin", "/bin"], processEnvironment: [:])
    try FileManager.default.createDirectory(at: environment.appDirectory, withIntermediateDirectories: true)
    let file = environment.appDirectory.appendingPathComponent("fake-update.sh")
    try ("#!/bin/bash\n" + body).write(to: file, atomically: true, encoding: .utf8)
    return (file, environment)
  }

  @Test func supervisorInjectsTheAppOwnedUpdateDirectory() async throws {
    let home = try makeTempHome()
    defer { try? FileManager.default.removeItem(at: home) }
    let runDirectory = home.appendingPathComponent("custom-run")
    let output = home.appendingPathComponent("handoff-path")
    let launch = LocalServerLaunch(executable: URL(fileURLWithPath: "/bin/sh"),
      arguments: ["-c", "printf '%s' \"$SHEPHERD_APP_UPDATE_DIR\" > '\(output.path)'; sleep 30"],
      workingDirectory: home, environment: ["PATH": "/usr/bin:/bin", "SHEPHERD_APP_UPDATE_DIR": "/untrusted"])
    let supervisor = LocalServerSupervisor(environment: LocalServerEnvironment(home: home),
      log: LogRing(), health: { true }, runDirectory: runDirectory, launch: { launch })
    await supervisor.start()
    try await waitUntil { FileManager.default.fileExists(atPath: output.path) }
    #expect(try String(contentsOf: output, encoding: .utf8) == runDirectory.appendingPathComponent("app-update").path)
    await supervisor.stop()
  }

  @Test func appHandoffClaimsRequestsOnceInAPrivateDirectory() throws {
    let home = try makeTempHome()
    defer { try? FileManager.default.removeItem(at: home) }
    let handoff = LocalAppUpdateHandoff(runDirectory: home.appendingPathComponent("run"))
    try handoff.prepare()
    #expect(handoff.directory.lastPathComponent == "app-update")
    let attributes = try FileManager.default.attributesOfItem(atPath: handoff.directory.path)
    #expect((attributes[.posixPermissions] as? NSNumber)?.intValue == 0o700)
    #expect(try !handoff.claim())
    try #"{"requestedAt":123}"#.write(to: handoff.requestURL, atomically: true, encoding: .utf8)
    #expect(try handoff.claim())
    #expect(try !handoff.claim())
    #expect(!FileManager.default.fileExists(atPath: handoff.requestURL.path))
  }

  @Test func appHandoffMirrorsEveryRedactedLineAndExactlyOneExitMarker() async throws {
    let home = try makeTempHome()
    defer { try? FileManager.default.removeItem(at: home) }
    let handoff = LocalAppUpdateHandoff(runDirectory: home.appendingPathComponent("run"))
    try handoff.prepare()
    try "handoff\n".write(to: handoff.logURL, atomically: true, encoding: .utf8)
    let ring = LogRing(capacity: 1)
    await ring.append("before mirror")
    await ring.redact("secret")
    try await ring.beginMirroring(to: handoff.logURL)
    await ring.append("first secret")
    await ring.append("second line")
    await ring.append(LocalAppUpdateHandoff.exitMarker(7))
    await ring.endMirroring()
    await ring.append("after mirror")
    #expect(try String(contentsOf: handoff.logURL, encoding: .utf8)
      == "handoff\nfirst ••••\nsecond line\n__SHEPHERD_UPDATE_EXIT__:7\n")
    #expect(await ring.lines == ["after mirror"])
  }

  @Test func parserKeepsCountSHAsDateAndBoundedSubjects() throws {
    let date = Date(timeIntervalSince1970: 123)
    let lines = ["12", "abc1234", "def5678"] + (0..<12).map { _ in "def5678\t" + String(repeating: "x", count: 400) }
    let status = try #require(LocalUpdateCheck.parse(lines, checkedAt: date))
    #expect(status.behind == 12)
    #expect(status.current == "abc1234" && status.latest == "def5678")
    #expect(status.checkedAt == date)
    #expect(status.commits.count == 10)
    #expect(status.commits.allSatisfy { $0.subject.count == 300 })
    #expect(LocalUpdateCheck.parse(["0", "abc1234", "abc1234"], checkedAt: date)?.behind == 0)
  }

  @Test func parserRejectsMalformedOrInconsistentOutput() {
    for lines in [["garbled"], ["-1", "abc1234", "def5678"], ["1", "bad-sha", "def5678"],
                  ["1", "abc1234", "def5678", "not a commit"], ["0", "abc1234", "def5678", "def5678\tsubject"]] {
      #expect(LocalUpdateCheck.parse(lines, checkedAt: Date()) == nil)
    }
  }

  @Test func checkUsesCheckoutEnvironmentAndParsesScriptOutput() async throws {
    let (file, environment) = try script("""
      [ "$PWD" -ef "$SHEPHERD_DIR" ] && [ "$HOME/.shepherd/app" -ef "$PWD" ] || exit 9
      [ "$GIT_TERMINAL_PROMPT" = 0 ] || exit 8
      echo 2
      echo abc1234
      echo def5678
      printf 'def5678\tNewest commit\nabc9999\tEarlier commit\n'
      """)
    defer { try? FileManager.default.removeItem(at: environment.homeDirectory) }
    let result = await LocalUpdateCheck(environment: environment, scriptOverride: file).run()
    guard case .success(let status) = result else { Issue.record("check failed: \(result)"); return }
    #expect(status.behind == 2)
    #expect(status.commits.map(\.subject) == ["Newest commit", "Earlier commit"])
  }

  @Test func checkFetchesMainFromALocalOrigin() async throws {
    let (file, environment) = try script("""
      set -e
      git init -q -b main origin
      cd origin
      git config user.email test@example.invalid
      git config user.name Test
      git config commit.gpgsign false
      echo first > file
      git add file
      git commit -qm first
      cd ..
      git clone -q origin checkout
      cd origin
      echo second >> file
      git commit -qam second
      """)
    defer { try? FileManager.default.removeItem(at: environment.homeDirectory) }
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/bin/bash")
    process.arguments = [file.path]
    process.currentDirectoryURL = environment.appDirectory
    process.environment = environment.childEnvironment()
    try process.run()
    process.waitUntilExit() // Finite, local fixture setup; never a production runner.
    #expect(process.terminationStatus == 0)
    let checkout = environment.appDirectory.appendingPathComponent("checkout")
    let checkedEnvironment = LocalServerEnvironment(home: environment.homeDirectory,
      pathEntries: ["/usr/bin", "/bin"], processEnvironment: ["SHEPHERD_DIR": checkout.path])
    guard case .success(let status) = await LocalUpdateCheck(environment: checkedEnvironment).run() else {
      Issue.record("git check failed"); return
    }
    #expect(status.behind == 1)
    #expect(status.current != status.latest)
    #expect(status.commits.map(\.subject) == ["second"])
  }

  @Test func checkReportsFailureInvalidOutputAndTimeout() async throws {
    for (body, timeout, expected) in [
      ("exit 7", 5.0, LocalUpdateCheckFailure.commandFailed(exitCode: 7)),
      ("echo invalid", 5.0, .invalidOutput),
      ("while true; do sleep 0.05; done", 0.2, .commandFailed(exitCode: 124)),
    ] {
      let (file, environment) = try script(body)
      defer { try? FileManager.default.removeItem(at: environment.homeDirectory) }
      #expect(await LocalUpdateCheck(environment: environment, timeout: timeout, scriptOverride: file).run() == .failure(expected))
    }
  }

  @Test func checkCancellationBeforePIDPublicationReapsItsGroup() async throws {
    let (file, environment) = try script("echo $$ > pid\nwhile true; do sleep 0.05; done")
    defer { try? FileManager.default.removeItem(at: environment.homeDirectory) }
    var check = LocalUpdateCheck(environment: environment, scriptOverride: file)
    check.testSeamAfterRun = { withUnsafeCurrentTask { $0?.cancel() } }
    let task = Task { await check.run() }
    #expect(await task.value == .failure(.commandFailed(exitCode: 130)))
  }

  @Test func applyUsesPullFlagEnvironmentWorkingDirectoryAndSharedLog() async throws {
    let (file, environment) = try script("""
      echo "argument=$1"
      echo "home=$HOME"
      echo "cwd=$PWD"
      echo "path=$PATH"
      echo "no-service=$SHEPHERD_NO_SERVICE"
      echo 'build output' >&2
      """)
    defer { try? FileManager.default.removeItem(at: environment.homeDirectory) }
    let log = LogRing()
    let result = await LocalUpdateRun(environment: environment, log: log, scriptOverride: file).run()
    guard case .success = result else { Issue.record("apply failed: \(result)"); return }
    let lines = await log.lines
    #expect(lines.contains("argument=--pull"))
    #expect(lines.contains("home=\(environment.homeDirectory.path)"))
    let cwd = try #require(lines.first { $0.hasPrefix("cwd=") })
    #expect(URL(fileURLWithPath: String(cwd.dropFirst(4))).resolvingSymlinksInPath()
      == environment.appDirectory.resolvingSymlinksInPath())
    #expect(lines.contains("path=\(environment.childEnvironment()["PATH"]!)"))
    #expect(lines.contains("no-service=1"))
    #expect(lines.contains("build output"))
  }

  @Test func applyReportsDirtyTreeFailureWithoutDiscarding() async throws {
    let (file, environment) = try script("echo '--pull needs a clean tree' >&2\nexit 1")
    defer { try? FileManager.default.removeItem(at: environment.homeDirectory) }
    let log = LogRing()
    let result = await LocalUpdateRun(environment: environment, log: log, scriptOverride: file).run()
    guard case .failure(let failure) = result else { Issue.record("unexpected success"); return }
    #expect(failure == .updateFailed(exitCode: 1))
    #expect(await log.lines.contains("--pull needs a clean tree"))
  }

  @Test func applyTimeoutKillsTheChildAndItsDescendants() async throws {
    let (file, environment) = try script("echo pid=$$\nwhile true; do sleep 0.05; done")
    defer { try? FileManager.default.removeItem(at: environment.homeDirectory) }
    let log = LogRing()
    let result = await LocalUpdateRun(environment: environment, log: log, scriptOverride: file, timeout: 0.2).run()
    guard case .failure(let failure) = result else { Issue.record("unexpected success"); return }
    #expect(failure == .updateFailed(exitCode: 124))
    let line = try #require(await log.lines.first { $0.hasPrefix("pid=") })
    let pid = try #require(Int32(line.dropFirst(4)))
    #expect(!processIsAlive(pid))
    // A killed grandchild lingers as a zombie until launchd reaps it.
    try await waitUntil(timeout: 3) { processesInGroup(pid).isEmpty }
  }

  @Test func applyCancellationReapsTheChildAndItsDescendants() async throws {
    let (file, environment) = try script("echo pid=$$\nwhile true; do sleep 0.05; done")
    defer { try? FileManager.default.removeItem(at: environment.homeDirectory) }
    let log = LogRing()
    let run = LocalUpdateRun(environment: environment, log: log, scriptOverride: file)
    let task = Task { await run.run() }
    try await waitUntil { await log.lines.contains { $0.hasPrefix("pid=") } }
    let line = try #require(await log.lines.first { $0.hasPrefix("pid=") })
    let pid = try #require(Int32(line.dropFirst(4)))
    task.cancel()
    guard case .failure(let failure) = await task.value else { Issue.record("unexpected success"); return }
    #expect(failure == .updateFailed(exitCode: 130))
    #expect(!processIsAlive(pid))
    // A killed grandchild lingers as a zombie until launchd reaps it.
    try await waitUntil(timeout: 3) { processesInGroup(pid).isEmpty }
  }

  @Test func applyCancellationBeforePIDPublicationStillKillsTheChild() async throws {
    let (file, environment) = try script("while true; do sleep 0.05; done")
    defer { try? FileManager.default.removeItem(at: environment.homeDirectory) }
    var run = LocalUpdateRun(environment: environment, log: LogRing(), scriptOverride: file)
    run.testSeamAfterRun = { withUnsafeCurrentTask { $0?.cancel() } }
    let task = Task { await run.run() }
    guard case .failure(let failure) = await task.value else { Issue.record("unexpected success"); return }
    #expect(failure == .updateFailed(exitCode: 130))
  }

  @Test func exitedShellStillBoundsAndCancelsDescendantOutput() async throws {
    for checking in [false, true] {
      for cancelling in [false, true] {
        let (file, environment) = try script("""
          sleep 30 &
          echo $! > child
          echo $$ > leader
          printf '0\nabc1234\nabc1234\n'
          exit 0
          """)
        defer { try? FileManager.default.removeItem(at: environment.homeDirectory) }
        let started = ContinuousClock.now
        let task = Task { () -> Int32 in
          if checking {
            let result = await LocalUpdateCheck(environment: environment, timeout: cancelling ? 10 : 0.2, scriptOverride: file).run()
            if case .failure(.commandFailed(let code)) = result { return code }
          } else {
            let result = await LocalUpdateRun(environment: environment, log: LogRing(), scriptOverride: file,
              timeout: cancelling ? 10 : 0.2).run()
            if case .failure(.updateFailed(let code)) = result { return code }
          }
          return 0
        }
        let leaderFile = environment.appDirectory.appendingPathComponent("leader")
        // `echo $$ > leader` creates the file before it writes the pid, so wait for the pid itself.
        let readLeader: @Sendable () -> Int32? = {
          (try? String(contentsOf: leaderFile, encoding: .utf8)).flatMap { Int32($0.trimmingCharacters(in: .whitespacesAndNewlines)) }
        }
        try await waitUntil { readLeader() != nil }
        let leader = try #require(readLeader())
        try await waitUntil { !processIsAlive(leader) }
        if cancelling { task.cancel() }
        #expect(await task.value == (cancelling ? 130 : 124))
        #expect(started.duration(to: .now) < .seconds(2))
        let childFile = environment.appDirectory.appendingPathComponent("child")
        let child = try #require(Int32(String(contentsOf: childFile, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines)))
        try await waitUntil { !processIsAlive(child) }
        #expect(processesInGroup(leader).isEmpty)
      }
    }
  }

  @Test func stagingKeepsCodeDependenciesAndUIUntilPromotionAndCanRollback() throws {
    let (_, environment) = try script("exit 0")
    defer { try? FileManager.default.removeItem(at: environment.homeDirectory) }
    for name in ["code", "dependencies", "ui"] {
      try "working".write(to: environment.appDirectory.appendingPathComponent(name), atomically: true, encoding: .utf8)
    }
    var deployment = try LocalUpdateDeployment(environment: environment)
    defer { deployment.finish() }
    for name in ["code", "dependencies", "ui"] {
      let live = environment.appDirectory.appendingPathComponent(name)
      let staged = deployment.environment.appDirectory.appendingPathComponent(name)
      try "replacement".write(to: staged, atomically: true, encoding: .utf8)
      #expect(try String(contentsOf: live, encoding: .utf8) == "working")
    }
    try deployment.promote()
    #expect(try String(contentsOf: environment.appDirectory.appendingPathComponent("ui"), encoding: .utf8) == "replacement")
    try deployment.rollback()
    for name in ["code", "dependencies", "ui"] {
      #expect(try String(contentsOf: environment.appDirectory.appendingPathComponent(name), encoding: .utf8) == "working")
    }
  }

  @Test func stagingRefusesToDiscardOperatorEditsAndSharedGitMetadata() throws {
    let (_, environment) = try script("exit 0")
    defer { try? FileManager.default.removeItem(at: environment.homeDirectory) }
    let file = environment.appDirectory.appendingPathComponent("operator-work")
    try "before".write(to: file, atomically: true, encoding: .utf8)
    var deployment = try LocalUpdateDeployment(environment: environment)
    defer { deployment.finish() }
    try "new operator work".write(to: file, atomically: true, encoding: .utf8)
    #expect(throws: LocalServerFailure.self) { try deployment.promote() }
    #expect(try String(contentsOf: file, encoding: .utf8) == "new operator work")
    try "gitdir: /external/checkout".write(to: environment.appDirectory.appendingPathComponent(".git"), atomically: true, encoding: .utf8)
    #expect(throws: LocalServerFailure.self) { _ = try LocalUpdateDeployment(environment: environment) }
  }


  @Test func promotionIgnoresBackendGitBookkeepingButRefusesOperatorWork() throws {
    for change in ["bookkeeping", "tracked", "untracked", "commit"] {
      let (_, environment) = try script("exit 0")
      defer { try? FileManager.default.removeItem(at: environment.homeDirectory) }
      let app = environment.appDirectory
      let git = app.appendingPathComponent(".git")
      for directory in ["objects/ab", "refs/heads", "refs/remotes/origin", "logs"] {
        try FileManager.default.createDirectory(at: git.appendingPathComponent(directory), withIntermediateDirectories: true)
      }
      for (file, content) in ["HEAD": "ref: refs/heads/main", "refs/heads/main": "abc", "index": "v1",
                              "FETCH_HEAD": "abc", "packed-refs": "", "tracked": "working"] {
        let url = file == "tracked" ? app.appendingPathComponent(file) : git.appendingPathComponent(file)
        try content.write(to: url, atomically: true, encoding: .utf8)
      }
      var deployment = try LocalUpdateDeployment(environment: environment)
      defer { deployment.finish() }
      // What the running backend's periodic `git fetch` / `git status` write while the build runs.
      for file in ["index", "FETCH_HEAD", "objects/ab/cdef", "refs/remotes/origin/main", "logs/HEAD", "packed-refs"] {
        try "changed by backend".write(to: git.appendingPathComponent(file), atomically: true, encoding: .utf8)
      }
      switch change {
      case "tracked": try "edited".write(to: app.appendingPathComponent("tracked"), atomically: true, encoding: .utf8)
      case "untracked": try "new".write(to: app.appendingPathComponent("untracked"), atomically: true, encoding: .utf8)
      case "commit": try "def".write(to: git.appendingPathComponent("refs/heads/main"), atomically: true, encoding: .utf8)
      default: break
      }
      if change == "bookkeeping" {
        try deployment.promote()
        try deployment.rollback()
      } else {
        #expect(throws: LocalServerFailure.self) { try deployment.promote() }
      }
    }
  }

  @Test func stagingRefusesLinksThatCouldMutateFilesOutsideTheCopy() throws {
    let (_, environment) = try script("exit 0")
    defer { try? FileManager.default.removeItem(at: environment.homeDirectory) }
    let external = environment.homeDirectory.appendingPathComponent("external-ui")
    try FileManager.default.createDirectory(at: external, withIntermediateDirectories: true)
    try FileManager.default.createSymbolicLink(at: environment.appDirectory.appendingPathComponent("ui"), withDestinationURL: external)
    #expect(throws: LocalServerFailure.self) { _ = try LocalUpdateDeployment(environment: environment) }
    #expect(FileManager.default.fileExists(atPath: external.path))
  }

  @Test func launchRecoveryRestoresUnconfirmedPromotionAndOnlyDeletesItsOwnedSibling() throws {
    let (_, environment) = try script("exit 0")
    defer { try? FileManager.default.removeItem(at: environment.homeDirectory) }
    let code = environment.appDirectory.appendingPathComponent("code")
    try "previous".write(to: code, atomically: true, encoding: .utf8)
    var deployment = try LocalUpdateDeployment(environment: environment)
    let staged = deployment.environment.appDirectory
    try "replacement".write(to: staged.appendingPathComponent("code"), atomically: true, encoding: .utf8)
    let unrelated = staged.deletingLastPathComponent().appendingPathComponent(".shepherd-update-unowned")
    try FileManager.default.createDirectory(at: unrelated, withIntermediateDirectories: true)
    try deployment.promote()
    #expect(try String(contentsOf: code, encoding: .utf8) == "replacement")
    #expect(try LocalUpdateDeployment.recover(environment: environment)?.contains("Restored") == true)
    #expect(try String(contentsOf: code, encoding: .utf8) == "previous")
    #expect(!FileManager.default.fileExists(atPath: staged.path))
    #expect(FileManager.default.fileExists(atPath: unrelated.path))
    #expect(!FileManager.default.fileExists(atPath: LocalUpdateDeployment.journalURL(environment).path))
    #expect(try LocalUpdateDeployment.recover(environment: environment) == nil)
  }

  @Test func launchRecoveryCleansCopyingBuildingAndConfirmedJournals() throws {
    for phase in [LocalUpdateDeployment.Phase.copying, .building, .confirmed] {
      let (_, environment) = try script("exit 0")
      defer { try? FileManager.default.removeItem(at: environment.homeDirectory) }
      let code = environment.appDirectory.appendingPathComponent("code")
      try "previous".write(to: code, atomically: true, encoding: .utf8)
      var deployment = try LocalUpdateDeployment(environment: environment)
      let staged = deployment.environment.appDirectory
      try "replacement".write(to: staged.appendingPathComponent("code"), atomically: true, encoding: .utf8)
      if phase == .confirmed {
        try deployment.promote()
        try deployment.confirm()
      } else if phase == .copying {
        let url = LocalUpdateDeployment.journalURL(environment)
        var journal = try JSONDecoder().decode(LocalUpdateDeployment.Journal.self, from: Data(contentsOf: url))
        journal.phase = .copying
        journal.stagedIdentity = nil
        try JSONEncoder().encode(journal).write(to: url, options: .atomic)
      }
      #expect(try LocalUpdateDeployment.recover(environment: environment) != nil)
      #expect(try String(contentsOf: code, encoding: .utf8) == (phase == .confirmed ? "replacement" : "previous"))
      #expect(!FileManager.default.fileExists(atPath: staged.path))
    }
  }

  @Test func launchRecoveryHandlesSwapIntentAndAlreadyRolledBackPromotion() throws {
    for swapped in [false, true] {
      let (_, environment) = try script("exit 0")
      defer { try? FileManager.default.removeItem(at: environment.homeDirectory) }
      var deployment = try LocalUpdateDeployment(environment: environment)
      let url = LocalUpdateDeployment.journalURL(environment)
      var journal = try JSONDecoder().decode(LocalUpdateDeployment.Journal.self, from: Data(contentsOf: url))
      journal.phase = .promoted
      if swapped {
        try deployment.promote()
        try deployment.rollback()
      }
      // Simulate death before swap, or after rollback but before journal update.
      try JSONEncoder().encode(journal).write(to: url, options: .atomic)
      #expect(try LocalUpdateDeployment.recover(environment: environment)?.contains("Restored") == false)
      #expect(!FileManager.default.fileExists(atPath: deployment.environment.appDirectory.path))
      #expect(FileManager.default.fileExists(atPath: environment.appDirectory.path))
    }
  }

  @Test func launchRecoveryRejectsUnownedPathsSymlinksAndReplacedDirectories() throws {
    for invalid in ["outside", "prefix", "symlink", "replaced"] {
      let (_, environment) = try script("exit 0")
      defer { try? FileManager.default.removeItem(at: environment.homeDirectory) }
      let deployment = try LocalUpdateDeployment(environment: environment)
      let url = LocalUpdateDeployment.journalURL(environment)
      let journal = try JSONDecoder().decode(LocalUpdateDeployment.Journal.self, from: Data(contentsOf: url))
      let owned = deployment.environment.appDirectory
      let target: URL
      switch invalid {
      case "outside": target = environment.homeDirectory.appendingPathComponent(".shepherd-update-other")
      case "prefix": target = owned.deletingLastPathComponent().appendingPathComponent("unrelated")
      default: target = owned
      }
      if target == owned { try FileManager.default.moveItem(at: owned, to: owned.appendingPathExtension("saved")) }
      if invalid == "symlink" {
        try FileManager.default.createSymbolicLink(at: target, withDestinationURL: environment.appDirectory)
      } else {
        try FileManager.default.createDirectory(at: target, withIntermediateDirectories: true)
      }
      let invalidJournal = LocalUpdateDeployment.Journal(live: journal.live, staged: target.path,
        phase: journal.phase, originalIdentity: journal.originalIdentity, stagedIdentity: journal.stagedIdentity)
      try JSONEncoder().encode(invalidJournal).write(to: url, options: .atomic)
      #expect(throws: (any Error).self) { try LocalUpdateDeployment.recover(environment: environment) }
      #expect(FileManager.default.fileExists(atPath: target.path))
      #expect(FileManager.default.fileExists(atPath: url.path))
      #expect(FileManager.default.fileExists(atPath: environment.appDirectory.path))
    }
  }

}
#endif
