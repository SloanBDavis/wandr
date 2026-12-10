import ImageIO
import PhotosUI
import WandrCore
import SwiftUI
import UniformTypeIdentifiers

#if os(iOS)
  import UIKit
#else
  import AppKit
#endif

/// The composer: pickers as native menus (harness, model, mode, folder),
/// photos, slash-command palette, send and stop.
struct ComposerView: View {
  enum Mode: Equatable {
    case new
    case session(SessionInfo)
  }

  @Environment(AppModel.self) private var model
  let mode: Mode
  @Binding var prefill: String?
  @State private var text = ""
  @State private var photoItems: [PhotosPickerItem] = []
  @State private var attachments: [PreparedImage] = []
  @State private var commands: [SlashCommand] = []
  @State private var showFolders = false
  /// Mac, wandr on this Mac: the system's folder chooser.
  @State private var chooseLocalFolder = false
  @State private var sending = false
  /// A Stop that would take background work down too, waiting for the user's yes.
  @State private var stopAll: StopAll?
  @FocusState private var focused: Bool

  struct StopAll: Identifiable {
    let id = UUID()
    let sessionId: String
    let message: String
  }

  private var session: SessionInfo? {
    if case .session(let s) = mode { return model.client.session(s.id) ?? s }
    return nil
  }

  private var canSend: Bool {
    !sending && (!text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !attachments.isEmpty)
  }

  var body: some View {
    VStack(spacing: 8) {
      if let palette = slashMatches, !palette.isEmpty {
        SlashPalette(groups: palette) { cmd in
          text = "/\(cmd.name) "
        }
      }
      if let s = session, let queued = s.queued, !queued.isEmpty {
        QueuedMessages(queued: queued, held: s.isQueueHeld) { m in
          model.client.unqueue(s.id, itemId: m.id)
          if text.isEmpty { text = m.text }
        } sendNow: {
          model.client.sendQueued(s.id)
        }
      }
      VStack(alignment: .leading, spacing: 10) {
        if !attachments.isEmpty { attachmentStrip }
        HStack(alignment: .bottom, spacing: 10) {
          PhotosPicker(selection: $photoItems, maxSelectionCount: 6, matching: .images) {
            Image(systemName: "plus")
              .font(.body.weight(.semibold))
              .foregroundStyle(.secondary)
              .frame(width: 32, height: 32)
              .background(Theme.chip, in: .circle)
          }
          .buttonStyle(.plain)
          .accessibilityLabel("Add photos")
          .accessibilityIdentifier("composer-photos")
          TextField(placeholder, text: $text, axis: .vertical)
            .lineLimit(1...8)
            .textFieldStyle(.plain)
            .focused($focused)
            .padding(.vertical, 8)
            #if os(macOS)
              .onSubmit { send() }
            #endif
            .accessibilityIdentifier("composer-input")
          sendButton
        }
        pickers
      }
      // Concentric corners: 12pt inset in a 26pt rounded box leaves 14, the
      // radius of the 28pt capsule chips and the 32pt round buttons near enough.
      .padding(12)
      .glassEffect(.regular, in: .rect(cornerRadius: 26, style: .continuous))
    }
    .padding(.horizontal, 12)
    .padding(.bottom, 8)
    .padding(.top, 4)
    .onChange(of: photoItems) { _, items in
      Task { await loadPhotos(items) }
    }
    .onChange(of: prefill) { _, p in
      if let p {
        text = p
        prefill = nil
        focused = true
      }
    }
    .task(id: session?.id) { await refreshCommands() }
    // A remembered folder that is gone (deleted, or from another computer) falls back to home.
    .task(id: "\(model.client.status == .open)|\(model.draft.cwd)") {
      if mode == .new, model.client.status == .open { await model.checkDraftFolder() }
    }
    .sheet(isPresented: $showFolders) {
      NavigationStack {
        FolderPicker(start: model.draft.cwd) { path in
          model.pickFolder(path)
          showFolders = false
        }
      }
      #if os(macOS)
        .frame(minWidth: 480, idealWidth: 520, minHeight: 520, idealHeight: 600)
      #endif
      .presentationDetents([.medium, .large])
    }
    #if os(macOS)
      .fileImporter(isPresented: $chooseLocalFolder, allowedContentTypes: [.folder]) { result in
        if case .success(let url) = result { model.pickFolder(url.path) }
      }
      .fileDialogDefaultDirectory(URL(fileURLWithPath: model.draft.cwd, isDirectory: true))
      .fileDialogConfirmationLabel("Use Folder")
    #endif
    .alert(
      "Stop everything?",
      isPresented: Binding(get: { stopAll != nil }, set: { if !$0 { stopAll = nil } }),
      presenting: stopAll
    ) { a in
      Button("Stop all", role: .destructive) { interrupt(a.sessionId) }
        .accessibilityIdentifier("stop-all-dialog-confirm")
      Button("Keep running", role: .cancel) {}
    } message: { a in
      Text(a.message)
    }
  }

