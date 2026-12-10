/**
 * The wandr mod API, version 1.
 *
 * A mod's daemon code (the `daemon` file of its mod.json) exports a function
 * named `activate`. wandr calls it once when the mod starts, with a `Wandr`
 * object, the whole API:
 *
 *   import type { Wandr } from './wandr-mod-api.ts';
 *   export function activate(wandr: Wandr) {
 *     wandr.command({ name: 'hi', run: () => ({ note: 'Hello from my mod' }) });
 *   }
 *
 * A mod's web code (its `web` file, API 1.1) does the same in the app, on every
 * device, with a `WandrWeb` object (see "Web" below).
 *
 * Everything in this file is a promise: a later wandr keeps running a mod
 * written against it, for as long as it supports API 1 (a mod says which
 * versions it works with in mod.json's `api`, a semver range such as `^1`).
 * Anything not described here is not part of the API, however it can be
 * reached. See docs/mods.md.
 *
 * This file has types only, apart from MOD_API_VERSION: import it with
 * `import type`, and read the version from `wandr.api` at run time.
 */

/** The mod API version this wandr implements (semver). Mod authors: use `wandr.api`. */
export const MOD_API_VERSION = '1.2.0';

/** What `activate` gets. Everything it registers is removed when the mod stops. */
export interface Wandr {
  /** The mod API version given to the mod, e.g. "1.2.0". */
  readonly api: string;
  /** wandr's own version, e.g. "0.8.0". For messages: decide what to use by `api`. */
  readonly version: string;
  /** The mod itself: its id, and the folder it is installed in. */
  readonly mod: { readonly id: string; readonly dir: string };
  /**
   * A folder for the mod's own files (settings, caches, history). It is kept
   * when wandr or the mod is updated, and when the mod is removed (unless it
   * is removed with `--purge`). Created before `activate` is called.
   */
  readonly dataDir: string;
  /** Writes to wandr's log, each line marked with the mod's id. */
  readonly log: Logger;

  /** Adds an agent written in the mod's own code (see Harness). */
  harness(definition: Harness): void;
  /**
   * Adds a stdio MCP server to the chats of every agent that takes MCP servers
   * (Claude Code; and the mod's own harnesses, in `HarnessContext.tools`). It
   * reaches agents started after the call: a chat's agent that already runs
   * gets it when it starts again.
   */
  tools(server: McpServer): void;
  /** Called when a message goes to a chat's agent. Not awaited: it cannot hold the turn up. */
  on(event: 'turnStart', handler: (turn: TurnStart) => void | Promise<void>): void;
  /** Called when a chat's agent ends a turn. Not awaited. */
  on(event: 'turnEnd', handler: (turn: TurnEnd) => void | Promise<void>): void;
  /**
   * Asked before the user is asked to approve something an agent wants to do,
   * for every agent. Answer 'allow' or 'deny' to decide it (the chat shows the
   * mod decided it), or undefined to leave it to the user. A policy that throws
   * or takes longer than 5 seconds leaves it to the user. When several mods
   * have policies, the first answer wins, in the order of the mods' ids.
   */
  permissions(policy: PermissionPolicy): void;
  /** Adds a slash command to the message box of every chat. */
  command(command: Command): void;
  /**
   * A function the mod's web code calls with `wandr.call(name, args)` (API 1.1).
   * `args` and what it returns are JSON. Only this mod's web code can call it, on
   * every device that uses the app (a paired phone too): `caller.local` says
   * whether the call comes from the computer itself. What it throws, or taking
   * longer than 30 seconds, fails the call with its message.
   */
  rpc<A = unknown, R = unknown>(name: string, handler: RpcHandler<A, R>): void;
  /**
   * API 1.2. Sends an event to the mod's web code, on every device where it listens
   * (`WandrWeb.on`): news it did not ask for (a file changed, a job finished). `name`
   * is letters, digits, ".", ":", "_" or "-" (64 at most); `data` is JSON, 64 KB at
   * most. Throws when either is not. Devices not connected then miss it: an event is
   * news, not state (keep state where `rpc` can read it).
   */
  emit(name: string, data?: unknown): void;
}

/** A function for the mod's web code (`Wandr.rpc`). */
export type RpcHandler<A = unknown, R = unknown> = (args: A, caller: RpcCaller) => R | Promise<R>;

export interface RpcCaller {
  /** The call comes from the computer itself (the Mac app, or a browser there), not a phone. */
  local: boolean;
}

/**
 * What the mod's daemon file exports as `activate`. It may be async; wandr
 * waits for it up to 10 seconds. It may return a function that undoes what it
 * started (timers, servers), called when the mod is switched off or wandr stops.
 */
export type Activate = (wandr: Wandr) => ActivateResult | Promise<ActivateResult>;
export type ActivateResult = void | (() => void | Promise<void>);

export interface Logger {
  info(...message: unknown[]): void;
  warn(...message: unknown[]): void;
  error(...message: unknown[]): void;
}

