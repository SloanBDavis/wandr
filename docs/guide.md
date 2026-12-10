# wandr guide

Everything beyond the three steps in the [README](../README.md).

## Commands

```
wandr                  start and show a pairing QR code
wandr setup            check your connection options and say what to do next
wandr pair             show a fresh pairing QR code (wandr must be running)
wandr devices          list paired phones
wandr revoke <id>      remove a paired phone
wandr cursor connect   follow Cursor desktop chats (see "Cursor desktop app")
wandr cursor disconnect
wandr cursor status
wandr link <link>       link another computer running wandr (the link `wandr pair` shows there)
wandr machines          list linked computers
wandr unlink <id>       forget a linked computer
wandr mod list          installed mods (see "Mods")
wandr mod add <folder | git URL>
wandr mod enable <id>   / disable <id> / remove <id> [--purge]
wandr mod new <id>      start a mod of your own
wandr update            install the latest version
wandr update --beta     switch to beta versions and install the latest
wandr update --stable   switch back to stable versions only
```

Options: `--port <n>` (default 7777, or `$WANDR_PORT`), `--url <https url>`, `--tunnel`, `--local`, `--insecure`, `--host <addr>`, `--no-qr`. Run `wandr --help` for details. State (paired devices, chats, images, push keys) lives in `~/.wandr`, or `$WANDR_HOME`.

Pairing codes expire after 5 minutes and work once. Press Enter in the `wandr` window for a fresh one.

## Install options

The install script picks the binary for your OS and CPU, checks it against the release's `SHA256SUMS` and that it runs on your machine, and only then installs `wandr` to `~/.local/bin` (set `WANDR_INSTALL` to change that, `WANDR_VERSION=v0.1.0` to pin a version). Read it first if you like: [install.sh](../install.sh).

On a Mac that can run the Mac app (Apple silicon, macOS 26 or newer) the script asks whether to install the command, the app or both. To skip the question, add `-s -- --cli`, `-s -- --app` or `-s -- --all` after `sh`. Anywhere else, and when there is no terminal to ask on, it installs the command. Macs need Apple silicon: there is no build for Intel Macs.

On a Mac with the app, the `wandr` command is the app's own `wandr` (`~/.local/bin/wandr` is a link into `Wandr.app`), not a second copy: there is one wandr, and updating the app updates the command.

### Updates

`wandr update` installs the latest release over the `wandr` you are running, with the same script. When you start `wandr` at a terminal it looks for a newer release (at most once every 12 hours, by asking github.com where its latest release is) and offers to install it; say no (or leave the question unanswered for a minute) and it only mentions it from then on. `WANDR_NO_UPDATE_CHECK=1` turns the check off. A `wandr` installed with npm or built from source is not replaced this way; it tells you how to update instead. The Mac app updates itself from **Wandr > Check for Updates…**, and with it the `wandr` command, which is the app's own.

### Beta versions

New features land in betas first: versions like `0.7.0-beta.3`, built from the `beta` branch and published as pre-releases on GitHub. They have had less use than a stable version, so expect the odd rough edge, and say what you find.