  private var placeholder: String {
    if let s = session { return "Message \(Agents.shortLabel(s, model.client.host))" }
    let d = model.draft
    let info = Agents.find(model.client.host, d.harness)
    return "Message \(info?.name ?? "the agent")"
  }

  @ViewBuilder
  private var sendButton: some View {
    if let s = session, s.status == .running, !canSend {
      Button {
        stop(s)
      } label: {
        Image(systemName: "stop.fill")
          .font(.footnote.weight(.bold))
          .foregroundStyle(Theme.onInk)
          .frame(width: 32, height: 32)
          .background(Theme.ink, in: .circle)
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Stop")
      .accessibilityIdentifier("composer-stop")
    } else {
      Button {
        send()
      } label: {
        Image(systemName: "arrow.up")
          .font(.subheadline.weight(.bold))
          .foregroundStyle(canSend ? Theme.onInk : Color.secondary)
          .frame(width: 32, height: 32)
          .background(canSend ? Theme.ink : Theme.chip, in: .circle)
          .animation(.easeOut(duration: 0.15), value: canSend)
      }
      .buttonStyle(.plain)
      .disabled(!canSend)
      .keyboardShortcut(.return, modifiers: .command)
      .accessibilityLabel("Send")
      .accessibilityIdentifier("composer-send")
    }
  }

  /// An agent that cannot stop its turn alone takes its background work down with it: say so first.
  private func stop(_ s: SessionInfo) {
    let info = Agents.find(model.client.host, s.agent ?? "claude")
    let work = info?.stopsBackground == true ? model.client.chat(s.id).backgroundWork : []
    guard !work.isEmpty else { return interrupt(s.id) }
    stopAll = StopAll(
      sessionId: s.id,
      message: Self.stopMessage(
        name: info?.shortName ?? info?.name ?? "The agent", work: work, queued: s.queued?.isEmpty == false,
        afterStep: info?.stepMessages == true))
  }

  private func interrupt(_ sessionId: String) {
    model.client.interrupt(sessionId)
    Haptics.play(.deny)
  }

  /// What such a Stop takes down, and what to do instead (the web app's words).
  static func stopMessage(name: String, work: [ToolItem], queued: Bool, afterStep: Bool) -> String {
    let what = "\(name) stops everything at once: \(workWords(work)) running in the background will stop too."
    guard afterStep else { return what }
    return "\(what) \(queued ? "Your queued message" : "A message") goes out after this step without stopping anything."
  }

  /// "2 sub-agents and a command".
  static func workWords(_ work: [ToolItem]) -> String {
    let count = { (n: Int, one: String) in n == 1 ? "a \(one)" : "\(n) \(one)s" }
    let agents = work.filter { $0.name == "Task" }.count
    let commands = work.count - agents
    return [agents > 0 ? count(agents, "sub-agent") : "", commands > 0 ? count(commands, "command") : ""]
      .filter { !$0.isEmpty }
      .joined(separator: " and ")
  }

  // MARK: pickers

  @ViewBuilder
  private var pickers: some View {
    ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: 8) {
        switch mode {
        case .new:
          harnessMenu
          let agent = Agents.find(model.client.host, model.draft.harness)
          let options = Agents.modelOptions(agent)
          modelMenu(
            options: options, current: model.draft.model,
            levels: Agents.efforts(agent, model: model.draft.model),
            effort: model.draft.effort ?? Agents.currentModel(model.draft.model, options)?.defaultEffort,
            pickEffort: { model.pickEffort($0) }
          ) {
            model.pickModel($0)
          }
          modeMenu(modes: Agents.modes(Agents.find(model.client.host, model.draft.harness)), current: model.draft.mode) {
            model.pickMode($0)
          }
          Button {
            #if os(macOS)
              // The computer is this Mac: Finder's chooser, with Recents, favorites and search.
              if model.hub.isLocal(model.creds) {
                chooseLocalFolder = true
                return
              }
            #endif
            showFolders = true
          } label: {
            Label(folderName(model.draft.cwd), systemImage: "folder")
          }
          .buttonStyle(.graphite)
          .accessibilityIdentifier("picker-folder")
        case .session:
          if let s = session {
            let options = Agents.sessionModels(s, model.client.host)
            let levels = Agents.efforts(session: s, model.client.host)
            if !options.isEmpty || !levels.isEmpty {
              modelMenu(
                options: options, current: s.model, levels: levels,
                effort: s.effort ?? Agents.currentModel(s.model, options)?.defaultEffort,
                pickEffort: { model.client.setEffort(s.id, $0) }
              ) { m in
                if let m { model.client.setModel(s.id, m) }
              }
            }
            // Cursor chats (followed from its app) have no modes to switch here.
            if !Agents.modes(s).isEmpty {
              modeMenu(modes: Agents.modes(s), current: s.permissionMode ?? .default) { model.client.setMode(s.id, $0) }
            }
            Label(folderName(s.cwd), systemImage: "folder")
              .font(.callout)
              .foregroundStyle(.secondary)
              .padding(.horizontal, 6)
            // Live from the session where the agent reports it, else the last turn's.
            if let c = s.context.map({ (tokens: $0.tokens, window: $0.window) }) ?? model.client.chat(s.id).context {
              ContextMeter(tokens: c.tokens, window: c.window)
            }
          }
        }
      }
      .controlSize(.small)
    }
  }

  private var harnessMenu: some View {
    let d = model.draft
    let agents = Agents.pickerList(model.client.host)
    let ready = agents.filter(\.available)
    let missing = agents.filter { !$0.available }
    // Installed agents, then the terminal; agents that are not installed sit
    // in a submenu instead of burying the terminal under a dozen dead rows.
    return Menu {
      ForEach(ready) { a in
        Button {
          model.pickHarness(a.id)
          Haptics.play(.select)
        } label: {
          if a.id == d.harness {
            Label(a.name, systemImage: "checkmark")
          } else {
            Text(a.name)
          }
        }
      }
      Divider()
      Button {
        Task { await model.openTerminal() }
      } label: {
        Label("Terminal", systemImage: "apple.terminal")
      }
      .accessibilityIdentifier("picker-terminal")
      if !missing.isEmpty {
        Divider()
        Menu("Not installed") {
          ForEach(missing) { a in
            Button {
              model.pickHarness(a.id)
            } label: {
              Text(a.name)
              Text(a.setupHint ?? "Not installed")
            }
          }
        }
      }
    } label: {
      Text(Agents.find(model.client.host, d.harness)?.name ?? d.harness)
        .graphiteChip()
    }
    .menuStyle(.button)
    .buttonStyle(.plain)
    .menuIndicator(.hidden)
    .accessibilityIdentifier("picker-harness")
  }

  /// The model, and the thinking level when the model has levels: one chip
  /// ("Opus 4.7 · High"), so the composer's row still fits a phone.
  private func modelMenu(
    options: [ModelOption], current: String?, levels: [EffortOption] = [], effort: String? = nil,
    pickEffort: @escaping (String) -> Void = { _ in }, pick: @escaping (String?) -> Void
  ) -> some View {
    let label = Agents.modelLabel(current, options) ?? "Default model"
    let level = levels.isEmpty ? nil : Agents.effortLabel(effort, levels)
    return Menu {
      Section("Model") {
        if options.isEmpty {
          Text("Its models appear after the first message")
        }
        ForEach(options) { o in
          Button {
            pick(o.isDefault == true ? nil : o.id)
          } label: {
            let selected = Agents.currentModel(current, options)?.id == o.id
            if selected {
              Label(o.name ?? o.id, systemImage: "checkmark")
            } else {
              Text(o.name ?? o.id)
            }
            if let d = o.description { Text(d) }
          }
        }
      }
      if !levels.isEmpty {
        Section("Thinking") {
          ForEach(levels) { l in
            Button {
              pickEffort(l.id)
              Haptics.play(.select)
            } label: {
              if l.id == effort {
                Label(l.label, systemImage: "checkmark")
              } else {
                Text(l.label)
              }
              if let d = l.description { Text(d) }
            }
            .accessibilityIdentifier("effort-\(l.id)")
          }
        }
      }
    } label: {
      Label(level.map { "\(label) · \($0)" } ?? label, systemImage: "cpu")
        .graphiteChip()
    }
    .menuStyle(.button)
    .buttonStyle(.plain)
    .menuIndicator(.hidden)
    .accessibilityIdentifier("picker-model")
  }

  private func modeMenu(modes: [PermissionMode], current: PermissionMode, pick: @escaping (PermissionMode) -> Void) -> some View {
    Menu {
      ForEach(modes) { m in
        Button(role: m == .bypassPermissions ? .destructive : nil) {
          pick(m)
          Haptics.play(.select)
        } label: {
          Label(m.label, systemImage: m == current ? "checkmark" : m.symbol)
          Text(m.hint)
        }
      }
    } label: {
      Label(current.shortLabel, systemImage: current.symbol)
        .graphiteChip()
    }
    .menuStyle(.button)
    .buttonStyle(.plain)
    .menuIndicator(.hidden)
    .accessibilityIdentifier("picker-mode")
  }

  private func folderName(_ path: String) -> String {
    let t = tildePath(path, home: model.client.host?.home)
    return t == "~" ? "~" : (t.split(separator: "/").last.map(String.init) ?? t)
  }

  // MARK: attachments

  private var attachmentStrip: some View {
    ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: 8) {
        ForEach(attachments) { a in
          ZStack(alignment: .topTrailing) {
            Image(platformImage: a.preview)
              .resizable()
              .scaledToFill()
              .frame(width: 64, height: 64)
              .clipShape(.rect(cornerRadius: 12))
            Button {
              attachments.removeAll { $0.id == a.id }
            } label: {
              Image(systemName: "xmark.circle.fill")
                .symbolRenderingMode(.palette)
                .foregroundStyle(.white, .black.opacity(0.6))
            }
            .buttonStyle(.plain)
            .padding(3)
            .accessibilityLabel("Remove photo")
          }
        }
      }
    }
  }

  private func loadPhotos(_ items: [PhotosPickerItem]) async {
    guard !items.isEmpty else { return }
    for item in items {
      if let data = try? await item.loadTransferable(type: Data.self), let p = await PreparedImage.make(from: data) {
        attachments.append(p)
      }
    }
    photoItems = []
  }

  // MARK: slash commands

  private var slashMatches: [SlashCommands.Group]? {
    guard text.hasPrefix("/"), !text.contains(" "), !text.contains("\n") else { return nil }
    let list = commands.isEmpty ? (Agents.find(model.client.host, model.draft.harness)?.commands ?? []) : commands
    return SlashCommands.group(list, typed: String(text.dropFirst()))
  }

  private func refreshCommands() async {
    guard let s = session else {
      commands = []
      return
    }
    if let list = try? await model.client.commands(s.id) { commands = list }
  }

  // MARK: send

  private func send() {
    let body = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard canSend else { return }
    let photos = attachments
    let images = photos.map(\.attachment)
    text = ""
    attachments = []
    Haptics.play(.send)
    switch mode {
    case .new:
      sending = true
      Task {
        if await model.startChat(text: body, attachments: images) == nil {
          // No chat was made (the toast says why): the message is back in the box, to send again.
          model.client.clearStarting()
          if text.isEmpty { text = body }
          if attachments.isEmpty { attachments = photos }
        }
        sending = false
      }
    case .session(let s):
      Task { await model.client.sendChat(s.id, text: body, attachments: images) }
    }
  }
}

