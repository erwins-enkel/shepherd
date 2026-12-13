import Foundation
import SwiftUI
import XCTest
@testable import ShepherdAppCore
import ShepherdKit
@testable import ShepherdIOS

@MainActor
final class IOSChatTests: XCTestCase {
    private let empty = SessionMessages(messages: [], awaitingInput: false, pendingQuestion: nil)
    private struct Failure: Error {}

    func testPollUsesWorkingAndRestingCadenceAndStopsWhenNotCurrent() async {
        for running in [true, false] {
            let model = IOSChatModel()
            var current = true
            var reads = 0
            var delays: [Int] = []
            await model.poll(fetch: { reads += 1; return self.empty }, running: { running }, isCurrent: { current },
                wait: { seconds in delays.append(seconds); current = false })
            XCTAssertEqual(reads, 1)
            XCTAssertEqual(delays, [running ? 2 : 8])
            XCTAssertNotNil(model.data)
            await model.poll(fetch: { reads += 1; return self.empty }, running: { running }, isCurrent: { false })
            XCTAssertEqual(reads, 1)
        }
    }

    func testLateSelectionAndCancelledResponsesAreDiscarded() async {
        let model = IOSChatModel()
        var current = true
        await model.poll(fetch: { current = false; return self.empty }, running: { true }, isCurrent: { current })
        XCTAssertNil(model.data)

        var response: CheckedContinuation<SessionMessages, Never>?
        let task = Task {
            await model.poll(fetch: { await withCheckedContinuation { response = $0 } }, running: { true }, isCurrent: { true })
        }
        await until { response != nil }
        task.cancel()
        response?.resume(returning: empty)
        await task.value
        XCTAssertNil(model.data)
        XCTAssertFalse(model.loadFailed)
    }

    func testPollingRecoversFromFailureAndRetainsPreviousConversation() async {
        let model = IOSChatModel()
        var current = true
        var reads = 0
        await model.poll(fetch: {
            reads += 1
            if reads == 1 { throw Failure() }
            return self.empty
        }, running: { false }, isCurrent: { current }, wait: { _ in
            if reads == 1 { XCTAssertTrue(model.loadFailed) }
            else { current = false }
        })
        XCTAssertEqual(reads, 2)
        XCTAssertFalse(model.loadFailed)
        XCTAssertNotNil(model.data)
        current = true
        await model.poll(fetch: { throw Failure() }, running: { false }, isCurrent: { current }, wait: { _ in current = false })
        XCTAssertTrue(model.loadFailed)
        XCTAssertNotNil(model.data)
    }

    func testFailedSendKeepsDraftAndSuccessEchoSettlesPermanently() async {
        let model = IOSChatModel()
        model.draft = "  Bitte prüfen\nund testen  "
        await model.send(isCurrent: { true }, reply: { _ in throw Failure() })
        XCTAssertEqual(model.draft, "  Bitte prüfen\nund testen  ")
        XCTAssertTrue(model.sendFailed)
        XCTAssertFalse(model.sending)
        XCTAssertTrue(model.pending.isEmpty)
        var sent: [String] = []
        await model.send(isCurrent: { true }, reply: { sent.append($0) }, now: { 100_000 })
        XCTAssertEqual(sent, ["Bitte prüfen\nund testen"])
        XCTAssertEqual(model.waiting.count, 1)
        XCTAssertEqual(model.draft, "")
        XCTAssertFalse(model.sendFailed)
        var current = true
        await model.poll(fetch: {
            .init(messages: [.init(role: .init(value1: .user), text: "<pasted_content id=\"a\">\nBitte prüfen\nund testen\n</pasted_content>", ts: 101_000)],
                awaitingInput: false, pendingQuestion: nil)
        }, running: { false }, isCurrent: { current }, wait: { _ in current = false })
        XCTAssertTrue(model.waiting.isEmpty)
        current = true
        await model.poll(fetch: { self.empty }, running: { false }, isCurrent: { current }, wait: { _ in current = false })
        XCTAssertTrue(model.waiting.isEmpty)
    }

