import WandrCore
import SwiftUI

/// The chat list: "Needs you" first, then the rest, newest activity first.
/// Search runs `history.list` across every harness on the computer.
struct SidebarView: View {
  @Environment(AppModel.self) private var model
  var onOpen: () -> Void = {}
  @State private var query = ""
  @State private var showComputer = false
  @State private var renaming: SessionInfo?
  @State private var renameText = ""
  @State private var deleting: SessionInfo?
  /// Looking through every conversation on the computer, without a search text.
  @State private var browsing = false
  @FocusState private var searchFocused: Bool

  var body: some View {
    list
      .navigationTitle(Self.displayName(model.client.host?.name ?? model.creds?.hostName))
      #if os(iOS)
        // Compact: the computer's name between the two buttons, not a
        // large title eating the top of the screen.
        .navigationBarTitleDisplayMode(.inline)
      #endif
      .searchable(text: $query, placement: .sidebar, prompt: "Search all chats")
      .searchFocused($searchFocused)
      .toolbar {
        ToolbarItem(placement: .primaryAction) {
          Button {
            model.route = .new
            onOpen()
          } label: {
            Label("New chat", systemImage: "square.and.pencil")
          }
          #if os(iOS)
            .keyboardShortcut("n", modifiers: .command)
          #endif
          .accessibilityIdentifier("new-chat")
        }
        #if os(iOS)
          ToolbarItem(placement: .topBarLeading) {
            Button {
              showComputer = true
            } label: {
              Label("This computer", systemImage: "desktopcomputer")
            }
            .accessibilityIdentifier("open-computer")
          }
        #endif
      }
      .sheet(isPresented: $showComputer) {
        NavigationStack { ComputerView() }
          .presentationDetents([.medium, .large])
      }
      .alert("Rename chat", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } })) {
        TextField("Title", text: $renameText)
          .accessibilityIdentifier("rename-field")
        Button("Save") {
          if let s = renaming { model.rename(s, to: renameText) }
          renaming = nil
        }
        .accessibilityIdentifier("rename-save")
        Button("Cancel", role: .cancel) { renaming = nil }
      }
      .confirmationDialog(
        "Delete “\(deleting?.title ?? "")”?", isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
        titleVisibility: .visible
      ) {
        Button("Delete", role: .destructive) {
          if let s = deleting { model.delete(s) }
          deleting = nil
        }
      } message: {
        Text(deleting?.isTerminal == true ? "The shell and anything running in it will be stopped." : "The agent process on your computer will be stopped.")
      }
      .onReceive(NotificationCenter.default.publisher(for: .focusSearch)) { _ in searchFocused = true }
  }

  @ViewBuilder
  private var list: some View {
    if browsing || !query.trimmingCharacters(in: .whitespaces).isEmpty {
      SearchResultsView(query: query.trimmingCharacters(in: .whitespaces)) {
        browsing = false
        query = ""
        onOpen()
      } onClose: {
        browsing = false
        query = ""
      }
    } else {
      let groups = model.client.sidebar
      List {
        if !groups.needsYou.isEmpty {
          Section {
            ForEach(groups.needsYou) { row($0) }
          } header: {
            Label("Needs you", systemImage: "bell.badge.fill")
              .font(.footnote.weight(.semibold))
              .foregroundStyle(Theme.attention)
          }
          .axContainer("section-needs-you")
        }
        Section {
          ForEach(groups.chats) { row($0) }
        } header: {
          if !groups.needsYou.isEmpty { Text("Chats").font(.footnote.weight(.semibold)) }
        }
        if model.client.sessionsLoaded {
          Section {
            Button {
              browsing = true
            } label: {
              Label("All chats on this computer", systemImage: "clock.arrow.circlepath")
                .font(.callout)
                .foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("browse-all")
          }
        }
      }
      .listStyle(.sidebar)
      #if os(iOS)
        .listSectionSpacing(.compact)
      #endif
      .overlay {
        if model.client.sessionsLoaded && groups.needsYou.isEmpty && groups.chats.isEmpty {
          ContentUnavailableView("No chats yet", systemImage: "bubble.left.and.text.bubble.right", description: Text("Start one with the composer."))
        } else if !model.client.sessionsLoaded {
          ProgressView()
        }
      }
      .axContainer("sidebar")
    }
  }

  private func open(_ s: SessionInfo) {
    model.route = .session(s.id)
    Haptics.play(.select)
    onOpen()
  }

  /// iPhone: a button. Mac: a row that opens on click.
  @ViewBuilder
  private func rowBody(_ s: SessionInfo, selected: Bool) -> some View {
    #if os(macOS)
      SessionRow(session: s, selected: selected)
        .contentShape(.rect)
        .onTapGesture { open(s) }
        .accessibilityAddTraits(.isButton)
        .accessibilityAction { open(s) }
    #else
      Button {
        open(s)
      } label: {
        SessionRow(session: s, selected: selected)
      }
      .buttonStyle(.plain)
    #endif
  }

  /// The swipe's icon, in the color that reads on ink. A swipe action draws a
  /// symbol white whatever style it is given, and white is lost on dark mode's
  /// ink; an image that carries its own color is left alone.
  private var archiveIcon: Image {
    #if os(iOS)
      Image(uiImage: UIImage(systemName: "archivebox")!.withTintColor(UIColor(Theme.onInk), renderingMode: .alwaysOriginal))
    #else
      Image(systemName: "archivebox")
    #endif
  }

  private func row(_ s: SessionInfo) -> some View {
    let selected = model.route == .session(s.id)
    return rowBody(s, selected: selected)
    .listRowBackground(
      RoundedRectangle(cornerRadius: 10)
        .fill(selected ? Theme.selection : .clear)
        .padding(.horizontal, 6)
    )
    .swipeActions(edge: .trailing, allowsFullSwipe: true) {
      Button {
        model.archive(s)
      } label: {
        Label {
          Text("Archive")
        } icon: {
          archiveIcon
        }
      }
      .tint(Theme.ink)
    }
    .contextMenu {
      Button {
        renameText = s.title
        renaming = s
      } label: {
        Label("Rename", systemImage: "pencil")
      }
      Button {
        model.archive(s)
      } label: {
        Label("Archive", systemImage: "archivebox")
      }
      if let text = model.client.chat(s.id).lastResponse {
        Button {
          Clipboard.copy(text)
          model.show("Copied")
        } label: {
          Label("Copy last response", systemImage: "doc.on.doc")
        }
      }
      Divider()
      Button(role: .destructive) {
        deleting = s
      } label: {
        Label("Delete", systemImage: "trash")
      }
    }
    .accessibilityIdentifier("session-row")
  }
}

