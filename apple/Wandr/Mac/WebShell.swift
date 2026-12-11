#if os(macOS)
  import AppKit
  import WandrCore
  import SwiftUI
  import WebKit

  /// The Mac app's window: the web app wandr serves, in a web view.
  ///
  /// One interface for the phone and the Mac. The native side stays small: it
  /// starts wandr (MacHub), pairs with it and hands the web app that
  /// pairing (so there is no code to type), opens links and file pickers, and
  /// keeps the menu, notifications and updates.
  struct MacShellView: View {
    @Environment(AppModel.self) private var model
    @State private var pairingPhone = false

    var body: some View {
      Group {
        if let creds = model.creds {
          WebShell(creds: creds, canPair: model.hub.isLocal(creds), stateDir: model.hub.stateDir)
            // Another computer or a new pairing: a fresh page with that pairing.
            .id("\(creds.baseURL.absoluteString)|\(creds.token)")
        }
      }
      .ignoresSafeArea()
      .overlay { UpdateProgress() }
      .sheet(isPresented: $pairingPhone) { PairPhoneView() }
      .onReceive(NotificationCenter.default.publisher(for: .pairPhone)) { _ in pairingPhone = true }
    }
  }

  extension Notification.Name {
    /// The menu's "Pair a Phone…".
    static let pairPhone = Notification.Name("pc.pairPhone")
    /// The menu's "Reload".
    static let shellReload = Notification.Name("pc.shellReload")
    /// A menu item for one of the page's commands; the object is its name ("rename"), the
    /// user info's "key" whether it ran for its key equivalent.
    static let shellCommand = Notification.Name("pc.shellCommand")
    /// A chat to show in the page (a notification was clicked): `ShellRoute`.
    static let shellOpenSession = Notification.Name("pc.shellOpenSession")
    /// View > Zoom In, Zoom Out, Actual Size; the object is "in", "out" or "reset".
    static let shellZoom = Notification.Name("pc.shellZoom")
  }

  /// A chat the page is to show: a clicked notification's. The page there is opens it; with
  /// the window closed, the next one opens with it.
  @MainActor
  enum ShellRoute {
    private static var pending: String?

    static func open(_ sessionId: String) {
      pending = sessionId
      NotificationCenter.default.post(name: .shellOpenSession, object: nil)
    }

    /// The chat waiting to be shown, once.
    static func take() -> String? {
      defer { pending = nil }
      return pending
    }

    /// The page's address of a chat (packages/web/src/lib/nav.ts routeHash).
    static func url(_ base: URL, _ sessionId: String) -> URL {
      let id = sessionId.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? sessionId
      return URL(string: "#/s/\(id)", relativeTo: base)?.absoluteURL ?? base
    }
  }

  struct WebShell: NSViewRepresentable {
    let creds: HostCredentials
    /// wandr runs on this Mac: the page can pair a phone (the app's QR code) and list
    /// and revoke the devices paired with it (through its local control endpoint).
    var canPair = false
    /// Where this Mac's wandr keeps its state (its control endpoint), when `canPair`.
    var stateDir: URL?

    /// The strip that moves the window (BrowserViews.swift `ShellView`), when the page's top
    /// row does not have the window's buttons in it: the page leaves it empty (`html.mac-app`).
    static let dragStripHeight: CGFloat = 28

    /// The page's zoom, kept for next time (UserDefaults), and the steps it takes.
    static let zoomKey = "pc.pageZoom"
    static let zoomLevels: [CGFloat] = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2]

    func makeCoordinator() -> Coordinator {
      Coordinator(base: creds.baseURL, local: canPair ? stateDir : nil, deviceId: creds.deviceId)
    }

    func makeNSView(context: Context) -> ShellView {
      let config = WKWebViewConfiguration()
      config.websiteDataStore = .default()
      config.userContentController.addUserScript(
        WKUserScript(source: Self.bootScript(creds, local: canPair), injectionTime: .atDocumentStart, forMainFrameOnly: true))
      // What the page asks the app for (packages/web/src/lib/shell.ts), and the answer: only
      // main-frame pages of this app's own wandr reach it (the coordinator checks).
      config.userContentController.addScriptMessageHandler(
        context.coordinator, contentWorld: .page, name: Coordinator.handlerName)
      let web = WKWebView(frame: .zero, configuration: config)
      web.navigationDelegate = context.coordinator
      web.uiDelegate = context.coordinator
      web.allowsBackForwardNavigationGestures = false
      // No pinch to magnify (it would scale the page as a picture); the menu's Zoom In and Out
      // lay it out again at another size instead (`pageZoom`), as Safari's do.
      web.allowsMagnification = false
      let zoom = UserDefaults.standard.double(forKey: Self.zoomKey)
      if zoom > 0 { web.pageZoom = CGFloat(zoom) }
      web.underPageBackgroundColor = .windowBackgroundColor
      #if DEBUG
        web.isInspectable = true
      #endif
      web.setAccessibilityIdentifier("web-shell")
      // The browser panels' own web views (BrowserViews.swift), laid over the page.
      let browsers = BrowserViews(shell: web)
      context.coordinator.attach(web, browsers: browsers)
      // The page is served by the wandr this app runs: nothing of it is worth keeping
      // from last time. A cached copy (the web app's own offline cache, made for phones)
      // would show the previous version's interface after an update. What the page stores
      // for itself (its pairing, drafts, layout) is kept.
      let stale: Set<String> = [
        WKWebsiteDataTypeServiceWorkerRegistrations, WKWebsiteDataTypeFetchCache, WKWebsiteDataTypeDiskCache,
        WKWebsiteDataTypeMemoryCache, WKWebsiteDataTypeOfflineWebApplicationCache,
      ]
      // Opened for a clicked notification (the window was closed): at that chat.
      let url = ShellRoute.take().map { ShellRoute.url(creds.baseURL, $0) } ?? creds.baseURL
      config.websiteDataStore.removeData(ofTypes: stale, modifiedSince: .distantPast) { [weak web] in
        web?.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData))
      }
      return ShellView(web: web, browsers: browsers.layer)
    }

    func updateNSView(_ view: ShellView, context: Context) {}

    static func dismantleNSView(_ view: ShellView, coordinator: Coordinator) {
      view.web.configuration.userContentController.removeScriptMessageHandler(
        forName: Coordinator.handlerName, contentWorld: .page)
      coordinator.detach()
    }

    /// Runs before the page's own code: the pairing this app already has
    /// becomes the web app's (its `pc.creds`), and the page learns it is
    /// inside the Mac app (`html.mac-app`) and what the app does natively
    /// (`wandrNative`: `browser`, the version of its browser views; `notifications`, its own
    /// notifications, set from the page's Settings).
    static func bootScript(_ creds: HostCredentials, local: Bool) -> String {
      let payload: [String: Any] = [
        "token": creds.token,
        "deviceId": creds.deviceId,
        "pairedAt": creds.pairedAt,
        "host": ["name": creds.hostName, "platform": "darwin", "user": NSUserName()],
      ]
      let data = (try? JSONSerialization.data(withJSONObject: payload)) ?? Data("null".utf8)
      let json = String(data: data, encoding: .utf8) ?? "null"
      // Room for the window's buttons in the page's top row, until the page is told (ShellView.tellPage).
      let zoom = UserDefaults.standard.double(forKey: zoomKey)
      let lights = Int((76 / (zoom > 0 ? zoom : 1)).rounded())
      return """
        (function () {
          try {
            var want = \(json);
            var have = null;
            try { have = JSON.parse(localStorage.getItem('pc.creds') || 'null'); } catch (e) {}
            if (want && (!have || have.token !== want.token)) localStorage.setItem('pc.creds', JSON.stringify(want));
          } catch (e) {}
          window.__wandrShell = 'mac';
          window.__wandrLocal = \(local);
          window.wandrNative = { browser: 1, notifications: 1, titlebar: 1 };
          var mark = function () {
            document.documentElement.classList.add('mac-app');
            document.documentElement.style.setProperty('--mac-lights', '\(lights)px');
          };
          if (document.documentElement) mark();
          else new MutationObserver(function (_, o) {
            if (!document.documentElement) return;
            mark();
            o.disconnect();
          }).observe(document, { childList: true });
        })();
        """
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandlerWithReply,
      WKDownloadDelegate
    {
      static let handlerName = "wandr"
      private let base: URL
      /// This Mac's wandr (its state folder), when the app runs it: devices, pairing.
      private let local: URL?
      private let deviceId: String
      private weak var web: WKWebView?
      /// The browser panels' web views, over the page.
      private var browsers: BrowserViews?
      private var observers: [NSObjectProtocol] = []
      private var retry: Task<Void, Never>?

      init(base: URL, local: URL?, deviceId: String) {
        self.base = base
        self.local = local
        self.deviceId = deviceId
      }

      func attach(_ web: WKWebView, browsers: BrowserViews) {
        self.web = web
        self.browsers = browsers
        let center = NotificationCenter.default
        observers.append(
          center.addObserver(forName: .shellReload, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.reload() }
          })
        observers.append(
          center.addObserver(forName: .shellCommand, object: nil, queue: .main) { [weak self] note in
            guard let name = note.object as? String, name.allSatisfy({ $0.isLetter }) else { return }
            // Run for its key: the page leaves a key that is text in a text field to the field.
            let byKey = (note.userInfo?["key"] as? Bool) == true
            // A page from an older wandr has no commands: New Chat still goes to its new-chat screen.
            let fallback = name == "newChat" ? "location.hash = '#/';" : ""
            MainActor.assumeIsolated {
              self?.run(
                "if (window.wandrCommand) window.wandrCommand('\(name)', { key: \(byKey) }); else { \(fallback) }")
            }
          })
        observers.append(
          center.addObserver(forName: .shellOpenSession, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.openPending() }
          })
        observers.append(
          center.addObserver(forName: .shellZoom, object: nil, queue: .main) { [weak self] note in
            guard let step = note.object as? String else { return }
            MainActor.assumeIsolated { self?.zoom(step) }
          })
      }

      func detach() {
        browsers?.removeAll()
        retry?.cancel()
        observers.forEach(NotificationCenter.default.removeObserver)
        observers = []
        // No page shows a chat now: every notification is worth showing.
        MacAppDelegate.model?.visibleSessions = []
      }

      /// The clicked notification's chat, in the page: its address, which the page follows.
      private func openPending() {
        guard let id = ShellRoute.take() else { return }
        guard let web, web.url != nil,
          let data = try? JSONEncoder().encode(id), let literal = String(data: data, encoding: .utf8)
        else {
          web?.load(URLRequest(url: ShellRoute.url(base, id)))
          return
        }
        run("location.hash = '#/s/' + encodeURIComponent(\(literal));")
      }

      private func run(_ js: String) {
        web?.evaluateJavaScript(js, completionHandler: nil)
      }

      /// One step bigger or smaller, or back to actual size; kept for next time. The browser
      /// panels' views follow (BrowserViews.swift scales the page's rects by `pageZoom`).
      private func zoom(_ step: String) {
        guard let web else { return }
        let levels = WebShell.zoomLevels
        let now = web.pageZoom
        let next: CGFloat
        switch step {
        case "in": next = levels.first(where: { $0 > now + 0.001 }) ?? levels[levels.count - 1]
        case "out": next = levels.last(where: { $0 < now - 0.001 }) ?? levels[0]
        default: next = 1
        }
        web.pageZoom = next
        UserDefaults.standard.set(Double(next), forKey: WebShell.zoomKey)
        shell?.zoomChanged()
      }

      /// The view the page is in, with the strip that moves the window.
      private var shell: ShellView? { web?.superview as? ShellView }

      /// The menu's Reload (⌘R): with a browser panel focused, that page's; else the app's page.
      /// The page answers whether it took it; one that does not answer soon (an older page,
      /// or one that hangs) is reloaded.
      private func reload() {
        guard let web, web.url != nil else { return reloadPage() }
        let answer = Once()
        let ask = "window.wandrCommand ? window.wandrCommand('browserReload') === true : false"
        web.evaluateJavaScript(ask) { [weak self] result, _ in
          let took = (result as? Bool) == true
          MainActor.assumeIsolated {
            guard answer.first() else { return }
            if !took { self?.reloadPage() }
          }
        }
        Task { [weak self] in
          try? await Task.sleep(for: .seconds(1))
          if answer.first() { self?.reloadPage() }
        }
      }

      private func reloadPage() {
        guard let web else { return }
        if web.url == nil { web.load(URLRequest(url: base)) } else { web.reload() }
      }

      /// wandr may still be starting, or was restarted: try again shortly.
      private func retrySoon() {
        retry?.cancel()
        retry = Task { [weak self] in
          try? await Task.sleep(for: .seconds(1))
          guard !Task.isCancelled, let self else { return }
          self.web?.load(URLRequest(url: self.base))
        }
      }

      private func isOurs(_ url: URL) -> Bool {
        url.scheme == base.scheme && url.host == base.host && url.port == base.port
      }

      // MARK: navigation

      func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let url = action.request.url else { return .cancel }
        // A file the page saves (`<a download>`: an image's Save): to Downloads.
        if action.shouldPerformDownload, isOurs(url) || url.scheme == "blob" || url.scheme == "data" { return .download }
        // The app's own pages stay here; anything else is the browser's.
        if isOurs(url) || url.scheme == "about" || url.scheme == "blob" || url.scheme == "data" { return .allow }
        // A frame of the page (a preview, a browser panel) loads where it goes: the page
        // sandboxes it, so it cannot take the window away.
        if action.targetFrame?.isMainFrame == false, url.scheme == "http" || url.scheme == "https" {
          return .allow
        }
        if action.targetFrame?.isMainFrame != false { NSWorkspace.shared.open(url) }
        return .cancel
      }

      func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        // The page is replaced (reloaded, wandr restarted): its browser panels' views go with it.
        browsers?.removeAll()
      }

      func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        // A new page: its top row is its own to say (an older wandr's page has none).
        shell?.titlebar = nil
      }

      func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        shell?.tellPage()
      }

      func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        // A download turns its navigation into one: nothing failed.
        if (error as NSError).code == 102 /* WebKitErrorFrameLoadInterruptedByPolicyChange */ { return }
        retrySoon()
      }

      // MARK: downloads

      func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
      }

      func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
      }

      /// Into Downloads, under its own name ("shot 2.jpg" when "shot.jpg" is taken), like Safari.
      func download(
        _ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String
      ) async -> URL? {
        Downloads.destination(for: suggestedFilename)
      }

      func downloadDidFinish(_ download: WKDownload) {
        Downloads.finished(download)
      }

      func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        retrySoon()
      }

      func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        browsers?.removeAll()
        reloadPage()
      }

      // MARK: what the page asks the app for

      /// `await webkit.messageHandlers.wandr.postMessage({ type, … })`: the QR code sheet
      /// (`pairPhone`), the devices paired with this Mac's wandr (`devices`,
      /// `revokeDevice`), the app's updates (`update`, `checkForUpdates`, `installUpdate`,
      /// `setUpdateChannel`),
      /// opening the app at login (`openAtLogin`, `setOpenAtLogin`), the app's notifications
      /// (`notifications`, `setNotifications`, and `shownSessions`: the chats on screen, which
      /// need none), the page's top row with the window's buttons in it (`titlebar`), and the
      /// browser panels' web views (`browser.*`, BrowserViews.swift).
      func userContentController(
        _ controller: WKUserContentController, didReceive message: WKScriptMessage
      ) async -> (Any?, String?) {
        let origin = message.frameInfo.securityOrigin
        guard message.frameInfo.isMainFrame, origin.protocol == base.scheme, origin.host == base.host,
          origin.port == (base.port ?? 0)
        else { return (nil, "not this app's page") }
        guard let body = message.body as? [String: Any], let type = body["type"] as? String else {
          return (nil, "no type")
        }
        let updater = Updater.shared
        switch type {
        case "titlebar":
          // The page's top row, with the window's buttons in it (packages/web/src/lib/titlebar.ts).
          let height = (body["height"] as? Double) ?? 0
          let drag = ((body["drag"] as? [[Double]]) ?? []).compactMap { span -> ClosedRange<CGFloat>? in
            guard span.count == 2, span[0].isFinite, span[1].isFinite, span[0] <= span[1] else { return nil }
            return CGFloat(span[0])...CGFloat(span[1])
          }
          shell?.titlebar = height > 0 && height.isFinite ? (min(CGFloat(height), 80), drag) : nil
          return (true, nil)
        case "pairPhone":
          guard local != nil else { return (nil, "wandr does not run on this Mac") }
          NotificationCenter.default.post(name: .pairPhone, object: nil)
          return (true, nil)
        case "devices":
          guard let local, let daemon = await LocalDaemon.find(in: local) else {
            return (nil, "wandr is not running on this Mac")
          }
          do {
            let list = try await daemon.devices().sorted { $0.lastSeenAt > $1.lastSeenAt }
            return (
              list.map { d in
                [
                  "id": d.id, "name": d.name, "lastSeenAt": d.lastSeenAt, "createdAt": d.createdAt,
                  "current": d.id == deviceId,
                ] as [String: Any]
              }, nil
            )
          } catch {
            return (nil, "\(error)")
          }
        case "revokeDevice":
          guard let id = body["id"] as? String, id != deviceId else { return (nil, "not that one") }
          guard let local, let daemon = await LocalDaemon.find(in: local) else {
            return (nil, "wandr is not running on this Mac")
          }
          do {
            try await daemon.revoke(id)
            return (true, nil)
          } catch {
            return (nil, "\(error)")
          }
        case "update":
          return (Self.update(updater), nil)
        case "checkForUpdates":
          await updater.check(userAsked: true)
          // The page shows the answer: no alert over it as well.
          updater.alert = nil
          return (Self.update(updater), nil)
        case "installUpdate":
          if case .available(let version) = updater.state { updater.install(version) }
          return (Self.update(updater), nil)
        case "setUpdateChannel":
          guard let raw = body["channel"] as? String, let channel = Updater.Channel(rawValue: raw) else {
            return (nil, "no such channel")
          }
          // What the new channel offers (setChannel checks), answered on the page: no alert over it as well.
          await updater.setChannel(channel)
          updater.alert = nil
          return (Self.update(updater), nil)
        case "openFile":
          guard local != nil else { return (nil, "wandr does not run on this Mac") }
          return Self.openDocument(body["path"] as? String)
        case "openAtLogin":
          return (LoginItem.shared.enabled, nil)
        case "setOpenAtLogin":
          do {
            try LoginItem.shared.set(body["on"] as? Bool == true)
            return (LoginItem.shared.enabled, nil)
          } catch {
            return (nil, error.localizedDescription)
          }
        case "notifications":
          return (await Self.notifications(), nil)
        case "setNotifications":
          guard let model = MacAppDelegate.model else { return (nil, "not ready") }
          let on = body["on"] as? Bool == true
          model.notificationsEnabled = on
          // macOS asks the user the first time: answered with what they said.
          if on { await Notifier.shared.requestAuthorization() }
          return (await Self.notifications(), nil)
        case "shownSessions":
          let ids = (body["ids"] as? [Any])?.compactMap { $0 as? String } ?? []
          MacAppDelegate.model?.visibleSessions = Set(ids)
          return (true, nil)
        default:
          if type.hasPrefix("browser."), let browsers { return await browsers.handle(type, body) }
          return (nil, "unknown request \(type)")
        }
      }

      /// Whether the app notifies (its setting), and whether macOS lets it (`denied`: turned off
      /// for wandr in System Settings > Notifications).
      static func notifications() async -> [String: Any] {
        let denied = await Notifier.shared.isDenied()
        return ["on": MacAppDelegate.model?.notificationsEnabled == true, "denied": denied]
      }

      /// A file a chat links to (a plan, notes), in the app that opens its kind: on this Mac,
      /// whose wandr the chat runs on. Text documents only, links followed first: a link in a
      /// chat never starts a program, a script or an app.
      static func openDocument(_ path: String?) -> (Any?, String?) {
        guard let path, path.hasPrefix("/") else { return (nil, "no such file") }
        let url = URL(fileURLWithPath: path).standardizedFileURL.resolvingSymlinksInPath()
        guard ["md", "markdown", "txt"].contains(url.pathExtension.lowercased()) else {
          return (nil, "not a document")
        }
        var isDir: ObjCBool = false
        guard FileManager.default.fileExists(atPath: url.path, isDirectory: &isDir), !isDir.boolValue else {
          return (nil, "no such file")
        }
        return (NSWorkspace.shared.open(url), nil)
      }

      /// The app's version and where its updates are, for the page.
      static func update(_ u: Updater) -> [String: Any] {
        var out: [String: Any] = [
          "current": u.current, "selfUpdating": u.selfUpdating, "channel": u.channel.rawValue,
        ]
        switch u.state {
        case .idle: out["state"] = "idle"
        case .checking: out["state"] = "checking"
        case .upToDate: out["state"] = "upToDate"
        case .available(let v):
          out["state"] = "available"
          out["version"] = v
        case .installing(let v):
          out["state"] = "installing"
          out["version"] = v
        case .failed(let m):
          out["state"] = "failed"
          out["message"] = m
        }
        return out
      }

      /// A link that opens a new window (target="_blank"): the browser's.
      func webView(
        _ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction,
        windowFeatures: WKWindowFeatures
      ) -> WKWebView? {
        if let url = action.request.url {
          if isOurs(url) { webView.load(action.request) } else { NSWorkspace.shared.open(url) }
        }
        return nil
      }

      /// `<input type="file">`: the system's open panel.
      func webView(
        _ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo
      ) async -> [URL]? {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.canChooseFiles = true
        let response = await panel.begin()
        return response == .OK ? panel.urls : nil
      }

      func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async {
        let alert = NSAlert()
        alert.messageText = message
        alert.runModal()
      }

      func webView(
        _ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo
      ) async -> Bool {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        return alert.runModal() == .alertFirstButtonReturn
      }
    }
  }

  /// Something that happens once, of two ways it could (an answer, or a timeout).
  @MainActor
  final class Once {
    private var done = false

    /// True the first time only.
    func first() -> Bool {
      if done { return false }
      done = true
      return true
    }
  }

#endif
