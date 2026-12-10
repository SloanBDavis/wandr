# Test ids

Stable `data-testid` hooks for the end-to-end suite. Extra `data-*` attributes noted
in brackets carry state worth asserting on.

Demo mode (`/?demo=1`) gives deterministic fixtures: sessions `demo-auth` (pending
permission), `demo-billing` (running Codex), `demo-chart` (pending question),
`demo-shell` (terminal), `demo-vite` (finished turn with sub-agent, todos, table, code, and a dev server on :5173 to preview),
`demo-dev` (exited terminal), `demo-gemini` (finished turn of an ACP-backed agent, Gemini CLI),
`demo-notes`, `demo-design` (images in a bubble, a tool card and a message), `demo-ci` (archived).
The demo host also has Antigravity not installed, slash commands, and All-chats results from four harnesses. `?demo=1&demoItems=2000` adds `demo-long`.

## Shell

| id                            | element                                                                                                          |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `shell`                       | app shell [`data-drawer`: open, closed; class `wide` on two-pane layouts]                                        |
| `sidebar`, `sidebar-list`     | the chats sidebar (drawer on phones) and its scrolling list                                                      |
| `open-sidebar`, `new-chat`    | top-bar buttons on phones: open the drawer, start a new chat                                                     |
| `edge-swipe`, `drawer-scrim`  | left-edge strip that drags the drawer open; dimmed chat that drags/taps it shut                                  |
| `screen-chat`                 | chat pane [`data-session-id` (empty in a new chat), `data-draft`]                                                |
| `screen-terminal`             | terminal [`data-session-id`]                                                                                     |
| `screen-browser`              | browser panel [`data-session-id`]                                                                                |
| `screen-loading`              | a session not loaded yet                                                                                         |
| `away-note`, `away-action`    | in a session not loaded yet: why the computer is not there (unreachable, offline, outdated), and Retry or Reload |
| `lazy-loading`, `lazy-failed` | a code-split view loading / failed to load (with retry)                                                          |
| `toast`, `toast-undo`         | transient toast, its Undo action (after Archive)                                                                 |

## Pairing

| id                                              | element                                                        |
| ----------------------------------------------- | -------------------------------------------------------------- |
| `screen-pair`                                   | pairing flow root                                              |
| `pair-auto`                                     | auto-pairing in progress (`/#/pair?c=` or `/?h=`)              |
| `pair-error`, `pair-error-continue`             | pairing failed, continue to manual pairing                     |
| `pair-manual`                                   | manual pairing screen                                          |
| `pair-reason`                                   | why we are pairing again (e.g. device revoked)                 |
| `pair-scan`                                     | open the QR scanner                                            |
| `pair-scan-unavailable`                         | why there is no scanner (plain http)                           |
| `pair-insecure`                                 | install coach: what plain http leaves out                      |
| `scanner-sheet`, `scanner`, `scanner-close`     | scanner sheet                                                  |
| `pair-input`, `pair-submit`, `pair-input-error` | paste link or code                                             |
| `pair-demo`                                     | "Try the demo"                                                 |
| `pair-install`, `pair-continue`                 | Add to Home Screen coach (iOS Safari only), continue in Safari |

## Sidebar

| id                                                                                | element                                                                                                                       |
| --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `open-computer`                                                                   | host name + connection, opens "This computer"                                                                                 |
| `conn-state`                                                                      | connection label [`data-status`: connecting, unreachable, open, reconnecting, offline, unauthorized, outdated; `data-secure`] |
| `conn-retry`                                                                      | Retry while reconnecting, offline or unreachable; Reload when outdated                                                        |
| `sidebar-new-chat`                                                                | New chat                                                                                                                      |
| `demo-banner`                                                                     | demo notice                                                                                                                   |
| `section-waiting`, `section-chats`                                                | "Needs you" and the other chats                                                                                               |
| `session-row`                                                                     | a row [`data-session-id`, `data-status`, `data-agent` (agent id, agent sessions only)]                                        |
| `session-unread`                                                                  | unread dot inside a row                                                                                                       |
| `session-split-mark`                                                              | in a row: one of the tiles put away, which clicking it brings back (wide layouts)                                             |
| `session-archive`                                                                 | swipe action (a full swipe runs it)                                                                                           |
| `session-actions`, `session-open-beside`, `session-hover-archive`, `session-more` | on a computer: a row's buttons under the pointer (Open beside only in two columns, for a chat not open)                       |
| `row-menu`, `menu-rename`, `menu-archive`, `menu-delete`                          | long-press / right-click menu of a row                                                                                        |
| `sessions-empty`                                                                  | no chats yet                                                                                                                  |
| `rename-dialog`, `rename-dialog-input`, `rename-dialog-confirm`                   | rename alert                                                                                                                  |
| `delete-dialog`, `delete-dialog-confirm`                                          | delete confirmation                                                                                                           |
| `stop-all-dialog`, `stop-all-dialog-confirm`                                      | Stop of an agent that also stops its background work (AgentInfo.stopsBackground)                                              |