/// The slash-command palette above the composer, grouped by source.
struct SlashPalette: View {
  let groups: [SlashCommands.Group]
  var pick: (SlashCommand) -> Void

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 4) {
        ForEach(groups) { g in
          Text(g.label)
            .font(.caption.weight(.semibold))
            .foregroundStyle(.secondary)
            .padding(.top, 6)
          ForEach(g.items) { c in
            Button {
              pick(c)
            } label: {
              HStack(alignment: .firstTextBaseline) {
                Text("/\(c.name)").font(.body.monospaced())
                if let h = c.argumentHint { Text(h).font(.caption.monospaced()).foregroundStyle(.secondary) }
                Spacer()
                if let d = c.description {
                  Text(d).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
              }
              .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("slash-command")
          }
        }
      }
      .padding(12)
    }
    .frame(maxHeight: 240)
    .glassEffect(.regular, in: .rect(cornerRadius: 20))
    .axContainer("slash-palette")
  }
}

/// Messages that wait for the agent, above the message box: each can be taken
/// back, and after a turn that was stopped or failed (`held`) they are sent from here.
struct QueuedMessages: View {
  let queued: [QueuedMessage]
  let held: Bool
  var takeBack: (QueuedMessage) -> Void
  var sendNow: () -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack {
        Label(queued.count == 1 ? "1 message waiting" : "\(queued.count) messages waiting", systemImage: "clock")
          .font(.caption.weight(.semibold))
          .foregroundStyle(.secondary)
        Spacer(minLength: 8)
        if held {
          Button("Send now", action: sendNow)
            .buttonStyle(.graphite)
            .controlSize(.small)
            .accessibilityIdentifier("queued-send")
        }
      }
      ForEach(queued) { m in
        HStack(spacing: 8) {
          if m.images?.isEmpty == false || m.files?.isEmpty == false {
            Image(systemName: "paperclip").font(.caption).foregroundStyle(.secondary)
          }
          Text(m.text.isEmpty ? "Attachment" : m.text)
            .font(.subheadline)
            .lineLimit(1)
          Spacer(minLength: 8)
          Button {
            takeBack(m)
          } label: {
            Image(systemName: "arrow.uturn.backward")
              .font(.caption.weight(.semibold))
              .foregroundStyle(.secondary)
              .frame(width: 26, height: 26)
              .background(Theme.chip, in: .circle)
          }
          .buttonStyle(.plain)
          .accessibilityLabel("Take back")
          .accessibilityIdentifier("queued-take-back")
        }
      }
    }
    .padding(.leading, 14)
    .padding(.trailing, 10)
    .padding(.vertical, 10)
    .glassEffect(.regular, in: .rect(cornerRadius: 20, style: .continuous))
    .axContainer("queued-messages")
  }
}