extension SidebarView {
  /// "Sloans-MacBook-Pro.local" reads as "Sloans-MacBook-Pro".
  static func displayName(_ host: String?) -> String {
    guard let host, !host.isEmpty else { return "wandr" }
    // Older daemons send the network hostname ("Mac.lan", "Mac.local").
    for suffix in [".local", ".lan", ".home", ".localdomain"] where host.lowercased().hasSuffix(suffix) {
      return String(host.dropLast(suffix.count))
    }
    return host
  }
}

struct SessionRow: View {
  @Environment(AppModel.self) private var model
  let session: SessionInfo
  var selected = false

  // The web app's row: 15pt title, 14pt preview. iOS's body/subheadline
  // (17/15) read a size too big; the Mac's (13/11) already fit.
  #if os(iOS)
    static let titleFont = Font.subheadline
    static let previewFont = Font.footnote
  #else
    static let titleFont = Font.body
    static let previewFont = Font.subheadline
  #endif

  var body: some View {
    HStack(alignment: .top, spacing: 12) {
      HarnessGlyph(id: session.isTerminal ? "terminal" : (session.agent ?? "claude"), size: 28)
        .overlay(alignment: .topTrailing) {
          if session.isUnread && !selected {
            Circle().fill(Theme.ink).frame(width: 8, height: 8).offset(x: 3, y: -3)
          }
        }
      VStack(alignment: .leading, spacing: 3) {
        HStack(alignment: .firstTextBaseline) {
          Text(session.title)
            .font(Self.titleFont.weight(session.isUnread || selected ? .semibold : .medium))
            .lineLimit(1)
          Spacer(minLength: 4)
          Text(Date.short(session.updatedAt))
            .font(.caption)
            .foregroundStyle(.secondary)
        }
        HStack(spacing: 6) {
          StatusDot(status: session.status)
          Text(session.preview.map(Markdown.plain) ?? tildePath(session.cwd, home: model.client.host?.home))
            .font(Self.previewFont)
            .foregroundStyle(.secondary)
            .lineLimit(2)
        }
      }
    }
    .padding(.vertical, 4)
    // A side chat, under the chat it comes from.
    .padding(.leading, session.parentId == nil ? 0 : 18)
    .contentShape(.rect)
    .accessibilityElement(children: .combine)
  }
}