## All chats (search)

| id                                                                  | element                                                           |
| ------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `search-input`, `search-cancel`                                     | the search field at the top of the sidebar, leave search          |
| `all-chats`                                                         | results panel                                                     |
| `history-filter-all`, `history-filter-<agentId>`                    | harness filter chips                                              |
| `history-row`                                                       | a conversation [`data-agent`, `data-session-id`, `data-archived`] |
| `history-snippet`                                                   | excerpt around the match                                          |
| `history-loading`, `history-empty`, `history-error`, `history-more` | states and paging                                                 |

## New chat and pickers

| id                                                                                                                                         | element                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `new-chat-empty`                                                                                                                           | new chat's empty state [`data-state`: ready, setup, no-agent]                                              |
| `quick-picks`, `quick-pick` [`data-pick`: an agent id, `terminal` or `browser`; `data-current`, `aria-pressed`: the harness the draft has] | quick picks: the harnesses used last, then Terminal and Browser (arrow keys move between them)             |
| `harness-hint`, `setup-hints`                                                                                                              | setup hint of the chosen harness; hints when no agent is installed                                         |
| `http-note`, `http-note-dismiss`                                                                                                           | plain-http note, shown once                                                                                |
| `composer-harness`, `harness-menu`, `harness-<id>`                                                                                         | harness chip [`data-harness`], its menu, an entry (`terminal` included; unavailable ones have class `dim`) |
| `composer-model`, `model-menu`, `model-<id>`, `context-<tokens>`                                                                           | model chip, its menu, a model, a context window size (only for a model that offers several)                |
| `composer-effort`, `effort-menu`, `effort-<id>`, `effort-default`                                                                          | thinking level chip, its menu, a level, "Default" (new chats, when the model names no default)             |
| `setup-dialog`, `setup-dialog-confirm`                                                                                                     | how to set up an unavailable harness (copy the command)                                                    |
| `composer-folder` [`data-machine`]                                                                                                         | folder chip (new chats only); `data-machine`: the linked computer they start on, empty for this one        |
| `folder-sheet`, `folder-picker`, `folder-close`, `folder-recent`, `folder-up`, `folder-entry`, `folder-choose`                             | folder picker                                                                                              |
| `folder-machines`, `folder-machine` [`data-machine`, `aria-pressed`]                                                                       | folder picker: which computer (with computers linked); `data-machine` empty for this one                   |
| `folder-worktree`                                                                                                                          | folder picker: the "Own worktree" switch (only for a folder in a git repository)                           |
| `composer-pickers` [`data-repo`]                                                                                                           | the new chat bar: `yes`/`no` once it is known whether the folder is in a repository                        |
| `composer-slash`, `slash-palette`, `slash-group` [`data-source`], `slash-item` [`data-command`]                                            | slash commands                                                                                             |

## This computer

| id                                                                    | element                                           |
| --------------------------------------------------------------------- | ------------------------------------------------- |
| `computer-sheet`, `screen-settings`, `computer-close`                 | the sheet, its content, close                     |
| `connection-mode` [`data-mode`]                                       | how the phone reaches the host, in plain words    |
| `works-chat`, `works-notifications`, `works-offline`, `works-scanner` | what works on this connection [`data-ok`]         |
| `connection-fix`                                                      | the step to get https                             |
| `settings-agent` [`data-agent`], `setup-hint`                         | a harness and why it is not set up                |
| `settings-notifications`, `notifications-note`                        | notifications switch and why                      |
| `settings-checkpoints`, `checkpoints-toggle`, `checkpoints-error`     | snapshots of each turn's changes: switch, why not |
| `theme-system`, `theme-dark`, `theme-light`                           | theme segments                                    |
| `density-compact`, `density-comfortable`                              | density segments (on a computer only)             |
| `settings-font-smaller`, `settings-font-size`, `settings-font-larger` | terminal text size                                |
| `settings-unpair`, `unpair-dialog`, `unpair-dialog-confirm`           | unpair                                            |
| `settings-exit-demo`                                                  | exit demo (demo mode only)                        |
| `settings-source`                                                     | source link                                       |
| `app-updates`, `update-status`, `update-action`                       | the Mac app's updates: status, check/install      |
| `update-beta`, `update-channel-note`                                  | Beta versions switch (Mac app) and what it does   |
| `settings-open-at-login`                                              | Open at login switch (Mac app)                    |

