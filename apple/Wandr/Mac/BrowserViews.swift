#if os(macOS)
  import AppKit
  import WebKit

  /// The browser panels' pages: real browsers, native web views laid over the web app.
  ///
  /// Sites mostly forbid being shown in a frame of another page, so a browser panel of
  /// the web app (packages/web/src/screens/browser.tsx) leaves a placeholder and says
  /// where it is; a web view of its own is put exactly over it, and moved with it as
  /// tiles are resized. The messages and events are listed in
  /// packages/web/src/lib/native-browser.ts.
  ///
  /// These are plain browsers. They get none of the app's own page: no `wandr` message
  /// handler, no boot script, no pairing, and a website data store of their own (the
  /// app's page keeps its pairing in the default one). Their navigation is their own
  /// (the app page's rules, `isOurs`, are not theirs).
  @MainActor
  final class BrowserViews: NSObject, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    /// What the views are laid in: over the app's web view, the same size.
    let layer = BrowserLayer()
    private weak var shell: WKWebView?
    private var views: [String: BrowserWebView] = [:]
    private var observations: [String: [NSKeyValueObservation]] = [:]
    private var favicons: [String: String] = [:]
    /// Views whose state changed since it was last told to the page.
    private var changed: Set<String> = []

    /// Logins, cookies and caches of the browser views: kept from one launch to the next,
    /// apart from the app page's own (its pairing, and the caches the app clears at launch).
    private static let store = WKWebsiteDataStore(
      forIdentifier: UUID(uuidString: "6F1B2D52-8C1E-4B7A-9E0C-5A2D4C7B9E11")!)

    /// Safari's, so sites serve the page they give Safari (WebKit's own name has no "Safari").
    private static var safariName: String {
      let major = ProcessInfo.processInfo.operatingSystemVersion.majorVersion
      return "Version/\(major).0 Safari/605.1.15"
    }

    init(shell: WKWebView) {
      self.shell = shell
    }

    // MARK: what the page asks

    /// A `browser.*` message from the app's page (WebShell's coordinator checked where it came from).
    func handle(_ type: String, _ body: [String: Any]) async -> (Any?, String?) {
      let id = body["id"] as? String
      switch type {
      case "browser.attach":
        guard let id, let url = Self.webURL(body["url"]) else { return (nil, "no id or address") }
        let view = views[id] ?? make(id)
        place(view, body)
        view.load(URLRequest(url: url))
        return (true, nil)
      case "browser.focus":
        // No id: the app's page takes the keyboard back (its address field).
        if let id, let view = views[id], !view.isHidden {
          view.window?.makeFirstResponder(view)
        } else if let shell {
          shell.window?.makeFirstResponder(shell)
        }
        return (true, nil)
      default:
        break
      }
      guard let id, let view = views[id] else { return (nil, "no such browser view") }
      switch type {
      case "browser.frame":
        place(view, body)
      case "browser.navigate":
        guard let url = Self.webURL(body["url"]) else { return (nil, "not a web address") }
        view.load(URLRequest(url: url))
      case "browser.back":
        view.goBack()
      case "browser.forward":
        view.goForward()
      case "browser.reload":
        // A page that failed before it was shown has nothing to reload: load it again.
        if view.url == nil, let last = view.lastAsked { view.load(URLRequest(url: last)) } else { view.reload() }
      case "browser.stop":
        view.stopLoading()
      case "browser.snapshot":
        return (await snapshot(view), nil)
      case "browser.detach":
        remove(id)
      default:
        return (nil, "unknown request \(type)")
      }
      return (true, nil)
    }

    /// The page is gone (reloaded, navigated, its process ended): every view goes with it.
    func removeAll() {
      for id in Array(views.keys) { remove(id) }
    }

    private static func webURL(_ raw: Any?) -> URL? {
      guard let raw = raw as? String, let url = URL(string: raw),
        let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https"
      else { return nil }
      return url
    }

    private static func number(_ v: Any?) -> CGFloat? {
      guard let n = v as? NSNumber, n.doubleValue.isFinite else { return nil }
      return CGFloat(n.doubleValue)
    }

    /// Over its placeholder: the page's CSS pixels, times the page's zoom, are the layer's
    /// points (the layer is flipped, as the page is: y grows downwards).
    private func place(_ view: BrowserWebView, _ body: [String: Any]) {
      if let r = body["rect"] as? [String: Any], let x = Self.number(r["x"]), let y = Self.number(r["y"]),
        let w = Self.number(r["width"]), let h = Self.number(r["height"])
      {
        let zoom = (shell?.pageZoom ?? 1) * (shell?.magnification ?? 1)
        let frame = NSRect(x: x * zoom, y: y * zoom, width: max(0, w * zoom), height: max(0, h * zoom))
        if view.frame != frame { view.frame = frame }
      }
      if let visible = body["visible"] as? Bool, view.isHidden == visible {
        // Hidden under the page's menus and sheets: they get the keyboard too.
        if !visible, view.window?.firstResponder === view, let shell { view.window?.makeFirstResponder(shell) }
        view.isHidden = !visible
      }
    }

    private func make(_ id: String) -> BrowserWebView {
      let config = WKWebViewConfiguration()
      config.websiteDataStore = Self.store
      config.applicationNameForUserAgent = Self.safariName
      config.preferences.isElementFullscreenEnabled = true
      let view = BrowserWebView(frame: .zero, configuration: config)
      view.sessionId = id
      view.navigationDelegate = self
      view.uiDelegate = self
      view.allowsBackForwardNavigationGestures = true
      view.allowsMagnification = true
      view.allowsLinkPreview = true
      // Like Safari's Develop menu: the pages' own inspector.
      view.isInspectable = true
      view.setAccessibilityIdentifier("browser-view")
      view.onFocus = { [weak self] in self?.send(["id": id, "kind": "focus"]) }
      layer.addSubview(view)
      views[id] = view
      observations[id] = [
        view.observe(\.url) { [weak self] _, _ in MainActor.assumeIsolated { self?.report(id) } },
        view.observe(\.title) { [weak self] _, _ in MainActor.assumeIsolated { self?.report(id) } },
        view.observe(\.isLoading) { [weak self] _, _ in MainActor.assumeIsolated { self?.report(id) } },
        view.observe(\.estimatedProgress) { [weak self] _, _ in MainActor.assumeIsolated { self?.report(id) } },
        view.observe(\.canGoBack) { [weak self] _, _ in MainActor.assumeIsolated { self?.report(id) } },
        view.observe(\.canGoForward) { [weak self] _, _ in MainActor.assumeIsolated { self?.report(id) } },
      ]
      return view
    }

    private func remove(_ id: String) {
      observations.removeValue(forKey: id)?.forEach { $0.invalidate() }
      favicons.removeValue(forKey: id)
      changed.remove(id)
      guard let view = views.removeValue(forKey: id) else { return }
      if view.window?.firstResponder === view, let shell { view.window?.makeFirstResponder(shell) }
      view.stopLoading()
      view.navigationDelegate = nil
      view.uiDelegate = nil
      view.onFocus = nil
      view.removeFromSuperview()
    }

    // MARK: telling the page

    /// The view's state, told once per turn of the run loop however many of its properties changed.
    private func report(_ id: String) {
      let first = changed.isEmpty
      changed.insert(id)
      guard first else { return }
      Task { @MainActor [weak self] in self?.flush() }
    }

    private func flush() {
      let ids = changed
      changed = []
      for id in ids {
        guard let view = views[id] else { continue }
        var event: [String: Any] = [
          "id": id, "kind": "state",
          "url": view.url?.absoluteString ?? "",
          "title": view.title ?? "",
          "loading": view.isLoading,
          "progress": view.estimatedProgress,
          "canGoBack": view.canGoBack,
          "canGoForward": view.canGoForward,
        ]
        if let icon = favicons[id] { event["favicon"] = icon }
        send(event)
      }
    }

    private func send(_ event: [String: Any]) {
      guard let shell, let data = try? JSONSerialization.data(withJSONObject: event),
        let json = String(data: data, encoding: .utf8)
      else { return }
      shell.evaluateJavaScript("window.wandrBrowserEvent && window.wandrBrowserEvent(\(json))", completionHandler: nil)
    }

    /// A picture of the page, for the placeholder while the view is hidden: a JPEG data: URL.
    private func snapshot(_ view: BrowserWebView) async -> String? {
      guard !view.isHidden, view.bounds.width >= 1, view.bounds.height >= 1 else { return nil }
      let config = WKSnapshotConfiguration()
      config.afterScreenUpdates = false
      return await withCheckedContinuation { (done: CheckedContinuation<String?, Never>) in
        view.takeSnapshot(with: config) { image, _ in
          done.resume(returning: image.flatMap(Self.jpegDataURL))
        }
      }
    }

    nonisolated private static func jpegDataURL(_ image: NSImage) -> String? {
      guard let cg = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else { return nil }
      let rep = NSBitmapImageRep(cgImage: cg)
      guard let data = rep.representation(using: .jpeg, properties: [.compressionFactor: 0.82]) else { return nil }
      return "data:image/jpeg;base64,\(data.base64EncodedString())"
    }

    /// The site's icon (its `<link rel="icon">`, else /favicon.ico), read in a world of its own.
    private func readFavicon(_ view: BrowserWebView) {
      let id = view.sessionId
      let js = """
        (function () {
          var l = document.querySelector('link[rel~="icon"][href], link[rel="apple-touch-icon"][href]');
          if (l) return l.href;
          return /^https?:$/.test(location.protocol) ? location.origin + '/favicon.ico' : '';
        })()
        """
      view.evaluateJavaScript(js, in: nil, in: .defaultClient) { [weak self] result in
        let href = (try? result.get()) as? String
        MainActor.assumeIsolated {
          guard let self, let href, href.hasPrefix("http") else { return }
          self.favicons[id] = href
          self.report(id)
        }
      }
    }

    private func id(of webView: WKWebView) -> String? {
      (webView as? BrowserWebView)?.sessionId
    }

    // MARK: navigation

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
      guard let url = action.request.url, let scheme = url.scheme?.lowercased() else { return .cancel }
      if action.shouldPerformDownload { return .download }
      let web = scheme == "http" || scheme == "https"
      // ⌘-click: the system browser (where Safari would open a tab).
      if web, action.navigationType == .linkActivated, action.modifierFlags.contains(.command) {
        NSWorkspace.shared.open(url)
        return .cancel
      }
      if web || scheme == "about" || scheme == "blob" || scheme == "data" {
        if web, action.targetFrame?.isMainFrame != false { (webView as? BrowserWebView)?.lastAsked = url }
        return .allow
      }
      // mailto:, an app's own link: that app, when it was clicked (never on the page's own say).
      if action.navigationType == .linkActivated { NSWorkspace.shared.open(url) }
      return .cancel
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse) async
      -> WKNavigationResponsePolicy
    {
      guard response.isForMainFrame else { return .allow }
      let disposition =
        (response.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition")?.lowercased() ?? ""
      return !response.canShowMIMEType || disposition.hasPrefix("attachment") ? .download : .allow
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
      guard let id = id(of: webView) else { return }
      favicons.removeValue(forKey: id)
      report(id)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
      guard let view = webView as? BrowserWebView else { return }
      report(view.sessionId)
      readFavicon(view)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
      failed(webView, error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
      failed(webView, error)
    }

    private func failed(_ webView: WKWebView, _ error: Error) {
      guard let id = id(of: webView) else { return }
      let e = error as NSError
      // Stopped, or turned into a download: nothing failed.
      if e.domain == NSURLErrorDomain, e.code == NSURLErrorCancelled { return }
      if e.domain == "WebKitErrorDomain", e.code == 102 || e.code == 204 { return }
      let url =
        (e.userInfo[NSURLErrorFailingURLStringErrorKey] as? String)
        ?? (e.userInfo[NSURLErrorFailingURLErrorKey] as? URL)?.absoluteString
        ?? webView.url?.absoluteString ?? ""
      send(["id": id, "kind": "failed", "url": url, "message": e.localizedDescription])
      report(id)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
      webView.reload()
    }

    // MARK: downloads (to Downloads, as the app's page's)

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
      download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
      download.delegate = self
    }

    func download(
      _ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String
    ) async -> URL? {
      Downloads.destination(for: suggestedFilename)
    }

    func downloadDidFinish(_ download: WKDownload) {
      Downloads.finished(download)
    }

    // MARK: windows and panels

    /// A link to a new window (target="_blank", window.open): here, as Safari would open a tab;
    /// with ⌘, the system browser.
    func webView(
      _ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction,
      windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
      guard let url = action.request.url, let scheme = url.scheme?.lowercased(),
        scheme == "http" || scheme == "https"
      else { return nil }
      if action.modifierFlags.contains(.command) { NSWorkspace.shared.open(url) } else { webView.load(action.request) }
      return nil
    }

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

    /// An alert of the page's: a sheet on the window, saying which site it is from.
    private func panel(_ message: String, from frame: WKFrameInfo, buttons: [String], field: NSTextField? = nil)
      async -> NSApplication.ModalResponse
    {
      let alert = NSAlert()
      let host = frame.securityOrigin.host
      alert.messageText = host.isEmpty ? "This page says:" : "\(host) says:"
      alert.informativeText = message
      for title in buttons { alert.addButton(withTitle: title) }
      if let field {
        alert.accessoryView = field
        alert.window.initialFirstResponder = field
      }
      guard let window = shell?.window else { return alert.runModal() }
      return await withCheckedContinuation { (done: CheckedContinuation<NSApplication.ModalResponse, Never>) in
        alert.beginSheetModal(for: window) { done.resume(returning: $0) }
      }
    }

    func webView(
      _ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo
    ) async {
      _ = await panel(message, from: frame, buttons: ["OK"])
    }

    func webView(
      _ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo
    ) async -> Bool {
      await panel(message, from: frame, buttons: ["OK", "Cancel"]) == .alertFirstButtonReturn
    }

    func webView(
      _ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?,
      initiatedByFrame frame: WKFrameInfo
    ) async -> String? {
      let field = NSTextField(string: defaultText ?? "")
      field.frame = NSRect(x: 0, y: 0, width: 260, height: 24)
      let answer = await panel(prompt, from: frame, buttons: ["OK", "Cancel"], field: field)
      return answer == .alertFirstButtonReturn ? field.stringValue : nil
    }
  }

  /// A browser panel's web view: says when it is clicked into (its tile is focused in the page).
  final class BrowserWebView: WKWebView {
    var sessionId = ""
    /// The address last asked of it (to load again after a failure).
    var lastAsked: URL?
    var onFocus: (() -> Void)?

    override func becomeFirstResponder() -> Bool {
      let took = super.becomeFirstResponder()
      if took { onFocus?() }
      return took
    }
  }

  /// Where the browser views are: over the app's web view, flipped like the page. Clicks
  /// anywhere else go through to the page, and so do clicks near a view's inner edges,
  /// where the page has its lines between tiles and the sidebar's edge to drag.
  final class BrowserLayer: NSView {
    override var isFlipped: Bool { true }

    /// How far into a view, from an edge that is not the window's, the page's lines still catch the pointer.
    private static let grab: CGFloat = 5

    override func hitTest(_ point: NSPoint) -> NSView? {
      guard let hit = super.hitTest(point), hit !== self else { return nil }
      let p = convert(point, from: superview)
      for view in subviews where !view.isHidden && view.frame.contains(p) {
        let f = view.frame
        let g = Self.grab
        if (f.minX > 1 && p.x < f.minX + g) || (f.maxX < bounds.maxX - 1 && p.x > f.maxX - g)
          || (f.maxY < bounds.maxY - 1 && p.y > f.maxY - g)
        {
          return nil
        }
      }
      return hit
    }
  }

  /// The window's content: the app's web view, with the browser views' layer over it, and
  /// over both the strip that moves the window, at the top, where a title bar would be.
  final class ShellView: NSView {
    let web: WKWebView
    let browsers: BrowserLayer
    let strip = WindowDragStrip()

    /// The page's top row, which has the window's buttons in it (packages/web/src/lib/titlebar.ts):
    /// its height and the parts of it that move the window, in CSS px from the left. None (an
    /// older page, or one at comfortable density): a strip of its own across the window,
    /// which the page leaves empty, with the buttons where AppKit puts them.
    var titlebar: (height: CGFloat, drag: [ClosedRange<CGFloat>])? {
      didSet {
        needsLayout = true
        if (oldValue == nil) != (titlebar == nil) { tellPage() }
      }
    }

    private var observers: [NSObjectProtocol] = []
    /// The title bar's own height, before the buttons were moved.
    private var barHeight: CGFloat?

    init(web: WKWebView, browsers: BrowserLayer) {
      self.web = web
      self.browsers = browsers
      super.init(frame: .zero)
      addSubview(web)
      addSubview(browsers)
      addSubview(strip)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("not from a coder") }

    private var zoom: CGFloat { web.pageZoom > 0 ? web.pageZoom : 1 }

    override func layout() {
      super.layout()
      web.frame = bounds
      browsers.frame = bounds
      let height = (titlebar?.height ?? WebShell.dragStripHeight) * zoom
      strip.frame = NSRect(x: 0, y: bounds.height - height, width: bounds.width, height: height)
      strip.drag = titlebar.map { bar in bar.drag.map { ($0.lowerBound * zoom)...($0.upperBound * zoom) } }
      placeWindowButtons()
    }

    /// The page was zoomed (View > Zoom In): its row is taller or shorter.
    func zoomChanged() {
      needsLayout = true
      tellPage()
    }

    override func viewDidMoveToWindow() {
      super.viewDidMoveToWindow()
      // The keyboard starts in the page, as it did when the page was the window's content.
      if let window, window.firstResponder === window { window.makeFirstResponder(web) }
      observers.forEach(NotificationCenter.default.removeObserver)
      observers = []
      guard let window else { return }
      // AppKit puts the buttons back where it keeps them when it lays the title bar out again.
      let again: [NSNotification.Name] = [
        NSWindow.didResizeNotification, NSWindow.didEndLiveResizeNotification, NSWindow.didBecomeKeyNotification,
        NSWindow.didResignKeyNotification, NSWindow.didBecomeMainNotification, NSWindow.didChangeBackingPropertiesNotification,
      ]
      for name in again {
        observers.append(
          NotificationCenter.default.addObserver(forName: name, object: window, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.placeWindowButtons() }
          })
      }
      for name in [NSWindow.didEnterFullScreenNotification, NSWindow.didExitFullScreenNotification] {
        observers.append(
          NotificationCenter.default.addObserver(forName: name, object: window, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
              self?.placeWindowButtons()
              self?.tellPage()
            }
          })
      }
      placeWindowButtons()
    }

    /// The window's buttons in the middle of the page's top row (AppKit's title bar is shorter):
    /// the title bar is made as tall as the row, and the buttons centred in it, as
    /// apps with a toolbar have them. Without a row of the page's, AppKit's own place.
    func placeWindowButtons() {
      guard let window, !window.styleMask.contains(.fullScreen) else { return }
      let buttons = [NSWindow.ButtonType.closeButton, .miniaturizeButton, .zoomButton].compactMap {
        window.standardWindowButton($0)
      }
      guard let first = buttons.first, let container = first.superview?.superview else { return }
      let own = barHeight ?? container.frame.height
      barHeight = own
      let height = titlebar.map { max($0.height * zoom, first.frame.height + 4) } ?? own
      var frame = container.frame
      frame.size.height = height
      frame.origin.y = window.frame.height - height
      if frame != container.frame { container.frame = frame }
      for button in buttons {
        let y = ((height - button.frame.height) / 2).rounded()
        if button.frame.minY != y { button.setFrameOrigin(NSPoint(x: button.frame.minX, y: y)) }
      }
    }

    /// How much room the page leaves for the buttons at the left of its row, and whether the
    /// window is in full screen (no buttons there): `--mac-lights` and `html.mac-fullscreen`.
    func tellPage() {
      guard let window else { return }
      let full = window.styleMask.contains(.fullScreen)
      let right = window.standardWindowButton(.zoomButton).map { $0.convert($0.bounds, to: nil).maxX } ?? 62
      let lights = Int(((right + 14) / zoom).rounded())
      web.evaluateJavaScript(
        "(function (r) { r.style.setProperty('--mac-lights', '\(lights)px'); r.classList.toggle('mac-fullscreen', \(full)); })(document.documentElement);",
        completionHandler: nil)
    }
  }

  /// The top of the window, where a title bar would be: drag it to move the window,
  /// double-click to zoom. The page under it would otherwise take every click. Over the
  /// page's own top row, only its empty parts (`drag`): its buttons get their clicks.
  final class WindowDragStrip: NSView {
    /// The parts of the strip that move the window, in points from the left; none: all of it.
    var drag: [ClosedRange<CGFloat>]?

    override var mouseDownCanMoveWindow: Bool { true }

    override func hitTest(_ point: NSPoint) -> NSView? {
      let p = convert(point, from: superview)
      guard bounds.contains(p) else { return nil }
      guard let drag else { return self }
      return drag.contains { $0.contains(p.x) } ? self : nil
    }

    override func mouseDown(with event: NSEvent) {
      if event.clickCount == 2 {
        window?.zoom(nil)
      } else {
        window?.performDrag(with: event)
      }
    }
  }

  /// Where downloads go, the app page's and the browser views' alike.
  enum Downloads {
    /// Into Downloads, under its own name ("shot 2.jpg" when "shot.jpg" is taken), like Safari.
    static func destination(for suggestedFilename: String) -> URL? {
      let fm = FileManager.default
      guard let dir = fm.urls(for: .downloadsDirectory, in: .userDomainMask).first else { return nil }
      let name = (suggestedFilename as NSString).lastPathComponent
      let base = (name as NSString).deletingPathExtension
      let ext = (name as NSString).pathExtension
      var url = dir.appendingPathComponent(name.isEmpty ? "download" : name)
      var n = 2
      while fm.fileExists(atPath: url.path) {
        url = dir.appendingPathComponent(ext.isEmpty ? "\(base) \(n)" : "\(base) \(n).\(ext)")
        n += 1
      }
      return url
    }

    /// The Downloads stack in the Dock bounces, as for Safari's downloads.
    static func finished(_ download: WKDownload) {
      if let path = download.progress.fileURL?.path {
        DistributedNotificationCenter.default().post(name: .init("com.apple.DownloadFileFinished"), object: path)
      }
    }
  }
#endif