struct StatusDot: View {
  let status: SessionStatus

  var body: some View {
    switch status {
    case .running:
      ProgressView().controlSize(.mini)
    case .waiting:
      Image(systemName: "hand.raised.fill").font(.caption2).foregroundStyle(Theme.attention)
    case .error:
      Image(systemName: "exclamationmark.triangle.fill").font(.caption2).foregroundStyle(Theme.danger)
    default:
      EmptyView()
    }
  }
}

/// An agent as a monogram on a quiet gray tile ("CC", "Cx", "Ge"): Graphite
/// has no brand colors, and look-alike logos read as fake. The terminal is
/// the app's own mark, a prompt on an ink tile.
struct HarnessGlyph: View {
  @Environment(AppModel.self) private var model
  let id: String
  var size: CGFloat = 30

  var body: some View {
    if id == "terminal" {
      TerminalMark(size: size)
    } else {
      RoundedRectangle(cornerRadius: size * 0.3, style: .continuous)
        .fill(Theme.chip)
        .overlay {
          Text(Agents.monogram(id, model.client.host))
            .font(.system(size: size * 0.38, weight: .semibold, design: .rounded))
            .foregroundStyle(.secondary)
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
  }
}

/// The terminal's mark: a white prompt on a black tile.
struct TerminalMark: View {
  var size: CGFloat = 30

  var body: some View {
    RoundedRectangle(cornerRadius: size * 0.3, style: .continuous)
      // Black in light and dark mode alike, like the app icon.
      .fill(Theme.terminalTile)
      .overlay(RoundedRectangle(cornerRadius: size * 0.3, style: .continuous).strokeBorder(Theme.hairline))
      .overlay {
        Text(">_")
          .font(.system(size: size * 0.4, weight: .bold, design: .monospaced))
          .foregroundStyle(.white)
          .offset(y: -size * 0.02)
      }
      .frame(width: size, height: size)
      .accessibilityHidden(true)
  }
}

/// wandr's own mark: the app icon, at any size.
struct AppMark: View {
  var size: CGFloat = 30

  var body: some View {
    Image("AppIconImage")
      .resizable()
      .interpolation(.high)
      .frame(width: size, height: size)
      .clipShape(RoundedRectangle(cornerRadius: size * 0.225, style: .continuous))
      .overlay(RoundedRectangle(cornerRadius: size * 0.225, style: .continuous).strokeBorder(Theme.hairline))
      .accessibilityHidden(true)
  }
}

/// "All chats": every conversation on the computer, from every harness, started
/// here or at the computer, archived or not. Newest first; a search text and the
/// agent filter narrow it. Opening one puts it in the sidebar.
struct SearchResultsView: View {
  @Environment(AppModel.self) private var model
  let query: String
  var onOpen: () -> Void
  var onClose: () -> Void = {}
  @State private var results: [ResumableSession] = []
  @State private var loading = true
  @State private var loadingMore = false
  @State private var more = false
  @State private var agent: String?
  @State private var error: String?

  private static let page = 50

  private struct Key: Hashable {
    let query: String
    let agent: String?
  }

  var body: some View {
    List {
      Section {
        ForEach(results) { r in
          row(r)
        }
        if more {
          Button {
            Task { await loadMore() }
          } label: {
            HStack {
              Text(loadingMore ? "Loading…" : "Show older chats")
              Spacer()
            }
            .font(.callout)
            .foregroundStyle(.secondary)
            .contentShape(.rect)
          }
          .buttonStyle(.plain)
          .disabled(loadingMore)
          .accessibilityIdentifier("search-more")
        }
      }
    }
    .listStyle(.sidebar)
    // Above the list, not a section header: a header's buttons are out of reach of
    // keyboard and assistive control on macOS.
    .safeAreaInset(edge: .top, spacing: 0) {
      VStack(alignment: .leading, spacing: 8) {
        HStack {
          Text(query.isEmpty ? "All chats on this computer" : "Results")
            .font(.footnote.weight(.semibold))
            .foregroundStyle(.secondary)
          Spacer()
          Button("Done", action: onClose)
            .buttonStyle(.borderless)
            .font(.footnote)
            .accessibilityIdentifier("search-done")
        }
        filters
      }
      .padding(.horizontal, 16)
      .padding(.vertical, 8)
    }
    .overlay {
      if loading && results.isEmpty {
        ProgressView()
      } else if let error {
        ContentUnavailableView("Search failed", systemImage: "exclamationmark.magnifyingglass", description: Text(error))
      } else if results.isEmpty {
        if query.isEmpty {
          ContentUnavailableView("No chats yet", systemImage: "bubble.left.and.text.bubble.right")
        } else {
          ContentUnavailableView.search(text: query)
        }
      }
    }
    .task(id: Key(query: query, agent: agent)) {
      loading = true
      // Typing: wait for a pause. Browsing or a filter: right away.
      if !query.isEmpty { try? await Task.sleep(for: .milliseconds(250)) }
      if Task.isCancelled { return }
      do {
        let list = try await model.client.history(HistoryQuery(text: query.isEmpty ? nil : query, limit: Self.page), agent: agent)
        if Task.isCancelled { return }
        results = list
        more = list.count >= Self.page
        error = nil
      } catch {
        if Task.isCancelled { return }
        self.error = "\(error)"
      }
      loading = false
    }
    .axContainer("search-results")
  }

  /// One chip per agent that has chats to list; none when there is only one.
  @ViewBuilder
  private var filters: some View {
    let agents = model.client.agents.filter { $0.available }
    if agents.count > 1 {
      ScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: 6) {
          chip("All", id: nil)
          ForEach(agents) { a in chip(a.name, id: a.id) }
        }
      }
      .accessibilityIdentifier("search-filters")
    }
  }