/// A photo ready to send, sized like the web client's (lib/image.ts): at most
/// 1568 pixels on its long side, which is what vision models use at full
/// fidelity, as a JPEG; a small PNG (a screenshot) goes as it is. Pixels, not
/// points: the screen's scale has no part in it.
nonisolated struct PreparedImage: Identifiable {
  let id = UUID()
  let preview: PlatformImage
  let attachment: WandrCore.Attachment

  private static let maxEdge = 1568
  private static let quality = 0.85

  /// Off the main thread: decoding a 48-megapixel photo takes a moment.
  @concurrent static func make(from data: Data) async -> PreparedImage? {
    guard let source = CGImageSourceCreateWithData(data as CFData, nil),
      let size = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
      let width = size[kCGImagePropertyPixelWidth] as? Int, let height = size[kCGImagePropertyPixelHeight] as? Int
    else { return nil }
    let edge = min(max(width, height), maxEdge)
    // Decoded at the size it is sent, turned the way it was taken.
    let scaled: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceThumbnailMaxPixelSize: edge,
    ]
    guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, scaled as CFDictionary) else { return nil }
    #if os(iOS)
      let preview = UIImage(cgImage: image)
    #else
      let preview = NSImage(cgImage: image, size: .zero)
    #endif
    let isPNG = CGImageSourceGetType(source) as String? == UTType.png.identifier
    if isPNG, edge == max(width, height), data.count < 1_500_000 {
      return PreparedImage(
        preview: preview, attachment: .init(mediaType: "image/png", name: "photo.png", data: data.base64EncodedString()))
    }
    let jpeg = NSMutableData()
    guard let out = CGImageDestinationCreateWithData(jpeg, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
    CGImageDestinationAddImage(out, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
    guard CGImageDestinationFinalize(out) else { return nil }
    return PreparedImage(
      preview: preview, attachment: .init(mediaType: "image/jpeg", name: "photo.jpg", data: jpeg.base64EncodedString()))
  }
}

