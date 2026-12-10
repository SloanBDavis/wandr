# wandr protocol

How the phone app and the `wandr` daemon talk. The types in [`packages/protocol/src/index.ts`](../packages/protocol/src/index.ts) are the source of truth; the [reference](#reference) at the end of this page is generated from that file by `bun run docs:protocol`, and `bun run check` fails when it is out of date. The sections before it are written by hand.

Everything is JSON over HTTPS: a few HTTP endpoints for pairing, and one WebSocket for everything else.

## Transport

The daemon listens on `127.0.0.1` (port 7777 by default) and is reached through an HTTPS proxy: `tailscale serve`, a Cloudflare quick tunnel, or the user's own reverse proxy. `/api/*` and `/ws` reject a request unless it is a direct loopback connection or arrives from a loopback proxy that reports HTTPS (`X-Forwarded-Proto: https`, `Forwarded: proto=https` or Cloudflare's `CF-Visitor`). The rejection is HTTP 403 with a JSON `{error}`. `--insecure` disables this check.

## HTTP endpoints

| Method and path             | Auth                            | Body                               | Response                                                                                       |
| --------------------------- | ------------------------------- | ---------------------------------- | ---------------------------------------------------------------------------------------------- |
| `POST /api/pair`            | pairing or handoff code         | `PairRequest` `{code, deviceName}` | `PairResponse` `{deviceId, token, host}`; 401 for a bad or expired code, 429 when rate limited |
| `POST /api/handoff`         | `Authorization: Bearer <token>` | none                               | `HandoffResponse` `{code, expiresAt}`                                                          |
| `POST /api/unpair`          | `Authorization: Bearer <token>` | none                               | `{ok: true}`; the token stops working and its sockets close                                    |
| `GET /api/health`           | none                            | none                               | `{ok: true, version}`                                                                          |
| `GET /manifest.webmanifest` | none                            | none                               | the PWA manifest (its `start_url` can carry a handoff code)                                    |
| `GET /*`                    | none                            | none                               | the web app                                                                                    |

Request bodies are limited to 4 KB. Pairing codes are case-insensitive and ignore separators, so `k7qm-3xpa-9d` matches `K7QM3XPA9D`. The QR code encodes `<url>/#/pair?c=<code>`; the app redeems the code itself.

`/_control/*` is a separate local API for the `wandr pair | devices | revoke` commands. It only accepts direct loopback requests without proxy headers that carry the secret from `control.json` in the state directory. It is not part of the client protocol.

## WebSocket session

1. Open `wss://<host>/ws`. Browsers must connect from the app's origin, the advertised URL, a loopback origin, or an origin in `WANDR_ALLOWED_ORIGINS`. Non-browser clients send no `Origin` and are allowed; the token is the authentication.
2. Within 5 seconds send `{"t":"hello","v":1,"token":"..."}`. Before `hello` succeeds, frames over 4 KB close the socket.
3. The daemon answers `ready` with `HostInfo`, then `sessions` (the full list, newest activity first). It sends `sessions` again on every change; to a client that sent `"sessionUpdates":true` in `hello`, it sends only what changed instead (`sessions.update`: the sessions new or changed, whole, and the ids of those gone). A turn's progress changes a chat's `preview` and `updatedAt` at most once a second.
4. A wrong token closes the socket with code **4401** after an `error` frame with code `unauthorized`; a different protocol version closes it with **4400** (`version`). A revoked device is closed with 4401.
5. Either side may send at any time after that. `ping` is answered with `pong`; the app pings every 15 seconds and treats 40 seconds of silence as a dead link.

Only text frames are accepted. A frame may be at most 32 MB (photo attachments are base64 inside `chat.send`).

### Requests and responses

Messages that carry an `id` (`session.*`, `fs.list`, `history.list`, `chat.send`, `push.*`) are requests: the daemon answers each with exactly one `res` frame carrying the same `id`, either `{ok: true, data}` or `{ok: false, error}`. `RpcResults` in the reference maps each request to the type of `data`. Other client messages are fire-and-forget; a malformed one gets an `error` frame with code `bad_request`.

### Subscriptions, sequence numbers and replay

Session contents are streamed only to subscribers. `sub` answers with a snapshot (`chat.snapshot` or `term.snapshot`) carrying the session's current `seq`, followed by live events, each with the next `seq`.

- **Chat** transcripts are a list of `ChatItem`s with stable ids. `chat.item` inserts an item or replaces the one with the same id (new items go at the end); `chat.delta` appends text to a streaming `text` or `thinking` item (sent about every 30 ms while it streams). While a tool runs, its item (with all its output so far) is sent at most about every 100 ms; its end, and the end of its turn, go out at once. Applying events in `seq` order to the snapshot reproduces the daemon's transcript.
- **Terminals** send `term.snapshot` (an ANSI stream that redraws the screen and scrollback, produced by a headless xterm in a worker thread), then raw output in `term.data`, and `term.exit` when the process ends.

To resume after a dropped connection, send `sub` with `afterSeq` set to the last `seq` applied. The daemon replays the missed events from a bounded log (up to 4000 events or about 4 MB per session) or, if they have fallen out of it, sends a fresh snapshot. Clients must therefore accept a snapshot at any time and replace their state with it. A client that cannot keep up (more than about 1 MB buffered) is also resynchronized with a snapshot once its socket drains.

The ordering and replay rules are modeled in TLA+ in [`formal/ChatSync.tla`](../formal/ChatSync.tla).

### Notifications

After `ready`, a client that got a `vapidPublicKey` can register a Web Push subscription with `push.subscribe`. The daemon then sends a `PushPayload` when an agent finishes a turn or starts waiting for the user, while no client is subscribed to that session (at most one per session and reason every 5 seconds).

## Versioning

`PROTOCOL_VERSION` changes only for incompatible changes. Compatible additions are new optional fields and new message types; clients ignore unknown message types and fields, and fields marked "absent from older daemons" need a fallback.

## Reference

<!-- BEGIN GENERATED: bun scripts/protocol-doc.ts -->

Protocol version: **1** (`PROTOCOL_VERSION`).

### Client to daemon (`ClientMessage`)

