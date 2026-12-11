import XCTest

#if os(iOS)
  import UIKit
#endif

/// Drives the app against a real wandr daemon with the scripted fake
/// agents (CI starts it: see .github/workflows/apple.yml). Every main screen is
/// captured as a screenshot attachment that the workflow exports.
///
/// Environment (passed by xcodebuild as TEST_RUNNER_PC_UITEST_*):
///   PC_UITEST_DAEMON  the daemon's URL, e.g. http://127.0.0.1:7777
///   PC_UITEST_CODE    a reusable pairing code (WANDR_PAIR_CODE)
@MainActor
final class WandrUITests: XCTestCase {
  private var app: XCUIApplication!

  private var env: [String: String] { ProcessInfo.processInfo.environment }
  private var daemon: String { env["PC_UITEST_DAEMON"] ?? "http://127.0.0.1:7777" }
  private var code: String { env["PC_UITEST_CODE"] ?? "UITEST-PAIR-01" }
  /// The daemon's WANDR_HOME. The Mac app finds the daemon there and
  /// connects by itself, as it does with `~/.wandr` for a real user.
  private var stateHome: String? { env["PC_UITEST_HOME"] }

  // MARK: helpers

  private func el(_ id: String) -> XCUIElement {
    app.descendants(matching: .any).matching(identifier: id).firstMatch
  }

  private func press(_ e: XCUIElement) {
    #if os(iOS)
      e.tap()
    #else
      e.click()
    #endif
  }

  @discardableResult
  private func wait(_ id: String, _ timeout: TimeInterval = 20, file: StaticString = #filePath, line: UInt = #line) -> XCUIElement {
    let e = el(id)
    XCTAssertTrue(e.waitForExistence(timeout: timeout), "missing \(id)", file: file, line: line)
    return e
  }

  private func shot(_ name: String) {
    #if os(iOS)
      let platform = "ios"
    #else
      let platform = "macos"
    #endif
    let a = XCTAttachment(screenshot: app.screenshot())
    a.name = "\(platform)-\(name)"
    a.lifetime = .keepAlways
    add(a)
  }

  private func launch(reset: Bool = true) {
    continueAfterFailure = false
    app = XCUIApplication()
    // -PCResetState also makes the Mac workspace ignore the layout the
    // system restores per window, so each test starts in a new chat.
    app.launchArguments = reset ? ["-PCResetState"] : []
    if let stateHome { app.launchEnvironment["WANDR_HOME"] = stateHome }
    // The tests run their own daemon; the Mac app must not start its bundled one.
    app.launchEnvironment["PC_NO_AUTOSTART"] = "1"
    app.launch()
  }

  private func type(_ id: String, _ text: String) {
    let e = wait(id)
    press(e)
    #if os(iOS)
      // The keyboard can take a moment; tap again if the field did not take focus.
      if !app.keyboards.firstMatch.waitForExistence(timeout: 3) { press(e) }
      _ = app.keyboards.firstMatch.waitForExistence(timeout: 5)
    #endif
    e.typeText(text)
  }

  /// iPhone: pairs by typing the address and code, as a user without a camera
  /// would. Mac: the app connects to the daemon on this Mac by itself.
  private func pair() {
    #if os(macOS)
      if stateHome != nil {
        wait("composer-input", 30)
        return
      }
    #endif
    wait("pair-address")
    shot("01-pairing")
    type("pair-address", daemon)
    type("pair-code", code)
    press(el("pair-submit"))
    wait("composer-input", 30)
  }

  private func send(_ text: String) {
    type("composer-input", text)
    press(el("composer-send"))
  }

  /// Transcript text containing `text` (iOS puts it in the label, macOS in the value).
  private func said(_ text: String) -> XCUIElement {
    app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@ OR value CONTAINS %@", text, text)).firstMatch
  }

  /// A menu entry: by identifier, else (macOS sometimes drops identifiers of
  /// entries inside a menu Section) by its label or title, whatever kind of
  /// element the menu is drawn with.
  /// Opens the menu `menuId` and chooses `title`.
  private func choose(_ title: String, id: String, inMenu menuId: String) {
    press(wait(menuId))
    let entry = menuEntry(id, title)
    XCTAssertTrue(entry.waitForExistence(timeout: 5), "missing \(title) in \(menuId)")
    press(entry)
  }