  private func chip(_ name: String, id: String?) -> some View {
    let on = agent == id
    return Button {
      agent = id
    } label: {
      Text(name)
        .font(.caption.weight(.medium))
        .padding(.horizontal, 9)
        .padding(.vertical, 4)
        .foregroundStyle(on ? Theme.onInk : Color.primary)
        .background(on ? Theme.ink : Theme.chip, in: .capsule)
    }
    .buttonStyle(.plain)
    .accessibilityAddTraits(on ? .isSelected : [])
    .accessibilityIdentifier("search-filter-\(id ?? "all")")
  }

  private func row(_ r: ResumableSession) -> some View {
    Button {
      Task {
        await model.open(r)
        onOpen()
      }
    } label: {
      HStack(alignment: .top, spacing: 12) {
        HarnessGlyph(id: r.agent)
        VStack(alignment: .leading, spacing: 3) {
          HStack {
            Text(r.title).lineLimit(1)
            if r.archived == true {
              Text("Archived").font(.caption2).padding(.horizontal, 6).padding(.vertical, 2).background(.fill.tertiary, in: .capsule)
            }
            Spacer()
            Text(Date.short(r.updatedAt)).font(.caption).foregroundStyle(.secondary)
          }
          Text("\(r.agentName ?? r.agent) · \(tildePath(r.cwd, home: model.client.host?.home))")
            .font(.caption)
            .foregroundStyle(.secondary)
            .lineLimit(1)
          if let s = r.snippet {
            Text(s).font(.subheadline).foregroundStyle(.secondary).lineLimit(2)
          }
        }
      }
      .contentShape(.rect)
    }
    .buttonStyle(.plain)
    .accessibilityIdentifier("search-result")
  }

  private func loadMore() async {
    guard let last = results.last, !loadingMore else { return }
    loadingMore = true
    defer { loadingMore = false }
    let q = HistoryQuery(text: query.isEmpty ? nil : query, limit: Self.page, before: last.updatedAt)
    guard let list = try? await model.client.history(q, agent: agent) else {
      more = false
      return
    }
    let known = Set(results.map(\.id))
    let fresh = list.filter { !known.contains($0.id) }
    results += fresh
    more = list.count >= Self.page && !fresh.isEmpty
  }
}

extension Notification.Name {
  static let focusSearch = Notification.Name("pc.focusSearch")
}