    func testUnmatchedEchoStaysAboveTheReplyItGot() async {
        let model = IOSChatModel()
        model.draft = "first"
        await model.send(isCurrent: { true }, reply: { _ in }, now: { 1 })
        XCTAssertNil(model.pending.first?.after, "no transcript loaded yet")
        var current = true
        let earlier = SessionMessages(messages: [.init(role: .init(value1: .assistant), text: "Hallo", ts: 50_000)],
            awaitingInput: false, pendingQuestion: nil)
        await model.poll(fetch: { earlier }, running: { false }, isCurrent: { current }, wait: { _ in current = false })
        // The device clock is minutes behind the server; the anchor is the transcript stamp.
        model.draft = "Bitte prüfen"
        await model.send(isCurrent: { true }, reply: { _ in }, now: { 1_000 })
        XCTAssertEqual(model.pending.last?.after, 50_000)
        current = true
        await model.poll(fetch: {
            .init(messages: [
                .init(role: .init(value1: .assistant), text: "Hallo", ts: 50_000),
                .init(role: .init(value1: .user), text: "Bitte prüfen (anders geloggt)", ts: 60_000),
                .init(role: .init(value1: .assistant), text: "Geprüft.", ts: 61_000),
            ], awaitingInput: false, pendingQuestion: nil)
        }, running: { false }, isCurrent: { current }, wait: { _ in current = false })
        let slots = ChatTimeline.waitingSlots(model.rows, model.waiting)
        XCTAssertEqual(slots.before.map { $0.map(\.text) }, [[], ["Bitte prüfen"], []])
        XCTAssertEqual(slots.tail.map(\.text), ["first"])
    }

    func testSendingLocksComposerAndReadOnlyNeverReplies() async {
        let model = IOSChatModel()
        model.draft = "go"
        var replies = 0
        await model.send(isCurrent: { false }, reply: { _ in replies += 1 })
        XCTAssertEqual(replies, 0)
        var response: CheckedContinuation<Void, Never>?
        let task = Task {
            await model.send(isCurrent: { true }, reply: { _ in
                replies += 1
                await withCheckedContinuation { response = $0 }
            })
        }
        await until { model.sending && response != nil }
        XCTAssertFalse(model.canSend)
        await model.send(isCurrent: { true }, reply: { _ in replies += 1 })
        XCTAssertEqual(replies, 1)
        response?.resume()
        await task.value
        XCTAssertFalse(model.sending)
    }

    func testImagesWaitForUploadAndFailedRepliesKeepTheMachinePaths() async {
        let model = IOSChatModel()
        var uploadFails = true
        let attachments = AttachmentModel(upload: { _, _ in
            if uploadFails { throw Failure() }
            return "/remote/worktree/image.png"
        })
        model.attachments = attachments
        let stamp = attachments.beginImport()!
        model.draft = "Look at this"
        XCTAssertFalse(model.canSend)
        attachments.finishImport(.init(name: "image.png", data: Data([1, 2])), error: nil, generation: stamp)
        await attachments.settled()
        XCTAssertTrue(attachments.hasFailedUploads)
        XCTAssertFalse(model.canSend)
        uploadFails = false
        attachments.retryFailed()
        await attachments.settled()
        XCTAssertTrue(model.canSend)
        await model.send(isCurrent: { true }, reply: { _ in throw Failure() })
        XCTAssertEqual(model.draft, "Look at this")
        XCTAssertEqual(attachments.rows.first?.path, "/remote/worktree/image.png")
        var sent = ""
        await model.send(isCurrent: { true }, reply: { sent = $0 })
        XCTAssertEqual(sent, "/remote/worktree/image.png\nLook at this")
        XCTAssertTrue(attachments.rows.isEmpty)
        XCTAssertEqual(model.draft, "")
        attachments.teardown()
    }