  private func menuEntry(_ id: String, _ title: String) -> XCUIElement {
    let byId = el(id)
    if byId.waitForExistence(timeout: 2) { return byId }
    return app.descendants(matching: .any)
      .matching(NSPredicate(format: "label == %@ OR title == %@", title, title)).firstMatch
  }

  private func dismissMenu() {
    #if os(iOS)
      app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.15)).tap()
    #else
      app.typeKey(.escape, modifierFlags: [])
    #endif
  }

  // MARK: tests

  #if os(iOS)
  func test01PairAndFirstChat() throws {
    launch()
    pair()
    wait("new-chat-empty")
    shot("02-new-chat")

    // The pickers are native menus.
    press(wait("picker-harness"))
    XCTAssertTrue(app.buttons["Codex"].waitForExistence(timeout: 5) || app.menuItems["Codex"].waitForExistence(timeout: 1))
    shot("03-harness-picker")
    dismissMenu()
    press(wait("picker-mode"))
    shot("04-mode-picker")
    dismissMenu()

    send("hello there")
    wait("chat-item-user")
    wait("chat-item-text")
    wait("chat-item-turn", 30)
    shot("05-chat-streamed")
  }

  func test02PermissionToolsAndQuestion() throws {
    launch()
    pair()
    send("please run tests")
    let card = wait("chat-item-permission", 30)
    XCTAssertTrue(wait("permission-allow").exists)
    shot("06-permission")
    press(el("permission-allow"))
    wait("markdown-table", 30)
    wait("chat-item-tool")
    shot("07-tool-card-and-table")
    _ = card

    send("edit file")
    wait("permission-allow", 30)
    shot("08-permission-diff")
    press(el("permission-allow"))
    wait("diff-view", 30)
    shot("09-diff")

    send("ask me something")
    wait("question-option", 30)
    shot("10-question")
    // The card can still be scrolling into view: a click then misses the
    // option. Click until Submit is enabled (an option is chosen).
    let submit = wait("question-submit")
    for _ in 0..<5 where !submit.isEnabled {
      press(el("question-option"))
      sleep(1)
    }
    XCTAssertTrue(submit.isEnabled, "no option chosen")
    press(submit)
    wait("question-answer", 30)
  }

  func test03SidebarSearchAndArchive() throws {
    launch()
    pair()
    send("hello, remember the word pelican")
    wait("chat-item-turn", 30)
    #if os(iOS)
      // Back to the sidebar (the collapsed split view's first column).
      press(app.navigationBars.buttons.firstMatch)
    #endif
    wait("sidebar")
    wait("session-row")
    shot("11-sidebar")
    let search = app.searchFields.firstMatch
    XCTAssertTrue(search.waitForExistence(timeout: 10))
    press(search)
    search.typeText("pelican")
    wait("search-result", 30)
    shot("12-search")
  }

  func test04ImageViewer() throws {
    launch()
    pair()
    send("take a screenshot")
    let image = wait("chat-image", 30)
    shot("13-chat-with-image")
    press(image)
    wait("image-viewer")
    shot("14-image-viewer")
    // Copy puts the image itself on the clipboard (the simulator's, which this runner shares;
    // hasImages does not ask to paste).
    UIPasteboard.general.items = []
    press(wait("image-viewer-copy"))
    let copied = XCTNSPredicateExpectation(
      predicate: NSPredicate { _, _ in UIPasteboard.general.hasImages }, object: nil)
    XCTAssertEqual(XCTWaiter.wait(for: [copied], timeout: 10), .completed, "Copy did not put the image on the clipboard")
    press(wait("image-viewer-close"))
  }

  func test05Terminal() throws {
    launch()
    pair()
    press(wait("picker-harness"))
    let terminal = el("picker-terminal")
    XCTAssertTrue(terminal.waitForExistence(timeout: 5))
    press(terminal)
    let view = wait("terminal-view", 30)
    press(view)
    app.typeText("echo wandr-$((40+2))\r")
    sleep(2)
    shot("15-terminal")
  }

  /// The thinking level, in the model chip's menu: chosen before the first message, changed in the
  /// chat; the fake agent answers "thinking level" with the level it has.
  func test08ThinkingLevel() throws {
    #if os(macOS)
      // The model menu opens and lists the levels (checked by screenshot), but
      // on macOS 27 XCTest cannot reach the items of a SwiftUI menu with
      // sections: not by identifier, title or type-to-select. Covered by the
      // iOS run, the Core end-to-end tests and the web e2e tests.
      throw XCTSkip("XCTest cannot select items in this macOS menu")
    #endif
    launch()
    pair()
    choose("Max", id: "effort-max", inMenu: "picker-model")
    // One chip: "Sonnet Fake · Max".
    let chip = el("picker-model")
    // iOS puts a menu button's text in its label, macOS in its title.
    XCTAssertTrue((chip.label + chip.title).contains("Max"), "chip: \(chip.label) \(chip.title)")
    shot("19-thinking-level")
    send("what is your thinking level")
    wait("chat-item-turn", 30)
    let saidMax = said("Thinking level: max")
    XCTAssertTrue(saidMax.waitForExistence(timeout: 10), "the agent did not get max")

    choose("Low", id: "effort-low", inMenu: "picker-model")
    send("thinking level again")
    let saidLow = said("Thinking level: low")
    XCTAssertTrue(saidLow.waitForExistence(timeout: 30), "the change did not reach the agent")
  }

  /// A sub-agent at work: named above the composer, a compact card in the chat, and a
  /// sheet that shows its steps.
  func test10Subagent() throws {
    launch()
    pair()
    send("slow agent please")
    let chip = wait("running-chip", 30)
    shot("22-subagent-running")
    // A slow simulator can see it finish before the tap: then its card, which stays, opens the same view.
    press(chip.exists ? chip : wait("task-open"))
    wait("watch-sheet")
    XCTAssertTrue(said("List the files and report back.").waitForExistence(timeout: 10), "no brief in the sheet")
    shot("23-subagent-sheet")
    press(wait("watch-close"))
    wait("chat-item-turn", 30)
  }

  /// A Mermaid diagram in an answer: drawn (its Source button shows only once it is), its
  /// source a tap away; one Mermaid cannot read says so and shows its text.
  func test11Diagram() throws {
    launch()
    pair()
    send("draw a diagram")
    wait("diagram-block", 30)
    let source = wait("diagram-source", 30)
    XCTAssertTrue(said("This diagram could not be drawn.").waitForExistence(timeout: 10), "no note on the broken one")
    shot("24-diagram")
    press(source)
    XCTAssertTrue(
      source.waitForLabel("Diagram", timeout: 5), "Source did not switch to the source (\(source.label))")
  }

  /// Antigravity's plan (the fake started as `agy acp` writes one): a card that opens the
  /// plan full screen, and Proceed, which answers it.
  func test09AntigravityPlan() throws {
    launch()
    pair()
    choose("Antigravity", id: "picker-antigravity", inMenu: "picker-harness")
    send("write a plan to fix add")
    let card = wait("chat-item-document", 30)
    XCTAssertTrue(said("Fix add in math.js").waitForExistence(timeout: 5), "no plan title on the card")
    shot("20-antigravity-plan")
    press(wait("document-open"))
    wait("document-view")
    XCTAssertTrue(said("Verification Plan").waitForExistence(timeout: 5), "the plan did not open")
    shot("21-antigravity-plan-open")
    press(wait("document-close"))
    press(wait("document-proceed"))
    XCTAssertTrue(said("You said: Proceed").waitForExistence(timeout: 30), "Proceed did not reach the agent")
    XCTAssertFalse(el("document-proceed").exists, "Proceed is still offered after the answer")
    _ = card
  }

  /// A side chat from the chat's menu: it says whose it is, sits under that chat in the
  /// sidebar, and Done goes back. Then a pairing link opened while paired: the app asks
  /// first, and Cancel leaves the pairing as it is.
  func test12SideChatAndPairingLink() throws {
    launch()
    pair()
    send("hello there")
    wait("chat-item-turn", 30)
    choose("Side chat", id: "menu-side-chat", inMenu: "chat-menu")
    wait("side-bar", 30)
    XCTAssertTrue(said("Side chat of").waitForExistence(timeout: 5), "the bar does not name its chat")
    shot("25-side-chat")
    press(app.navigationBars.buttons.firstMatch)
    wait("sidebar")
    let rows = app.descendants(matching: .any).matching(identifier: "session-row")
    XCTAssertGreaterThanOrEqual(rows.count, 2)
    shot("26-side-chat-in-sidebar")
    // The newer of the two, and still the second row: under its chat.
    press(rows.element(boundBy: 1))
    press(wait("side-done"))
    wait("chat-item-turn")
    XCTAssertFalse(el("side-bar").exists, "Done did not go back to the chat")

    // Through the system, to the app as it runs (XCUIApplication.open would start it again).
    XCUIDevice.shared.system.open(URL(string: "wandr://pair?url=https%3A%2F%2Fother-mac.example&c=ABCD1234")!)
    let question = app.alerts["Pair with other-mac.example?"]
    XCTAssertTrue(question.waitForExistence(timeout: 20), "the app did not ask")
    shot("27-link-asks")
    press(question.buttons["Cancel"])
    // A link that names no computer cannot pair: nothing happens.
    XCUIDevice.shared.system.open(URL(string: "wandr://pair?c=ABCD1234")!)
    XCTAssertFalse(app.alerts.firstMatch.waitForExistence(timeout: 3))
    XCTAssertTrue(el("composer-input").exists, "the app left its computer")
  }
  #endif

  #if os(macOS)
    // The Mac app's window is the web app in a web view (Mac/WebShell.swift). What the
    // page itself does is tested in a browser (e2e/); these check the app around it:
    // it pairs by itself, the page works inside it, and the menu reaches the app's own parts.

    /// Something in the page, by its accessible name (an aria-label or its text).
    private func inPage(_ name: String) -> XCUIElement {
      app.webViews.descendants(matching: .any)
        .matching(NSPredicate(format: "label == %@ OR title == %@ OR placeholderValue == %@", name, name, name)).firstMatch
    }

    func test01MacShellChat() throws {
      try XCTSkipIf(stateHome == nil, "needs PC_UITEST_HOME")
      launch()
      XCTAssertTrue(app.webViews.firstMatch.waitForExistence(timeout: 30), "no web view")
      // No code to type: the app hands the page its pairing.
      let input = inPage("Message")
      XCTAssertTrue(input.waitForExistence(timeout: 30), "the page did not get to a chat")
      shot("01-shell-new-chat")
      input.click()
      input.typeText("hello there")
      let sendButton = inPage("Send")
      XCTAssertTrue(sendButton.waitForExistence(timeout: 5), "no send button")
      sendButton.click()
      let reply = app.webViews.staticTexts
        .matching(NSPredicate(format: "label CONTAINS %@ OR value CONTAINS %@", "fake Claude", "fake Claude")).firstMatch
      XCTAssertTrue(reply.waitForExistence(timeout: 30), "no reply in the page")
      sleep(2)
      shot("02-shell-chat")
    }

    /// The page's buttons in the window's top row, where the strip that moves the window is,
    /// take clicks (near their top edge too), and pointing at the context ring names the tokens.
    func test03MacShellTopButtonsAndHover() throws {
      try XCTSkipIf(stateHome == nil, "needs PC_UITEST_HOME")
      launch()
      let input = inPage("Message")
      XCTAssertTrue(input.waitForExistence(timeout: 30), "the page did not get to a chat")

      let computer = inPage("This computer")
      XCTAssertTrue(computer.waitForExistence(timeout: 10), "no computer button")
      computer.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.2)).click()
      // The dialog's own close button: only there while it is open.
      let inDialog = inPage("Close")
      let opened = inDialog.waitForExistence(timeout: 10)
      sleep(1)
      shot("04-shell-computer")
      if !opened {
        // What the page looks like to the test, for the log (the screenshot is in the artifact).
        print("PCDIAG window \(app.windows.firstMatch.frame) computer \(computer.frame)")
        for line in app.webViews.firstMatch.debugDescription.split(separator: "\n").prefix(160) {
          print("PCDIAG \(line)")
        }
      }
      XCTAssertTrue(opened, "clicking the computer did not open its dialog")
      app.typeKey(.escape, modifierFlags: [])
      sleep(1)

      let split = inPage("New chat beside this one")
      XCTAssertTrue(split.waitForExistence(timeout: 10), "no split button")
      split.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.15)).click()
      XCTAssertTrue(inPage("Close this pane").waitForExistence(timeout: 10), "the split button did not add a pane")
      shot("05-shell-tiles")
      inPage("Close this pane").click()
      sleep(1)

      let again = inPage("Message")
      again.click()
      again.typeText("hello there")
      inPage("Send").click()
      // The ring is drawn under the send button's right half, in the composer's bar. (Found by
      // place: the accessibility frame WebKit gives the ring's button is much wider than it is.)
      XCTAssertTrue(pageSays("21%", within: 30), "no context ring after a turn")
      let onRing = inPage("Send").coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        .withOffset(CGVector(dx: -16, dy: 31))
      onRing.hover()
      let hovered = pageSays("42k / 200k", within: 5)
      shot("06-shell-context-hover")
      XCTAssertTrue(hovered, "pointing at the context ring did not show the tokens")
      onRing.click()
      app.windows.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.6, dy: 0.5)).hover()
      sleep(1)
      let pinned = pageSays("42k / 200k", within: 5)
      shot("07-shell-context-pinned")
      XCTAssertTrue(pinned, "a click on the context ring did not keep the tokens shown")
    }

    /// Whether the page shows this text (as an element's whole value, title or label), within
    /// some seconds. Read from one snapshot of the page's accessibility tree per try.
    private func pageSays(_ text: String, within seconds: Int) -> Bool {
      var tree = ""
      for _ in 0..<max(1, seconds / 2) {
        tree = app.webViews.firstMatch.debugDescription
        let lines = tree.split(separator: "\n")
        if lines.contains(where: { $0.hasSuffix("value: \(text)") || $0.contains("'\(text)'") }) { return true }
        sleep(1)
      }
      for line in tree.split(separator: "\n") where line.contains("%") || line.contains("200k") || line.contains("Context") {
        print("PCDIAG \(text) not in: \(line)")
      }
      return false
    }

    /// A browser panel is a real browser: a native web view the app lays over the panel,
    /// which loads the page (here the daemon's health check) and tells the panel where it is.
    func test04MacShellBrowser() throws {
      try XCTSkipIf(stateHome == nil, "needs PC_UITEST_HOME")
      launch()
      XCTAssertTrue(inPage("Message").waitForExistence(timeout: 30), "the page did not get to a chat")
      // The app opens the chat an earlier test left open: a new chat (the sidebar's compose
      // button) has the picks.
      let compose = inPage("New chat")
      XCTAssertTrue(compose.waitForExistence(timeout: 10), "no New chat button")
      compose.click()
      // The new chat's Browser pick: WebKit gives a button its text as a title, not a label.
      let pick = inPage("Browser")
      if !pick.waitForExistence(timeout: 10) {
        shot("08-shell-browser-no-pick")
        for line in app.webViews.firstMatch.debugDescription.split(separator: "\n").prefix(200) {
          print("PCDIAG \(line)")
        }
      }
      XCTAssertTrue(pick.exists, "no Browser pick in a new chat")
      pick.click()
      let address = inPage("Address")
      XCTAssertTrue(address.waitForExistence(timeout: 10), "no address field")
      address.click()
      let host = daemon.replacingOccurrences(of: "http://", with: "")
      address.typeText("\(host)/api/health\n")
      let view = el("browser-view")
      XCTAssertTrue(view.waitForExistence(timeout: 20), "no browser view over the panel")
      let body = view.descendants(matching: .any)
        .matching(NSPredicate(format: "label CONTAINS %@ OR value CONTAINS %@", "version", "version")).firstMatch
      let loaded = body.waitForExistence(timeout: 20)
      sleep(1)
      shot("08-shell-browser")
      if !loaded {
        for line in app.windows.firstMatch.debugDescription.split(separator: "\n").prefix(160) {
          print("PCDIAG \(line)")
        }
      }
      XCTAssertTrue(loaded, "the browser view did not load the page")
      // The panel's toolbar hears where the view is: the field holds the whole address
      // (the site drawn over it is decoration, hidden from accessibility).
      let shown = app.webViews.descendants(matching: .textField)
        .matching(NSPredicate(format: "value == %@", "http://\(host)/api/health")).firstMatch
      XCTAssertTrue(shown.waitForExistence(timeout: 10), "the panel did not hear where the browser view is")
    }

    /// No strip over the page: the window's buttons are in the page's top row, in its middle,
    /// and the row's empty parts move the window as a title bar's would (its buttons take
    /// their clicks: test03).
    func test05MacShellTitleRow() throws {
      try XCTSkipIf(stateHome == nil, "needs PC_UITEST_HOME")
      launch()
      let search = inPage("Search all chats")
      XCTAssertTrue(search.waitForExistence(timeout: 30), "the page did not show the sidebar")
      // The app opens the chat an earlier test left open (a browser panel): a new chat, from
      // the sidebar's compose button, in the row too.
      let compose = inPage("New chat")
      XCTAssertTrue(compose.waitForExistence(timeout: 10), "no New chat button")
      compose.click()
      XCTAssertTrue(inPage("Message").waitForExistence(timeout: 10), "the New chat button did not open a new chat")
      let window = app.windows.firstMatch
      // The page has told the app where its row is (it does soon after it changes).
      sleep(2)
      shot("08-shell-title-row")
      // The row is 38 points (at actual size), and the sidebar's search field right under it.
      let close = window.buttons[XCUIIdentifierCloseWindow]
      XCTAssertTrue(close.exists, "no close button")
      let middle = close.frame.midY - window.frame.minY
      XCTAssertEqual(middle, 19, accuracy: 2, "the window's buttons are not in the middle of the page's top row")
      XCTAssertLessThan(search.frame.minY - window.frame.minY, 52, "a strip is still left above the page")

      // An empty part of the chat's header, past the sidebar's edge: dragging it moves the window.
      let before = window.frame
      let start = window.coordinate(withNormalizedOffset: .zero)
        .withOffset(CGVector(dx: search.frame.maxX - before.minX + 48, dy: 19))
      start.press(forDuration: 0.3, thenDragTo: start.withOffset(CGVector(dx: 80, dy: 50)))
      sleep(1)
      let after = window.frame
      XCTAssertEqual(after.minX - before.minX, 80, accuracy: 6, "dragging the header did not move the window")
      XCTAssertEqual(after.minY - before.minY, 50, accuracy: 6, "dragging the header did not move the window")
    }

    func test02MacShellPairAPhone() throws {
      try XCTSkipIf(stateHome == nil, "needs PC_UITEST_HOME")
      launch()
      XCTAssertTrue(inPage("Message").waitForExistence(timeout: 30), "the page did not get to a chat")
      // The menu's item (the page's top row has the window's buttons where its own was).
      let pair = app.menuItems["Pair a Phone…"]
      XCTAssertTrue(pair.waitForExistence(timeout: 10), "no Pair a Phone… in the menu")
      pair.click()
      wait("pair-phone-qr", 15)
      let code = el("pair-wandr")
      XCTAssertFalse(code.label.isEmpty && (code.value as? String ?? "").isEmpty, "no pairing code shown")
      shot("03-shell-pair-a-phone")
      app.typeKey(.escape, modifierFlags: [])
      sleep(1)
      // And the menu's shortcut.
      app.typeKey("p", modifierFlags: [.command, .shift])
      wait("pair-phone-qr", 15)
    }
  #endif
}

extension XCUIElement {
  /// Waits until the element's label is `text` (a button's title changing).
  func waitForLabel(_ text: String, timeout: TimeInterval) -> Bool {
    let done = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label == %@", text), object: self)
    return XCTWaiter.wait(for: [done], timeout: timeout) == .completed
  }
}