/// How full the model's context is: a small ring and a percentage beside the
/// composer's pickers, with the token counts on hover.
struct ContextMeter: View {
  let tokens: Double
  let window: Double

  private var fraction: Double { min(1, max(0, tokens / window)) }

  private var tint: Color {
    fraction >= 0.9 ? Theme.danger : fraction >= 0.75 ? Theme.attention : .secondary
  }

  private static func short(_ n: Double) -> String {
    n >= 1_000_000 ? String(format: "%.1fM", n / 1_000_000) : n >= 1000 ? String(format: "%.0fk", n / 1000) : String(Int(n))
  }

  var body: some View {
    HStack(spacing: 5) {
      ZStack {
        Circle().stroke(Theme.chip, lineWidth: 2.5)
        Circle()
          .trim(from: 0, to: max(0.02, fraction))
          .stroke(tint, style: StrokeStyle(lineWidth: 2.5, lineCap: .round))
          .rotationEffect(.degrees(-90))
      }
      .frame(width: 13, height: 13)
      Text("\(Int((fraction * 100).rounded()))%")
        .font(.caption.monospacedDigit())
        .foregroundStyle(.secondary)
    }
    .padding(.horizontal, 6)
    .help("\(Self.short(tokens)) of \(Self.short(window)) tokens of context used")
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("Context \(Int((fraction * 100).rounded())) percent used")
    .accessibilityIdentifier("context-meter")
  }
}