    func testImageOnlyReplyAndLateReplyRetainAttachments() async {
        let model = IOSChatModel()
        let attachments = AttachmentModel(upload: { _, _ in "/remote/image.png" })
        model.attachments = attachments
        attachments.addFiles([.init(name: "image.png", data: Data([1]))])
        await attachments.settled()
        XCTAssertTrue(model.canSend)
        // Leaving the session mid-send replaces its attachments; the late reply keeps the new ones.
        let fresh = AttachmentModel(upload: { _, _ in "/remote/next.png" })
        await model.send(isCurrent: { true }, reply: { text in
            XCTAssertEqual(text, "/remote/image.png")
            attachments.teardown()
            model.attachments = fresh
            fresh.addFiles([.init(name: "next.png", data: Data([2]))])
        })
        await fresh.settled()
        XCTAssertEqual(fresh.rows.map(\.path), ["/remote/next.png"])
        XCTAssertEqual(model.waiting.count, 1)
        fresh.teardown()
    }

    /// A→B→A (#4321): each session keeps its own chat, and a late success settles in A only,
    /// clearing the sent text but not words typed after it.
    func testLateSendSuccessStaysInItsSessionAndKeepsNewInput() async {
        let keyA = IOSChatModel.key(profile: "p", host: nil, session: "late-success-a")
        let keyB = IOSChatModel.key(profile: "p", host: nil, session: "late-success-b")
        let a = IOSChatModel.model(for: keyA)
        a.draft = "für A"
        var response: CheckedContinuation<Void, Never>?
        let task = Task { await a.send(isCurrent: { true }, reply: { _ in await withCheckedContinuation { response = $0 } }) }
        await until { response != nil }
        IOSChatModel.release(keyA)
        let b = IOSChatModel.model(for: keyB)
        b.draft = "für B"
        XCTAssertFalse(b === a)
        XCTAssertTrue(IOSChatModel.model(for: keyA) === a)
        XCTAssertTrue(a.sending)
        response?.resume()
        await task.value
        XCTAssertEqual(a.draft, "")
        XCTAssertEqual(a.waiting.map(\.text), ["für A"])
        XCTAssertEqual(b.draft, "für B")
        XCTAssertTrue(b.waiting.isEmpty)
        XCTAssertFalse(b.sendFailed)

        a.draft = "erste"
        response = nil
        let second = Task { await a.send(isCurrent: { true }, reply: { _ in await withCheckedContinuation { response = $0 } }) }
        await until { response != nil }
        a.draft = "neue Eingabe"
        response?.resume()
        await second.value
        XCTAssertEqual(a.draft, "neue Eingabe")
        a.draft = ""; b.draft = ""
        IOSChatModel.release(keyA); IOSChatModel.release(keyB)
        XCTAssertFalse(IOSChatModel.model(for: keyA) === a)
        IOSChatModel.release(keyA)
    }

    /// A late failure restores A's text and error; the session now on screen shows neither.
    func testLateSendFailureRestoresDraftAndErrorInItsSession() async {
        let keyA = IOSChatModel.key(profile: "p", host: "machine", session: "late-failure-a")
        let keyB = IOSChatModel.key(profile: "p", host: "machine", session: "late-failure-b")
        let a = IOSChatModel.model(for: keyA)
        a.draft = "bitte prüfen"
        var response: CheckedContinuation<Void, Never>?
        let task = Task {
            await a.send(isCurrent: { true }, reply: { _ in
                await withCheckedContinuation { response = $0 }
                throw Failure()
            })
        }
        await until { response != nil }
        IOSChatModel.release(keyA)
        let b = IOSChatModel.model(for: keyB)
        response?.resume()
        await task.value
        IOSChatModel.release(keyA)
        XCTAssertTrue(IOSChatModel.model(for: keyA) === a)
        XCTAssertEqual(a.draft, "bitte prüfen")
        XCTAssertTrue(a.sendFailed)
        XCTAssertTrue(a.pending.isEmpty)
        XCTAssertFalse(b.sendFailed)
        XCTAssertEqual(b.draft, "")
        XCTAssertTrue(b.pending.isEmpty)
        IOSChatModel.release(keyB)
    }

