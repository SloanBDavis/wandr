import Foundation
import WandrCore
import Testing

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

/// Runs `body` against a fresh daemon and always disposes of it.
@MainActor
func withDaemon(env: [String: String] = [:], _ body: (Daemon) async throws -> Void) async throws {
  let d = try await Daemon.start(env: env)
  do {
    try await body(d)
  } catch {
    print("---- daemon output ----\n\(d.output)")
    await d.dispose()
    throw error
  }
  await d.dispose()
}

@MainActor
func runTurn(_ client: WandrClient, _ sessionId: String, _ text: String, attachments: [WandrCore.Attachment] = []) async throws {
  let c = client.chat(sessionId)
  let before = c.turnCount
  await client.sendChat(sessionId, text: text, attachments: attachments)
  try await waitUntil("turn end after \(text)") { c.turnCount > before }
}

@Suite("Chats against the real daemon", .serialized, .timeLimit(.minutes(2)))
@MainActor
struct ChatTests {
  @Test("pair, connect, first send creates the session, the answer streams")
  func firstSendStreams() async throws {
    try await withDaemon { d in
      let (client, creds, rec) = try await pairAndConnect(d)
      #expect(creds.hostName.isEmpty == false)
      let host = try #require(client.host)
      #expect(host.user == "tester")
      let claude = try #require(Agents.find(host, "claude"))
      #expect(claude.available)
      #expect(Agents.catalog(host).contains { $0.id == "codex" })

      // The composer's choices: claude in the project folder, remembered for next time.
      var prefs = DraftPrefs()
      var draft = prefs.choices(host: host, picked: "claude")
      draft.cwd = d.project.path
      #expect(draft.harness == "claude")
      #expect(draft.mode == .default)
      let s = try await client.startChat(draft, text: "hello there")
      prefs.remember(draft)
      #expect(prefs.choices(host: host, picked: nil).cwd == d.project.path)
      #expect(client.starting == nil)
      #expect(client.sessions.first?.id == s.id)
      #expect(s.cwd == d.project.path)

      client.subscribe(s.id)
      let chat = client.chat(s.id)
      try await waitUntil("first turn") { chat.turnCount == 1 }
      #expect(chat.pending.isEmpty)
      guard case .user(let u) = chat.item(chat.ids[0]) else { Issue.record("first item is not the user message"); return }
      #expect(u.text == "hello there")
      let text = try #require(chat.texts.last)
      #expect(!text.isEmpty)
      if case .text(let t) = chat.allItems.last(where: { $0.kind == "text" }) { #expect(t.streaming == false) }
      // It really streamed: deltas arrived and were applied to one item.
      #expect(rec.frames("chat.delta").count > 2)
      #expect(chat.lastTurn?.outcome == "completed")
      // The streamed markdown: a paragraph with bold, a bullet list with inline code.
      let blocks = Markdown.blocks(text)
      #expect(blocks.contains { if case .list(false, let items) = $0 { items.count == 3 } else { false } })
      #expect(blocks.first == .paragraph("Hello! I'm a **fake Claude** used by the wandr test suite."))
      let code = Syntax.tokens("let x = \"hi\" // note", language: "swift")
      #expect(code.map(\.kind).contains(.keyword) && code.map(\.kind).contains(.string) && code.last?.kind == .comment)
      try await waitUntil("idle") { client.session(s.id)?.status == .idle }
      client.stop()
    }
  }

  @Test("permission allow and deny, the attention tracker sees 'needs you' and 'done'")
  func permissions() async throws {
    try await withDaemon { d in
      let (client, _, _) = try await pairAndConnect(d)
      var tracker = AttentionTracker()
      var events: [AttentionTracker.Event] = []
      _ = tracker.update(client.sessions)
      client.onSessions = { events += tracker.update($0) }

      let s = try await client.createSession(CreateSessionParams(kind: .agent, agent: "claude", cwd: d.folder("perm")))
      client.subscribe(s.id)
      let chat = client.chat(s.id)
      try await waitUntil("snapshot") { chat.loaded }

      await client.sendChat(s.id, text: "please run tests")
      try await waitUntil("permission card") { !chat.asks.isEmpty }
      guard case .permission(let p) = chat.item(chat.asks[0]) else { Issue.record("not a permission"); return }
      #expect(p.isPending)
      #expect(p.toolName == "Bash")
      try await waitUntil("needs you in the sidebar") { client.sidebar.needsYou.contains { $0.id == s.id } }
      #expect(events.contains(.needsYou(client.session(s.id)!)) || events.contains { if case .needsYou(let x) = $0 { x.id == s.id } else { false } })

      client.answerPermission(s.id, itemId: p.id, .allow)
      try await waitUntil("turn 1") { chat.turnCount == 1 }
      #expect(chat.asks.isEmpty)
      if case .permission(let done) = chat.item(p.id) { #expect(done.status == "allowed") }
      let bash = try #require(chat.tools("Bash").first)
      #expect(bash.status == .done)
      if case .command(let cmd, _, _, _) = bash.detail { #expect(cmd.contains("npm test")) } else { Issue.record("no command detail") }
      #expect((bash.output ?? "").isEmpty == false)
      // The answer's markdown table renders as a table block.
      let blocks = Markdown.blocks(chat.texts.last ?? "")
      let table = blocks.compactMap { if case .table(let h, _, let rows) = $0 { (h, rows) } else { nil } }.first
      #expect(table?.0 == ["test", "time"])
      #expect(table?.1.count == 3)
      try await waitUntil("finished event") { events.contains { if case .finished(let x) = $0 { x.id == s.id } else { false } } }

      await client.sendChat(s.id, text: "run tests again")
      try await waitUntil("second permission") { !chat.asks.isEmpty }
      let second = chat.asks[0]
      client.answerPermission(s.id, itemId: second, .deny, message: "not now")
      try await waitUntil("turn 2") { chat.turnCount == 2 }
      if case .permission(let denied) = chat.item(second) { #expect(denied.status == "denied") }
      #expect(chat.tools("Bash").last?.status == .denied || chat.tools("Bash").last?.status == .error)
      client.stop()
    }
  }

  @Test("a sub-agent and a background command each stop alone, the other keeps running")
  func stopOneTask() async throws {
    try await withDaemon { d in
      let (client, _, _) = try await pairAndConnect(d)
      let s = try await client.createSession(CreateSessionParams(kind: .agent, agent: "claude", cwd: d.folder("helpers")))
      client.subscribe(s.id)
      let chat = client.chat(s.id)
      try await waitUntil("snapshot") { chat.loaded }
      await client.sendChat(s.id, text: "helpers at work")
      /// The latest state of the tool call whose input has this description.
      let tool: @MainActor (String) -> ToolItem? = { description in
        chat.allItems.compactMap { if case .tool(let t) = $0, t.input?["description"]?.stringValue == description { t } else { nil } }.last
      }
      try await waitUntil("both stoppable") { tool("Watch the logs")?.canStop == true && tool("Watch the sources")?.canStop == true }
      // What the running strip and the composer's Stop warning count: both helpers.
      let agent = try #require(tool("Watch the logs"))
      let command = try #require(tool("Watch the sources"))
      try await waitUntil("both in the background") { Set(chat.backgroundWork.map(\.id)) == [agent.id, command.id] }

      await #expect(throws: (any Error).self) { try await client.stopTask(s.id, itemId: "nothing-here") }
      try await client.stopTask(s.id, itemId: agent.id)
      try await waitUntil("the sub-agent stopped") { tool("Watch the logs")?.status != .running }
      #expect(tool("Watch the sources")?.status == .running)
      try await client.stopTask(s.id, itemId: command.id)
      try await waitUntil("the command stopped") { tool("Watch the sources")?.status != .running }
      #expect(chat.backgroundWork.isEmpty)

      // A command's output as the app shows it: colors kept as runs, other escapes dropped,
      // a carriage return overwriting the line (a progress bar ends as its last frame).
      let runs = Ansi.runs("\u{1b}[1;31mfail\u{1b}[0m ok")
      #expect(runs.map(\.text) == ["fail", " ok"])
      #expect(runs.first?.style.foreground == .palette(1) && runs.first?.style.bold == true)
      #expect(runs.last?.style == .plain)
      #expect(Ansi.plain("\u{1b}]0;title\u{7}10%\r 50%\r100%\n") == "100%\n")
      let colored = Ansi.runs("\u{1b}[38;5;208mx\u{1b}[48:2::0:128:255my")
      #expect(colored.first?.style.foreground == .palette(208))
      #expect(colored.last?.style.background == .rgb(0, 128, 255) && colored.last?.style.foreground == .palette(208))
      #expect(Ansi.rgb(palette: 196) == 0xFF0000)
      client.stop()
    }
  }

  @Test("a question card is answered with an option")
  func question() async throws {
    try await withDaemon { d in
      let (client, _, _) = try await pairAndConnect(d)
      let s = try await client.createSession(CreateSessionParams(kind: .agent, agent: "claude", cwd: d.project.path))
      client.subscribe(s.id)
      let chat = client.chat(s.id)
      await client.sendChat(s.id, text: "ask me something")
      try await waitUntil("question") { !chat.asks.isEmpty }
      guard case .question(let q) = chat.item(chat.asks[0]) else { Issue.record("not a question"); return }
      let first = try #require(q.questions.first)
      let label = try #require(first.options.first?.label)
      client.answerQuestion(s.id, itemId: q.id, answers: [first.question: label])
      try await waitUntil("answered turn") { chat.turnCount == 1 }
      if case .question(let a) = chat.item(q.id) { #expect(a.status == "answered") }
      #expect(chat.texts.last?.contains(label) == true)
      client.stop()
    }
  }

  @Test("every harness: Codex and an ACP agent answer too; tools render as cards")
  func harnesses() async throws {
    try await withDaemon { d in
      let (client, _, _) = try await pairAndConnect(d)
      let host = try #require(client.host)
      #expect(Agents.find(host, "gemini")?.impl == .acp)
      for agent in ["codex", "gemini"] {
        let draft = NewChatChoices(harness: agent, mode: .default, cwd: d.folder("h-\(agent)"))
        let s = try await client.startChat(draft, text: "hello from swift")
        client.subscribe(s.id)
        let chat = client.chat(s.id)
        try await waitUntil("\(agent) turn") { chat.turnCount == 1 }
        #expect(chat.texts.last?.isEmpty == false)
        #expect(client.session(s.id)?.agent == agent)
      }
      // Todos and sub-agents (claude): nested tool calls land under their Task.
      let s = try await client.createSession(CreateSessionParams(kind: .agent, agent: "claude", cwd: d.project.path, permissionMode: .bypassPermissions))
      client.subscribe(s.id)
      let chat = client.chat(s.id)
      try await runTurn(client, s.id, "make a todo list")
      let todo = chat.allItems.compactMap { if case .tool(let t) = $0, case .todos(let list) = t.detail { list } else { nil } }.last
      #expect(todo?.count == 3)
      #expect(todo?.allSatisfy { $0.status == "completed" } == true)
      try await runTurn(client, s.id, "use an agent")
      let task = try #require(chat.tools("Task").first)
      #expect((chat.children[task.id] ?? []).isEmpty == false)
      #expect(!chat.ids.contains(chat.children[task.id]?.first ?? "-"))
      // A diff: edit file creates notes.md, a second edit changes it.
      try await runTurn(client, s.id, "edit file")
      try await runTurn(client, s.id, "edit file")
      let diff = chat.allItems.compactMap { if case .tool(let t) = $0, case .diff(let path, let patch, let added, _) = t.detail { (path, patch, added) } else { nil } }.last
      #expect(diff?.0.hasSuffix("notes.md") == true)
      let lines = UnifiedDiff.lines(diff?.1 ?? "")
      #expect(lines.contains { $0.kind == .added && $0.text == "hello wandr" && $0.newLine != nil })
      #expect(lines.contains { $0.kind == .removed && $0.text == "hello world" })
      // After the first hunk a line that starts with dashes or pluses is a line of the file (an SQL comment).
      let sql = UnifiedDiff.lines("--- a/q.sql\n+++ b/q.sql\n@@ -1,2 +1,2 @@\n--- old note\n+++ new note\n select 1;\n")
      #expect(sql.contains { $0.kind == .removed && $0.text == "-- old note" })
      #expect(sql.contains { $0.kind == .added && $0.text == "++ new note" })
      #expect(sql.filter { $0.kind == .meta }.count == 2)
      // Slash commands for the composer palette.
      let cmds = try await client.commands(s.id)
      #expect(!cmds.isEmpty)
      let groups = SlashCommands.group(cmds, typed: "")
      #expect(groups.reduce(0) { $0 + $1.items.count } == cmds.count)
      // Interrupt a long answer.
      await client.sendChat(s.id, text: "tell me something long")
      try await waitUntil("streaming") { chat.allItems.contains { if case .text(let t) = $0 { t.streaming } else { false } } }
      client.interrupt(s.id)
      try await waitUntil("interrupted") { chat.lastTurn?.outcome == "interrupted" }
      // Mode and model changes reach the session.
      client.setMode(s.id, .plan)
      try await waitUntil("mode") { client.session(s.id)?.permissionMode == .plan }
      client.stop()
    }
  }

  @Test("a side chat forks a chat, belongs to it in the sidebar, and leaves it as it was")
  func sideChat() async throws {
    try await withDaemon { d in
      let (client, _, _) = try await pairAndConnect(d)
      let host = try #require(client.host)
      // The daemon's own names for its agents.
      #expect(Agents.find(host, "claude")?.shortName == "Claude")
      #expect(Agents.monogram("claude", host) == "CC")
      #expect(Agents.monogram("cursor-app", host) == "Cu")
      #expect(Agents.monogram("zed", nil) == "Ze")

      let parent = try await client.createSession(CreateSessionParams(kind: .agent, agent: "claude", cwd: d.folder("side")))
      client.subscribe(parent.id)
      try await runTurn(client, parent.id, "hello there")
      #expect(Agents.canSideChat(try #require(client.session(parent.id))))
      // A chat started after it, so the side chat is not next to its parent by age.
      let other = try await client.createSession(CreateSessionParams(kind: .agent, agent: "claude", cwd: d.folder("side-2")))

      let side = try await client.startSideChat(of: parent.id)
      #expect(side.parentId == parent.id)
      #expect(side.agent == "claude" && side.cwd == parent.cwd)
      client.subscribe(side.id)
      try await runTurn(client, side.id, "what came before")
      #expect(client.chat(side.id).lastResponse?.contains("hello there") == true)
      #expect(client.chat(parent.id).allItems.filter { $0.kind == "user" }.count == 1)

      // Right after its chat, wherever the daemon's order puts it.
      try await waitUntil("the daemon lists all three") { client.sidebar.chats.count == 3 }
      let order = client.sidebar.chats.map(\.id)
      let at = try #require(order.firstIndex(of: parent.id))
      #expect(order[at + 1] == side.id)
      #expect(order.contains(other.id))
      // Without its chat in the list it stands alone.
      try await client.archive(parent.id)
      try await waitUntil("archived with its side chat") { client.session(side.id)?.isArchived == true }
      #expect(!client.sidebar.chats.contains { $0.id == side.id })
      client.stop()
    }
  }

  @Test("every send carries a key, a retry sends the same one, and the queue's messages are accepted")
  func sendKeys() async throws {
    try await withDaemon { d in
      let (client, _, rec) = try await pairAndConnect(d)
      let s = try await client.createSession(CreateSessionParams(kind: .agent, agent: "claude", cwd: d.folder("keys")))
      client.subscribe(s.id)
      try await runTurn(client, s.id, "hello one")
      try await runTurn(client, s.id, "hello two")
      let keys = rec.sentFrames("chat.send").compactMap { $0["key"]?.stringValue }
      #expect(keys.count == 2 && Set(keys).count == 2 && keys.allSatisfy { !$0.isEmpty })

      // A send the daemon refuses stays as a failed bubble; trying again is the same send.
      let gone = try await client.createSession(CreateSessionParams(kind: .agent, agent: "claude", cwd: d.folder("keys-2")))
      try await client.delete(gone.id)
      await client.sendChat(gone.id, text: "anyone there")
      let failed = try #require(client.chat(gone.id).pending.first)
      #expect(failed.status == .failed)
      await client.retrySend(gone.id, localId: failed.localId)
      #expect(client.chat(gone.id).pending.map(\.key) == [failed.key])
      let tries = rec.sentFrames("chat.send").filter { $0["sessionId"]?.stringValue == gone.id }
      #expect(tries.count == 2 && tries.allSatisfy { $0["key"]?.stringValue == failed.key })

      // Taking a queued message back, and sending what waits: the daemon takes both.
      client.unqueue(s.id, itemId: "u_none")
      client.sendQueued(s.id)
      try await runTurn(client, s.id, "hello three")
      #expect(rec.sentFrames("chat.unqueue").first?["itemId"]?.stringValue == "u_none")
      #expect(rec.sentFrames("chat.sendQueued").first?["sessionId"]?.stringValue == s.id)
      #expect(!rec.frames("error").contains { $0["message"]?.stringValue?.contains(s.id) == true })
      client.stop()
    }
  }

  @Test("images: send a photo, fetch it with the token, thumbnails, cache")
  func images() async throws {
    try await withDaemon { d in
      let (client, creds, _) = try await pairAndConnect(d)
      let s = try await client.createSession(CreateSessionParams(kind: .agent, agent: "claude", cwd: d.project.path))
      client.subscribe(s.id)
      let chat = client.chat(s.id)
      try await runTurn(client, s.id, "what is this", attachments: [WandrCore.Attachment(mediaType: "image/png", name: "dot.png", data: tinyPNG)])
      guard case .user(let u) = chat.allItems.first(where: { $0.kind == "user" }) else { Issue.record("no user item"); return }
      let ref = try #require(u.images?.first)
      #expect(ref.mediaType == "image/png")
      #expect(chat.texts.last?.contains("image") == true)

      let loader = ImageLoader(credentials: creds)
      let bytes = try await loader.data(sessionId: s.id, imageId: ref.id)
      #expect(Array(bytes.prefix(4)) == [0x89, 0x50, 0x4E, 0x47])
      _ = try await loader.data(sessionId: s.id, imageId: ref.id)
      #expect(await loader.cachedCount() == 1)
      let thumb = try await loader.data(sessionId: s.id, imageId: ref.id, width: 64)
      #expect(!thumb.isEmpty)
      // Without the token: refused. (A fresh ephemeral session: URLSession.shared
      // would answer from its cache, since the daemon marks images immutable.)
      let (_, res) = try await URLSession(configuration: .ephemeral).data(from: loader.url(sessionId: s.id, imageId: ref.id))
      #expect((res as? HTTPURLResponse)?.statusCode == 401)

      // An agent tool result with an image (a Read of a screenshot).
      try await runTurn(client, s.id, "take a screenshot")
      let read = chat.allItems.compactMap { if case .tool(let t) = $0, let i = t.images?.first { i } else { nil } }.first
      let shot = try #require(read)
      let shotBytes = try await loader.data(sessionId: s.id, imageId: shot.id)
      #expect(Array(shotBytes.prefix(4)) == [0x89, 0x50, 0x4E, 0x47])
      client.stop()
    }
  }
}