/** A stdio MCP server, started by the agent for each chat. */
export interface McpServer {
  /** Unique among the chat's servers: [a-zA-Z0-9_-], not "wandr". */
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

// ------------------------------------------------------------- harness kit

/**
 * An agent run in the daemon's process by the mod's code: for agents that do
 * not speak the Agent Client Protocol (those need no code: list them under
 * `harnesses` in mod.json). It shows in the agent picker like any other.
 */
export interface Harness {
  /** Lowercase [a-z0-9._-], at most 64; not the id of another agent on the computer. */
  id: string;
  /** Display name, e.g. "Acme Agent". */
  name: string;
  /** Name where space is short, e.g. "Acme". */
  shortName?: string;
  /** Two letters for its glyph, e.g. "Ac". */
  monogram?: string;
  /** Whether it can run now (installed, signed in). Absent: always. Must be quick. */
  detect?(): HarnessStatus | Promise<HarnessStatus>;
  /** Models to choose from. Absent: no model picker. */
  models?: HarnessModel[];
  /**
   * API 1.2. The permission modes it can switch between (`HarnessSession.setPermissionMode`);
   * the first is the one a chat starts with. Absent: "default" only, and no mode picker.
   */
  permissionModes?: PermissionMode[];
  /**
   * API 1.2. Thinking levels it offers whatever the model, lowest first. For levels
   * that depend on the model, give them on its `HarnessModel` instead.
   */
  efforts?: HarnessEffort[];
  /**
   * API 1.2. `start` takes `forkFrom`: a side chat continues this conversation in a new
   * one. Without it a side chat starts with the conversation's text in its first message.
   */
  fork?: boolean;
  /**
   * API 1.2. Its past conversations on this computer, newest first, at most `limit`:
   * listed in "All chats", where opening one continues it (`start` with `resumeId`).
   * Must be quick; what throws or takes longer than 5 seconds lists none.
   */
  history?(limit: number): HarnessConversation[] | Promise<HarnessConversation[]>;
  /**
   * Starts (or, with `resumeId`, continues) one chat's conversation. wandr
   * keeps the transcript itself: a continued conversation need not be shown
   * again. A throw is shown in the chat.
   */
  start(context: HarnessContext): HarnessSession | Promise<HarnessSession>;
}

/**
 * How much an agent may do without asking, as the app's mode picker names it:
 * "default" (ask), "acceptEdits", "plan", "auto" (the agent decides what to ask)
 * and "bypassPermissions" (ask nothing). A harness decides what each means to it.
 */
export type PermissionMode = 'default' | 'acceptEdits' | 'plan' | 'auto' | 'bypassPermissions';

/** A thinking level (API 1.2). */
export interface HarnessEffort {
  id: string;
  /** e.g. "High". */
  name?: string;
  description?: string;
}

/** A past conversation, for "All chats" (API 1.2). */
export interface HarnessConversation {
  /** What `start` gets as `resumeId` to continue it. */
  resumeId: string;
  /** Its first message or a summary. */
  title: string;
  /** Its folder. */
  cwd: string;
  /** When it last changed (ms since 1970). */
  updatedAt: number;
  messageCount?: number;
}

export interface HarnessStatus {
  available: boolean;
  version?: string;
  /** Why it cannot run and what to do, in one line ("Run: acme login"). */
  setupHint?: string;
}

export interface HarnessModel {
  id: string;
  name?: string;
  description?: string;
  /** Used when the user picks none. */
  default?: boolean;
  /** API 1.2. Thinking levels this model takes (`HarnessSession.setEffort`), lowest first. */
  efforts?: HarnessEffort[];
  /** API 1.2. The level it uses when none is picked. */
  defaultEffort?: string;
  /** API 1.2. Context window sizes it can run with, in tokens, smallest first (`setContextSize`). */
  contextSizes?: number[];
  /** API 1.2. The size it runs with when none is picked. */
  defaultContextSize?: number;
  /** API 1.2. It has a fast mode (`setFast`). */
  fast?: boolean;
}

export interface HarnessContext {
  /** The chat's folder. */
  readonly cwd: string;
  /** The model picked, if any. */
  readonly model?: string;
  /** The id this conversation reported with `emit.sessionId` before (after wandr restarted). */
  readonly resumeId?: string;
  /** MCP servers the chat's agent may use: wandr's own tools, and mods'. */
  readonly tools: readonly McpServer[];
  /** How the harness tells the chat what happens. */
  readonly emit: HarnessEmitter;
  /** API 1.2. The permission mode picked: one of `Harness.permissionModes` ("default" without them). */
  readonly permissionMode: PermissionMode;
  /** API 1.2. The thinking level picked, if any. */
  readonly effort?: string;
  /** API 1.2. The context window size picked, in tokens, if any. */
  readonly contextSize?: number;
  /** API 1.2. Fast mode: on, off, or absent for the harness's own choice. */
  readonly fast?: boolean;
  /**
   * API 1.2, with `Harness.fork`: start a new conversation that continues the one with
   * this id as it is now (the original is not changed), and report the new one's id
   * with `emit.sessionId`. Never given with `resumeId`.
   */
  readonly forkFrom?: string;
}

/** One chat's conversation with the agent. */
export interface HarnessSession {
  /**
   * The user's message: one turn. The turn ends when the returned promise
   * settles (it is a failed turn when it rejects), or earlier with `emit.done`.
   * It may resolve with what the turn used (API 1.2). The next message comes
   * after the turn ends, unless the harness has `steer`.
   */
  send(
    text: string,
    attachments?: readonly HarnessAttachment[],
  ): void | TurnResult | Promise<void | TurnResult>;
  /**
   * API 1.2. A message the user sent while a turn runs, given at once: the harness
   * takes it into the work in progress. The chat shows the turn that ran as ended
   * there, and the rest of the work as this message's turn, which ends when the
   * `send` that runs settles. Not called while a question or approval waits, or
   * after the turn was stopped. Absent: messages wait for the turn to end.
   */
  steer?(text: string, attachments?: readonly HarnessAttachment[]): void | Promise<void>;
  /** Stop the turn now. Questions and approvals still waiting are cancelled. */
  interrupt(): void | Promise<void>;
  /** The user picked another model. */
  setModel?(model: string): void | Promise<void>;
  /** API 1.2. The user picked another of `Harness.permissionModes`. */
  setPermissionMode?(mode: PermissionMode): void | Promise<void>;
  /** API 1.2. The user picked another thinking level. */
  setEffort?(effort: string): void | Promise<void>;
  /** API 1.2. The user picked another context window size, in tokens. */
  setContextSize?(size: number): void | Promise<void>;
  /** API 1.2. The user switched fast mode on or off. */
  setFast?(on: boolean): void | Promise<void>;
  /**
   * API 1.2. The processes it runs now: an agent program it started, commands it runs
   * for the agent. What they start counts as the chat's: a dev server one of them
   * starts is offered as the chat's preview. A number is a command or a shell (which
   * may itself be the server); `{ pid, agent: true }` is an agent program, whose own
   * ports are not dev servers (only what it starts counts). Must be quick.
   */
  pids?(): ReadonlyArray<number | { pid: number; agent?: boolean }>;
  /** The chat is closed, archived or deleted, or the mod stops: let go of everything. */
  dispose(): void | Promise<void>;
}

/** What a turn used, shown with its end (API 1.2). Every field is optional. */
export interface TurnResult {
  /** The turn failed, with this message. */
  error?: string;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  /** Tokens in the model's context after the turn; with `contextWindow`, how full it is. */
  contextTokens?: number;
  contextWindow?: number;
}

/** A file sent with a message. */
export interface HarnessAttachment {
  mediaType: string;
  name?: string;
  /** The bytes, base64. */
  data: string;
  /** Where it is stored on this computer. */
  path?: string;
}

/**
 * What the agent, or one of its sub-agents, says and does: `HarnessEmitter`, and a
 * sub-agent's `SubagentHandle.emit` for what goes inside its card.
 */
export interface AgentEmitter {
  /** Text of the agent's reply, as it streams. A tool call in between starts a new message. */
  text(chunk: string): void;
  /** The agent's reasoning, as it streams. */
  thinking(chunk: string): void;
  /**
   * A tool call starts. Finish it with the handle. One still open when the turn ends is
   * closed by wandr (failed when the turn was stopped or failed), unless it is a command
   * left running in the background (`detail.background`).
   */
  tool(call: ToolCall): ToolHandle;
  /**
   * API 1.2. A sub-agent starts: a card in the chat, with what it says and does inside
   * (through the handle's `emit`) and, once finished, its report (`finish({ output })`).
   */
  subagent(call: SubagentCall): SubagentHandle;
}

/** What a harness reports while it works. Every method is safe to call at any time. */
export interface HarnessEmitter extends AgentEmitter {
  /**
   * Asks the user to approve something (mods' permission policies are asked
   * first). Resolves with their answer; 'deny' when the turn is stopped first.
   */
  permission(request: PermissionAsk): Promise<'allow' | 'deny'>;
  /**
   * Asks the user one or more questions. Resolves with the answers, by
   * question text; undefined when the turn is stopped first.
   */
  question(questions: readonly Question[]): Promise<Record<string, string> | undefined>;
  /** The agent's own id for this conversation: `resumeId` when it starts again. */
  sessionId(id: string): void;
  /** An error to show in the chat (the turn goes on). */
  error(message: string): void;
  /**
   * Ends the turn now: failed when given a message (or a result with `error`). A
   * result (API 1.2) also says what the turn used.
   */
  done(result?: string | TurnResult): void;
  /**
   * API 1.2. What is in effect changed: the model (or the models to choose from), the
   * chat's title, how full the context is, the slash commands it takes (replacing the
   * list), the permission mode, thinking level, context size or fast mode.
   */
  meta(meta: HarnessMeta): void;
}

/** `emit.meta` (API 1.2): only what is given changes. */
export interface HarnessMeta {
  model?: string;
  models?: HarnessModel[];
  /** A title for the chat (unless the user named it). */
  title?: string;
  /** How full the model's context is now. */
  context?: { tokens: number; window: number };
  /** Its own slash commands, offered in the `/` menu: such a message goes to `send` as typed. */
  commands?: Array<{ name: string; description?: string; argumentHint?: string }>;
  permissionMode?: PermissionMode;
  effort?: string;
  /** In tokens; 0 clears it. */
  contextSize?: number;
  fast?: boolean;
}

export interface ToolCall {
  /**
   * The tool's name. "Bash" (with `input.command`), "Read", "Write" and "Edit"
   * (with `input.path`) are shown as such; any other as it is.
   */
  name: string;
  /** One line about it, e.g. the command or the file. */
  title?: string;
  input?: unknown;
  /** API 1.2. What it does, for the app to show natively: a command, a diff, a file, a to-do list… */
  detail?: ToolCallDetail;
  /** API 1.2. Images in its input (a screenshot it was given). */
  images?: readonly HarnessImage[];
  /**
   * API 1.2. Stops this call alone, while the turn and the rest go on (a sub-agent, a
   * command left running in the background): with it, the app offers Stop while it
   * runs. Finish the call once it has stopped. What it throws is shown to the user.
   */
  stop?(): void | Promise<void>;
}

/**
 * What a tool call does (API 1.2), shown the way the app shows the same thing from
 * the agents built into wandr:
 *
 * - `command`: a shell command; `exitCode` once known. `background`: it keeps running
 *   after its call returned (a dev server, a watcher), so it stays open past the turn
 *   until it is finished (or stopped, with `ToolCall.stop`).
 * - `diff`: a change to a file, as a unified diff (`patch`) or as the text `before` and
 *   `after` (wandr makes the diff; `before` empty or absent: a new file).
 * - `file`: a file read or written; `content`: what was written (cut short when long).
 * - `todos`: the agent's to-do list, each `pending`, `in_progress` or `completed`.
 * - `search`: a search, and where. `url`: a page fetched.
 * - `document`: a document written for the user to read (a plan, a walkthrough):
 *   `title` (else its first heading or file name), `summary`, its Markdown `text`, and
 *   `requestFeedback` when the agent waits for the user to review it.
 */
export type ToolCallDetail =
  | { type: 'command'; command: string; cwd?: string; exitCode?: number; background?: boolean }
  | { type: 'diff'; path: string; patch?: string; before?: string; after?: string }
  | { type: 'file'; path: string; content?: string }
  | { type: 'todos'; todos: Array<{ text: string; status: 'pending' | 'in_progress' | 'completed' }> }
  | { type: 'search'; query: string; path?: string }
  | { type: 'url'; url: string }
  | {
      type: 'document';
      path: string;
      title?: string;
      summary?: string;
      text?: string;
      requestFeedback?: boolean;
    };

/**
 * An image (API 1.2): its bytes (base64, or raw), or a file on the computer in the
 * chat's folder. PNG, JPEG, GIF and WebP; others are left out.
 */
export type HarnessImage = { data: string | Uint8Array; name?: string } | { path: string; name?: string };

export interface ToolHandle {
  /**
   * More of its output so far (replaces what was shown), or a better title. API 1.2:
   * its detail (replaced) and more images (added).
   */
  update(progress: {
    output?: string;
    title?: string;
    detail?: ToolCallDetail;
    images?: readonly HarnessImage[];
  }): void;
  /**
   * It ended: 'done' unless said otherwise. API 1.2: its detail, images, and a
   * command's `exitCode` (one other than 0 is an error, unless `status` says otherwise).
   */
  finish(result?: {
    status?: 'done' | 'error' | 'denied';
    output?: string;
    detail?: ToolCallDetail;
    images?: readonly HarnessImage[];
    exitCode?: number;
  }): void;
}

/** A sub-agent (API 1.2). */
export interface SubagentCall {
  /** What it is for, in a few words: its card's title. */
  title: string;
  /** What it was asked to do: shown when its card is opened. */
  prompt?: string;
  input?: unknown;
  /** Stops it alone (see `ToolCall.stop`). */
  stop?(): void | Promise<void>;
}

/** A sub-agent's card: finish it with its report as `output`. */
export interface SubagentHandle extends ToolHandle {
  /** What the sub-agent says and does, shown inside its card (sub-agents of its own too). */
  readonly emit: AgentEmitter;
}

export interface PermissionAsk {
  /** The tool, e.g. "Bash". */
  tool: string;
  /** What exactly, e.g. the command. */
  title: string;
  input?: unknown;
  /** API 1.2. What it would do (a diff to approve), as for a tool call. */
  detail?: ToolCallDetail;
}

export interface Question {
  question: string;
  /** A short label for it. */
  header?: string;
  options: Array<{ label: string; description?: string }>;
  /** More than one option may be picked. */
  multiSelect?: boolean;
}

// ------------------------------------------------------------------- hooks

/** Every hook's subject: one chat. */
export interface ChatRef {
  chatId: string;
  /** The chat's agent id, e.g. "claude", "gemini", or a mod's harness id. */
  agent: string;
  /** The chat's folder. */
  cwd: string;
  /**
   * API 1.2. What the chat's agent is doing: as of the call in the daemon's hooks and
   * commands, kept up to date in the web code's `ChatInfo`.
   */
  status: ChatStatus;
  /** API 1.2. The model the chat uses, when the agent says. */
  model?: string;
}

/**
 * `idle`: waits for a message; `running`: works on a turn; `waiting`: needs the user (an
 * approval, a question); `exited`: closed; `error`: the agent failed or could not start.
 */
export type ChatStatus = 'idle' | 'running' | 'waiting' | 'exited' | 'error';

export interface TurnStart extends ChatRef {
  /** The message, as the agent gets it. */
  text: string;
}

export interface TurnEnd extends ChatRef {
  outcome: 'completed' | 'interrupted' | 'error';
  error?: string;
  /** The agent's last message in the turn, if it wrote one. */
  reply?: string;
  durationMs?: number;
}

export interface PermissionRequest extends ChatRef {
  /** The tool, e.g. "Bash", "Edit". */
  tool: string;
  /** What exactly, as the user would be shown it. */
  title: string;
  /** For a shell command: the command. */
  command?: string;
  /** The tool's input, as the agent sent it. */
  input?: unknown;
}

export type PermissionVerdict = 'allow' | 'deny' | undefined;
export type PermissionPolicy = (request: PermissionRequest) => PermissionVerdict | Promise<PermissionVerdict>;

// ---------------------------------------------------------------- commands

export interface Command {
  /** Typed after the slash: [a-z0-9][a-z0-9:_-]*, at most 64. */
  name: string;
  description?: string;
  /** e.g. "<ticket>". */
  argumentHint?: string;
  /** Runs when a message starting with `/name` is sent, before the agent sees anything. */
  run(context: CommandContext): CommandResult | Promise<CommandResult>;
}

export interface CommandContext extends ChatRef {
  /** What follows the command's name, trimmed. */
  args: string;
}

/**
 * `{ send }`: this text goes to the agent as the message (the chat shows what
 * the user typed). `{ note }`: shown in the chat; the agent gets nothing.
 * Nothing: the agent gets nothing.
 */
export type CommandResult = { send: string } | { note: string } | undefined | void;

// ===================================================================== web

/*
 * A mod's web code (the `web` file of its mod.json, API 1.1) runs in the app, in
 * the page, on every device that uses it: browsers on the computer, the Mac app
 * and paired phones (not the native iPhone app, which does not run the web app).
 * wandr bundles it for the browser itself: TypeScript and JSX, and the mod's own
 * files it imports, with no build step. It exports `activate`, like the daemon
 * code, and gets a `WandrWeb` object:
 *
 *   import type { WandrWeb } from './wandr-mod-api.ts';
 *   export function activate(wandr: WandrWeb) {
 *     wandr.slot('chat.actions', ({ chat }) => (
 *       <wandr.ui.HeaderButton icon="bolt" label="Ping" onClick={() => void wandr.call('ping', chat)} />
 *     ));
 *   }
 *
 * JSX makes the app's own elements (it is compiled to `wandr.h`): use the hooks
 * and components of the `wandr` object, not a copy of Preact or React. The
 * app's markup and class names are not part of the API: draw with `wandr.ui`
 * and the design tokens (docs/mods.md, "Themes").
 */

/**
 * What a mod's web file exports as `activate`. It may be async (wandr waits up to
 * 10 seconds) and may return a function that undoes what it started, called when
 * the mod stops on that device (switched off, removed or updated). What it adds
 * (slots, panes, tool renderers) goes away by itself then.
 */
export type WebActivate = (wandr: WandrWeb) => ActivateResult | Promise<ActivateResult>;

/** What a mod's web `activate` gets. */
export interface WandrWeb {
  /** The mod API version given to the mod, e.g. "1.2.0". */
  readonly api: string;
  /** wandr's version on the computer. For messages: decide what to use by `api`. */
  readonly version: string;
  /** The mod: its id and name. */
  readonly mod: { readonly id: string; readonly name: string };
  /** The device the app runs on now. */
  readonly device: Device;
  /** Writes to the browser's console, each line marked with the mod's id. */
  readonly log: Logger;