    /// A saved steer (#4337) shows at once, leaves the draft alone and settles on the
    /// server's echo without doubling.
    func testSteerEchoesAtOnceAndSettlesOnServerEcho() async {
        let model = IOSChatModel()
        model.draft = "mein Entwurf"
        var response: CheckedContinuation<Bool, Never>?
        let task = Task { await model.echoSteer("Bitte rebasen", now: { 100_000 }) { await withCheckedContinuation { response = $0 } } }
        await until { response != nil }
        XCTAssertEqual(model.waiting.map(\.text), ["Bitte rebasen"])
        XCTAssertEqual(model.steersInFlight, 1)
        response?.resume(returning: true)
        let sent = await task.value
        XCTAssertTrue(sent)
        XCTAssertEqual(model.draft, "mein Entwurf")
        XCTAssertFalse(model.steerFailed)
        var current = true
        await model.poll(fetch: {
            .init(messages: [.init(role: .init(value1: .user), text: "Bitte rebasen", ts: 101_000)],
                awaitingInput: false, pendingQuestion: nil)
        }, running: { false }, isCurrent: { current }, wait: { _ in current = false })
        XCTAssertTrue(model.waiting.isEmpty)
        XCTAssertEqual(model.rows.count, 1)
        let blank = await model.echoSteer("  ") { XCTFail("blank steers never send"); return true }
        XCTAssertFalse(blank)
    }

    /// A failed steer drops its echo and says so; the next attempt clears the error.
    func testFailedSteerDropsItsEchoAndShowsTheError() async {
        let model = IOSChatModel()
        let failed = await model.echoSteer("Fix CI") { false }
        XCTAssertFalse(failed)
        XCTAssertTrue(model.pending.isEmpty)
        XCTAssertTrue(model.steerFailed)
        XCTAssertEqual(model.steersInFlight, 0)
        let retried = await model.echoSteer("Fix CI") { true }
        XCTAssertTrue(retried)
        XCTAssertFalse(model.steerFailed)
        XCTAssertEqual(model.waiting.map(\.text), ["Fix CI"])
    }

    /// A→B: a steer still in flight keeps A's chat, and its failure stays in A.
    func testSteerInFlightStaysInItsSessionAcrossASwitch() async {
        let keyA = IOSChatModel.key(profile: "p", host: nil, session: "steer-a")
        let keyB = IOSChatModel.key(profile: "p", host: nil, session: "steer-b")
        let a = IOSChatModel.model(for: keyA)
        var response: CheckedContinuation<Bool, Never>?
        let task = Task { await a.echoSteer("weiter") { await withCheckedContinuation { response = $0 } } }
        await until { response != nil }
        IOSChatModel.release(keyA)
        XCTAssertTrue(IOSChatModel.model(for: keyA) === a)
        let b = IOSChatModel.model(for: keyB)
        XCTAssertTrue(b.waiting.isEmpty)
        response?.resume(returning: false)
        _ = await task.value
        IOSChatModel.release(keyA)
        XCTAssertTrue(IOSChatModel.model(for: keyA) === a)
        XCTAssertTrue(a.steerFailed)
        XCTAssertTrue(a.pending.isEmpty)
        XCTAssertFalse(b.steerFailed)
        a.draft = "x"
        await a.send(isCurrent: { true }, reply: { _ in })
        XCTAssertFalse(a.steerFailed)
        IOSChatModel.release(keyB)
    }

