#if os(macOS)
  import AppKit
  import SwiftUI

  /// Menu bar commands. The window is the web app, which has its own controls;
  /// the menu keeps what the app itself does.
  struct AppCommands: Commands {
    let model: AppModel

    /// Posts one of the page's commands. `key`: run for its key equivalent, not a click (the
    /// page leaves a key that is text in a text field to the field: shortcuts.tsx).
    private static func post(_ command: String) {
      let byKey = NSApp.currentEvent?.type == .keyDown
      NotificationCenter.default.post(name: .shellCommand, object: command, userInfo: ["key": byKey])
    }

    /// A menu item that runs one of the page's commands.
    private func page(
      _ title: String, _ command: String, _ key: KeyEquivalent, _ modifiers: EventModifiers = .command
    ) -> some View {
      Button(title) { Self.post(command) }
        .keyboardShortcut(key, modifiers: modifiers)
    }

    /// One of the page's commands that has no key of its own.
    private func page(_ title: String, _ command: String) -> some View {
      Button(title) { Self.post(command) }
    }

    private func zoom(_ title: String, _ step: String, _ key: KeyEquivalent) -> some View {
      Button(title) {
        NotificationCenter.default.post(name: .shellZoom, object: step)
      }
      .keyboardShortcut(key, modifiers: .command)
    }

    var body: some Commands {
      CommandGroup(after: .appInfo) {
        Button("Check for Updates…") {
          Task { await Updater.shared.check(userAsked: true) }
        }
        Toggle(
          "Beta Versions",
          isOn: Binding(get: { Updater.shared.channel == .beta }) { on in
            Task { await Updater.shared.setChannel(on ? .beta : .stable) }
          })
        Toggle(
          "Open at Login",
          isOn: Binding(get: { LoginItem.shared.enabled }) { on in
            do { try LoginItem.shared.set(on) } catch {
              model.show(error.localizedDescription, symbol: "exclamationmark.triangle")
            }
          })
      }
      // The page's Settings: this computer first, then this Mac's phones and updates.
      CommandGroup(replacing: .appSettings) {
        page("Settings…", "thisComputer", ",")
      }
      CommandGroup(replacing: .newItem) {
        page("New Chat", "newChat", "n")
        // ⌃`, not ⌘`: that moves between the app's windows.
        page("New Terminal", "newTerminal", "`", .control)
        page("New Browser", "newBrowser", "b", [.command, .shift])
        Divider()
        page("New Chat Beside This One", "newChatBeside", "d")
        page("Side Chat Beside This One", "sideChat", "d", [.command, .shift])
        if model.hub.isLocal(model.creds) {
          Divider()
          Button("Pair a Phone…") {
            NotificationCenter.default.post(name: .pairPhone, object: nil)
          }
          .keyboardShortcut("p", modifiers: [.command, .shift])
        }
      }
      // The page's own commands (packages/web/src/screens/shortcuts.tsx), with the same keys:
      // here so they can be found, and so the menu does not take a key the page would use.
      // None is a key that is text in a text field (⌥↑ moves by paragraph, ⌘⌫ deletes a line).
      CommandMenu("Chat") {
        page("Go to a Chat or Command…", "palette", "k")
        page("Search All Chats", "search")
        page("Previous Chat", "previousChat", .upArrow, [.command, .option])
        page("Next Chat", "nextChat", .downArrow, [.command, .option])
        Divider()
        page("Changes", "changes")
        page("Rename…", "rename", "r", [.command, .shift])
        page("Archive", "archive", "a", [.command, .shift])
        page("Delete…", "delete", .delete, [.command, .shift])
        Divider()
        page("Go to Message Box", "focusComposer", "l")
        page("Attach Photos or Files…", "attach", "o")
        page("Stop the Agent", "stop", ".")
        page("Copy Last Response", "copyLastResponse", "c", [.command, .shift])
      }
      CommandGroup(after: .toolbar) {
        page("Show or Hide Chats", "toggleSidebar", "b")
        Divider()
        page("New Chat to the Right", "splitRight", "\\")
        page("New Chat Below", "splitDown", "\\", [.command, .option])
        page("Previous Tile", "previousTile", .leftArrow, [.command, .option])
        page("Next Tile", "nextTile", .rightArrow, [.command, .option])
        page("Close Tile", "closeTile", "w", [.command, .option])
        Divider()
        // The whole window's text and controls, kept for next time (WebShell.swift).
        zoom("Actual Size", "reset", "0")
        zoom("Zoom In", "in", "=")
        zoom("Zoom Out", "out", "-")
        Divider()
        // A browser panel's, when one is the focused tile (the page does nothing otherwise).
        page("Back", "browserBack", "[")
        page("Forward", "browserForward", "]")
        // A focused browser panel's page; else the app's page.
        Button("Reload") {
          NotificationCenter.default.post(name: .shellReload, object: nil)
        }
        .keyboardShortcut("r", modifiers: .command)
      }
      CommandGroup(replacing: .help) {
        page("Keyboard Shortcuts", "shortcuts", "/")
      }
    }
  }
#endif