## Changes (git)

| id                                                                                                                                                              | element                                                                            |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `turn-changes`                                                                                                                                                  | in the footer of a turn that changed files: how many, opens them                   |
| `menu-changes`                                                                                                                                                  | the chat menu's Changes item (absent outside a repository)                         |
| `changes-sheet`, `changes-view` [`data-view`], `changes-close`                                                                                                  | the sheet (`turn` or `worktree`), its content, close                               |
| `changes-turn`, `changes-worktree`                                                                                                                              | This turn / Not committed                                                          |
| `git-branch`, `changes-summary`, `changes-empty`, `changes-no-repo`                                                                                             | branch, totals, nothing changed, not a repository                                  |
| `git-file` [`data-path`]                                                                                                                                        | a changed file; its button opens its `diff-view`                                   |
| `git-file-preview`                                                                                                                                              | in an opened page file (.html, .svg): Preview                                      |
| `chat-branch`                                                                                                                                                   | the chat's branch in its title (without `wandr/`)                                  |
| `pr-watch` [`data-mode`], `pr-watch-menu`, `pr-watch-notify`, `pr-watch-agent`, `pr-watch-off`                                                                  | "When it needs you" in the PR's card, its menu: tell me, tell the agent, off       |
| `session-machine`, `chat-machine`                                                                                                                               | the linked computer a chat runs on: in its sidebar row's subtitle, in its title    |
| `settings-machines`, `machine-row` [`data-machine`], `machine-status`, `machine-unlink`, `machine-link`, `link-dialog`, `unlink-dialog`                         | Settings: linked computers                                                         |
| `settings-mods`, `mod-row` [`data-mod`, `data-state`], `mod-adds`, `mod-toggle`, `mod-state`, `mod-error`, `mod-errors`, `mods-empty`, `mods-note`, `mods-docs` | Settings: mods (the switch only on the computer itself)                            |
| `commit-box`, `commit-message`, `commit-draft`, `commit-submit`, `commit-error`                                                                                 | commit: message, "Write it for me" (the pencil in its corner), Commit              |
| `branch-actions`, `git-push`, `push-error`                                                                                                                      | the next step once all is committed: push the branch                               |
| `git-pr` [`data-checks`], `pr-unavailable`                                                                                                                      | the branch's pull request; why there can be none                                   |
| `pr-open-form`, `pr-sheet`, `pr-form`, `pr-title`, `pr-body`, `pr-draft`, `pr-as-draft`, `pr-submit`, `pr-error`, `pr-close`                                    | Create pull request, its sheet: title, description, "Write it for me", Draft, Open |

## Previews

| id                                                                                                     | element                                                                                                    |
| ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `preview-strip`, `preview-chip` [`data-port`]                                                          | a chat's or terminal's servers (in a chat, on the running strip while something runs); each chip opens one |
| `menu-preview-port`, `preview-port-dialog`, `preview-port-dialog-input`, `preview-port-dialog-confirm` | chat and terminal menu: preview a port typed by number (while no chip shows)                               |
| `preview-layer` [`data-port`], `preview-frame`, `preview-address`                                      | the full-screen preview, the app's frame, where it is (`localhost:<port><path>`)                           |
| `preview-close`, `preview-reload`, `preview-more`, `preview-menu`                                      | close, reload (with a new ticket), the menu                                                                |
| `preview-open-browser`, `preview-copy`, `preview-error`                                                | open in the browser, copy the localhost address; why it did not open                                       |
| `preview-outside`, `preview-outside-open`                                                              | a preview on another site than the app: it opens in the browser                                            |

## Browser