    func testRemoteQuestionsArePolledAndLateMachineResponsesAreDiscarded() async {
        let model = IOSChatModel()
        let ask = PendingAsk(toolUseId: "remote-question", questions: [])
        var current = true
        await model.poll(fetch: { self.empty }, running: { false }, isCurrent: { current },
            fetchAsks: { [ask] }, wait: { _ in current = false })
        XCTAssertEqual(model.asks.map(\.toolUseId), ["remote-question"])
        current = true
        await model.poll(fetch: { self.empty }, running: { false }, isCurrent: { current },
            fetchAsks: { current = false; return [] })
        XCTAssertEqual(model.asks.map(\.toolUseId), ["remote-question"])
        current = true
        await model.poll(fetch: { self.empty }, running: { false }, isCurrent: { current },
            fetchAsks: { [] }, wait: { _ in current = false })
        XCTAssertTrue(model.asks.isEmpty)
    }

    func testChatIsFirstDefaultAndMarkdownKeepsBlockStructure() {
        XCTAssertEqual(IOSSessionDetailTab.allCases.first, .chat)
        let session = PreviewData.session()
        let terminal = IOSTerminalPresentation(session: TerminalSessionModel(sessionID: session.id, reply: { _ in },
            makeAttachment: { _, _ in fatalError("Chat must not attach a PTY") }), reply: { _ in })
        let detail = IOSSessionDetailContent(session: session, model: DetailModel(loaders: .stubbed()), terminal: terminal,
            allowsInput: false, fontSize: .constant(12), surface: EmptyView())
        XCTAssertEqual(detail.tab, .chat)
        let blocks = IOSPlanMarkdownView.blocks("## Ergebnis\n\nAlles **bereit**.\n\n- Erst `swift build`\n- Dann testen")
        XCTAssertTrue(blocks.contains { $0.heading })
        XCTAssertEqual(blocks.filter { $0.marker == "•" }.count, 2)
        XCTAssertGreaterThanOrEqual(blocks.count, 4)
    }

    // MARK: - Task references (#4283)

    func testChatBlocksLinkKnownTaskReferencesOutsideCode() {
        let live = ["TASK-31": "s31"]
        let linked = IOSPlanMarkdownView.blocks("- Siehe TASK-31 und TASK-99\n- `TASK-31` bleibt Code\n\n```\nTASK-31\n```")
            .map { SessionDesigLinks.linkify($0.text, live: live) }
        let ids = linked.map { text in text.runs.compactMap { $0.link.flatMap(SessionDesigLinks.sessionID) } }
        XCTAssertEqual(ids.first, ["s31"])
        XCTAssertEqual(ids.dropFirst().flatMap { $0 }, [])
        XCTAssertEqual(IOSChatMarkdown(source: "TASK-31").sessionDesigs, [:])
    }

    // MARK: - Show in Chat (#3879)

    private func messages(toolUseIDs: [String]) -> SessionMessages {
        .init(messages: [.init(role: .init(value1: .assistant), text: "Fertig.", ts: 90_000)], awaitingInput: false,
            pendingQuestion: nil, tools: toolUseIDs.enumerated().map { index, id in
                .init(ts: 80_000 + index, tool: "Artifact", summary: "publish", status: .init(known: .ok), toolUseId: id)
            })
    }

    func testShowInChatTargetsTheLoadedCallAndExpandsItsRow() {
        let model = IOSChatModel()
        model.data = messages(toolUseIDs: ["toolu_1", "toolu_2"])
        model.requestReveal("toolu_2")
        let target = try? XCTUnwrap(model.revealTarget)
        XCTAssertEqual(target?.toolUseID, "toolu_2")
        let row = model.rows.first { $0.calls.contains { $0.toolUseId == "toolu_2" } }
        XCTAssertEqual(target?.rowID, row?.id)
        XCTAssertTrue(model.expandedRows.contains(row?.id ?? ""))
        XCTAssertFalse(model.revealMissing)
        // A second tap on the same call is a new request, so the Chat scrolls again.
        model.requestReveal("toolu_2")
        XCTAssertNotEqual(model.revealTarget, target)
    }