  /** Makes an element: what JSX compiles to. */
  readonly h: H;
  /** Groups elements without an element of its own (`<>…</>`). */
  readonly Fragment: Component<{ children?: Children }>;
  /**
   * The app's hooks, for components. Like every function here, they need no
   * `this`: `const { useState, ui, call } = wandr` is fine.
   */
  readonly useState: <S>(initial: S | (() => S)) => [S, (next: S | ((previous: S) => S)) => void];
  readonly useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => void;
  readonly useRef: <T>(initial: T) => { current: T };
  readonly useMemo: <T>(make: () => T, deps: readonly unknown[]) => T;
  readonly useCallback: <F extends (...args: never[]) => unknown>(fn: F, deps: readonly unknown[]) => F;
  /** The app's own components, so what a mod draws looks like the rest of the app. */
  readonly ui: Ui;

  /**
   * Draws `component` in one of the app's places (see SlotProps), with the props
   * of that place. Several mods can fill the same place: in the order of their ids.
   */
  readonly slot: <N extends SlotName>(
    name: N,
    component: Component<SlotProps[N]>,
    options?: SlotOptions,
  ) => void;
  /**
   * A new kind of pane, offered in a new chat next to Terminal and Browser. One
   * opened is kept like a chat (listed, tiled, there after a reload); while the
   * mod is off it says so instead.
   */
  readonly pane: (pane: PaneDefinition) => void;
  /**
   * Draws the calls of the tool named `tool` (e.g. "Bash", or an MCP tool such as
   * "mcp__notes__add") in transcripts, in place of the app's row. When it throws,
   * the app's row is shown.
   */
  readonly renderTool: (tool: string, component: Component<ToolView>) => void;
  /**
   * Calls a function of this mod's daemon code (`Wandr.rpc`). `args` and the
   * result are JSON. Rejects with its error, when it is not there, or after 30 s.
   */
  readonly call: <R = unknown>(name: string, args?: unknown) => Promise<R>;
  /**
   * API 1.2. Calls `handler` with the data of each event named `name` that this mod's
   * daemon code sends (`Wandr.emit`) while the app is connected. Returns a function
   * that stops it; it stops by itself when the mod stops on this device. What the
   * handler throws is the mod's error.
   */
  // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- the data's type, as the mod says it is (like `call`'s)
  readonly on: <D = unknown>(name: string, handler: (data: D) => void) => () => void;
}

export interface Device {
  /**
   * How the app is laid out now: one column, as on a phone ("phone"), or the
   * chats beside the sidebar ("desktop"). It changes when the window does.
   */
  readonly type: 'phone' | 'desktop';
  /** The app runs on the computer itself (the Mac app, or a browser there), not on a phone. */
  readonly computer: boolean;
}

// ---------------------------------------------------------------- places

/** A chat, as the web code sees it. */
export interface ChatInfo extends ChatRef {
  title: string;
}

/** The places a mod can draw in, and the props each one gives. */
export interface SlotProps {
  /** Buttons in the header of a chat, before the app's own (`ui.HeaderButton`). */
  'chat.actions': { chat: ChatInfo };
  /**
   * Chips under the message box, after the app's own (`ui.Chip`). `chat` is absent
   * in a new chat; `insert` adds text to the message box.
   */
  'composer.chips': { chat?: ChatInfo; insert: (text: string) => void };
  /**
   * A section of its own in Settings (This computer), after Mods, titled with the
   * slot's `title` (the mod's name by default). Draw `ui.Row`s and `ui.SwitchRow`s.
   */
  'settings.section': Record<string, never>;
  /** The foot of the sidebar, under the chats (`ui.Row`, `ui.Button`). */
  'sidebar.footer': Record<string, never>;
}

export type SlotName = keyof SlotProps;

export interface SlotOptions {
  /** `settings.section`: the section's title. */
  title?: string;
}

/** A kind of pane (`WandrWeb.pane`). */
export interface PaneDefinition {
  /** Unique in the mod: [a-z0-9][a-z0-9._-]*, at most 64. Kept in the panes opened: do not change it. */
  id: string;
  /** What a new chat offers, and a new pane's title, e.g. "Notes". */
  name: string;
  /** Its glyph: an icon (default "puzzle")… */
  icon?: IconName;
  /** …or two letters, like an agent's. */
  monogram?: string;
  /** What the pane shows, under its title bar. */
  render: Component<PaneProps>;
}

export interface PaneProps {
  /** This pane's session id: the same for as long as it is kept. */
  sessionId: string;
  /** Its title (the user can rename it). */
  title: string;
  /** The folder the new chat was set to when it was opened. */
  cwd: string;
  /** It is the pane the keyboard goes to. */
  focused: boolean;
}

/** A tool call, for `renderTool`. */
export interface ToolView {
  /** API 1.2. The call's id in its chat. */
  id: string;
  name: string;
  /** One line about it, e.g. the command or the file. */
  title: string;
  /** Its input, as the agent sent it. */
  input: unknown;
  /** Its result as text, when there is one (cut short by the daemon when long). */
  output?: string;
  /** API 1.2. `output` was cut short (its start and end are kept). */
  outputTruncated?: boolean;
  status: 'running' | 'done' | 'error' | 'denied';
  /** The chat it is in. */
  chatId: string;
  /** API 1.2. What it does, as the agent described it (see ToolDetail). */
  detail?: ToolDetail;
  /** API 1.2. The sub-agent (a "Task" call) it was made by, if any: that call's id. */
  parentId?: string;
  /** API 1.2. A command left running in the background: it may outlive its turn. */
  background: boolean;
  /** API 1.2. It runs and can be stopped alone, with `stop`. */
  stoppable: boolean;
  /** API 1.2. Images in its input or result. */
  images: readonly ToolImage[];
  /**
   * API 1.2. Stops this call alone (only while `stoppable`): the turn goes on. Rejects
   * with why when it cannot.
   */
  stop(): Promise<void>;
}

/**
 * What a call does (`ToolView.detail`, API 1.2). A daemon's harness gives it as a
 * `ToolCallDetail`; diffs come with their counts, documents with their title, and long
 * texts cut short (`textTruncated`).
 */
export type ToolDetail =
  | { type: 'command'; command: string; cwd?: string; exitCode?: number; background?: boolean }
  | { type: 'diff'; path: string; /** A unified diff. */ patch: string; added: number; removed: number }
  | { type: 'file'; path: string; content?: string }
  | { type: 'todos'; todos: Array<{ text: string; status: 'pending' | 'in_progress' | 'completed' }> }
  | { type: 'search'; query: string; path?: string }
  | { type: 'url'; url: string }
  | {
      type: 'document';
      path: string;
      title: string;
      summary?: string;
      text?: string;
      textTruncated?: boolean;
      requestFeedback?: boolean;
    };

/** An image of a tool call (API 1.2): draw it with `ui.Images`, or load it yourself with `url`. */
export interface ToolImage {
  id: string;
  mediaType: string;
  name?: string;
  width?: number;
  height?: number;
  /** A URL for it in this page (a blob: URL), at most `width` CSS pixels wide when given. */
  url(width?: number): Promise<string>;
}

// -------------------------------------------------------------- elements

/** An element made with `h` or JSX: give it to the app to draw; do not look inside. */
export interface VNode {
  readonly type: unknown;
  readonly props: unknown;
}

export type Key = string | number;
export type Child = VNode | string | number | bigint | boolean | null | undefined;
export type Children = Child | readonly Children[];

/** A function component. */
export type Component<P = Record<string, never>> = (props: P & { children?: Children }) => VNode | null;

export interface H {
  (type: string, props?: Record<string, unknown> | null, ...children: Children[]): VNode;
  <P>(type: Component<P>, props: (P & { key?: Key }) | null, ...children: Children[]): VNode;
}

/** The app's components (`WandrWeb.ui`). */
export interface Ui {
  /**
   * A button. `primary`: the main action (one per view), `secondary`: a quiet
   * capsule (the default), `plain`: text only, `danger`: destroys something.
   */
  Button: Component<{
    variant?: 'primary' | 'secondary' | 'plain' | 'danger';
    size?: 'regular' | 'small';
    icon?: IconName;
    disabled?: boolean;
    /** Spans the width it is given. */
    block?: boolean;
    onClick?: () => void;
  }>;
  /** A round glass button with an icon, for a header (`chat.actions`). */
  HeaderButton: Component<{ icon: IconName; label: string; disabled?: boolean; onClick?: () => void }>;
  /** A chip under the message box (`composer.chips`). `on`: shown as switched on. */
  Chip: Component<{ label: string; icon?: IconName; on?: boolean; onClick?: () => void }>;
  /** A group of rows with a title and a note under it, as in Settings. */
  Section: Component<{ title?: string; footnote?: Children }>;
  /** A row of a section: tappable when it has `onClick` (with a chevron unless `destructive`). */
  Row: Component<{
    title: string;
    subtitle?: string;
    icon?: IconName;
    /** Shown at its end, quiet. */
    value?: string;
    destructive?: boolean;
    onClick?: () => void;
  }>;
  /** A row with a switch at its end. */
  SwitchRow: Component<{
    title: string;
    subtitle?: string;
    icon?: IconName;
    checked: boolean;
    disabled?: boolean;
    onChange: (checked: boolean) => void;
  }>;
  /** A line icon in the current color. */
  Icon: Component<{ name: IconName; size?: number }>;
  /** A tile like the sidebar's: two letters, or an icon. */
  Glyph: Component<{ monogram?: string; icon?: IconName; size?: number }>;
  /** The activity indicator. */
  Spinner: Component<{ size?: number }>;
  /** A message centered in an empty place: an icon, a title, a line or two. */
  Empty: Component<{ icon?: IconName; title: string; text?: string }>;
  /**
   * API 1.2. Code as the chat shows it: highlighted (by `language`, e.g. "ts", "bash",
   * "json"; guessed when absent), with a Copy button.
   */
  Code: Component<{ code: string; language?: string }>;
  /** API 1.2. A unified diff as the chat shows an edit: numbered, colored lines; `max` lines until "Show more". */
  Diff: Component<{ patch: string; max?: number }>;
  /**
   * API 1.2. A command's output as the chat shows it: monospaced, its ANSI colors drawn
   * (`ansi: false` shows the text as it is), long output folded. `truncated`: say it was cut short.
   */
  Output: Component<{ text: string; ansi?: boolean; truncated?: boolean }>;
  /** API 1.2. Markdown as the chat shows a message: code highlighted, links, tables. */
  Markdown: Component<{ text: string }>;
  /** API 1.2. Images as the chat shows them: thumbnails that open full screen. */
  Images: Component<{ images: readonly ToolImage[] }>;
  /** Opens a sheet from the bottom with a title and a close button; the function it returns closes it. */
  readonly sheet: (
    content: Component<{ close: () => void }>,
    options?: { title?: string; large?: boolean },
  ) => () => void;
  /** Asks to confirm; resolves true when confirmed. */
  readonly confirm: (options: {
    title: string;
    message?: string;
    confirm: string;
    destructive?: boolean;
  }) => Promise<boolean>;
  /** A short message at the top of the screen. */
  readonly toast: (text: string, icon?: IconName) => void;
}

/** The icons a mod can use (`ui.Icon`, and the `icon` of components and panes). */
export type IconName =
  | 'archive'
  | 'arrowDown'
  | 'arrowUp'
  | 'back'
  | 'bell'
  | 'bolt'
  | 'branch'
  | 'camera'
  | 'check'
  | 'clipboard'
  | 'close'
  | 'code'
  | 'copy'
  | 'device'
  | 'diff'
  | 'doc'
  | 'down'
  | 'download'
  | 'ellipsis'
  | 'eye'
  | 'flask'
  | 'folder'
  | 'forward'
  | 'gear'
  | 'globe'
  | 'history'
  | 'info'
  | 'laptop'
  | 'link'
  | 'list'
  | 'minus'
  | 'moon'
  | 'pencil'
  | 'photo'
  | 'plus'
  | 'puzzle'
  | 'question'
  | 'refresh'
  | 'search'
  | 'send'
  | 'share'
  | 'shield'
  | 'stop'
  | 'terminal'
  | 'trash'
  | 'up'
  | 'warn'
  | 'wave';

// -------------------------------------------------------------------- JSX

/*
 * For the editor only: what lets TypeScript check a mod's JSX. A mod's
 * tsconfig.json sets "jsx": "react-jsx" and "jsxImportSource": "@wandr/mod-api"
 * (`wandr mod new` writes one). These declarations are not values: do not
 * import them.
 */

/** A browser type when the editor has the DOM library, else `Fallback`. */
type DomType<Name extends string, Fallback> =
  typeof globalThis extends Record<Name, { prototype: infer T }> ? T : Fallback;

interface BasicEvent {
  readonly type: string;
  preventDefault(): void;
  stopPropagation(): void;
}

/** What `currentTarget` is in a handler: typed as an input, for `.value` and `.checked`. */
type EventTargetOf = DomType<'HTMLInputElement', { readonly value: string; readonly checked: boolean }>;
type On<E> = (event: E & { readonly currentTarget: EventTargetOf }) => void;

interface Attributes {
  key?: Key;
  ref?: { current: unknown } | ((element: unknown) => void);
  children?: Children;
  class?: string;
  style?: string | Record<string, string | number>;
  id?: string;
  title?: string;
  role?: string;
  hidden?: boolean;
  tabIndex?: number;
  disabled?: boolean;
  type?: string;
  value?: string | number;
  checked?: boolean;
  placeholder?: string;
  href?: string;
  target?: string;
  rel?: string;
  src?: string;
  alt?: string;
  onClick?: On<DomType<'MouseEvent', BasicEvent>>;
  onInput?: On<DomType<'Event', BasicEvent>>;
  onChange?: On<DomType<'Event', BasicEvent>>;
  onKeyDown?: On<DomType<'KeyboardEvent', BasicEvent & { readonly key: string }>>;
  onSubmit?: On<DomType<'Event', BasicEvent>>;
  onFocus?: On<DomType<'FocusEvent', BasicEvent>>;
  onBlur?: On<DomType<'FocusEvent', BasicEvent>>;
  [attribute: string]: unknown;
}

export declare namespace JSX {
  type Element = VNode;
  interface ElementChildrenAttribute {
    children: unknown;
  }
  interface IntrinsicAttributes {
    key?: Key;
  }
  interface IntrinsicElements {
    [tag: string]: Attributes;
  }
}

export declare function jsx(type: unknown, props: unknown, key?: Key): VNode;
export declare function jsxs(type: unknown, props: unknown, key?: Key): VNode;
export declare function Fragment(props: { children?: Children }): VNode;