| id                                                                                                                    | element                                                                                                                                                                      |
| --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `browser-back`, `browser-forward`, `browser-reload`                                                                   | steps (hidden while blank) and reload                                                                                                                                        |
| `browser-address`                                                                                                     | the address: a port, `localhost:<port>`, or a web address; Enter goes                                                                                                        |
| `browser-more`, `browser-menu`, `browser-open-browser`, `browser-copy`                                                | the menu: open in the browser, copy the address (and `menu-rename`, `menu-archive`, `menu-delete`)                                                                           |
| `browser-blank`, `browser-server` [`data-port`]                                                                       | no page yet; a server this computer is running                                                                                                                               |
| `browser-frame`                                                                                                       | the page: a local one through the preview proxy, or a site that allows framing                                                                                               |
| `browser-refused`, `browser-unreachable`, `browser-insecure`, `browser-outside`, `browser-elsewhere`, `browser-error` | why it is not shown: the site refuses frames, cannot be reached, is http in an https app, lives on another site than the app, is a server on a linked computer; or a failure |
| `browser-open-outside`, `browser-retry`                                                                               | on those cards: open in the browser, try again                                                                                                                               |

## Chat

| id                                                                                                                       | element                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `chat-title`, `chat-menu`                                                                                                | title capsule (opens the menu), the menu                                                                                                                                                                                                                |
| `menu-rename`, `menu-copy`, `menu-archive`, `menu-delete`                                                                | menu items                                                                                                                                                                                                                                              |
| `menu-side-chat`                                                                                                         | starts a side chat beside this one                                                                                                                                                                                                                      |
| `transcript`                                                                                                             | transcript container                                                                                                                                                                                                                                    |
| `chat-item-user`, `chat-item-text` [`data-streaming`], `chat-item-thinking`                                              | messages                                                                                                                                                                                                                                                |
| `chat-item-wandr`                                                                                                        | a message wandr wrote for the agent (UserItem.from): a quiet line that opens to its text                                                                                                                                                                |
| `chat-item-tool` [`data-tool`, `data-status`], `tool-group`, `diff-view`                                                 | tool calls                                                                                                                                                                                                                                              |
| `chat-item-todo`, `todo-list`, `chat-item-task` [`data-status`]                                                          | plan and sub-agent cards                                                                                                                                                                                                                                |
| `mod-tool` [`data-tool`, `data-mod`], `mod-code`                                                                         | a tool call drawn by a mod; a mod's `ui.Code`                                                                                                                                                                                                           |
| `task-open`, `task-status`, `running-strip`, `running-chip`, `running-steps`, `watch-sheet`, `watch-close`, `watch-stop` | a sub-agent's card, the strip of what runs, and the sheet that shows one (Stop: that one alone)                                                                                                                                                         |
| `watch-body`, `task-thought`, `output-earlier`                                                                           | the watch sheet's scroller (follows what runs while the reader is at its end); a sub-agent's folded thought; above a command's output read from its end, the lines before                                                                               |
| `diff-split` [`data-split` on `diff-view`]                                                                               | on a wide screen: a diff side by side or in one column                                                                                                                                                                                                  |
| `find-bar`, `find-input`, `find-count`, `find-prev`, `find-next`, `find-close`                                           | find in the chat (⌘F / Ctrl+F): every item of the transcript, one match per item (`[data-item]` on items)                                                                                                                                               |
| `shortcuts-sheet`, `shortcuts-list`, `shortcuts-close`, `show-sidebar`                                                   | the keyboard shortcuts (⌘/), and the chats put away (⌘B)                                                                                                                                                                                                |
| `chat-item-document` [`data-status`], `document-open`, `document-proceed`                                                | a document the agent wrote, and Proceed on a plan                                                                                                                                                                                                       |
| `document-sheet`, `document-view`, `document-close`                                                                      | the document, full screen                                                                                                                                                                                                                               |
| `tool-preview`                                                                                                           | on a finished step that wrote a page file: Preview                                                                                                                                                                                                      |
| `page-sheet`, `page-sheet-view`, `page-sheet-close`, `page-sheet-error`                                                  | a page full screen (Open on a page, Preview on a file), its frame (`iframe.page-frame`), close, why it could not be read. A page in a message is `[data-page]` (not a test id, like `[data-diagram]`), with `[data-page-source]` and `[data-page-open]` |
| `chat-item-permission` [`data-status`]                                                                                   | permission card                                                                                                                                                                                                                                         |
| `permission-decided-by`                                                                                                  | a resolved permission a mod decided: "by <mod>"                                                                                                                                                                                                         |
| `permission-allow`, `permission-allow-always`, `permission-deny`                                                         | its buttons                                                                                                                                                                                                                                             |
| `permission-deny-feedback`, `permission-deny-message`, `permission-deny-send`                                            | deny with a message (not for ACP agents)                                                                                                                                                                                                                |
| `chat-item-question` [`data-status`]                                                                                     | question card                                                                                                                                                                                                                                           |
| `question-option`, `question-other`, `question-other-input`, `question-submit`                                           | its controls                                                                                                                                                                                                                                            |
| `chat-item-notice`, `chat-item-turn` [`data-outcome`]                                                                    | notices, turn footers                                                                                                                                                                                                                                   |
| `chat-item-pending` [`data-status`: sending, failed]                                                                     | optimistic user bubble                                                                                                                                                                                                                                  |
| `ask-bar` [`data-kind`], `askbar-allow`, `askbar-deny`, `askbar-answer`                                                  | sticky ask bar (hidden while its card is on screen)                                                                                                                                                                                                     |
| `side-bar`, `side-parent`, `side-send`, `side-done`                                                                      | a side chat's bar: its parent, Send to main, Done (archives it)                                                                                                                                                                                         |
| `side-empty`                                                                                                             | a side chat before its first message                                                                                                                                                                                                                    |
| `jump-latest`                                                                                                            | jump-to-latest pill                                                                                                                                                                                                                                     |
| `composer`, `composer-input`, `composer-send`, `composer-stop`                                                           | composer (Stop while the agent works: alone, or beside Send once there is something to send)                                                                                                                                                            |
| `queue` [`data-held`], `queue-label`, `queue-item`, `queue-take-back`, `queue-send`                                      | queued messages in the composer: the line (Queued, After this step, Paused), one, take it back, Send now                                                                                                                                                |
| `composer-attach`, `composer-file`, `composer-att`, `att-remove`                                                         | add photos, file input, a thumbnail, remove it                                                                                                                                                                                                          |
| `chat-image` (class `loaded`), `upload-progress`                                                                         | an image in a bubble/message/tool card, upload ring                                                                                                                                                                                                     |
| `image-viewer` [`data-index`, `data-zoomed`], `viewer-count`, `viewer-close`, `viewer-share`                             | full-screen viewer                                                                                                                                                                                                                                      |