    func testShowInChatWaitsForOneLoadThenSaysTheCallIsMissing() async {
        let model = IOSChatModel()
        // Requested before the Chat ever loaded: the first load finds it.
        model.requestReveal("toolu_9")
        XCTAssertNil(model.revealTarget); XCTAssertFalse(model.revealMissing)
        var current = true
        await model.poll(fetch: { self.messages(toolUseIDs: ["toolu_9"]) }, running: { false }, isCurrent: { current },
            wait: { _ in current = false })
        XCTAssertEqual(model.revealTarget?.toolUseID, "toolu_9")
        // Not in the loaded window: the next load decides, then the hint shows.
        model.requestReveal("toolu_old")
        XCTAssertNil(model.revealTarget); XCTAssertFalse(model.revealMissing)
        current = true
        await model.poll(fetch: { self.messages(toolUseIDs: ["toolu_9"]) }, running: { false }, isCurrent: { current },
            wait: { _ in current = false })
        XCTAssertNil(model.revealTarget)
        XCTAssertTrue(model.revealMissing)
        // An artifact without a recorded call says so at once.
        model.requestReveal(nil)
        XCTAssertTrue(model.revealMissing)
        model.clearReveal()
        XCTAssertFalse(model.revealMissing)
    }

    func testRenderChatFixture() throws {
        let model = IOSChatModel()
        model.data = .init(messages: [
            .init(role: .init(value1: .user), text: "Bitte zeig mir den Stand und die nächsten Schritte.", ts: 60_000),
            .init(role: .init(value1: .user), text: "Prüfe den Build vor dem nächsten Schritt.", ts: 70_000, steer: "review"),
            .init(role: .init(value1: .assistant), text: "## Chat ist bereit\n\nDie Unterhaltung ist jetzt **lesbar** und bleibt aktuell.\n\n- Markdown mit Überschriften und Listen\n- Tool-Aufrufe sind zusammengefasst\n- Mit `swift test` geprüft\n\nDu kannst unten schreiben oder die Nachricht diktieren.", ts: 90_000),
            .init(role: .init(value1: .user), text: "<task-notification><summary>Build erfolgreich abgeschlossen</summary></task-notification>", ts: 91_000),
        ], awaitingInput: true, pendingQuestion: nil, tools: [
            .init(ts: 80_000, tool: "Read", summary: "SessionDetailView.swift", status: .init(known: .ok)),
            .init(ts: 81_000, tool: "Bash", summary: "swift test", status: .init(known: .ok)),
        ])
        let session = PreviewData.session(name: "Chat in der iOS-App", prompt: "Mobile Chat-Parität")
        let terminal = IOSTerminalPresentation(session: TerminalSessionModel(sessionID: session.id, reply: { _ in },
            makeAttachment: { _, _ in fatalError("Fixture has no PTY") }), reply: { _ in })
        let directory = URL(fileURLWithPath: "/private/tmp/claude-501/-Users-kai-osthoff-githubrepos--shepherd-worktrees-shepherd-chat-modus-ios-fehlt/19db759e-efd2-4960-a6a6-d7e619d88b27/scratchpad/renders")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let content = IOSSessionDetailContent(session: session, model: DetailModel(loaders: .stubbed()), terminal: terminal,
            allowsInput: true, fontSize: .constant(12), surface: EmptyView(), selectableText: false,
            chatSurface: AnyView(IOSChatContent(model: model, allowsInput: true, fixture: true)))
            .frame(width: 390, height: 844).preferredColorScheme(.dark)
        let renderer = ImageRenderer(content: content)
        renderer.scale = 2
        let png = try XCTUnwrap(renderer.uiImage?.pngData())
        try png.write(to: directory.appendingPathComponent("ios-session-chat.png"))
        XCTAssertGreaterThan(png.count, 10_000)
    }

    private func until(_ condition: () -> Bool) async {
        let deadline = ContinuousClock.now + .seconds(15)
        while !condition(), ContinuousClock.now < deadline { await Task.yield() }
        XCTAssertTrue(condition())
    }
}