| `t`                   | Fields                                                                                  | Notes                                                                                                                                                                                                                                                                                                                                                                                     |
| --------------------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hello`               | `v: number; token: string; sessionUpdates?: boolean`                                    |                                                                                                                                                                                                                                                                                                                                                                                           |
| `ping`                |                                                                                         |                                                                                                                                                                                                                                                                                                                                                                                           |
| `session.create`      | `id: string; params: CreateSessionParams`                                               |                                                                                                                                                                                                                                                                                                                                                                                           |
| `session.rename`      | `id: string; sessionId: string; title: string`                                          |                                                                                                                                                                                                                                                                                                                                                                                           |
| `session.delete`      | `id: string; sessionId: string`                                                         | Kills the process and removes the session.                                                                                                                                                                                                                                                                                                                                                |
| `fs.list`             | `id: string; path?: string; machine?: string`                                           | Directory listing for the "pick a folder" UI, here or on a linked `machine`. Result: FsListResult                                                                                                                                                                                                                                                                                         |
| `machines.link`       | `id: string; url: string`                                                               | Links another computer running wandr, from a pairing link it shows (`wandr pair` there): this one pairs with it like a phone does, and from then on lists its chats and can start chats there. Result: MachineInfo                                                                                                                                                                        |
| `machines.unlink`     | `id: string; machine: string`                                                           | Forgets a linked computer (and signs this one out of it). Result: UnlinkResult                                                                                                                                                                                                                                                                                                            |
| `git.status`          | `id: string; sessionId: string`                                                         | The git repository a chat's folder is in: branch, upstream and the files changed against HEAD. Read-only. Result: GitStatus, or null when the folder is not in a repository.                                                                                                                                                                                                              |
| `git.diff`            | `id: string; sessionId: string; scope: GitDiffScope; path?: string`                     | File by file, with hunks: the working tree against HEAD, or what one turn changed (`TurnChanges.checkpoint`). `path` limits it to one file. Result: GitDiff                                                                                                                                                                                                                               |
| `git.commit`          | `id: string; sessionId: string; message: string; paths?: string[]`                      | Commits what is not committed in the chat's repository: every change, or only `paths` (relative to the top level). The user's identity, hooks and signing apply. Result: GitStatus (after the commit)                                                                                                                                                                                     |
| `git.push`            | `id: string; sessionId: string`                                                         | Pushes the branch checked out (setting its upstream the first time). Result: GitStatus                                                                                                                                                                                                                                                                                                    |
| `git.draft`           | `id: string; sessionId: string; kind: 'commit' \| 'pr'`                                 | The chat's agent drafts a commit message (for what is not committed) or a pull request (for the branch's commits), in a side chat no one sees that is removed after. Nothing is committed or opened. Result: { text: string } (for a PR: the title on the first line, then a blank line and the body).                                                                                    |
| `git.pr`              | `id: string; sessionId: string`                                                         | The pull request of the branch checked out, through GitHub's `gh`. Result: GitPrInfo                                                                                                                                                                                                                                                                                                      |
| `git.watch`           | `id: string; sessionId: string; mode: PrWatch`                                          | How the chat's pull request is watched (SessionInfo.prWatch). Result: SessionInfo                                                                                                                                                                                                                                                                                                         |
| `git.createPr`        | `id: string; sessionId: string; title: string; body: string; draft?: boolean`           | Opens a pull request for the branch checked out, pushing it first. Result: GitPr                                                                                                                                                                                                                                                                                                          |
| `file.read`           | `id: string; sessionId: string; path: string`                                           | A web page the chat's agent wrote (`.html`, `.htm`, `.svg`), to preview it, or a Markdown file (`.md`, `.markdown`), to show it as a document: as it is on disk now. `path` is absolute, `~/…`, or relative to the chat's folder; only files inside the chat's folder or its repository are read (symlinks resolved, the type told by the real file's name), up to 2 MB. Result: FileText |
| `preview.list`        | `id: string; sessionId?: string`                                                        | Servers listening on this computer that a session's processes started (its agent, its shell, or anything under them), e.g. a dev server on :5173. `sessionId` limits it to that session's. Read every few seconds at most. Result: PreviewServer[]                                                                                                                                        |
| `preview.open`        | `id: string; port: number; path?: string`                                               | Opens `http://localhost:<port><path>` through the daemon's preview proxy, on the previews' own origin (`HostInfo.preview`). Any port a program of the user's listens on, except the daemon's own. Fails with the reason when previews have no address. Result: PreviewTicket                                                                                                              |
| `browser.go`          | `id: string; sessionId: string; url: string; title?: string`                            | A browser's address changed (typed in, or the page moved on): the session keeps it (`SessionInfo.url`) and is named after the page's `title` when the app knows it (the Mac app's browser views), else after its host, unless renamed. http and https only. Result: SessionInfo                                                                                                           |
| `browser.check`       | `id: string; url: string`                                                               | Whether a page lets itself be shown in a frame of the app: the daemon asks the site and reads its X-Frame-Options and CSP frame-ancestors. Not for local servers (those go through the preview proxy). Result: BrowserFraming                                                                                                                                                             |
| `cursor.connect`      | `id: string`                                                                            | Installs (or removes) wandr's hooks in Cursor's user hooks (~/.cursor/hooks.json, keeping every other hook). Answered with the new `HostInfo.cursor`.                                                                                                                                                                                                                                     |
| `cursor.disconnect`   | `id: string`                                                                            |                                                                                                                                                                                                                                                                                                                                                                                           |
| `host.info`           | `id: string; machine?: string`                                                          | The host as it is now (what `ready` carried when the socket opened): looks for the agents again, at most every few seconds, so one installed or signed in to since the daemon started shows up without a restart. Result: HostInfo                                                                                                                                                        |
| `settings.set`        | `id: string; settings: Partial<HostSettings>`                                           | Changes this computer's settings (those not given stay). Result: HostSettings                                                                                                                                                                                                                                                                                                             |
| `history.list`        | `id: string; agent?: AgentId; query?: HistoryQuery; machine?: string`                   | Past agent sessions found on the host that can be resumed. Result: ResumableSession[] With `query` (even `{}`): "All chats", see HistoryQuery. Without it: the older resume picker (native agents only unless `agent` is given, newest 50).                                                                                                                                               |
| `session.archive`     | `id: string; sessionId: string; archived: boolean`                                      | Hide a session from the sidebar (or bring it back). Result: SessionInfo                                                                                                                                                                                                                                                                                                                   |
| `session.commands`    | `id: string; sessionId: string`                                                         | Slash commands available in a session right now. Result: SlashCommand[]                                                                                                                                                                                                                                                                                                                   |
| `mods.list`           | `id: string`                                                                            | The computer's mods, and whether this connection may switch them. Result: ModsList                                                                                                                                                                                                                                                                                                        |
| `mods.enable`         | `id: string; mod: string; enabled: boolean`                                             | Switches a mod on or off; it takes effect at once. Only from the computer itself (`ModsList.canManage`); refused otherwise. Result: ModsList                                                                                                                                                                                                                                              |
| `mods.call`           | `id: string; mod: string; name: string; args?: unknown`                                 | Calls a function a mod's daemon code registered (`wandr.rpc`), for its web code (`wandr.call`): `args` and the result are JSON. A mod's web code calls only its own mod's functions. Fails with the function's error when it throws, and when it is not there or takes longer than 30 seconds. Result: what it returned (JSON)                                                            |
| `mods.fault`          | `mod: string; what: string; error: string`                                              | A mod's web code failed on this device (its `activate`, or something it draws): the computer counts it on the mod (`ModInfo.errors`, `lastError`). No answer.                                                                                                                                                                                                                             |
| `mods.listen`         | `mods: string[]`                                                                        | The mods whose events (`mods.event`) this connection takes: those whose web code listens on this device (`wandr.on`). Replaces the list sent before; `[]` takes none. Sent again after each `ready`. No answer.                                                                                                                                                                           |
| `sub`                 | `sessionId: string; afterSeq?: number`                                                  |                                                                                                                                                                                                                                                                                                                                                                                           |
| `unsub`               | `sessionId: string`                                                                     |                                                                                                                                                                                                                                                                                                                                                                                           |
| `chat.send`           | `id: string; sessionId: string; text: string; attachments?: Attachment[]; key?: string` | Send a message. While the agent cannot take one it joins `SessionInfo.queued` instead of the transcript. `key` (any string the client makes up) makes a retry safe: a second send with the same key in the same session is answered with the first one's item id and sends nothing.                                                                                                       |
| `chat.unqueue`        | `sessionId: string; itemId: string`                                                     | Take a message out of `SessionInfo.queued` before it goes out.                                                                                                                                                                                                                                                                                                                            |
| `chat.sendQueued`     | `sessionId: string`                                                                     | Send what waits in `SessionInfo.queued` after a turn that was stopped or failed.                                                                                                                                                                                                                                                                                                          |
| `chat.interrupt`      | `sessionId: string`                                                                     |                                                                                                                                                                                                                                                                                                                                                                                           |
| `chat.permission`     | `sessionId: string; itemId: string; decision: PermissionDecision; message?: string`     |                                                                                                                                                                                                                                                                                                                                                                                           |
| `chat.answer`         | `sessionId: string; itemId: string; answers: Record<string, string>`                    |                                                                                                                                                                                                                                                                                                                                                                                           |
| `chat.setMode`        | `sessionId: string; permissionMode: PermissionMode`                                     |                                                                                                                                                                                                                                                                                                                                                                                           |
| `chat.setModel`       | `sessionId: string; model: string`                                                      |                                                                                                                                                                                                                                                                                                                                                                                           |
| `chat.setEffort`      | `sessionId: string; effort: string`                                                     | Thinking level. Claude Code applies it at once, Codex from the next turn, ACP agents through their `thought_level` option. The session's `effort` follows.                                                                                                                                                                                                                                |
| `chat.setContextSize` | `sessionId: string; contextSize: number`                                                | Context window size, in tokens (one of the model's `ModelOption.contextSizes`). It applies to the model in use and to any later model that offers the same size; the session's `contextSize` follows.                                                                                                                                                                                     |
| `chat.setFast`        | `sessionId: string; fast: boolean`                                                      | Fast mode on or off (for a model with `ModelOption.fast`). It applies to the model in use and to any later model that has a fast mode; the session's `fast` follows.                                                                                                                                                                                                                      |
| `chat.stopTask`       | `id: string; sessionId: string; itemId: string`                                         | Stop one running item, a ToolItem with `stoppable` (a sub-agent, a command left running in the background), and nothing else: the turn and the other items go on. Fails when the item is not running or cannot be stopped alone. Result: undefined                                                                                                                                        |
| `term.input`          | `sessionId: string; data: string`                                                       |                                                                                                                                                                                                                                                                                                                                                                                           |
| `term.resize`         | `sessionId: string; cols: number; rows: number`                                         |                                                                                                                                                                                                                                                                                                                                                                                           |
| `term.clear`          | `sessionId: string`                                                                     | Forget the terminal's scrollback (what is on its screen stays). No answer.                                                                                                                                                                                                                                                                                                                |
| `push.subscribe`      | `id: string; subscription: unknown`                                                     |                                                                                                                                                                                                                                                                                                                                                                                           |
| `push.unsubscribe`    | `id: string; endpoint: string`                                                          |                                                                                                                                                                                                                                                                                                                                                                                           |

### Daemon to client (`ServerMessage`)

| `t`               | Fields                                                                           | Notes                                                                                                                                                                                                                                   |
| ----------------- | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ready`           | `v: number; host: HostInfo; deviceId: string; vapidPublicKey?: string`           |                                                                                                                                                                                                                                         |
| `pong`            |                                                                                  |                                                                                                                                                                                                                                         |
| `error`           | `code: ErrorCode; message: string`                                               |                                                                                                                                                                                                                                         |
| `res`             | `id: string; ok: true; data?: unknown` or `id: string; ok: false; error: string` |                                                                                                                                                                                                                                         |
| `sessions`        | `sessions: SessionInfo[]`                                                        | Full session list, sent after `ready` and on every change. Newest activity first. To a client that asked for updates (`hello.sessionUpdates`): after `ready` only.                                                                      |
| `sessions.update` | `upsert?: SessionInfo[]; remove?: string[]`                                      | What changed in the session list since the last `sessions` or `sessions.update` (to clients that asked for these in `hello`): sessions new or changed, whole, and the ids of those that are gone. The list stays sorted by `updatedAt`. |
| `mods`            | `mods: ModInfo[]`                                                                | The computer's mods changed (switched, added, removed, failing): `HostInfo.mods` as it is now.                                                                                                                                          |
| `mods.event`      | `mod: string; name: string; data?: unknown`                                      | A mod's daemon code sent its web code an event (`wandr.emit`), to the connections that listen to the mod (`mods.listen`). `data` is JSON (64 KB at most), absent when none was given.                                                   |
| `chat.snapshot`   | `sessionId: string; seq: number; items: ChatItem[]`                              |                                                                                                                                                                                                                                         |
| `chat.item`       | `sessionId: string; seq: number; item: ChatItem`                                 |                                                                                                                                                                                                                                         |
| `chat.delta`      | `sessionId: string; seq: number; itemId: string; text: string`                   |                                                                                                                                                                                                                                         |
| `term.snapshot`   | `sessionId: string; seq: number; cols: number; rows: number; data: string`       | `data` is an ANSI byte stream (as a string) that reproduces the current screen + scrollback.                                                                                                                                            |
| `term.data`       | `sessionId: string; seq: number; data: string`                                   |                                                                                                                                                                                                                                         |
| `term.exit`       | `sessionId: string; exitCode: number \| null`                                    |                                                                                                                                                                                                                                         |

### Full type listing

Verbatim from `packages/protocol/src/index.ts`:

```ts
/**
 * wandr wire protocol (v1).
 *
 * One WebSocket at `/ws` carries JSON text frames between the phone client and
 * the host daemon. This file is the single source of truth for both sides.
 *
 * Flow:
 *   1. Pairing (HTTP, once per device):  POST /api/pair {code, deviceName}
 *        -> {deviceId, token, host}
 *      The pairing code comes from the QR the daemon prints. Codes are
 *      single-use and expire.
 *   2. Connect: open /ws, send `hello` with the device token. The daemon
 *      answers `ready` (or `error` code "unauthorized" and closes).
 *   3. The daemon pushes `sessions` whenever the session list changes (or, to a
 *      client that says it takes them in `hello`, the full list once and then
 *      only what changed: `sessions.update`).
 *   4. The client subscribes to a session with `sub`. The daemon answers with a
 *      snapshot (`chat.snapshot` or `term.snapshot`) followed by live events.
 *      Reconnecting clients pass `afterSeq` to receive only what they missed
 *      (the daemon falls back to a full snapshot if it can no longer replay).
 *   5. Requests that need an answer carry `id`; the daemon replies with `res`.
 */

export const PROTOCOL_VERSION = 1;

// ---------------------------------------------------------------- sessions

/**
 * `browser`: a web page kept as a session of its own (its address, `SessionInfo.url`),
 * so it can be listed and tiled like a chat. It runs nothing on the computer: the
 * app shows the page, a local server's through the preview proxy.
 *
 * `pane`: a pane a mod's web code draws (`SessionInfo.pane`), kept as a session of its
 * own like a browser, so it is listed, tiled and opened again. It runs nothing on the
 * computer; the app draws it while the mod runs, and says the mod is off otherwise.
 */
export type SessionKind = 'terminal' | 'agent' | 'browser' | 'pane';
/**
 * The agents in `HostInfo.agents`, the list daemons sent before
 * `agentCatalog`. Newer native harnesses appear only in the catalog.
 */
export type AgentKind = 'claude' | 'codex';
/**
 * Any agent the host can run: the id of a native harness ("claude", "codex"),
 * or the stable id of an agent driven through the Agent Client Protocol (ACP),
 * e.g. "gemini", "opencode" or an id from the host's `agents.json`. Ids are
 * lowercase `[a-z0-9._-]`, at most 64 characters.
 */
export type AgentId = AgentKind | (string & {});
/** The agent of a session or request that names none (older clients and daemons). */
export const DEFAULT_AGENT: AgentId = 'claude';
/** How the daemon talks to an agent: its own adapter, or the generic ACP adapter. */
export type AgentImpl = 'native' | 'acp';

/** One agent the host offers (native or ACP-backed). */
export interface AgentInfo {
  id: AgentId;
  /** Display name, e.g. "Claude Code", "Gemini CLI". */
  name: string;
  /** Name where space is short, e.g. "Claude". Absent: `name`. */
  shortName?: string;
  /** Two letters for its glyph, e.g. "CC". Absent: the id's first two, capitalized. */
  monogram?: string;
  impl: AgentImpl;
  /** Installed and runnable on this host. */
  available: boolean;
  version?: string;
  /** Models known before a session starts (ACP agents report theirs per session, see SessionInfo.models). */
  models?: string[];
  /** `models` with display names, same order. Absent from older daemons. */
  modelOptions?: ModelOption[];
  /**
   * Permission modes a new session of this agent can start in. Absent means
   * default, acceptEdits, plan and bypassPermissions.
   */
  permissionModes?: PermissionMode[];
  /** Built into wandr, defined by the user in `agents.json`, or added by a mod (`ModInfo`). */
  source?: 'builtin' | 'config' | 'mod';
  /**
   * Why the agent is not usable and what to do about it, in one short line the
   * phone can show ("Not installed. Run: npm i -g @openai/codex", "Log in on
   * your computer: run `codex login`"). Absent when it is ready.
   */
  setupHint?: string;
  /** Slash commands known before a session exists (built-ins). See SlashCommand. */
  commands?: SlashCommand[];
  /**
   * Stopping its turn (`chat.interrupt`) also stops the sub-agents and commands it
   * runs in the background, and it has no way to stop the turn alone. The app says so
   * before it stops a turn while such work runs.
   */
  stopsBackground?: true;
  /**
   * A message sent while it works goes out as soon as its current step is done (it is
   * taken into the running turn), not when the whole turn ends.
   */
  stepMessages?: true;
}

/** A slash command the agent accepts as the start of a message ("/compact"). */
export interface SlashCommand {
  /** Without the leading slash. */
  name: string;
  description?: string;
  /** Hint for arguments, e.g. "[instructions]". */
  argumentHint?: string;
  /**
   * Where it comes from, for grouping: built into the agent, the project, the user, a plugin,
   * an MCP server, or a mod (which wandr runs itself, for every agent).
   */
  source?: 'builtin' | 'project' | 'user' | 'plugin' | 'mcp' | 'mod';
}

/**
 * idle     agent is waiting for the user's next message / shell is alive
 * running  agent is working on a turn
 * waiting  agent is blocked on the user (permission request or question)
 * exited   process ended normally (terminal) / session closed
 * error    process crashed or could not start
 */
export type SessionStatus = 'idle' | 'running' | 'waiting' | 'exited' | 'error';

/**
 * A model an agent offers. `id` is what `chat.setModel` / `CreateSessionParams.model`
 * take (an alias such as "opus" or a full model id); the rest is for display.
 */
export interface ModelOption {
  id: string;
  /** Display name, e.g. "Opus 4.7" or "Default (recommended)". */
  name?: string;
  /** One line under the name, e.g. "Best for everyday, complex tasks". */
  description?: string;
  /** The concrete model an alias currently stands for, e.g. "claude-opus-4-7". */
  resolved?: string;
  /** The model used when none is chosen. */
  isDefault?: boolean;
  /**
   * Thinking levels this model accepts (`chat.setEffort`, `CreateSessionParams.effort`),
   * lowest first. Absent when the model has no such setting (or the daemon is older).
   */
  efforts?: EffortOption[];
  /** The level the agent uses for this model when none is chosen. */
  defaultEffort?: string;
  /**
   * Context window sizes, in tokens, this model can run with (`chat.setContextSize`,
   * `CreateSessionParams.contextSize`), smallest first. Absent when the agent offers no
   * choice for it (Grok Build lists them per model).
   */
  contextSizes?: number[];
  /** The size the model runs with when none is chosen, in tokens. */
  defaultContextSize?: number;
  /**
   * The model has a fast mode, a faster serving tier turned on and off with `chat.setFast`
   * (`CreateSessionParams.fast`). Absent: it has none.
   */
  fast?: boolean;
}

/**
 * A thinking level ("effort"): how long the agent reasons before acting.
 * `id` is the agent's own value ("low", "medium", "high", "xhigh", "max" for
 * Claude Code and Codex; whatever an ACP agent advertises).
 */
export interface EffortOption {
  id: string;
  /** Display name, e.g. "Extra high". */
  name?: string;
  /** One line under the name, e.g. "Greater reasoning depth for complex problems". */
  description?: string;
}

/**
 * How much the agent may do without asking. Mirrors Claude Code's modes.
 * `auto`: Claude Code decides per action with a safety classifier, asking only
 * for risky ones (Claude Code only; see SessionInfo.permissionModes).
 */
export type PermissionMode = 'default' | 'acceptEdits' | 'plan' | 'auto' | 'bypassPermissions';

export interface SessionInfo {
  id: string;
  kind: SessionKind;
  /** Set when kind === 'agent'. */
  agent?: AgentId;
  /** Display name of `agent` (e.g. "Gemini CLI"). Absent from older daemons. */
  agentName?: string;
  title: string;
  cwd: string;
  createdAt: number; // epoch ms
  updatedAt: number; // epoch ms, last activity
  status: SessionStatus;
  /** One-line preview of the latest activity (last assistant text, tool, or shell line). */
  preview?: string;
  model?: string;
  permissionMode?: PermissionMode;
  /**
   * Permission modes this session's agent can actually switch to (ACP agents
   * advertise their own modes). Absent means the four that every agent had
   * before `auto`: default, acceptEdits, plan, bypassPermissions.
   */
  permissionModes?: PermissionMode[];
  /**
   * Models this session's agent offers, when it reports them per session (Claude Code,
   * ACP) and its agent runs. Left out when they are the agent's (`AgentInfo.models`)
   * and while it does not run: clients then offer the agent's.
   */
  models?: string[];
  /** `models` with display names, same order. Absent from older daemons. */
  modelOptions?: ModelOption[];
  /** The thinking level in effect, when the agent reports one. */
  effort?: string;
  /**
   * Thinking levels this session can switch to, when they do not depend on the
   * model (ACP agents). Otherwise clients use the current model's
   * `ModelOption.efforts`.
   */
  efforts?: EffortOption[];
  /**
   * The context window chosen for this session, in tokens: one of the current model's
   * `ModelOption.contextSizes`. Absent: the model's default.
   */
  contextSize?: number;
  /** Fast mode is on (see `ModelOption.fast`). Absent: off, or the model has none. */
  fast?: boolean;
  /** True while there is activity the user has not seen (no subscriber when it happened). */
  unread?: boolean;
  /**
   * Archived sessions are hidden from the sidebar but keep their transcript and
   * can be found through `history.list`. Archiving stops the agent process;
   * sending a message (or `session.archive` with archived=false) brings the
   * session back. The `sessions` push includes archived sessions, flagged.
   */
  archived?: boolean;
  /**
   * A chat followed from another app (Cursor's) that no phone has opened yet. Like
   * a chat started at the computer with any other agent, it is not in the sidebar
   * (except while it waits for a reply) and "All chats" lists it; opening it on a
   * phone makes it an ordinary chat (false). Its finished turns send no notification.
   */
  unopened?: boolean;
  /**
   * How full the model's context is now: tokens in it and the window's size. Kept up
   * to date during a turn where the agent reports it as it goes, else as of the last
   * turn (`TurnItem.contextTokens`). Absent until known, and from older daemons.
   */
  context?: { tokens: number; window: number };
  /**
   * A side chat: the session it was forked from (`CreateSessionParams.forkOf`).
   * Clients show it next to that chat. Archiving or deleting the parent does the
   * same to its side chats.
   */
  parentId?: string;
  /** The chat's own git worktree (CreateSessionParams.worktree); its folder is in it. */
  worktree?: SessionWorktree;
  /**
   * The chat's folder is in a git repository (so it has changes to show), as of
   * when the session was created or restored or its last turn ended. Absent from
   * older daemons.
   */
  repo?: boolean;
  /** The linked computer the session runs on (HostInfo.machines); absent: this one. */
  machine?: { id: string; name: string };
  /** Browser: the address it shows (http or https); absent until one is opened. */
  url?: string;
  /** Pane: the mod that draws it and the pane's id in that mod (`wandr.pane` in its web code). */
  pane?: ModPaneRef;
  /**
   * The pull request of the chat's branch, once one was opened or looked up
   * from the chat (git.createPr, git.pr), as last seen. While it is open the
   * daemon watches it (`prWatch`).
   */
  pr?: GitPr;
  /** How the chat's pull request is watched; absent means `notify`. */
  prWatch?: PrWatch;
  /**
   * Messages sent while the agent could not take one, oldest first. Each goes
   * out as soon as the agent can take it: for most agents when the turn before
   * it completes, for some between two steps of a turn. After a turn that was
   * stopped or failed they wait for `chat.sendQueued` (or the next `chat.send`).
   * Absent when there are none, and from older daemons.
   */
  queued?: QueuedMessage[];
  /**
   * With `queued`: true when those messages wait for the user (`chat.sendQueued`, or
   * the next `chat.send`), after a turn that was stopped or failed or a restart of
   * the daemon; false when they go out by themselves. Absent when nothing is queued,
   * and from older daemons (which held them whenever no turn ran).
   */
  queueHeld?: boolean;
}

/** A message that waits for the agent (`SessionInfo.queued`). It is not in the transcript yet. */
export interface QueuedMessage {
  /** The id its UserItem gets when it goes out (what `chat.send` returned). */
  id: string;
  text: string;
  /** Images sent with it. */
  images?: ImageRef[];
  /** Other files sent with it. */
  files?: Array<Pick<Attachment, 'mediaType' | 'name'>>;
  /** Written by wandr for the agent, not typed by the user (e.g. a pull request's failed checks). */
  from?: 'wandr';
}

/** Cursor's desktop app on the computer (see `HostInfo.cursor`). */
export interface CursorStatus {
  /** Cursor is installed (or its settings folder exists). */
  installed: boolean;
  /** wandr's hooks are in Cursor's hooks.json. */
  connected: boolean;
}

export interface HostInfo {
  name: string; // hostname
  platform: string; // darwin | linux | win32
  user: string;
  home: string;
  daemonVersion: string;
  /** Which agent CLIs are installed and usable on this host. */
  agents: Array<{ kind: AgentKind; available: boolean; version?: string; models?: string[] }>;
  /**
   * Every agent the host can run, native ones first, then ACP-backed ones
   * (built-in presets found on PATH and entries from `agents.json`). Absent
   * from older daemons; clients then fall back to `agents`.
   */
  agentCatalog?: AgentInfo[];
  /**
   * Cursor's desktop app on this computer: whether it is there, and whether
   * wandr's hooks are installed so its chats can be followed and answered
   * (`cursor.connect`). Absent from older daemons.
   */
  cursor?: CursorStatus;
  shell: string;
  /** How the phone reaches the host, so the app can say what works and what does not. */
  connection?: ConnectionInfo;
  /**
   * Other computers linked to this one (machines.link): their chats are in
   * this one's session list, marked with `SessionInfo.machine`, and new chats
   * can start there (`CreateSessionParams.machine`). Absent from older daemons.
   */
  machines?: MachineInfo[];
  /** Where previews of dev servers are served (`preview.open`). Absent from older daemons. */
  preview?: PreviewInfo;
  /** The mods installed on this computer (also pushed as `mods` when they change). Absent from older daemons. */
  mods?: ModInfo[];
  /** wandr's settings on this computer (`settings.set`). Absent from older daemons. */
  settings?: HostSettings;
}

/** Settings of wandr on a computer, the same for every phone (`HostInfo.settings`). */
export interface HostSettings {
  /**
   * Snapshot the chat's git repository when each turn starts and ends, to show what
   * the turn changed (`TurnItem.changes`). On unless switched off; switched off for
   * good on a computer that runs wandr with WANDR_NO_CHECKPOINTS.
   */
  checkpoints: boolean;
}

// --------------------------------------------------------------------- mods

/**
 * A mod installed on the computer (`~/.wandr/mods/<id>`, see docs/mods.md):
 * what it adds and how it is doing. Mods are installed and removed only on
 * the computer (`wandr mod add`); clients can see them, and switch them on
 * and off from the computer itself (`ModsList.canManage`).
 */
export interface ModInfo {
  id: string;
  name: string;
  version: string;
  description?: string;
  /** The user's choice (`mods.enable`, `wandr mod enable|disable`). */
  enabled: boolean;
  /**
   * running  loaded and working
   * off      switched off by the user
   * failed   it could not be loaded (`error` says why); switched off until wandr starts again
   */
  state: 'running' | 'off' | 'failed';
  /** Why it failed to load. */
  error?: string;
  /** What it adds (from its manifest, and once running, what its code registered). */
  adds: ModAdds;
  /**
   * How many times its hooks, commands, policies, harnesses or functions threw since it
   * started, and its web code in the app (as the app reports it).
   */
  errors?: number;
  /** The last of those errors. */
  lastError?: string;
  /** Its stylesheet, a path on the daemon (`/mods/<id>/theme.css?v=…`), while it runs. */
  theme?: string;
  /** Its code changed since this wandr loaded it: the new code runs after wandr restarts. */
  restart?: boolean;
  /**
   * Its web code, bundled for the browser, a path on the daemon with a hash of the bundle
   * (`/mods/<id>/web-<hash>.js`), while it runs. The app imports it and calls its
   * `activate` with the web API (docs/mods.md). A new hash: the code changed.
   */
  web?: string;
}

/** Which pane of which mod (`SessionInfo.pane`). */
export interface ModPaneRef {
  /** The mod's id. */
  mod: string;
  /** The pane's id in the mod: [a-z0-9][a-z0-9._-]*, at most 64. */
  id: string;
}

export interface ModAdds {
  harnesses: Array<{ id: string; name: string }>;
  commands: string[];
  /** MCP servers it gives agents, by name. */
  tools: string[];
  /** 'turnStart', 'turnEnd', 'permissions' */
  hooks: string[];
  theme: boolean;
  /** It runs code of its own in the daemon. */
  code: boolean;
  /** It has web code (its manifest's `web`): drawn in the app, on every device. */
  web?: boolean;
  /** Functions its daemon code gives its web code (`wandr.rpc`), by name. */
  rpc?: string[];
}

/** `mods.list` and `mods.enable`. */
export interface ModsList {
  mods: ModInfo[];
  /**
   * This connection may switch mods on and off: it comes from the computer
   * itself (the Mac app, or a browser there), not through a proxy or the network.
   */
  canManage: boolean;
  /** Where mods are installed on the computer. */
  dir: string;
}

/**
 * How `machines.unlink` went on the other computer. The computer is forgotten
 * either way; when it could not be signed out (it was offline), `warning`
 * says how to revoke this computer's access there.
 */
export interface UnlinkResult {
  /** This computer's token there no longer works. */
  signedOut: boolean;
  warning?: string;
}

/** A computer linked to the one the app talks to. */
export interface MachineInfo {
  /** Short id, the prefix of its sessions' ids here (`<id>~<its own session id>`). */
  id: string;
  /** Its host name. */
  name: string;
  /** Its wandr URL. */
  url: string;
  /** Connected now. */
  online: boolean;
  /** Why it is not connected, when it is not. */
  error?: string;
  platform?: string;
}

export interface ConnectionInfo {
  /**
   * tailscale  https through `tailscale serve`, private to the user's devices
   * tunnel     https through a public Cloudflare quick tunnel
   * url        the user's own https reverse proxy (--url)
   * lan        plain http on the local network (--insecure)
   * local      this computer only
   */
  mode: 'tailscale' | 'tunnel' | 'url' | 'lan' | 'local';
  /** True when the transport is encrypted (or loopback). */
  secure: boolean;
}

// -------------------------------------------------------------- chat items

/**
 * A chat transcript is an ordered list of items with stable ids. The daemon
 * mutates the transcript only through `chat.item` (insert-or-replace by id,
 * appended at the end if new) and `chat.delta` (append text to a streaming
 * text/thinking item). Every such event carries the session's next `seq`.
 */
export type ChatItem =
  | UserItem
  | TextItem
  | ThinkingItem
  | ToolItem
  | PermissionItem
  | QuestionItem
  | NoticeItem
  | TurnItem;

interface ItemBase {
  id: string;
  ts: number; // epoch ms
}

export interface Attachment {
  /** e.g. image/png */
  mediaType: string;
  name?: string;
  /** base64 payload (no data: prefix) */
  data: string;
}

/**
 * An image stored by the daemon for a session. The bytes are fetched with
 * `GET /api/sessions/<sessionId>/images/<id>` (Authorization: Bearer <token>;
 * add `?w=<px>` for a downscaled thumbnail). Transcripts carry refs, never
 * the bytes.
 */
export interface ImageRef {
  id: string;
  mediaType: string;
  name?: string;
  width?: number;
  height?: number;
  bytes?: number;
}

export interface UserItem extends ItemBase {
  kind: 'user';
  text: string;
  /** @deprecated older daemons; newer ones send `images`. */
  attachments?: Array<Pick<Attachment, 'mediaType' | 'name'> & { data?: string }>;
  /** Images the user sent with this message. */
  images?: ImageRef[];
  /**
   * Written by wandr for the agent, not typed by the user (QueuedMessage.from):
   * clients show it as a note, not as the user's message.
   */
  from?: 'wandr';
}

export interface TextItem extends ItemBase {
  kind: 'text';
  /** Markdown. */
  text: string;
  streaming: boolean;
  /** Images the agent produced or referenced in this message (e.g. local image files linked from the markdown). */
  images?: ImageRef[];
  /** What a sub-agent said: id of the Task tool item it runs under. Shown inside that card. */
  parentId?: string;
}

export interface ThinkingItem extends ItemBase {
  kind: 'thinking';
  text: string;
  streaming: boolean;
  /** A sub-agent's thinking: id of the Task tool item it runs under. */
  parentId?: string;
}

export type ToolStatus = 'running' | 'done' | 'error' | 'denied';

/**
 * A tool call. `name` is normalized across agents so the client can render it
 * natively: Bash, Read, Write, Edit, Glob, Grep, WebFetch, WebSearch, Todo,
 * Task (sub-agent), or the raw tool name for anything else (e.g. MCP tools).
 */
export interface ToolItem extends ItemBase {
  kind: 'tool';
  name: string;
  /** Short human title, e.g. "npm test", "src/app.ts", "Search: foo". */
  title: string;
  status: ToolStatus;
  /** Raw tool input as the agent sent it. */
  input?: unknown;
  /** Rich, pre-digested detail for native rendering. */
  detail?: ToolDetail;
  /** Text result, truncated by the daemon to a sane size. */
  output?: string;
  outputTruncated?: boolean;
  /** Images in the tool's input or result: a Read of an image file, a screenshot, an MCP image result. */
  images?: ImageRef[];
  /**
   * For sub-agent tool calls: id of the parent Task tool item. Also set (and
   * possibly only later) on an ACP tool call that a question card stands for:
   * then it is the QuestionItem's id and the row is not shown on its own.
   */
  parentId?: string;
  /**
   * While `running`: this one item (a sub-agent, a command left running in the
   * background) can be stopped alone with `chat.stopTask`, leaving the rest of
   * the chat's work running. Absent: the agent offers no way to stop it alone.
   */
  stoppable?: true;
}

export type ToolDetail =
  | {
      type: 'command';
      command: string;
      cwd?: string;
      exitCode?: number;
      /** Started to keep running after its call returned (a dev server, a watcher): `running` until it ends or is stopped. */
      background?: boolean;
    }
  | { type: 'diff'; path: string; /** unified diff text */ patch: string; added: number; removed: number }
  | { type: 'file'; path: string; /** for Write: new content (truncated) */ content?: string }
  | { type: 'todos'; todos: Array<{ text: string; status: 'pending' | 'in_progress' | 'completed' }> }
  | { type: 'search'; query: string; path?: string }
  | { type: 'url'; url: string }
  | {
      /**
       * A document the agent writes for the user to read: a plan, a task list, a
       * walkthrough (Antigravity's artifacts). Shown as a card that opens it.
       */
      type: 'document';
      /** Absolute path on the computer (links to it in the chat open this document). */
      path: string;
      /** Its first heading, else a name made from the file name ("Implementation plan"). */
      title: string;
      /** One line about it, from the agent. */
      summary?: string;
      /** Markdown, as last written (capped); absent while it is being written. */
      text?: string;
      textTruncated?: boolean;
      /** The agent waits for the user to review it before going on (a plan). */
      requestFeedback?: boolean;
    };

export type PermissionDecision = 'allow' | 'allowAlways' | 'deny';

/** The agent wants to run a tool and needs the user's approval. */
export interface PermissionItem extends ItemBase {
  kind: 'permission';
  toolName: string;
  title: string;
  input?: unknown;
  detail?: ToolDetail;
  status: 'pending' | 'allowed' | 'denied' | 'cancelled';
  /** Whether "always allow" is offered for this request. */
  canAllowAlways?: boolean;
  /** Answered by a mod's permission policy, not by the user: the mod's name. */
  decidedBy?: string;
  /**
   * False when the agent cannot receive a reason with a denial (ACP agents),
   * so "deny with feedback" is not offered. Absent means it can.
   */
  canDenyWithMessage?: boolean;
}

/** The agent asks the user a multiple-choice question. */
export interface QuestionItem extends ItemBase {
  kind: 'question';
  questions: Array<{
    question: string;
    header?: string;
    multiSelect?: boolean;
    options: Array<{ label: string; description?: string }>;
  }>;
  status: 'pending' | 'answered' | 'cancelled';
  /** question text -> chosen label(s) or free text */
  answers?: Record<string, string>;
}

export interface NoticeItem extends ItemBase {
  kind: 'notice';
  level: 'info' | 'warn' | 'error';
  text: string;
}

/** Marks the end of an agent turn. */
export interface TurnItem extends ItemBase {
  kind: 'turn';
  outcome: 'completed' | 'interrupted' | 'error';
  durationMs?: number;
  costUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
  /** Tokens in the model's context after this turn, where the agent reports it. */
  contextTokens?: number;
  /** The size of the model's context window in tokens (with `contextTokens`: how full it is). */
  contextWindow?: number;
  error?: string;
  /**
   * What the turn changed in the chat's git repository, from snapshots taken
   * when it started and ended. The turn item is sent again with it once known.
   * Absent outside a repository, when nothing changed, and from older daemons.
   */
  changes?: TurnChanges;
}

/** `TurnItem.changes`: a summary; `git.diff` with `{ kind: 'turn', checkpoint }` has the files. */
export interface TurnChanges {
  files: number;
  added: number;
  removed: number;
  /** Names the turn's snapshots (the id of the message that started it). */
  checkpoint: string;
}

// ------------------------------------------------------- client -> daemon

export type ClientMessage =
  /**
   * `sessionUpdates`: after the first `sessions`, the client takes `sessions.update`
   * instead of the whole list on every change. Older daemons ignore it.
   */
  | { t: 'hello'; v: number; token: string; sessionUpdates?: boolean }
  | { t: 'ping' }
  // --- rpc (all carry `id`, answered by `res`)
  | { t: 'session.create'; id: string; params: CreateSessionParams }
  | { t: 'session.rename'; id: string; sessionId: string; title: string }
  /** Kills the process and removes the session. */
  | { t: 'session.delete'; id: string; sessionId: string }
  /** Directory listing for the "pick a folder" UI, here or on a linked `machine`. Result: FsListResult */
  | { t: 'fs.list'; id: string; path?: string; machine?: string }
  /**
   * Links another computer running wandr, from a pairing link it shows
   * (`wandr pair` there): this one pairs with it like a phone does, and from
   * then on lists its chats and can start chats there. Result: MachineInfo
   */
  | { t: 'machines.link'; id: string; url: string }
  /** Forgets a linked computer (and signs this one out of it). Result: UnlinkResult */
  | { t: 'machines.unlink'; id: string; machine: string }
  /**
   * The git repository a chat's folder is in: branch, upstream and the files
   * changed against HEAD. Read-only. Result: GitStatus, or null when the
   * folder is not in a repository.
   */
  | { t: 'git.status'; id: string; sessionId: string }
  /**
   * File by file, with hunks: the working tree against HEAD, or what one turn
   * changed (`TurnChanges.checkpoint`). `path` limits it to one file. Result: GitDiff
   */
  | { t: 'git.diff'; id: string; sessionId: string; scope: GitDiffScope; path?: string }
  /**
   * Commits what is not committed in the chat's repository: every change, or
   * only `paths` (relative to the top level). The user's identity, hooks and
   * signing apply. Result: GitStatus (after the commit)
   */
  | { t: 'git.commit'; id: string; sessionId: string; message: string; paths?: string[] }
  /** Pushes the branch checked out (setting its upstream the first time). Result: GitStatus */
  | { t: 'git.push'; id: string; sessionId: string }
  /**
   * The chat's agent drafts a commit message (for what is not committed) or a
   * pull request (for the branch's commits), in a side chat no one sees that is
   * removed after. Nothing is committed or opened. Result: { text: string }
   * (for a PR: the title on the first line, then a blank line and the body).
   */
  | { t: 'git.draft'; id: string; sessionId: string; kind: 'commit' | 'pr' }
  /** The pull request of the branch checked out, through GitHub's `gh`. Result: GitPrInfo */
  | { t: 'git.pr'; id: string; sessionId: string }
  /** How the chat's pull request is watched (SessionInfo.prWatch). Result: SessionInfo */
  | { t: 'git.watch'; id: string; sessionId: string; mode: PrWatch }
  /** Opens a pull request for the branch checked out, pushing it first. Result: GitPr */
  | { t: 'git.createPr'; id: string; sessionId: string; title: string; body: string; draft?: boolean }
  /**
   * A web page the chat's agent wrote (`.html`, `.htm`, `.svg`), to preview it, or a
   * Markdown file (`.md`, `.markdown`), to show it as a document: as it is on disk now.
   * `path` is absolute, `~/…`, or relative to the chat's folder; only files inside the
   * chat's folder or its repository are read (symlinks resolved, the type told by the
   * real file's name), up to 2 MB. Result: FileText
   */
  | { t: 'file.read'; id: string; sessionId: string; path: string }
  /**
   * Servers listening on this computer that a session's processes started (its
   * agent, its shell, or anything under them), e.g. a dev server on :5173.
   * `sessionId` limits it to that session's. Read every few seconds at most.
   * Result: PreviewServer[]
   */
  | { t: 'preview.list'; id: string; sessionId?: string }
  /**
   * Opens `http://localhost:<port><path>` through the daemon's preview proxy,
   * on the previews' own origin (`HostInfo.preview`). Any port a program of the
   * user's listens on, except the daemon's own. Fails with the reason when
   * previews have no address. Result: PreviewTicket
   */
  | { t: 'preview.open'; id: string; port: number; path?: string }
  /**
   * A browser's address changed (typed in, or the page moved on): the session
   * keeps it (`SessionInfo.url`) and is named after the page's `title` when the
   * app knows it (the Mac app's browser views), else after its host, unless
   * renamed. http and https only. Result: SessionInfo
   */
  | { t: 'browser.go'; id: string; sessionId: string; url: string; title?: string }
  /**
   * Whether a page lets itself be shown in a frame of the app: the daemon asks
   * the site and reads its X-Frame-Options and CSP frame-ancestors. Not for local
   * servers (those go through the preview proxy). Result: BrowserFraming
   */
  | { t: 'browser.check'; id: string; url: string }
  /**
   * Installs (or removes) wandr's hooks in Cursor's user hooks
   * (~/.cursor/hooks.json, keeping every other hook). Answered with the new
   * `HostInfo.cursor`.
   */
  | { t: 'cursor.connect'; id: string }
  | { t: 'cursor.disconnect'; id: string }
  /**
   * The host as it is now (what `ready` carried when the socket opened): looks for the
   * agents again, at most every few seconds, so one installed or signed in to since
   * the daemon started shows up without a restart. Result: HostInfo
   */
  | { t: 'host.info'; id: string; machine?: string }
  /** Changes this computer's settings (those not given stay). Result: HostSettings */
  | { t: 'settings.set'; id: string; settings: Partial<HostSettings> }
  /**
   * Past agent sessions found on the host that can be resumed. Result: ResumableSession[]
   * With `query` (even `{}`): "All chats", see HistoryQuery. Without it: the
   * older resume picker (native agents only unless `agent` is given, newest 50).
   */
  | { t: 'history.list'; id: string; agent?: AgentId; query?: HistoryQuery; machine?: string }
  /** Hide a session from the sidebar (or bring it back). Result: SessionInfo */
  | { t: 'session.archive'; id: string; sessionId: string; archived: boolean }
  /** Slash commands available in a session right now. Result: SlashCommand[] */
  | { t: 'session.commands'; id: string; sessionId: string }
  /** The computer's mods, and whether this connection may switch them. Result: ModsList */
  | { t: 'mods.list'; id: string }
  /**
   * Switches a mod on or off; it takes effect at once. Only from the computer itself
   * (`ModsList.canManage`); refused otherwise. Result: ModsList
   */
  | { t: 'mods.enable'; id: string; mod: string; enabled: boolean }
  /**
   * Calls a function a mod's daemon code registered (`wandr.rpc`), for its web code
   * (`wandr.call`): `args` and the result are JSON. A mod's web code calls only its own
   * mod's functions. Fails with the function's error when it throws, and when it is not
   * there or takes longer than 30 seconds. Result: what it returned (JSON)
   */
  | { t: 'mods.call'; id: string; mod: string; name: string; args?: unknown }
  /**
   * A mod's web code failed on this device (its `activate`, or something it draws): the
   * computer counts it on the mod (`ModInfo.errors`, `lastError`). No answer.
   */
  | { t: 'mods.fault'; mod: string; what: string; error: string }
  /**
   * The mods whose events (`mods.event`) this connection takes: those whose web code
   * listens on this device (`wandr.on`). Replaces the list sent before; `[]` takes none.
   * Sent again after each `ready`. No answer.
   */
  | { t: 'mods.listen'; mods: string[] }
  // --- subscriptions
  | { t: 'sub'; sessionId: string; afterSeq?: number }
  | { t: 'unsub'; sessionId: string }
  // --- chat
  /**
   * Send a message. While the agent cannot take one it joins `SessionInfo.queued`
   * instead of the transcript. `key` (any string the client makes up) makes a retry
   * safe: a second send with the same key in the same session is answered with the
   * first one's item id and sends nothing.
   */
  | {
      t: 'chat.send';
      id: string;
      sessionId: string;
      text: string;
      attachments?: Attachment[];
      key?: string;
    }
  /** Take a message out of `SessionInfo.queued` before it goes out. */
  | { t: 'chat.unqueue'; sessionId: string; itemId: string }
  /** Send what waits in `SessionInfo.queued` after a turn that was stopped or failed. */
  | { t: 'chat.sendQueued'; sessionId: string }
  | { t: 'chat.interrupt'; sessionId: string }
  | {
      t: 'chat.permission';
      sessionId: string;
      itemId: string;
      decision: PermissionDecision;
      message?: string;
    }
  | { t: 'chat.answer'; sessionId: string; itemId: string; answers: Record<string, string> }
  | { t: 'chat.setMode'; sessionId: string; permissionMode: PermissionMode }
  | { t: 'chat.setModel'; sessionId: string; model: string }
  /**
   * Thinking level. Claude Code applies it at once, Codex from the next turn, ACP agents
   * through their `thought_level` option. The session's `effort` follows.
   */
  | { t: 'chat.setEffort'; sessionId: string; effort: string }
  /**
   * Context window size, in tokens (one of the model's `ModelOption.contextSizes`). It
   * applies to the model in use and to any later model that offers the same size; the
   * session's `contextSize` follows.
   */
  | { t: 'chat.setContextSize'; sessionId: string; contextSize: number }
  /**
   * Fast mode on or off (for a model with `ModelOption.fast`). It applies to the model in use
   * and to any later model that has a fast mode; the session's `fast` follows.
   */
  | { t: 'chat.setFast'; sessionId: string; fast: boolean }
  /**
   * Stop one running item, a ToolItem with `stoppable` (a sub-agent, a command left
   * running in the background), and nothing else: the turn and the other items go on.
   * Fails when the item is not running or cannot be stopped alone. Result: undefined
   */
  | { t: 'chat.stopTask'; id: string; sessionId: string; itemId: string }
  // --- terminal
  | { t: 'term.input'; sessionId: string; data: string }
  | { t: 'term.resize'; sessionId: string; cols: number; rows: number }
  /** Forget the terminal's scrollback (what is on its screen stays). No answer. */
  | { t: 'term.clear'; sessionId: string }
  // --- push notifications (Web Push)
  | { t: 'push.subscribe'; id: string; subscription: unknown }
  | { t: 'push.unsubscribe'; id: string; endpoint: string };

export interface CreateSessionParams {
  kind: SessionKind;
  agent?: AgentId;
  /** Defaults to the user's home directory. `~` is expanded by the daemon. */
  cwd?: string;
  title?: string;
  model?: string;
  /** Thinking level (an `EffortOption.id` of the model or session). */
  effort?: string;
  /** Context window size in tokens (one of the model's `ModelOption.contextSizes`). */
  contextSize?: number;
  /** Fast mode on or off, for a model with `ModelOption.fast`. Absent: the agent's own choice. */
  fast?: boolean;
  permissionMode?: PermissionMode;
  /** Resume a past agent session (id from `history.list`). */
  resumeId?: string;
  /**
   * Start a side chat: a fork of this agent session (its id). The new chat
   * knows that conversation as it is now, and what happens in one does not
   * reach the other. Agent and folder come from that session, as do model and
   * thinking level unless given here; `permissionMode` defaults to `plan` when
   * the agent has it. Agents that cannot fork get the conversation's text with
   * the first message. Ignores `agent`, `cwd` and `resumeId`.
   */
  forkOf?: string;
  /**
   * Agent only: the chat works in a git worktree of its own, on a new branch
   * (`wandr/<name>`, from what `cwd`'s repository has checked out), so it does
   * not touch that checkout. `name` (e.g. the first message) names the branch.
   * Fails when `cwd` is not in a repository.
   */
  worktree?: { name?: string };
  /** Start it on a linked computer (a MachineInfo id) instead of this one. Not for a browser: it is this one's. */
  machine?: string;
  /** Browser only: the address it opens (http or https). Absent: a blank one, named "Browser". */
  url?: string;
  /** Pane only (required): the mod's pane it shows. Name it with `title`. Like a browser, it is this computer's. */
  pane?: ModPaneRef;
  /** Terminal only: initial size. */
  cols?: number;
  rows?: number;
  /** Terminal only: run this instead of the login shell. */
  command?: string;
}

/** A chat's own worktree. */
export interface SessionWorktree {
  /** Its branch, e.g. `wandr/fix-the-tests`. */
  branch: string;
  /** Where it is checked out. */
  path: string;
  /** The checkout it was made from (its top level). */
  repo: string;
}

/** `file.read`: a file's text. */
export interface FileText {
  /** Where it was read from (absolute, symlinks resolved). */
  path: string;
  text: string;
}

export interface FsListResult {
  path: string; // absolute, resolved
  parent?: string;
  /** `path` is in a git repository (so a chat there can have a worktree). Absent from older daemons. */
  repo?: boolean;
  entries: Array<{ name: string; dir: boolean; hidden: boolean }>;
}

// --------------------------------------------------------------------- git

/** How a file differs from HEAD (index and working tree together). */
export type GitChangeKind =
  | 'added'
  | 'modified'
  | 'deleted'
  | 'renamed'
  | 'copied'
  | 'typechange'
  | 'untracked'
  | 'conflicted';

export interface GitFileChange {
  /** Relative to the repository's top level, `/`-separated. */
  path: string;
  /** For a rename or copy: where it came from. */
  from?: string;
  kind: GitChangeKind;
  /** Some of the change is staged (in the index). */
  staged: boolean;
  /** Lines added and removed against HEAD; absent for binary files and when not counted. */
  added?: number;
  removed?: number;
  binary?: boolean;
}

/** A repository's state as `git.status` answers it. */
export interface GitStatus {
  /** The working tree's top level (absolute). */
  root: string;
  /** The branch checked out; absent when detached. */
  branch?: string;
  detached?: boolean;
  /** HEAD's short commit id; absent before the first commit. */
  head?: string;
  upstream?: string;
  /** Commits ahead of and behind `upstream` (as of the last fetch). */
  ahead?: number;
  behind?: number;
  files: GitFileChange[];
  /** More files changed than `files` lists. */
  truncated?: boolean;
  /** Total lines added and removed over `files`. */
  added: number;
  removed: number;
}

/** One file in a `GitDiff`. */
export interface GitDiffFile {
  path: string;
  from?: string;
  kind: GitChangeKind;
  added?: number;
  removed?: number;
  binary?: boolean;
  /** Its hunks (from the first `@@`), as `DiffView` shows them. Absent for binary files and when left out. */
  patch?: string;
  /** Left out: this file's hunks are too long to send. */
  tooLarge?: boolean;
  /** Left out: the hunks of the files before it already fill what one answer carries. */
  omitted?: boolean;
}

export type GitPrState = 'open' | 'closed' | 'merged';

/** A pull request on GitHub, as `gh` reports it. */
export interface GitPr {
  number: number;
  url: string;
  title: string;
  state: GitPrState;
  draft: boolean;
  /** The branch it merges into. */
  base?: string;
  /** Its checks, rolled up; `none` when it has none. */
  checks: 'pending' | 'passing' | 'failing' | 'none';
  /** A review decision, when there is one. */
  review?: 'approved' | 'changes';
  /** It cannot be merged as it is: it conflicts with its base. */
  conflicts?: boolean;
  /** The names of the checks that failed, when `checks` is `failing`. */
  failing?: string[];
}

/**
 * What happens when a chat's open pull request needs attention (checks fail,
 * changes are requested, new comments, a conflict, merged or closed):
 * notify  a notice in the chat and a notification
 * agent   the same, and the agent is told, as a queued message, to deal with it
 * off     nothing; the pull request is not watched
 */
export type PrWatch = 'notify' | 'agent' | 'off';

/** What `git.pr` answers. */
export interface GitPrInfo {
  /** The branch's open (or last) pull request; absent when it has none. */
  pr?: GitPr;
  /** Why pull requests cannot be used here (gh missing or signed out); absent when they can. */
  unavailable?: string;
}

/** What `git.diff` compares. */
export type GitDiffScope = { kind: 'worktree' } | { kind: 'turn'; checkpoint: string };

/** What `git.diff` answers. */
export interface GitDiff {
  files: GitDiffFile[];
  added: number;
  removed: number;
  /** The diff was too large for hunks: files and line counts only. */
  truncated?: boolean;
}

// ----------------------------------------------------------------- previews

/** A server a session started (`preview.list`). */
export interface PreviewServer {
  port: number;
  /** The listening process's name, e.g. "node". */
  process?: string;
  pid?: number;
  /** The session whose process tree it is in. */
  sessionId?: string;
}

/**
 * Where previews are served: an origin of their own (a second listener of the
 * daemon, e.g. `https://<machine>.<tailnet>.ts.net:8443`), never the app's, so
 * a previewed page cannot read what the app keeps in the browser.
 */
export interface PreviewInfo {
  /** The previews' origin; absent when there is none. */
  origin?: string;
  /** Why previews cannot be opened (an own proxy or a tunnel without `WANDR_PREVIEW_URL`). */
  unavailable?: string;
}

/**
 * Previews: on the previews' origin, the daemon proxies `/p/<port>/...` to
 * the user's own server on `127.0.0.1:<port>` or `[::1]:<port>` (HTTP and
 * WebSocket). A frame cannot send the device token, so the proxy asks for a
 * cookie instead: load `url` once, the daemon spends its single-use ticket
 * (`wandr_preview`, valid for a minute) and redirects to the same address
 * without it, with an HttpOnly, SameSite=Strict cookie for `/p/<port>/`,
 * bound to the device. Requests without it are refused.
 */
export interface PreviewTicket {
  /** `<preview origin>/p/<port>/<path>?wandr_preview=<ticket>`: load this, once. */
  url: string;
}

/** `browser.check`: whether a page can be shown in a frame. */
export interface BrowserFraming {
  /**
   * `ok`: it can (or says nothing against it). `refused`: X-Frame-Options or
   * frame-ancestors forbid it. `unreachable`: the site did not answer.
   */
  frame: 'ok' | 'refused' | 'unreachable';
  /** The address it ended up at, after redirects. */
  url?: string;
}

export interface ResumableSession {
  agent: AgentId;
  resumeId: string;
  cwd: string;
  title: string; // first user prompt or summary
  updatedAt: number;
  messageCount?: number;
  /** Display name of `agent`. */
  agentName?: string;
  /**
   * Set when this conversation already is a wandr session (in the sidebar
   * or archived): open that session instead of creating a new one. (A
   * `session.create` with this entry's resumeId also returns that session,
   * un-archived. For a wandr session whose agent has not reported its own
   * id yet, resumeId is the wandr session id.)
   */
  sessionId?: string;
  archived?: boolean;
  /** With a text query: a short excerpt around the first match. */
  snippet?: string;
}

/**
 * "All chats": every conversation the host knows about, from every harness,
 * whether it was started on the phone or at the computer, newest first.
 * Without `agent` on the request, all agents are searched (native and ACP).
 */
export interface HistoryQuery {
  /** Case-insensitive match on title, folder and message text. */
  text?: string;
  /** Only conversations in this folder (or below it). */
  cwd?: string;
  /** Default 50, max 200. */
  limit?: number;
  /** Opaque cursor from a previous result's last entry, for paging. */
  before?: number;
}

// ------------------------------------------------------- daemon -> client

export type ServerMessage =
  | { t: 'ready'; v: number; host: HostInfo; deviceId: string; vapidPublicKey?: string }
  | { t: 'pong' }
  | { t: 'error'; code: ErrorCode; message: string }
  | { t: 'res'; id: string; ok: true; data?: unknown }
  | { t: 'res'; id: string; ok: false; error: string }
  /**
   * Full session list, sent after `ready` and on every change. Newest activity first.
   * To a client that asked for updates (`hello.sessionUpdates`): after `ready` only.
   */
  | { t: 'sessions'; sessions: SessionInfo[] }
  /**
   * What changed in the session list since the last `sessions` or `sessions.update`
   * (to clients that asked for these in `hello`): sessions new or changed, whole,
   * and the ids of those that are gone. The list stays sorted by `updatedAt`.
   */
  | { t: 'sessions.update'; upsert?: SessionInfo[]; remove?: string[] }
  /** The computer's mods changed (switched, added, removed, failing): `HostInfo.mods` as it is now. */
  | { t: 'mods'; mods: ModInfo[] }
  /**
   * A mod's daemon code sent its web code an event (`wandr.emit`), to the connections
   * that listen to the mod (`mods.listen`). `data` is JSON (64 KB at most), absent when
   * none was given.
   */
  | { t: 'mods.event'; mod: string; name: string; data?: unknown }
  // --- chat
  | { t: 'chat.snapshot'; sessionId: string; seq: number; items: ChatItem[] }
  | { t: 'chat.item'; sessionId: string; seq: number; item: ChatItem }
  | { t: 'chat.delta'; sessionId: string; seq: number; itemId: string; text: string }
  // --- terminal
  /** `data` is an ANSI byte stream (as a string) that reproduces the current screen + scrollback. */
  | { t: 'term.snapshot'; sessionId: string; seq: number; cols: number; rows: number; data: string }
  | { t: 'term.data'; sessionId: string; seq: number; data: string }
  | { t: 'term.exit'; sessionId: string; exitCode: number | null };

export type ErrorCode = 'unauthorized' | 'bad_request' | 'not_found' | 'version' | 'internal';

// ------------------------------------------------------------------- HTTP

export interface PairRequest {
  code: string;
  deviceName: string;
  /**
   * A random id this app or browser keeps (8 to 64 letters, digits, `_` or `-`).
   * Pairing again with the same id replaces its earlier device instead of adding one.
   */
  clientId?: string;
}
export interface PairResponse {
  deviceId: string;
  token: string;
  host: Pick<HostInfo, 'name' | 'platform' | 'user'>;
}

/**
 * Handoff: iOS gives a Home Screen web app its own storage, separate from
 * Safari where the QR was scanned. A paired client can mint a short-lived,
 * single-use handoff code (POST /api/handoff with `Authorization: Bearer
 * <token>` -> {code}) and put it in the URL / manifest start_url; the freshly
 * installed app redeems it via POST /api/pair like a pairing code.
 */
export interface HandoffResponse {
  code: string;
  expiresAt: number;
}

/*
 * Unpair: POST /api/unpair with `Authorization: Bearer <token>` -> {ok: true}.
 * The daemon forgets the device: its token stops working and its open
 * websockets are closed.
 */

/**
 * GET /api/health, without a token. `instance` is a random id the daemon keeps
 * in its state folder: a computer about to link another asks for it, to refuse
 * a link back to itself, or to a computer it already links under another URL.
 */
export interface HealthResponse {
  ok: true;
  version: string;
  instance?: string;
}

/**
 * How long a daemon may take to answer the requests that can run long: its own
 * limits for them and a little more. The others are answered within seconds.
 * Whoever asks waits at least this long: giving up sooner says "failed" while
 * the work goes on, and a second tap commits twice.
 */
export function answerWithinMs(req: {
  t: ClientMessage['t'];
  params?: { worktree?: unknown };
}): number | undefined {
  // Only a chat with a worktree of its own runs git first.
  if (req.t === 'session.create' && req.params?.worktree === undefined) return undefined;
  return LONG_ANSWERS[req.t];
}

const LONG_ANSWERS: Partial<Record<ClientMessage['t'], number>> = {
  // Staging (1 min), then the commit and its hooks (5 min).
  'git.commit': 6.5 * 60_000,
  // The push (2 min).
  'git.push': 2.5 * 60_000,
  // The push (2 min), then gh opens the pull request and reads it back (30 s each).
  'git.createPr': 3.5 * 60_000,
  // The diff, then the agent's answer (3 min).
  'git.draft': 3.5 * 60_000,
  // `git worktree add` (2 min).
  'session.create': 2.5 * 60_000,
  // Asking the other computer which wandr it is, pairing, signing out an old link (40 s).
  'machines.link': 50_000,
  // A mod's function (30 s, then the daemon gives up on it).
  'mods.call': 35_000,
};

/** Result type helpers for rpc calls. */
export interface RpcResults {
  'session.create': SessionInfo;
  'session.rename': SessionInfo;
  /** `worktreeKept`: the chat's worktree had uncommitted changes, so it is still at this path. */
  'session.delete': { worktreeKept?: string } | undefined;
  'fs.list': FsListResult;
  'file.read': FileText;
  'git.status': GitStatus | null;
  'git.diff': GitDiff;
  'git.commit': GitStatus;
  'git.push': GitStatus;
  'git.draft': { text: string };
  'git.pr': GitPrInfo;
  'git.createPr': GitPr;
  'git.watch': SessionInfo;
  'history.list': ResumableSession[];
  'session.archive': SessionInfo;
  'session.commands': SlashCommand[];
  'mods.list': ModsList;
  'mods.enable': ModsList;
  'mods.call': unknown;
  'chat.send': { itemId: string };
  'chat.stopTask': undefined;
  'push.subscribe': undefined;
  'push.unsubscribe': undefined;
  'cursor.connect': CursorStatus;
  'cursor.disconnect': CursorStatus;
  'host.info': HostInfo;
  'settings.set': HostSettings;
  'machines.link': MachineInfo;
  'machines.unlink': UnlinkResult;
  'preview.list': PreviewServer[];
  'preview.open': PreviewTicket;
  'browser.go': SessionInfo;
  'browser.check': BrowserFraming;
}

/**
 * JSON body of a Web Push message sent by the daemon. The client's service
 * worker shows it as a notification; tapping it opens `sessionId`.
 */
export interface PushPayload {
  title: string;
  body?: string;
  sessionId?: string;
  /** Notifications with the same tag replace each other (e.g. the session id). */
  tag?: string;
}
```

<!-- END GENERATED -->