## Terminal

| id                                                                                                                                                     | element                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| `terminal`                                                                                                                                             | xterm container                                                                               |
| `term-title`                                                                                                                                           | title capsule (menu); its `.title-sub` says the connection while it is not open [`data-link`] |
| `term-font-smaller`, `term-font-larger`                                                                                                                | text size (on a wide screen, items of the title's menu)                                       |
| `term-keybar`                                                                                                                                          | accessory key bar (hidden on a computer unless asked for)                                     |
| `menu-term-keys`                                                                                                                                       | title's menu: show or hide the key bar                                                        |
| `menu-term-clear`                                                                                                                                      | title's menu: clear the screen and its scrollback, here and on the computer                   |
| `key-esc`, `key-tab`, `key-ctrl`, `key-alt` [`aria-pressed`], `key-left`, `key-up`, `key-down`, `key-right`, `key-paste`, `key-ctrl-c`, `key-keyboard` | keys                                                                                          |

## Desktop: palette, tiles, right-click

| id                                                                                                                        | element                                                              |
| ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `command-palette`, `command-palette-input`, `command-palette-list`, `command-palette-empty`                               | ⌘K: the palette, its field, its list, nothing matches                |
| `command-palette-item` [`data-id`: `chat:<id>`, `command:<name>`, `picker:<testid>`, `history:<resumeId>`; `data-active`] | an entry (the highlighted one runs on ⏎)                             |
| `changes-pane`, `document-pane` [`data-session-id`]                                                                       | a chat's Changes or a document in a tile of its own                  |
| `changes-to-tile`, `document-to-tile`                                                                                     | in the sheet on a wide screen: open it beside the chat instead       |
| `document-pane-close`                                                                                                     | close a document's tile (a Changes tile closes with `changes-close`) |
| `context-menu`, `menu-copy-code`, `menu-copy-message`                                                                     | right-click menu: a code block's, a message's                        |
| `menu-split-right`, `menu-split-down`, `menu-changes`, `menu-close-tile`                                                  | right-click on a tile's header                                       |