- **The Mac app:** turn on **Beta versions** in Settings (or **Wandr > Beta Versions** in the menu). The app looks for the newest beta straight away and offers it.
- **The command:** `wandr update --beta`. From then on `wandr update` and the question at startup offer betas. (A command installed with the Mac app follows the app's setting; one installed with npm has stable versions only.)
- **A fresh install:** add `--beta`: `curl -fsSL https://raw.githubusercontent.com/SloanBDavis/wandr/main/install.sh | sh -s -- --beta`.

On beta you get every new beta and every stable version, whichever is newest. A beta stays on beta until you switch it back: turn the setting off, or run `wandr update --stable`. Switching back does not install an older version: you stay on the beta you have until the next stable version, which is newer than it, comes out.

An update that cannot be installed leaves you with what you had: a download that does not run never replaces your `wandr`, and the Mac app you have is put back if the new one cannot take its place.

### Updating from phone-code

wandr was called phone-code before 0.6.0. Update the way you always did (`phonecode update`, or **PhoneCode > Check for Updates…** in the Mac app) and the rest happens on its own:

- `phonecode` becomes `wandr` (on a Mac with the app, a link to the app's own `wandr`). The old `phonecode` command stays as a stand-in that runs `wandr`, so you can delete it when you like.
- The Mac app becomes Wandr.app, and PhoneCode.app is removed. It keeps its settings.
- The first `wandr` to run moves `~/.phonecode` to `~/.wandr`, so your paired devices, chats and notifications carry on. If Cursor is connected, its hooks move over too. If phone-code is still running, `wandr` asks you to stop it first.
- The iPhone app is a new app now (its bundle ID ends in `.wandr`). Build it from Xcode, pair it once, and delete the old one from your home screen.
- Environment variables are now `WANDR_*` instead of `PHONECODE_*`.

The binary is large (about 90 to 110 MB) because it contains the Bun runtime and the whole phone app. Nothing else is needed at runtime.

### Build from source

Needs [Bun](https://bun.sh) 1.4 or newer.

```sh
git clone https://github.com/SloanBDavis/wandr && cd wandr
bun install
bun run build                 # -> packages/daemon/dist/wandr
./packages/daemon/dist/wandr
```

## How the connection works

`wandr` listens on `127.0.0.1` only. It never serves plain HTTP to the network unless you pass `--insecure`, because the pairing code, your device token and everything in your terminal would cross the network readable by anyone on it. To reach your phone it puts an HTTPS proxy in front of that loopback port, chosen in this order:

| How                       | When                                                                                                                                                                                      | Who can reach it                                                                                                               |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `--url https://your.host` | You run your own reverse proxy (Caddy, nginx, ...) to `localhost:<port>`.                                                                                                                 | Whoever can reach your proxy.                                                                                                  |
| `--tunnel`                | Opt in only. Starts a [Cloudflare quick tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/do-more-with-tunnels/trycloudflare/) (needs `cloudflared`). | **Anyone on the internet** who has the random `*.trycloudflare.com` URL. Cloudflare terminates TLS, so it can see the traffic. |
| Tailscale (automatic)     | Tailscale is running and HTTPS is enabled for your tailnet. wandr runs `tailscale serve` for you and removes it on exit.                                                                  | Only devices in your tailnet. A real certificate for `<machine>.<tailnet>.ts.net`; TLS ends on your computer.                  |
| Nothing found             | Default fallback.                                                                                                                                                                         | This computer only. wandr prints the options above instead of a QR code.                                                       |

wandr keeps that proxy up for as long as it runs. If Tailscale is not ready when wandr starts (still starting, signed out, slow to answer), wandr listens on this computer only, keeps trying in the background, and shows the QR code when the address is there: no need to start it again. If `tailscale serve` or the tunnel stops, wandr starts it again; a quick tunnel that was started again has a new address, so phones pair again. `--url`, `--local` and `--insecure` are taken as said: wandr never starts Tailscale with them.

`--local` skips the Tailscale step. `--insecure` serves plain HTTP on your LAN (binding `0.0.0.0` unless `--host` says otherwise) and prints a large warning; use it only on a network you trust completely, and prefer one of the HTTPS options.

In every mode the HTTPS address only gets you to the pairing screen. Using the app needs a device token, which you only get by redeeming a pairing code from the QR.

The Tailscale integration follows Tailscale's documented `serve` command but has not been tested against a real tailnet yet. Please [open an issue](https://github.com/SloanBDavis/wandr/issues) if it does not work for you.

## Add to Home Screen

The app is a PWA. Installed, it runs full screen, keeps you signed in, and can receive notifications.

- **iPhone and iPad (Safari):** after pairing, the app shows how: Share, then "Add to Home Screen". iOS gives Home Screen apps storage separate from Safari, so wandr passes a short-lived, single-use handoff code to the installed app and you do not have to scan again.
- **Android (Chrome):** menu, then "Install app" or "Add to Home screen".

Notifications (Settings, Notifications) tell you when an agent finishes a turn or needs your approval. On iPhone they work only in the Home Screen app (iOS 16.4 or newer).

## Features

- **One chat screen.** Pick the agent, model, mode and folder on the bar and send. The chat is created when you send. A new chat lists the agents you used last (a tap switches to one, as the agent chip does) and opens a terminal in the chosen folder, or a browser.
- **Sidebar of chats** with "Needs you" first. Swipe to archive (it only leaves the sidebar); long-press to rename or delete.
- **Search all chats** from every agent, including ones you started at the computer and archived ones. Opening one brings it back to the sidebar.
- **Agent chat:** streaming Markdown with highlighted code, thinking, and tool calls shown natively (commands with output, file edits as diffs, reads, searches, todo lists, sub-agents).
- **Pages from the agent:** an `html (or `svg) block in an answer is shown as the page it is, scripts included, sized to fit, with **Source**, **Open** (full screen) and **Copy**. A page file the agent wrote or edited has **Preview** on its step (and in Changes), which shows the file as it is on disk now; files next to it (its own CSS, scripts or images) are not loaded, but https ones are. Pages run sandboxed: they cannot reach the app, your computer or the network beyond loading https files (see [SECURITY.md](../SECURITY.md#pages-and-html-from-the-agent)). A few harmless tags in the agent's text are shown as such (`<details>`, `<kbd>`, `<sub>`, `<sup>`, `<mark>`, `<br>`, …); other HTML stays text.
- **Approvals and questions:** allow, always allow, or deny with feedback; multiple-choice questions as tappable options.
- **Message queue:** a message you send while the agent works waits in a queue above the message box, where you can take it back. It goes out by itself when the agent can take one (see [agent support](#agent-support)). After a turn you stopped, or one that failed, the queue waits for you to send it.
- **Slash commands:** type `/` to see what the agent offers.
- **Changes (git):** in a git repository, the footer of each turn that changed files says so ("3 files +40 −12"): tap it for that turn's diff, file by file. **Changes** in the chat's menu shows everything not committed yet, where you can commit it (the pencil in the message box has the agent write the message), then push the branch and open a pull request, one step at a time. Pull requests use GitHub's `gh`, signed in on the computer (`gh auth login`); the agent writes their title and description the same way, in a side chat you do not see that is gone once it has answered. While a chat's pull request is open, wandr checks it every couple of minutes: failed checks, a review asking for changes, new comments, a conflict, or the merge come as a notice in the chat and a notification; or, with **When it needs you > Tell the agent**, the agent gets a message to deal with it (the notice says it was sent). wandr keeps a snapshot of the folder from the start and end of each turn under `refs/wandr/` in the repository; deleting the chat removes them (see [SECURITY.md](../SECURITY.md#your-repositories)), and **What each turn changed** in the computer's settings turns them off (as does `WANDR_NO_CHECKPOINTS=1` when wandr starts). In a big repository a message does not wait for its snapshot: if a file changes while the snapshot is still being taken, that turn shows no changes rather than wrong ones.
- **A worktree per chat:** in a git repository, turn on **Own worktree** in the folder sheet (the folder chip on the new chat bar) and the chat gets a checkout of its own on a new branch (`wandr/<what you asked>`), from what the repository has checked out, so several agents can work on one repository at once. The branch shows in the chat's title (without `wandr/`). Worktrees live in `~/.wandr/worktrees`. Deleting the chat removes its worktree unless it has changes not committed (then it stays, and the app says so); files git ignores (`.env`, local databases, build output) do not count as changes and are removed with it. The branch always stays.
- **Several computers:** link another computer that runs wandr (**Settings > Linked computers > Link a computer**, or `wandr link`), with the pairing link it shows (`wandr pair` there). Its chats are listed with this computer's, its name first under their title. To start a chat or a terminal there, with its agents and folders, tap the folder chip on the new chat bar and choose the computer at the top, then a folder on it; the chip then shows a laptop and the folder. Everything goes through the computer your phone talks to, so the phone needs to reach only that one; it needs to reach the other (Tailscale on both, typically), over https: a plain http link is refused unless it is this same computer.
- **Agents that delegate:** Claude Code chats get wandr's own tools (`computers`, `delegate`, `wait`). An agent can hand a task to another agent, on this computer or a linked one, in a chat of its own titled "↗ …" that you can watch and answer, and get its answer back. Ask for it ("run the tests on the Linux box and tell me what fails", "try both approaches in parallel"). Approvals in the delegated chat come to you as usual; set `WANDR_NO_AGENT_TOOLS=1` to leave the tools out.
- **Images:** send photos from the library, camera or clipboard; view images the agent reads or produces, full screen with zoom.
- **Previews:** when an agent or a terminal starts a dev server (Vite on :5173, Next on :3000, ...), a chip above the message box ("Preview :5173"; in a terminal, under its title) opens it full screen on the phone, hot reload included. Any other port of yours can be typed in from the chat's menu. Previews are served by wandr on an address of their own, so the previewed page cannot touch the app: with Tailscale `https://<machine>.<tailnet>.ts.net:8443` (a second `tailscale serve`, which wandr starts and stops; if your own serve config already uses 8443, previews say so and stay off), with `--insecure` or on this computer the same host on wandr's port + 1 (or another free port). Behind your own proxy (`--url`) or a tunnel, previews need a second proxy to that port: give its https address in `WANDR_PREVIEW_URL`; without it the preview says why it cannot open. An app is served at `/p/<port>/` there, so apps that assume they live at `/` mostly work, but one that routes on the client may show its "not found" page; giving it that base path helps. Open it in the phone's browser from the preview's menu. Previews are of this computer's servers: a chat or terminal on a linked computer offers none. See [SECURITY.md](../SECURITY.md#previews).
- **Browser:** a panel of its own, listed with the chats, with an address bar, back, forward and reload. Type a port (`5173`), `localhost:3000/path`, or a web address. Your own servers load through the preview address above, with the same protections. Other sites load inside wandr only when they allow being framed; most big sites refuse (wandr asks the site first), and the panel says so with a button to open the page in your browser. A browser always lives on the computer your phone talks to: a browser listed from a linked computer shows web pages, but not that computer's servers.
- **Tiles (on a computer):** drag a chat from the sidebar onto a chat: near its left, right, top or bottom edge it splits that way and the new chat takes that half; in the middle it takes its place. Up to four tiles, as you lay them out. ⌘-click (Ctrl-click) a chat in the sidebar to open it beside the focused one. Drag a line between tiles to size them (double-click evens them out, the arrow keys move a focused line); closing a tile gives its room to the tile beside it. Clicking a chat that is not tiled shows it alone and puts the tiles away: their rows get a small split mark, and clicking one of them brings the tiles back, sizes included. Tiling something new replaces what was put away. The tiles put away are kept across reloads.
- **Terminal:** a real login shell, with a key bar (esc, tab, sticky ctrl and alt, arrows) and adjustable text size.
- **Reconnects cleanly:** missed output is replayed after a dropped connection; chats survive a restart of `wandr` (running terminals do not).
- **Several phones** can pair; list and remove them with `wandr devices` / `wandr revoke`, or unpair from the phone.
- **Sub-agents:** each one is a compact card in the chat (what it is doing now, then its report), and the ones at work are named above the message box. Tap either to watch it, or to read every step it took. Claude Code, Codex and Antigravity.
- **Keyboard:** everything works from the keyboard, with shortcuts for the rest; press ⌘/ (Ctrl+/) for the list. The Mac app's menus have them too.
- **Light and dark** themes, built for one-handed use.

## Agent support

| Agent                                                  | Status       | Notes                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------ | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code (`claude`)                                 | Works        | Verified against the real CLI. wandr speaks the CLI's stream-json control protocol directly (the same one the Agent SDK uses), so permissions, modes, models, interrupts and resume map one to one.                                                                                                |
| Codex (`codex`)                                        | Works        | Runs through `codex app-server`. Verified against the real CLI 0.153.4 with real model turns: an answer, a command and a file edit with approvals, stop, resume after a restart. Questions, sub-agents, plans, skills and images only against a fake.                                              |
| Antigravity (`agy`)                                    | Works        | Runs through Antigravity's own ACP server (`agy acp`). Verified against the real CLI 1.5.18 with real model turns: edits, commands, approvals, Plan mode, its plans and walkthroughs, search. See [Antigravity](#antigravity).                                                                     |
| Pi (`pi`)                                              | Experimental | Runs through Pi's own RPC mode (`pi --mode rpc`). Checked against the real Pi 1.1.0 and 1.7.0 up to the model call (its models, thinking levels, commands, sessions, a provider's error); full model turns only against a scripted fake. See [Pi](#pi).                                            |
| Gemini CLI, OpenCode, Qwen Code (ACP)                  | Experimental | Generic [Agent Client Protocol](https://github.com/agentclientprotocol/agent-client-protocol) adapter. Handshake, login path, modes and models checked against the real CLIs; full model turns only against a scripted fake.                                                                       |
| Grok Build (`grok`), formerly Cursor's CLI             | Experimental | Runs through its ACP server (`grok agent stdio`), or `cursor-agent acp` where only Cursor's CLI is installed. Models, each model's thinking levels, context windows and fast mode are on the bar. Built from Grok Build 2.0.x's documentation and checked against a scripted fake only; never run. |
| Goose, Kimi, Copilot, Auggie, Cline, Qoder, Vibe (ACP) | Untested     | Presets taken from the ACP registry; never run.                                                                                                                                                                                                                                                    |
| Any other ACP agent                                    | Experimental | Add it to `agents.json` in the state directory: `{"agents":[{"id":"my-agent","name":"My Agent","command":"my-agent","args":["acp"]}]}`. Read at daemon start. To share one, make it a [mod](#mods).                                                                                                |

The terminal works with anything, so you can always run an agent's own TUI there.

When a message you send while an agent works goes out depends on the agent. Claude Code takes it at once and answers it after the turn, so it never waits in the queue. Antigravity takes it between two steps of its turn. Codex, Pi and the other agents take it when the turn is done.

### Antigravity

Install the [Antigravity CLI](https://github.com/google-antigravity/antigravity-cli) (`agy`) and sign in once on the computer (run `agy`); wandr finds it on your PATH or in `~/.local/bin`.

- **Pick on the bar:** its models (Gemini, Claude, GPT-OSS), its thinking level (Low to Extra), and its modes: Ask before acting, Accept edits, Plan only, Auto (safe actions go ahead, risky ones ask) and Bypass permissions. Its slash commands (`/goal`, `/browser`, `/compact`, `/schedule`, …) are in the `/` menu. A new chat offers all of these even before your first Antigravity chat from wandr: wandr reopens your latest Antigravity conversation in the background to read them, without changing it.
- **Plans and walkthroughs:** what Antigravity writes for you to read (an implementation plan, a task list, a walkthrough) is a card in the chat. Tap it, or a link to it in the answer, to read it full screen. A plan that waits for your review has a **Proceed** button; to change it instead, just reply.
- **Search:** "All chats" searches the text of every Antigravity conversation, including the ones you had at the computer, and continues any of them.
- **A message sent while it works** goes out between two steps of the turn, and Antigravity turns to it next. While a step is going on (a command, an edit, an approval it waits for) the message waits in the queue.
- **Images** you attach are sent to it; screenshots and images it links to from its artifact folder are shown in the chat.

Its approvals offer Allow and Deny only (Antigravity has no "always allow").

### Pi

Install [Pi](https://pi.dev) (`curl -fsSL https://pi.dev/install.sh | sh`) and set up a model once on the computer (run `pi`, then `/login`); wandr finds it on your PATH or in `~/.local/bin`.

- **Pick on the bar:** every model Pi has a key for (by provider) and the model's thinking levels. There is no permissions chip: Pi runs its tools without asking. A Pi extension that asks you something (a choice, a yes or no, some text) asks it as a question card.
- **In the chat:** its thinking, answers, commands with their output and exit code, edits as diffs, and what it read. Its prompt templates, skills and extension commands are in the `/` menu.
- **Search:** "All chats" searches every Pi session, including the ones you had at the computer, and continues any of them.
- **A message sent while it works** waits in the queue and goes out when Pi is done with its turn.

Pi needs Node.js 22.19 or newer. When the first `node` on your PATH is older, wandr runs Pi with a newer one it finds (Homebrew's, or nvm's); without one, Pi shows what to install.

### Cursor desktop app

Chats you run in the Cursor app on your computer can show up on your phone, so you can follow along and reply when a turn ends.

- **Connect:** turn on "Follow Cursor chats" in Settings (the app suggests it when Cursor is installed), or run `wandr cursor connect`. This adds wandr's hooks to `~/.cursor/hooks.json`, next to any hooks you already have, and installs a small script in wandr's state folder.
- **Follow along:** like a chat you started at the computer with any other agent, a Cursor chat is in "All chats" (search, or browse), not in the sidebar; open it to see the prompt, thinking, commands, edits and the answer live. Once opened it stays in the sidebar like any chat. A Cursor chat that waits for your reply shows under "Needs you" by itself, and only that sends a notification: turns that just finish in Cursor do not.
- **Reply:** Cursor only takes a message from wandr at the moment a turn ends, so there are two ways to reply:
  - While Cursor is working, send a message and Cursor gets it when the turn ends. It is in the chat at once, not in the queue: it cannot be taken back.
  - When a turn ends, Cursor waits for your reply (the chat says "Waiting for your reply" and you get a notification) if the chat is open on your phone, or if nobody is at the computer: no keyboard or mouse input for two minutes (macOS only). It waits up to 8 hours. In Cursor the turn looks unfinished meanwhile; it is let go as soon as someone uses the computer again and the chat is not open on a phone.
  - Otherwise the chat says "Continue in Cursor" and takes no message: send the next one from Cursor, and you can reply from the phone when that turn ends.
- **Disconnect:** turn the setting off, or run `wandr cursor disconnect`. Only wandr's hooks are removed.

When wandr is not running, the hooks answer at once and Cursor works as usual. You can't start a Cursor chat from your phone, approve Cursor's tool calls, or change its model; Cursor's hooks don't allow it.

## Mods

A mod adds to wandr: an agent of the picker, slash commands for every chat, tools for agents, rules that approve or deny what agents ask, hooks on every turn, a theme, or things in the app itself: buttons in a chat's header, chips under the message box, a section in Settings, a line at the foot of the sidebar, new kinds of panes, its own view of a tool's calls. They keep working when wandr updates, and what they add is on your phone too (in the web app: the native iPhone app does not run a mod's code in the app).

```sh
wandr mod add https://github.com/someone/their-mod   # or a folder
wandr mod list
wandr mod disable their-mod
wandr mod remove their-mod
```

- **Only add mods you trust.** A mod's code runs on your computer as you, like any program you install. `wandr mod add` says what a mod adds and asks before installing it.
- **Installed and removed only on the computer,** with `wandr mod`. Nothing over the network can add one.
- **Settings → Mods** lists them with what each adds (a pane, a chat button, …). The switches are only in wandr opened on the computer itself: a phone sees the list but cannot switch a mod on, since a mod can do anything you can.
- **A mod that fails** (a broken `mod.json`, a newer API than this wandr has, an agent id that is taken, code that throws) is switched off for this run, with the reason in Settings and `wandr mod list`. wandr and the other mods carry on. In the app, a mod's button or pane that breaks goes alone, without the rest of the app; a pane whose mod is off says so.
- Mods live in `~/.wandr/mods/`, what they save in `~/.wandr/mod-data/`. Changes take effect at once, except new code in a mod that already ran: restart wandr for that (Settings says so).

To write one, start with `wandr mod new my-mod` and read [mods.md](mods.md).

## Architecture

```mermaid
flowchart LR
  subgraph Phone
    App["phone app (Preact PWA)"]
  end
  subgraph Computer["Your computer: wandr (one Bun executable)"]
    HTTP["HTTP + WebSocket server<br/>127.0.0.1:7777"]
    Sessions["session manager<br/>event logs, transcripts"]
    PTY["terminals (pty)"]
    Worker["screen worker<br/>(headless xterm snapshots)"]
    Adapters["agent adapters"]
  end
  Proxy["HTTPS: tailscale serve,<br/>cloudflared or your proxy"]
  App -- "https + wss" --> Proxy --> HTTP
  HTTP --> Sessions
  Sessions --> PTY --> Worker
  Sessions --> Adapters
  Adapters -- "stdio JSON" --> Claude["claude CLI"]
  Adapters -- "stdio JSON-RPC" --> Codex["codex app-server"]
```

- **`packages/daemon`**: the `wandr` CLI and daemon. Bun-native: `Bun.serve` for HTTP and WebSockets, `Bun.spawn` with a pty for terminals, a worker thread running headless xterm.js to produce terminal snapshots. Built with `bun build --compile` into one executable with the web app embedded (brotli-precompressed).
- **`packages/web`**: the phone app. Preact with signals, Vite, xterm.js, marked and highlight.js loaded on demand. About 53 kB gzipped for the first screen.
- **`packages/protocol`**: TypeScript types for the WebSocket protocol, shared by both sides. See [docs/protocol.md](protocol.md).
- **`e2e`**: Playwright tests that drive the real daemon with scripted fake `claude` and `codex` binaries.
- **`formal`**: TLA+ models of the chat sync and pairing protocols, checked with TLC, and a Tamarin model of pairing and authentication against a network attacker.

## Security

Pairing a phone gives it a shell on your computer as your user, and agents that can run commands. Treat a paired phone like an unlocked laptop.

- The daemon binds loopback and refuses unencrypted connections from the network unless you pass `--insecure`.
- Pairing codes are single use and expire after 5 minutes. The QR link carries a 128-bit secret; the 10-character code you can type instead (about 49 bits) is rate limited, and that limit cannot block the QR link.
- Revoking a device also revokes the devices paired through it, such as its Home Screen app.
- Each device gets a random 256-bit token. The daemon stores only its SHA-256 hash; revoke a device any time.
- On the phone the token is stored in the app's local storage. Anyone who can open the app on your unlocked phone can use your computer.
- `--tunnel` makes the pairing screen reachable from the whole internet and lets Cloudflare see your traffic.
- Session transcripts are stored unencrypted in `~/.wandr` (directory mode 0700, files 0600).

Read [SECURITY.md](../SECURITY.md) for the full model, its limits, and how to report a vulnerability.

## Development

```sh
bun install            # also installs git hooks (lefthook), except in CI
bun run dev            # daemon from source on :7777, serving the last web build
bun run --filter @wandr/web dev   # Vite on :5173; open /?demo=1 (no daemon behind it)
bun run check          # format check, oxlint (type-aware), typecheck, knip, protocol doc
bun run build          # web app + packages/daemon/dist/wandr
bun run e2e            # Playwright end-to-end suite
bash formal/check.sh   # TLA+ model checking (needs Java)
bun run release        # cross-compile all targets into release/
bun run screenshots    # regenerate docs/screenshots from the demo
```

`WANDR_ECHO_AGENT=1` replaces the real agents with a built-in fake, handy when working on the UI. See [CONTRIBUTING.md](../CONTRIBUTING.md) for the rest.

## Roadmap

- Codex verified end to end against real model turns.
- More agents through the Agent Client Protocol.

## License

[MIT](../LICENSE)
