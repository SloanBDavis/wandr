#if os(macOS)
  import AppKit
  import CoreImage.CIFilterBuiltins
  import WandrCore
  import SwiftUI
  import UserNotifications

  /// The Mac is the hub: wandr runs here, so the Mac app connects to it
  /// by itself (through the daemon's local control endpoint, no pairing
  /// code), and is where phones get paired. The app carries its own
  /// wandr (Contents/Helpers/wandr, see scripts/build-daemon.sh) and
  /// starts it when none is running, so nothing else needs installing.
  @MainActor @Observable
  final class MacHub {
    enum State: Equatable {
      /// Checking for a running daemon.
      case looking
      /// No daemon answers on this Mac.
      case notRunning
      /// We launched `wandr` and are waiting for it.
      case starting
      /// Found it; pairing this app with it.
      case connecting
      case failed(String)
    }

    private(set) var state: State = .looking
    /// The local daemon while one answers.
    private(set) var daemon: LocalDaemon?
    /// The user chose to connect elsewhere or disconnected: stop auto-connecting.
    var paused = false

    @ObservationIgnored private var loop: Task<Void, Never>?
    @ObservationIgnored private var launched: Process?
    /// Between "start" and the process: the login shell is being asked for its environment.
    @ObservationIgnored private var launching = false
    /// Starts that died within a few seconds, to stop retrying a daemon that cannot run.
    @ObservationIgnored private var quickExits = 0
    @ObservationIgnored private var launchedAt = Date.distantPast
    @ObservationIgnored private var quitObserver: NSObjectProtocol?

    /// Where wandr keeps its state (`$WANDR_HOME` or `~/.wandr`).
    let stateDir = LocalDaemon.stateDirectory()

    /// The wandr to run: `$WANDR_BIN`, else the app's own, else an
    /// installed one (install.sh's `~/.local/bin`, Homebrew).
    var binary: URL? {
      let env = ProcessInfo.processInfo.environment
      let home = FileManager.default.homeDirectoryForCurrentUser.path
      let bundled = Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers/wandr").path
      let candidates = [
        env["WANDR_BIN"], bundled, "\(home)/.local/bin/wandr", "/opt/homebrew/bin/wandr", "/usr/local/bin/wandr",
      ]
      return candidates.compactMap { $0 }.first { FileManager.default.isExecutableFile(atPath: $0) }.map {
        URL(fileURLWithPath: $0)
      }
    }

    /// Whether the app starts wandr by itself when none is running.
    /// Off under UI tests, which run their own daemon.
    var autoStart: Bool { ProcessInfo.processInfo.environment["PC_NO_AUTOSTART"] == nil }

    static let installCommand = "curl -fsSL https://raw.githubusercontent.com/SloanBDavis/wandr/main/install.sh | sh"

    /// Watches for the local daemon until the app is connected to it.
    func run(_ model: AppModel) {
      loop?.cancel()
      loop = Task { [weak self, weak model] in
        while !Task.isCancelled {
          guard let self, let model else { return }
          await self.tick(model)
          // Quick while not connected, so a daemon that comes up is noticed at once.
          let settled = model.isPaired && model.client.status == .open
          try? await Task.sleep(for: .seconds(settled ? 10 : 1.5))
        }
      }
    }

    private func tick(_ model: AppModel) async {
      let found = await LocalDaemon.find(in: stateDir)
      daemon = found
      // This Mac's wandr is down while the app wants it: start the app's own.
      let wantsLocal = !paused && (!model.isPaired || isLocal(model.creds))
      if found == nil, wantsLocal, autoStart, !launching, !runsOwnDaemon, binary != nil {
        if quickExits < 3 {
          startDaemon()
        } else if state != .notRunning, !model.isPaired {
          state = .failed("wandr keeps stopping right after it starts. Its log: \(logPath)")
        }
      }
      // Paired with "this Mac", but this Mac's wandr now runs elsewhere
      // (another port, another state folder): follow the one that answers.
      if model.isPaired, !paused, isLocal(model.creds), let found,
        model.creds?.baseURL.port != found.control.port
      {
        model.unpair(reason: nil, tellHost: false)
      }
      guard !model.isPaired, !paused else { return }
      guard let found else {
        if case .failed = state { return }
        if state != .starting || !(launching || runsOwnDaemon) { state = .notRunning }
        return
      }
      state = .connecting
      do {
        let creds = try await found.pairThisApp(deviceName: Device.name, clientId: Device.clientId)
        model.adopt(creds)
        state = .looking
      } catch {
        state = .failed("\(error)")
      }
    }

    /// Connect to the local daemon again (after "Disconnect" or connecting elsewhere).
    func resume(_ model: AppModel) {
      paused = false
      state = .looking
      run(model)
    }

    var logPath: String { stateDir.appendingPathComponent("daemon.log").path }

    /// Starts `wandr` with the environment of the user's login shell (so agents
    /// on their PATH are found), logging to `<state>/daemon.log`. The app stops it
    /// when it quits; closing the window keeps it running, so phones stay connected.
    func startDaemon() {
      guard let bin = binary, !launching, !runsOwnDaemon else { return }
      launching = true
      state = .starting
      Task {
        let environment = await Self.loginEnvironment()
        launching = false
        launch(bin, environment: environment)
      }
    }

    /// What the user's login shell would give wandr, their PATH above all: an app
    /// opened from the Dock has only the system's. Asked with `env`, which zsh,
    /// bash, fish and nushell all run the same way; a command line that started
    /// wandr itself would have to be written in each shell's own language. A
    /// shell that does not answer leaves zsh's, then the app's own.
    private static func loginEnvironment() async -> [String: String] {
      let own = ProcessInfo.processInfo.environment
      var shells = ["/bin/zsh"]
      if let shell = own["SHELL"], shell != "/bin/zsh" { shells.insert(shell, at: 0) }
      for shell in shells {
        if let theirs = await environment(ofLoginShell: shell) { return own.merging(theirs) { _, new in new } }
      }
      return own
    }

    private static func environment(ofLoginShell shell: String) async -> [String: String]? {
      // Into a file only this user reads, not a pipe: something a profile leaves
      // running would hold a pipe open.
      let fm = FileManager.default
      let file = fm.temporaryDirectory.appendingPathComponent("wandr-env-\(UUID().uuidString)")
      guard fm.createFile(atPath: file.path, contents: nil, attributes: [.posixPermissions: 0o600]),
        let out = try? FileHandle(forWritingTo: file)
      else { return nil }
      defer { try? fm.removeItem(at: file) }
      let p = Process()
      p.executableURL = URL(fileURLWithPath: shell)
      p.arguments = ["-l", "-c", "/usr/bin/env -0"]
      p.standardInput = FileHandle.nullDevice
      p.standardOutput = out
      p.standardError = FileHandle.nullDevice
      guard (try? p.run()) != nil else { return nil }
      // A profile that waits for something must not keep wandr from starting.
      let deadline = Date().addingTimeInterval(5)
      while p.isRunning, Date() < deadline { try? await Task.sleep(for: .milliseconds(50)) }
      guard !p.isRunning else {
        p.terminate()
        return nil
      }
      guard p.terminationStatus == 0, let data = try? Data(contentsOf: file) else { return nil }
      var env: [String: String] = [:]
      for entry in data.split(separator: 0) {
        let pair = String(decoding: entry, as: UTF8.self).split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
        // What a profile printed before `env` ran is in front of the first name.
        if pair.count == 2, let name = pair[0].split(separator: "\n").last { env[String(name)] = String(pair[1]) }
      }
      return env["PATH"] == nil ? nil : env
    }

    private func launch(_ bin: URL, environment: [String: String]) {
      // wandr's state is this user's alone, and so is the log: it holds pairing links.
      try? FileManager.default.createDirectory(
        at: stateDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
      let fd = open(logPath, O_WRONLY | O_APPEND | O_CREAT, 0o600)
      // A log an earlier version made could be read by everyone.
      if fd >= 0 { fchmod(fd, 0o600) }
      let log = fd >= 0 ? FileHandle(fileDescriptor: fd, closeOnDealloc: true) : FileHandle.nullDevice
      let p = Process()
      p.executableURL = bin
      p.arguments = ["--no-qr"]
      var env = environment
      env["WANDR_HOME"] = stateDir.path
      p.environment = env
      p.standardInput = FileHandle.nullDevice
      p.standardOutput = log
      p.standardError = log
      p.terminationHandler = { [weak self] proc in
        Task { @MainActor in
          guard let self, self.launched === proc else { return }
          if Date().timeIntervalSince(self.launchedAt) < 10 { self.quickExits += 1 }
        }
      }
      do {
        try p.run()
        launched = p
        launchedAt = Date()
        state = .starting
        quitObserver = quitObserver
          ?? NotificationCenter.default.addObserver(
            forName: NSApplication.willTerminateNotification, object: nil, queue: .main
          ) { [weak self] _ in
            MainActor.assumeIsolated { self?.stopDaemon() }
          }
      } catch {
        state = .failed("Could not start wandr: \(error.localizedDescription)")
      }
    }

    /// Stops the wandr this app started (SIGTERM: it saves its state and exits).
    func stopDaemon() {
      guard let p = launched, p.isRunning else { return }
      p.terminate()
      let deadline = Date().addingTimeInterval(3)
      while p.isRunning, Date() < deadline { usleep(50_000) }
    }

    /// The app started the wandr that runs on this Mac: quitting the app stops
    /// it, and every agent with it.
    var runsOwnDaemon: Bool { launched?.isRunning == true }

    /// Asks before a quit, or the restart of an update, that would stop chats
    /// that are working or waiting for an answer. True: go on.
    func confirmQuit(_ model: AppModel, toUpdate: Bool = false) -> Bool {
      guard runsOwnDaemon, isLocal(model.creds) else { return true }
      let busy = model.client.sessions.filter { $0.status == .running || $0.status == .waiting }.count
      guard busy > 0 else { return true }
      let alert = NSAlert()
      let chats = busy == 1 ? "1 chat is" : "\(busy) chats are"
      alert.messageText = toUpdate ? "Update while \(chats) working?" : "Quit while \(chats) working?"
      alert.informativeText =
        "\(toUpdate ? "Updating restarts" : "Quitting stops") wandr on this Mac, and every chat stops with it. You can continue them afterwards; what an agent was in the middle of is lost."
      alert.addButton(withTitle: toUpdate ? "Update and Restart" : "Quit")
      alert.addButton(withTitle: "Cancel")
      return alert.runModal() == .alertFirstButtonReturn
    }

    /// Whether the app is connected to the daemon on this Mac (not another computer).
    func isLocal(_ creds: HostCredentials?) -> Bool {
      guard let host = creds?.baseURL.host?.lowercased() else { return false }
      return host == "127.0.0.1" || host == "localhost" || host == "::1"
    }
  }

  /// Quitting stops the wandr this app started: while chats are working, the app asks first.
  /// Notifications show while the app is in front too, and a click opens its chat.
  final class MacAppDelegate: NSObject, NSApplicationDelegate, UNUserNotificationCenterDelegate {
    /// The app's model, set at launch.
    static weak var model: AppModel?

    func applicationWillFinishLaunching(_ notification: Notification) {
      // Before launch ends, so the click on a notification that opened the app reaches it.
      UNUserNotificationCenter.current().delegate = self
    }

    /// AppModel already leaves out the chats on screen (`visibleSessions`).
    nonisolated func userNotificationCenter(
      _ center: UNUserNotificationCenter, willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
      [.banner, .sound, .list]
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
      let id = response.notification.request.content.userInfo["sessionId"] as? String
      if let id { await MainActor.run { NotificationRouter.shared.open(id) } }
    }

    /// True when no chat would stop, or the user said to go on.
    static func mayQuit(toUpdate: Bool = false) -> Bool {
      guard let model else { return true }
      return model.hub.confirmQuit(model, toUpdate: toUpdate)
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
      // An update asked before it began to download.
      if case .installing = Updater.shared.state { return .terminateNow }
      return Self.mayQuit() ? .terminateNow : .terminateCancel
    }
  }

  // MARK: - Not connected yet

  /// Shown instead of the phone's pairing screen: wandr on this Mac is
  /// found and connected automatically; this explains what to do when it isn't running.
  struct MacSetupView: View {
    @Environment(AppModel.self) private var model
    @State private var connectElsewhere = false

    var body: some View {
      let hub = model.hub
      ScrollView {
        VStack(spacing: 22) {
          Image("AppIconImage")
            .resizable()
            .frame(width: 96, height: 96)
            .clipShape(.rect(cornerRadius: 22))
          Text("wandr on this Mac")
            .font(.largeTitle.bold())
          if let reason = model.pairReason {
            Label(reason, systemImage: "info.circle")
              .foregroundStyle(.secondary)
              .accessibilityIdentifier("pair-reason")
          }
          status(hub)
          Divider().frame(maxWidth: 320)
          Button("Connect to another computer…") {
            hub.paused = true
            connectElsewhere = true
          }
          .buttonStyle(.link)
          .accessibilityIdentifier("connect-elsewhere")
        }
        .padding(40)
        .frame(maxWidth: 560)
        .frame(maxWidth: .infinity)
      }
      .background(Color.appBackground)
      .sheet(isPresented: $connectElsewhere, onDismiss: {
        if !model.isPaired { hub.resume(model) }
      }) {
        PairingView()
          .frame(minWidth: 460, minHeight: 520)
          .toolbar {
            ToolbarItem(placement: .cancellationAction) {
              Button("Cancel") { connectElsewhere = false }
            }
          }
      }
      .onChange(of: model.isPaired) { _, paired in
        if paired { connectElsewhere = false }
      }
      .axContainer("mac-setup")
    }

    @ViewBuilder
    private func status(_ hub: MacHub) -> some View {
      switch hub.paused ? .notRunning : hub.state {
      case .looking, .connecting:
        ProgressView(hub.state == .connecting ? "Connecting…" : "Looking for wandr…")
          .accessibilityIdentifier("mac-setup-looking")
      case .starting:
        ProgressView("Starting wandr…")
          .accessibilityIdentifier("mac-setup-starting")
      case .failed(let why):
        Label(why, systemImage: "exclamationmark.triangle.fill")
          .foregroundStyle(Theme.danger)
          .multilineTextAlignment(.center)
        Button("Try again") { hub.resume(model) }
          .buttonStyle(.graphitePrimary)
      case .notRunning:
        if hub.paused {
          Button("Connect to wandr on this Mac") { hub.resume(model) }
            .buttonStyle(.graphitePrimary)
            .controlSize(.large)
            .accessibilityIdentifier("mac-setup-resume")
        } else if hub.binary != nil {
          Text("wandr is installed but not running.")
            .foregroundStyle(.secondary)
          Button("Start wandr") { hub.startDaemon() }
            .buttonStyle(.graphitePrimary)
            .controlSize(.large)
            .accessibilityIdentifier("mac-setup-start")
          Text("Or run `wandr` in a terminal. This window connects as soon as it is up.")
            .font(.callout)
            .foregroundStyle(.secondary)
        } else {
          Text("Install it with this command, then run `wandr` in a terminal. This window connects as soon as it is up.")
            .foregroundStyle(.secondary)
            .multilineTextAlignment(.center)
          CommandBox(command: MacHub.installCommand)
        }
      }
    }
  }

  /// A command with a copy button.
  struct CommandBox: View {
    let command: String
    @State private var copied = false

    var body: some View {
      HStack {
        Text(command)
          .font(.callout.monospaced())
          .textSelection(.enabled)
          .lineLimit(2)
        Spacer(minLength: 8)
        Button(copied ? "Copied" : "Copy", systemImage: copied ? "checkmark" : "doc.on.doc") {
          Clipboard.copy(command)
          copied = true
        }
        .labelStyle(.iconOnly)
        .buttonStyle(.borderless)
      }
      .padding(12)
      .background(.fill.tertiary, in: .rect(cornerRadius: 10))
    }
  }

  // MARK: - Pair a phone

  /// The QR code a phone scans (and the code to type), from the local daemon.
  struct PairPhoneView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var code: LocalDaemon.PairCode?
    @State private var error: String?
    @State private var publicURL: String?

    var body: some View {
      VStack(spacing: 18) {
        Text("Pair a phone")
          .font(.title.bold())
        Text("Open wandr on your iPhone and tap **Scan QR code**.")
          .foregroundStyle(.secondary)
        if let code {
          QRCodeView(text: code.pairUrl)
            .frame(width: 240, height: 240)
            .padding(12)
            .background(.white, in: .rect(cornerRadius: 16))
            .accessibilityIdentifier("pair-phone-qr")
          VStack(spacing: 4) {
            Text("Or type this code")
              .font(.caption)
              .foregroundStyle(.secondary)
            Text(code.code)
              .font(.title2.monospaced().bold())
              .textSelection(.enabled)
              .accessibilityIdentifier("pair-wandr")
            if let exp = code.expires {
              Text("Expires \(exp, style: .relative)")
                .font(.caption)
                .foregroundStyle(.secondary)
            }
          }
          if publicURL == nil {
            Label(
              "Your phone can only reach this Mac through Tailscale or a tunnel. Run `wandr setup` once to set that up.",
              systemImage: "exclamationmark.triangle"
            )
            .font(.callout)
            .foregroundStyle(Theme.attention)
            .multilineTextAlignment(.center)
          }
        } else if let error {
          ContentUnavailableView("Cannot get a pairing code", systemImage: "exclamationmark.triangle", description: Text(error))
        } else {
          ProgressView().frame(width: 240, height: 240)
        }
        HStack {
          Button("New code", systemImage: "arrow.clockwise") { Task { await load() } }
          Spacer()
          Button("Done") { dismiss() }
            .keyboardShortcut(.defaultAction)
        }
      }
      .padding(28)
      .frame(width: 420)
      .task { await load() }
      .axContainer("pair-phone")
    }

    private func load() async {
      guard let d = await LocalDaemon.find(in: model.hub.stateDir) else {
        error = "wandr is not running on this Mac."
        return
      }
      do {
        publicURL = try await d.status().url
        code = try await d.newPairCode()
        error = nil
      } catch {
        self.error = "\(error)"
      }
    }
  }

  /// A crisp QR code for `text`.
  struct QRCodeView: View {
    let text: String

    var body: some View {
      if let img = Self.image(text) {
        Image(nsImage: img)
          .interpolation(.none)
          .resizable()
          .scaledToFit()
          .accessibilityLabel("Pairing QR code")
      }
    }

    static func image(_ text: String) -> NSImage? {
      let f = CIFilter.qrCodeGenerator()
      f.message = Data(text.utf8)
      f.correctionLevel = "M"
      guard let out = f.outputImage?.transformed(by: CGAffineTransform(scaleX: 10, y: 10)) else { return nil }
      let rep = NSCIImageRep(ciImage: out)
      let img = NSImage(size: rep.size)
      img.addRepresentation(rep)
      return img
    }
  }
#endif
