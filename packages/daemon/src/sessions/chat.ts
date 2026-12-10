import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
  DEFAULT_AGENT,
  type AgentId,
  type Attachment,
  type ChatItem,
  type CreateSessionParams,
  type GitDiff,
  type GitPr,
  type ImageRef,
  type NoticeItem,
  type PermissionDecision,
  type PermissionMode,
  type PrWatch,
  type QueuedMessage,
  type ServerMessage,
  type SessionInfo,
  type SessionStatus,
  type SlashCommand,
} from '@wandr/protocol';
import {
  agentDisplayName,
  currentAgentId,
  type AdapterRegistry,
  type AgentAttachment,
  type AgentEvents,
  type AgentSession,
  type McpServer,
  type ProcessRoot,
} from '../agents/types.ts';
import { inRepo } from '../fs-list.ts';
import { Checkpoints } from '../git/checkpoints.ts';
import type { PrEvent } from '../git/pr-watch.ts';
import { imagePathsIn } from '../images/markdown.ts';
import { sniffImage } from '../images/sniff.ts';
import type { ImageStore } from '../images/store.ts';
import { log } from '../log.ts';
import { UserError } from '../util/errors.ts';
import { randomId } from '../util/files.ts';
import { isRecord } from '../util/guards.ts';
import { EventLog } from './event-log.ts';
import { Fanout } from './fanout.ts';
import { asForkStart, contextSeed, type ForkStart } from './fork.ts';
import { TranscriptFile } from './transcript-file.ts';
import { turnResult, type TurnResult } from './turn-result.ts';
import type {
  ChatMods,
  ChatRef,
  CommandOutcome,
  LiveSession,
  PersistedSession,
  SessionHost,
  Subscriber,
} from './types.ts';

const DELTA_COALESCE_MS = 30;
/**
 * How long a running tool's new output waits before it goes out: a chatty command
 * (a build, a progress bar) re-sends its whole item for every chunk it prints.
 */
const TOOL_COALESCE_MS = 100;
/**
 * How long a message that starts a turn waits for the snapshot of the repository
 * before it goes to the agent anyway (git/checkpoints.ts says how that stays right).
 */
const SNAPSHOT_WAIT_MS = 150;
/** How many `chat.send` keys a session remembers (see ChatSession.send). */
const SENT_KEYS_MAX = 64;
/** Restored sessions start their seq far past anything a client may still hold. */
const RESTORE_SEQ_MARGIN = 100_000;
/** Item kinds an adapter replays when resuming; dropped if we already own the transcript. */
const HISTORY_KINDS = new Set<ChatItem['kind']>(['user', 'text', 'thinking', 'tool', 'turn']);

export interface ChatDeps {
  host: SessionHost;
  adapters: AdapterRegistry;
  transcriptsDir: string;
  images: ImageStore;
  /** wandr's own tools for the chat's agent (MCP servers), if it is given any. */
  tools?: (chatId: string) => McpServer[];
  /**
   * Snapshots of the repository around turns: false, none (a hidden chat nobody looks
   * at); a function, whether turns take them now (a setting).
   */
  checkpoints?: boolean | (() => boolean);
  /** Mods' hooks, policies and commands (absent: a hidden chat, which mods do not see). */
  mods?: () => ChatMods | undefined;
}

/** How long a chat waits for a mod's slash command. */
const COMMAND_TIMEOUT_MS = 30_000;

/**
 * Bytes the image store accepts, converting what it does not (an iPhone's
 * HEIC on macOS, BMP, TIFF) to JPEG with Bun.Image when this computer can
 * decode it. Undefined when it is not an image we can show.
 */
async function normalizeImage(bytes: Uint8Array): Promise<Uint8Array | undefined> {
  if (sniffImage(bytes) !== undefined) return bytes;
  try {
    const out = await new Bun.Image(bytes, { maxPixels: 64_000_000 }).jpeg({ quality: 88 }).bytes();
    return sniffImage(out) === undefined ? undefined : out;
  } catch {
    return undefined;
  }
}

/** Short name for titles and notices: the adapter's ("Claude"), else its display name ("Gemini CLI"). */
function shortName(adapters: AdapterRegistry, agent: AgentId): string {
  return adapters[agent]?.shortName ?? agentDisplayName(adapters, agent);
}

/** The end of `text` on one line: what a preview shows of something still being written. */
function oneLine(text: string, max = 140): string {
  const flat = text.replaceAll(/\s+/g, ' ').trim();
  return flat.length > max ? `…${flat.slice(-max)}` : flat;
}

/** The start of `text` on one line, cut after a whole word: what a title says. */
function headLine(text: string, max: number): string {
  const flat = text.replaceAll(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  // One long word (a path, an address) is cut where the room ends.
  const head = space >= max / 2 ? cut.slice(0, space) : cut;
  return `${head.replace(/[\s,.;:–—-]+$/, '')}…`;
}

function previewOf(item: ChatItem): string | undefined {
  // What a sub-agent says or does is inside its card: the chat's preview stays the main thread's.
  if (
    (item.kind === 'text' || item.kind === 'thinking' || item.kind === 'tool') &&
    item.parentId !== undefined
  )
    return undefined;
  if (item.kind === 'text') return item.text === '' ? undefined : oneLine(item.text);
  if (item.kind === 'user') return `You: ${oneLine(item.text, 120)}`;
  if (item.kind === 'tool') return oneLine(`${item.name}: ${item.title}`);
  if (item.kind === 'notice') return oneLine(item.text);
  if (item.kind === 'permission' && item.status === 'pending')
    return oneLine(`Needs permission: ${item.title}`);
  if (item.kind === 'question' && item.status === 'pending') {
    return oneLine(`Question: ${item.questions[0]?.question ?? ''}`);
  }
  return undefined;
}

/** `p` done, or `ms` gone by, whichever comes first. */
async function waitAtMost(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  try {
    await Promise.race([p, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The session without the models its agent reported (SessionInfo.models): they are the
 * agent's when it does not run, and a long list on every chat is most of what is saved.
 */
function withoutModels(info: SessionInfo): SessionInfo {
  if (info.models === undefined && info.modelOptions === undefined) return info;
  const { models: _models, modelOptions: _options, ...rest } = info;
  return rest;
}

const failed = (what: string) => (err: unknown) => log.warn(`${what} failed`, err);

export class ChatSession implements LiveSession {
  readonly info: SessionInfo;
  private items: ChatItem[] = [];
  private index = new Map<string, number>();
  private seq: number;
  private readonly log: EventLog;
  private readonly fanout: Fanout;
  private readonly file: TranscriptFile;
  private loaded: Promise<void> | undefined;
  private agent: AgentSession | undefined;
  private starting: Promise<AgentSession | undefined> | undefined;
  /** Picks made with no agent to tell, which one starting already may not have seen. */
  private latePicks: Partial<
    Pick<SessionInfo, 'model' | 'effort' | 'contextSize' | 'fast' | 'permissionMode'>
  > = {};
  private generation = 0;
  private nativeSessionId: string | undefined;
  private titleLocked: boolean;
  private autoTitle: boolean;
  private suppressHistory = false;
  private pendingDelta: { itemId: string; text: string } | undefined;
  private deltaTimer: ReturnType<typeof setTimeout> | undefined;
  /** Running tools whose latest state is in the transcript but not sent yet, by id (see upsert). */
  private readonly pendingTools = new Map<string, ChatItem>();
  private toolTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  private commands: SlashCommand[] | undefined;
  /** Text items already scanned for local image references (id + text length). */
  private readonly scanned = new Set<string>();
  /** A side chat before its first turn: where it starts from (see fork.ts). */
  private fork: ForkStart | undefined;
  /** Where the files sent with each queued message (`info.queued`) were saved, by message id. */
  private readonly queuedFiles = new Map<string, string[]>();
  /** The queue waits for the user: a turn was stopped or failed, or the daemon restarted (see held). */
  private holding = false;
  /** The user stopped the turn that runs: its `interrupted` end is no news (see upsert). */
  private stopping = false;
  private pumping = false;
  /** The message that starts a turn, on its way to the agent (startTurn): Stop keeps it from going. */
  private launching: { id: string; stopped: boolean } | undefined;
  /** How many times the agent was stopped (suspend): a message on its way when it was does not go. */
  private stops = 0;
  /** Recent `chat.send` keys and the item id each got, oldest first. */
  private readonly sentKeys = new Map<string, string>();
  /** The user was already called for the question or permission that waits now. */
  private alerted = false;
  /** Snapshots of the chat's repository around each turn: what the turn changed (git/checkpoints.ts). */
  private readonly checkpoints: Checkpoints | undefined;
  /** Waiting for a turn to end (ask): told of each turn item and each change of status. */
  private readonly turnWaiters = new Set<() => void>();
  /** What the agent gets instead of a queued message's text (a mod's slash command), by id. */
  private readonly expanded = new Map<string, string>();
  /** Permission asks a mod's policy answered: by item id, the mod's name. */
  private readonly decided = new Map<string, string>();
  /** Permission asks the mods were already asked about. */
  private readonly asked = new Set<string>();
  /** Mods' policies are deciding a permission ask: the user is called once they have answered. */
  private deciding = 0;
  /**
   * Turns of messages this process sent that have not ended yet: each turn item that
   * comes ends one. More than one when the agent took a message in the middle of a turn.
   */
  private liveTurns = 0;

  private constructor(
    private readonly deps: ChatDeps,
    info: SessionInfo,
    seq: number,
    titleLocked: boolean,
    nativeSessionId: string | undefined,
    fork?: ForkStart,
  ) {
    this.info = info;
    this.seq = seq;
    this.log = new EventLog(seq);
    this.fanout = new Fanout(info.id);
    this.file = new TranscriptFile(deps.transcriptsDir, info.id);
    this.titleLocked = titleLocked;
    this.autoTitle = !titleLocked;
    this.nativeSessionId = nativeSessionId;
    this.fork = fork;
    this.checkpoints = deps.checkpoints === false ? undefined : new Checkpoints(info.cwd, info.id);
  }

  /** The queue waits for the user: a turn was stopped or failed, or the daemon restarted. */
  private get held(): boolean {
    return this.holding;
  }

  private set held(on: boolean) {
    this.holding = on;
    this.showHeld();
  }

  /**
   * `SessionInfo.queueHeld`, there whenever messages wait: the app need not guess from
   * the status whether they go out by themselves.
   */
  private showHeld(): void {
    const want = this.info.queued === undefined ? undefined : this.holding;
    if (this.info.queueHeld === want) return;
    if (want === undefined) delete this.info.queueHeld;
    else this.info.queueHeld = want;
    this.deps.host.changed('structure');
  }

  /** Whether the turn that starts now is snapshotted (see ChatDeps.checkpoints). */
  private snapshotsOn(): boolean {
    const on = this.deps.checkpoints;
    return this.checkpoints !== undefined && (typeof on === 'function' ? on() : true);
  }

  static create(
    id: string,
    agent: AgentId,
    cwd: string,
    params: CreateSessionParams,
    deps: ChatDeps,
    side?: { parentId: string; fork: ForkStart | undefined },
  ): ChatSession {
    const now = Date.now();
    const title = params.title?.trim();
    const info: SessionInfo = {
      id,
      kind: 'agent',
      agent,
      agentName: agentDisplayName(deps.adapters, agent),
      title:
        title !== undefined && title !== ''
          ? title
          : `${shortName(deps.adapters, agent)} · ${basename(cwd) || cwd}`,
      cwd,
      createdAt: now,
      updatedAt: now,
      status: 'idle',
      ...(params.model === undefined ? {} : { model: params.model }),
      ...(params.effort === undefined ? {} : { effort: params.effort }),
      ...(params.contextSize === undefined ? {} : { contextSize: params.contextSize }),
      ...(params.fast === undefined ? {} : { fast: params.fast }),
      permissionMode: params.permissionMode ?? 'default',
      ...(side === undefined ? {} : { parentId: side.parentId }),
    };
    // Followed from another app: out of the sidebar until a phone opens it.
    if (deps.adapters[agent]?.external === true) info.unopened = true;
    const s = new ChatSession(
      deps,
      info,
      0,
      title !== undefined && title !== '',
      params.resumeId,
      side?.fork,
    );
    // A resumed session's history comes from the adapter, so don't auto-title from our first message.
    if (params.resumeId !== undefined) s.autoTitle = false;
    s.loaded = Promise.resolve();
    void s.ensureAgent();
    void s.checkRepo();
    return s;
  }

  static restore(rec: PersistedSession, deps: ChatDeps): ChatSession {
    const status: SessionStatus =
      rec.info.status === 'running' || rec.info.status === 'waiting' ? 'idle' : rec.info.status;
    // Its agent does not run: it offers the agent's models until it does (saved before they were left out).
    const info: SessionInfo = { ...withoutModels(rec.info), status };
    if (info.agent !== undefined) {
      // An agent renamed since (Cursor's CLI is Grok Build): the chat is the renamed one's.
      info.agent = currentAgentId(deps.adapters, info.agent);
      // Its name as the agent has it now; the saved one stays when the agent is gone.
      if (deps.adapters[info.agent] !== undefined || info.agentName === undefined)
        info.agentName = agentDisplayName(deps.adapters, info.agent);
    }
    // Followed chats from before wandr knew which were opened: none counts as opened.
    if (
      info.agent !== undefined &&
      deps.adapters[info.agent]?.external === true &&
      info.unopened === undefined
    )
      info.unopened = true;
    const s = new ChatSession(
      deps,
      info,
      rec.seq + RESTORE_SEQ_MARGIN,
      rec.titleLocked,
      rec.nativeSessionId,
      asForkStart(rec.fork),
    );
    s.autoTitle = false;
    for (const [id, paths] of Object.entries(rec.queuedFiles ?? {})) s.queuedFiles.set(id, paths);
    for (const [id, text] of Object.entries(rec.expanded ?? {})) s.expanded.set(id, text);
    // Nothing runs after a restart: what was queued waits for the user.
    s.held = true;
    void s.checkRepo();
    return s;
  }

  // ------------------------------------------------------------ lifecycle

  private ensureLoaded(): Promise<void> {
    this.loaded ??= this.file.load().then(
      (items) => {
        // Events that raced the load (none expected) stay after the restored items.
        const live = this.items;
        this.items = [];
        this.index.clear();
        for (const item of [...items, ...live]) this.place(item);
        return undefined;
      },
      (err: unknown) => log.error(`could not load transcript ${this.info.id}`, err),
    );
    return this.loaded;
  }

  private ensureAgent(): Promise<AgentSession | undefined> {
    if (this.agent !== undefined) return Promise.resolve(this.agent);
    if (this.disposed) return Promise.resolve(undefined);
    this.starting ??= this.startAgent().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private async startAgent(): Promise<AgentSession | undefined> {
    await this.ensureLoaded();
    const kind = this.info.agent ?? DEFAULT_AGENT;
    const adapter = this.deps.adapters[kind];
    if (adapter === undefined) {
      this.notice(
        'error',
        `${this.info.agentName ?? kind} is not set up on this computer any more (no agent "${kind}" in wandr's agent list).`,
      );
      this.setStatus('error');
      return undefined;
    }
    this.generation += 1;
    const events = this.eventsFor(this.generation);
    // Until its first turn a side chat forks again (nothing of the fork is saved before it).
    const forkFrom = this.fork !== undefined && 'from' in this.fork ? this.fork.from : undefined;
    this.suppressHistory =
      this.items.length > 0 && this.nativeSessionId !== undefined && forkFrom === undefined;
    // What is picked from here on, the agent does not start with: it is passed on below.
    this.latePicks = {};
    try {
      const agent = await adapter.start(
        {
          cwd: this.info.cwd,
          ...(this.info.model === undefined ? {} : { model: this.info.model }),
          ...(this.info.effort === undefined ? {} : { effort: this.info.effort }),
          ...(this.info.contextSize === undefined ? {} : { contextSize: this.info.contextSize }),
          ...(this.info.fast === undefined ? {} : { fast: this.info.fast }),
          ...(this.info.permissionMode === undefined ? {} : { permissionMode: this.info.permissionMode }),
          ...(this.deps.tools === undefined ? {} : { mcpServers: this.deps.tools(this.info.id) }),
          ...(forkFrom !== undefined
            ? { forkFrom }
            : this.nativeSessionId === undefined
              ? {}
              : { resumeId: this.nativeSessionId }),
        },
        events,
      );
      if (this.disposed) {
        await agent.dispose();
        return undefined;
      }
      this.agent = agent;
      this.passOnPicks(agent);
      return agent;
    } catch (err) {
      log.warn(`agent ${kind} failed to start for session ${this.info.id}`, err);
      this.notice(
        'error',
        `Could not start ${shortName(this.deps.adapters, kind)}: ${err instanceof Error ? err.message : String(err)}`,
      );
      this.setStatus('error');
      return undefined;
    } finally {
      this.suppressHistory = false;
    }
  }

  /** The model, level, size, fast mode and mode picked while the agent was starting, which it has not seen. */
  private passOnPicks(agent: AgentSession): void {
    const { model, effort, contextSize, fast, permissionMode } = this.latePicks;
    this.latePicks = {};
    if (model !== undefined) agent.setModel(model).catch(failed('setModel'));
    if (effort !== undefined) agent.setEffort?.(effort).catch(failed('setEffort'));
    if (contextSize !== undefined) agent.setContextSize?.(contextSize).catch(failed('setContextSize'));
    if (fast !== undefined) agent.setFast?.(fast).catch(failed('setFast'));
    if (permissionMode !== undefined)
      agent.setPermissionMode(permissionMode).catch(failed('setPermissionMode'));
  }

  private eventsFor(gen: number): AgentEvents {
    const live = (): boolean => gen === this.generation && !this.disposed;
    return {
      upsert: (item) => {
        if (!live()) return;
        if (this.suppressHistory && !this.index.has(item.id) && HISTORY_KINDS.has(item.kind)) return;
        this.upsert(item);
        if (item.kind === 'permission' && item.status === 'pending' && !this.asked.has(item.id))
          void this.askMods(item);
        void this.pump();
      },
      delta: (itemId, text) => {
        if (live()) this.delta(itemId, text);
      },
      status: (status) => {
        if (!live()) return;
        // The message that starts a turn is on its way: the agent is idle only until it has it.
        if (status === 'idle' && this.launching !== undefined) return;
        // An agent that fails with no turn running (it exited between turns, or as it started,
        // before any message) failed nothing that was sent: what the user sends, or sent a moment
        // ago and is still on its way out, goes out and starts it again. A turn it fails holds the
        // queue (its turn item does, and so does this when it was busy).
        this.setStatus(status, status === 'error' && this.busy());
        void this.pump();
      },
      nativeSessionId: (id) => {
        if (!live() || id === this.nativeSessionId) return;
        this.nativeSessionId = id;
        this.deps.host.changed('structure');
      },
      meta: (meta) => {
        if (!live()) return;
        if (meta.model !== undefined) this.info.model = meta.model;
        if (meta.permissionMode !== undefined) this.info.permissionMode = meta.permissionMode;
        if (meta.permissionModes !== undefined) this.info.permissionModes = meta.permissionModes;
        if (meta.models !== undefined) this.info.models = meta.models;
        if (meta.modelOptions !== undefined) this.info.modelOptions = meta.modelOptions;
        if (meta.effort !== undefined) this.info.effort = meta.effort;
        if (meta.context !== undefined) this.info.context = meta.context;
        if (meta.efforts !== undefined) {
          if (meta.efforts.length) this.info.efforts = meta.efforts;
          else delete this.info.efforts;
        }
        if (meta.contextSize !== undefined) {
          if (meta.contextSize > 0) this.info.contextSize = meta.contextSize;
          else delete this.info.contextSize;
        }
        if (meta.fast !== undefined) {
          if (meta.fast) this.info.fast = true;
          else delete this.info.fast;
        }
        if (meta.commands !== undefined) {
          this.commands = meta.commands;
          if (Object.keys(meta).length === 1) return; // commands are not part of SessionInfo
        }
        if (meta.title !== undefined && meta.title.trim() !== '' && !this.titleLocked) {
          this.info.title = headLine(meta.title, 100);
          this.autoTitle = false;
        }
        this.deps.host.changed('structure');
      },
      image: (data, name) => {
        const bytes = typeof data === 'string' ? Buffer.from(data, 'base64') : data;
        const res = this.deps.images.put(this.info.id, bytes, name);
        if (!res.ok) log.debug(`agent image not stored in ${this.info.id}: ${res.error}`);
        return res.ok ? res.ref : undefined;
      },
      imageFile: (path, name) => this.deps.images.putFile(this.info.id, path, this.imageRoots(), name),
    };
  }

  /** Where local image files may be read from for this session (see images/markdown.ts). */
  private imageRoots(): string[] {
    return [
      this.info.cwd,
      ...(this.deps.adapters[this.info.agent ?? DEFAULT_AGENT]?.artifactRoots?.() ?? []),
    ];
  }

  /** Attach the local images a finished text item links to (once per id and text). */
  private scanImages(item: ChatItem): void {
    if (item.kind !== 'text' || item.streaming || item.text === '') return;
    const key = `${item.id}:${item.text.length}`;
    if (this.scanned.has(key)) return;
    this.scanned.add(key);
    const paths = imagePathsIn(item.text, this.info.cwd);
    if (paths.length === 0) return;
    void Promise.all(
      paths.map((p) => this.deps.images.putFile(this.info.id, p, this.imageRoots(), basename(p))),
    ).then((found) => {
      const refs = found.filter((r): r is ImageRef => r !== undefined);
      const at = this.index.get(item.id);
      const cur = at === undefined ? undefined : this.items[at];
      if (refs.length === 0 || this.disposed || cur?.kind !== 'text' || cur.text !== item.text)
        return undefined;
      const have = new Set((cur.images ?? []).map((r) => r.id));
      const add = refs.filter((r) => !have.has(r.id));
      if (add.length > 0) this.upsert({ ...cur, images: [...(cur.images ?? []), ...add] });
      return undefined;
    });
  }

  // ---------------------------------------------------- transcript mutation

  private place(item: ChatItem): void {
    const at = this.index.get(item.id);
    if (at === undefined) {
      this.index.set(item.id, this.items.length);
      this.items.push(item);
    } else {
      this.items[at] = item;
    }
  }

  private emit(msg: ServerMessage): void {
    const frame = JSON.stringify(msg);
    this.log.push(this.seq, frame);
    this.fanout.publish(frame);
  }

  private upsert(input: ChatItem): void {
    this.flushDelta();
    const item: ChatItem = { ...input };
    // Adapters re-send items without the image refs the core attached: keep them.
    const at = this.index.get(item.id);
    const prev = at === undefined ? undefined : this.items[at];
    if (
      prev !== undefined &&
      (item.kind === 'text' || item.kind === 'tool') &&
      prev.kind === item.kind &&
      item.images === undefined &&
      prev.images !== undefined &&
      (item.kind !== 'text' || (prev.kind === 'text' && prev.text === item.text))
    ) {
      item.images = prev.images;
    }
    if (item.kind === 'permission') {
      const by = this.decided.get(item.id);
      if (by !== undefined) item.decidedBy = by;
    }
    // A tool that keeps running with more output: its state is kept now, and sent with
    // whatever else it prints in a moment. Anything else about it goes out at once.
    if (
      item.kind === 'tool' &&
      prev?.kind === 'tool' &&
      item.status === 'running' &&
      prev.status === 'running'
    ) {
      this.place(item);
      this.file.touch(item);
      this.pendingTools.set(item.id, item);
      this.toolTimer ??= setTimeout(() => this.flushTools(), TOOL_COALESCE_MS);
      return;
    }
    this.pendingTools.delete(item.id);
    // A turn ends after the last state of its tools.
    if (item.kind === 'turn') this.flushTools();
    const ended = item.kind === 'turn' && at === undefined && this.liveTurns > 0 ? item : undefined;
    this.place(item);
    this.seq += 1;
    this.emit({ t: 'chat.item', sessionId: this.info.id, seq: this.seq, item });
    this.file.touch(item);
    this.activity(previewOf(item));
    if (ended !== undefined) this.turnEnded(ended);
    if (item.kind === 'turn') {
      // After a turn that failed, or that was stopped from elsewhere, the queue waits.
      if (item.outcome === 'error' || (item.outcome === 'interrupted' && !this.stopping)) this.held = true;
      this.stopping = false;
      this.file.compact(this.items);
    }
    if (item.kind === 'turn' && this.fanout.size === 0) this.deps.host.attention(this.info, 'turn');
    if (item.kind === 'turn' && item.contextTokens && item.contextWindow) {
      this.info.context = { tokens: item.contextTokens, window: item.contextWindow };
      this.deps.host.changed('structure');
    }
    if (item.kind === 'turn') for (const w of this.turnWaiters) w();
    // The agent may have run `git init` (or removed the repository) in the turn.
    if (item.kind === 'turn') void this.checkRepo();
    // What the turn changed in the repository; the turn is sent again with it (amend).
    if (item.kind === 'turn' && item.changes === undefined) void this.recordChanges(item.id);
    if (item.kind === 'turn' && this.fork !== undefined && 'from' in this.fork) {
      // The fork has a conversation of its own now: from here on it resumes that.
      this.fork = undefined;
      this.deps.host.changed('structure');
    }
    this.scanImages(item);
  }

  /**
   * Sends `text` and resolves with the agent's answer once the turn ends (its
   * last message of the turn). Fails when the turn does not complete in time,
   * when the agent cannot start or take the message, and when it waits for
   * an answer: this is a chat no one sees.
   */
  async ask(text: string, timeoutMs: number): Promise<string> {
    const asked = await this.send(text, undefined);
    const result = await new Promise<TurnResult>((resolve, reject) => {
      const settle = (): void => {
        clearTimeout(timer);
        this.turnWaiters.delete(look);
      };
      const look = (): void => {
        const r = turnResult(asked, this.info.status, this.items);
        if (r.state === 'running') return;
        settle();
        resolve(r);
      };
      const timer = setTimeout(() => {
        settle();
        reject(new UserError('The agent took too long to answer.'));
      }, timeoutMs);
      this.turnWaiters.add(look);
      look();
    });
    if (result.state === 'failed') throw new UserError(result.error);
    if (result.state === 'needs-you')
      throw new UserError('The agent asked for something it may not do here.');
    if (result.state !== 'done' || result.answer === '') throw new UserError('The agent did not answer.');
    return result.answer;
  }

  /**
   * Whether the chat's folder is in a git repository (SessionInfo.repo): a walk up
   * the folders for `.git`, no git run, so it is cheap enough for every turn's end.
   */
  private async checkRepo(): Promise<void> {
    const repo = await inRepo(this.info.cwd);
    if (this.disposed || this.info.repo === repo) return;
    this.info.repo = repo;
    this.deps.host.changed('structure');
  }

  /** A turn's changes, once its end snapshot is taken: the turn item again, with them. */
  private async recordChanges(turnId: string): Promise<void> {
    if (!this.snapshotsOn()) return;
    const changes = await this.checkpoints?.end();
    if (changes === undefined || this.disposed) return;
    const at = this.index.get(turnId);
    const item = at === undefined ? undefined : this.items[at];
    if (item?.kind !== 'turn') return;
    this.amend({ ...item, changes });
  }

  /** Replace an item without what upsert does for news (attention, previews, the queue). */
  private amend(item: ChatItem): void {
    this.flushDelta();
    this.place(item);
    this.seq += 1;
    this.emit({ t: 'chat.item', sessionId: this.info.id, seq: this.seq, item });
    this.file.touch(item);
  }

  /** The chat's items as they are now (loaded first if they were not). */
  async transcript(): Promise<readonly ChatItem[]> {
    await this.ensureLoaded();
    return this.items;
  }

  /** The pull request of the chat's branch, as last seen (git.pr, git.createPr, the watcher). */
  setPr(pr: GitPr | undefined): void {
    if (pr === undefined) delete this.info.pr;
    else this.info.pr = pr;
    this.deps.host.changed('structure');
  }

  setPrWatch(mode: PrWatch): void {
    if (mode === 'notify') delete this.info.prWatch;
    else this.info.prWatch = mode;
    this.deps.host.changed('structure');
  }

  /**
   * Something happened on the chat's pull request: a notice, and a
   * notification; or, when the chat hands these to its agent, a message it
   * gets as soon as it can take one.
   */
  prEvent(event: PrEvent): void {
    // News that asks for something (failed checks, changes requested, comments, conflicts) is a
    // warning: it stays in view, also when it comes in the middle of a turn.
    const level = event.agent === undefined ? 'info' : 'warn';
    if (this.info.prWatch !== 'agent' || event.agent === undefined) {
      this.notice(level, event.text);
      this.deps.host.attention(this.info, 'pr');
      return;
    }
    // One notice that says where the news went; the message itself is marked as wandr's, so
    // the app does not show it as the user's. Queued, but a queue the user held (after a stop
    // or a restart) stays held: they are told instead.
    const what = event.text.replace(/\.$/, '');
    this.notice(level, `${what} · ${this.held ? 'queued for the agent' : 'sent to the agent'}`);
    if (this.held) this.deps.host.attention(this.info, 'pr');
    void this.enqueue(event.agent, undefined, undefined, false, 'wandr');
  }

  /** What a turn changed, file by file (`TurnChanges.checkpoint`). */
  turnDiff(checkpoint: string, path?: string): Promise<GitDiff> {
    if (this.checkpoints === undefined) return Promise.reject(new UserError('This chat keeps no changes.'));
    return this.checkpoints.diff(checkpoint, path);
  }

  private delta(itemId: string, text: string): void {
    if (text === '') return;
    if (this.pendingDelta !== undefined && this.pendingDelta.itemId !== itemId) this.flushDelta();
    if (this.pendingDelta === undefined) this.pendingDelta = { itemId, text };
    else this.pendingDelta.text += text;
    this.deltaTimer ??= setTimeout(() => this.flushDelta(), DELTA_COALESCE_MS);
  }

  private flushDelta(): void {
    if (this.deltaTimer !== undefined) {
      clearTimeout(this.deltaTimer);
      this.deltaTimer = undefined;
    }
    const pending = this.pendingDelta;
    if (pending === undefined) return;
    this.pendingDelta = undefined;
    const at = this.index.get(pending.itemId);
    const item = at === undefined ? undefined : this.items[at];
    if (item === undefined || (item.kind !== 'text' && item.kind !== 'thinking')) {
      log.debug(`dropping delta for unknown item in ${this.info.id}`);
      return;
    }
    item.text += pending.text;
    this.seq += 1;
    this.emit({
      t: 'chat.delta',
      sessionId: this.info.id,
      seq: this.seq,
      itemId: item.id,
      text: pending.text,
    });
    this.file.touch(item);
    if (item.kind === 'text') this.activity(previewOf(item));
  }

  /** Send the running tools' states that wait (see upsert). */
  private flushTools(): void {
    if (this.toolTimer !== undefined) {
      clearTimeout(this.toolTimer);
      this.toolTimer = undefined;
    }
    if (this.pendingTools.size === 0) return;
    for (const item of this.pendingTools.values()) {
      this.seq += 1;
      this.emit({ t: 'chat.item', sessionId: this.info.id, seq: this.seq, item });
    }
    this.pendingTools.clear();
    // The preview stays: it said the tool when it started, and may say something newer now
    // (an approval it waits for).
    this.activity(undefined);
  }

  /** Send what waits to be sent: text being written, running tools' output. */
  private flushPending(): void {
    this.flushDelta();
    this.flushTools();
  }

  private activity(preview: string | undefined): void {
    this.info.updatedAt = Date.now();
    if (preview !== undefined) this.info.preview = preview;
    if (this.fanout.size === 0 && this.info.unread !== true) {
      this.info.unread = true;
      this.deps.host.changed('structure');
    } else {
      this.deps.host.changed('activity');
    }
  }

  /** `hold`: after a failure the queue waits, also when the agent fails again. */
  private setStatus(status: SessionStatus, hold = status === 'error'): void {
    if (hold) this.held = true;
    if (this.info.status === status) return;
    this.flushPending();
    this.info.status = status;
    this.alerted = false;
    this.deps.host.changed('structure');
    this.alert();
    for (const w of this.turnWaiters) w();
  }

  /** Call the user, once, to a chat that waits for an answer with nobody looking at it. */
  private alert(): void {
    // A mod may answer it: the user is called only if none does.
    if (this.deciding > 0) return;
    if (this.info.status !== 'waiting' || this.alerted || this.fanout.size > 0) return;
    this.alerted = true;
    this.deps.host.attention(this.info, 'waiting');
  }

  private notice(level: NoticeItem['level'], text: string): void {
    this.upsert({ id: `n_${randomId()}`, ts: Date.now(), kind: 'notice', level, text });
  }

  // ------------------------------------------------------------------ mods

  /** This chat, as mods' hooks see it. */
  private ref(): ChatRef {
    return {
      chatId: this.info.id,
      agent: this.info.agent ?? DEFAULT_AGENT,
      cwd: this.info.cwd,
      status: this.info.status,
      ...(this.info.model === undefined ? {} : { model: this.info.model }),
    };
  }

  /**
   * A permission ask the agent just made: the mods' policies answer it first, if
   * they have one. Until they have, the user is not called (but sees it waiting).
   */
  private async askMods(item: Extract<ChatItem, { kind: 'permission' }>): Promise<void> {
    this.asked.add(item.id);
    const mods = this.deps.mods?.();
    if (mods === undefined || !mods.hasPolicies()) return;
    const command =
      item.detail?.type === 'command'
        ? item.detail.command
        : isRecord(item.input) && typeof item.input['command'] === 'string'
          ? item.input['command']
          : undefined;
    this.deciding += 1;
    let verdict: Awaited<ReturnType<ChatMods['permission']>>;
    try {
      verdict = await mods.permission({
        ...this.ref(),
        tool: item.toolName,
        title: item.title,
        ...(command === undefined ? {} : { command }),
        ...(item.input === undefined ? {} : { input: item.input }),
      });
    } finally {
      this.deciding -= 1;
    }
    const at = this.index.get(item.id);
    const now = at === undefined ? undefined : this.items[at];
    const agent = this.agent;
    if (verdict === undefined || now?.kind !== 'permission' || now.status !== 'pending' || !agent) {
      this.alert();
      return;
    }
    this.decided.set(item.id, verdict.by);
    agent.resolvePermission(item.id, verdict.decision);
  }

  /** A turn this process sent the message of ended: the mods' turnEnd hooks hear of it. */
  private turnEnded(turn: Extract<ChatItem, { kind: 'turn' }>): void {
    this.liveTurns -= 1;
    let reply: string | undefined;
    for (let i = this.items.length - 1; i >= 0; i--) {
      const it = this.items[i];
      if (it === undefined || it.kind === 'user') break;
      if (it.kind === 'text' && it.parentId === undefined && it.text !== '') {
        reply = it.text;
        break;
      }
    }
    this.deps.mods?.()?.turnEnd({
      ...this.ref(),
      outcome: turn.outcome,
      ...(turn.error === undefined ? {} : { error: turn.error }),
      ...(reply === undefined ? {} : { reply }),
      ...(turn.durationMs === undefined ? {} : { durationMs: turn.durationMs }),
    });
  }

  /**
   * A message that starts with a mod's slash command: the command runs now. Its
   * outcome, or undefined when the message names no mod command.
   */
  private async runCommand(text: string): Promise<CommandOutcome | undefined> {
    const mods = this.deps.mods?.();
    if (mods === undefined || !text.trimStart().startsWith('/')) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<CommandOutcome>((resolve) => {
      timer = setTimeout(
        () => resolve({ kind: 'error', text: 'it took too long to answer' }),
        COMMAND_TIMEOUT_MS,
      );
    });
    try {
      return await Promise.race([mods.command(text.trim(), this.ref()), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  // ------------------------------------------------------------ client API

  async subscribe(sub: Subscriber, afterSeq?: number): Promise<void> {
    await this.ensureLoaded();
    this.flushPending();
    const missed = afterSeq === undefined ? undefined : this.log.since(afterSeq, this.seq);
    if (missed === undefined) {
      const snapshot: ServerMessage = {
        t: 'chat.snapshot',
        sessionId: this.info.id,
        seq: this.seq,
        items: this.items,
      };
      if (!this.fanout.sendTo(sub, JSON.stringify(snapshot))) return;
    } else {
      for (const frame of missed) if (!this.fanout.sendTo(sub, frame)) return;
    }
    this.fanout.add(sub);
    if (this.info.unread === true || this.info.unopened === true) {
      this.info.unread = false;
      // Opened on a phone: an ordinary chat from now on (false, so it stays opened).
      if (this.info.unopened === true) this.info.unopened = false;
      this.deps.host.changed('structure');
    }
  }

  unsubscribe(sub: Subscriber): void {
    this.fanout.delete(sub);
    // A locked phone keeps its chat open for a while: it left without seeing the question.
    this.alert();
  }

  hasSubscribers(): boolean {
    return this.fanout.size > 0;
  }

  pids(): ProcessRoot[] {
    return this.agent?.pids?.() ?? [];
  }

  rename(title: string): void {
    this.info.title = title;
    this.titleLocked = true;
    this.autoTitle = false;
    this.deps.host.changed('structure');
  }

  /**
   * Images go to the session's image store (type sniffed from the bytes); any
   * other file is kept on this computer, where the agent opens it itself.
   */
  private async storeAttachments(
    attachments: Attachment[],
  ): Promise<{ images: ImageRef[]; files: NonNullable<QueuedMessage['files']>; paths: string[] }> {
    const images: ImageRef[] = [];
    const files: NonNullable<QueuedMessage['files']> = [];
    const paths: string[] = [];
    for (const a of attachments) {
      const raw = Buffer.from(a.data, 'base64');
      const looksImage = a.mediaType.startsWith('image/') || sniffImage(raw) !== undefined;
      if (!looksImage) {
        // oxlint-disable-next-line no-await-in-loop -- at most 10, in order
        paths.push(await this.saveUpload(raw, a.name));
        files.push(
          a.name === undefined ? { mediaType: a.mediaType } : { mediaType: a.mediaType, name: a.name },
        );
        continue;
      }
      // oxlint-disable-next-line no-await-in-loop -- at most 10, in order
      const bytes = await normalizeImage(raw);
      if (bytes === undefined)
        throw new UserError(`${a.name ?? 'That file'} is not a PNG, JPEG, GIF or WebP image.`);
      const res = this.deps.images.put(this.info.id, bytes, a.name);
      if (!res.ok) throw new UserError(`Could not attach ${a.name ?? 'the image'}: ${res.error}`);
      images.push(res.ref);
    }
    return { images, files, paths };
  }

  /** Where the files sent to this chat are kept (next to its images). */
  private uploadsDir(): string {
    return join(dirname(this.deps.images.root), 'uploads', this.info.id);
  }

  private async saveUpload(bytes: Buffer, name: string | undefined): Promise<string> {
    const safe = (name ?? 'file').replace(/[^\w.\- ]+/g, '_').slice(-120) || 'file';
    const path = join(this.uploadsDir(), `${Date.now().toString(36)}-${randomId().slice(0, 4)}-${safe}`);
    try {
      await mkdir(this.uploadsDir(), { recursive: true, mode: 0o700 });
      await writeFile(path, bytes, { mode: 0o600 });
      return path;
    } catch (err) {
      log.warn(`could not save an attached file for ${this.info.id}`, err);
      throw new UserError(`Could not attach ${name ?? 'the file'}: it could not be saved on the computer.`);
    }
  }

  /** What the agent gets with a message: its images and files, read back from where they were stored. */
  private async attachmentsOf(m: QueuedMessage, paths: readonly string[]): Promise<AgentAttachment[]> {
    const { images } = this.deps;
    const id = this.info.id;
    const out: AgentAttachment[] = [];
    for (const ref of m.images ?? []) {
      // oxlint-disable-next-line no-await-in-loop -- at most 10, in order
      const [data, path] = await Promise.all([
        images.base64(id, ref.id).catch(() => undefined),
        images.pathOf(id, ref.id),
      ]);
      if (data === undefined) continue;
      out.push({
        mediaType: ref.mediaType,
        data,
        ...(ref.name === undefined ? {} : { name: ref.name }),
        ...(path === undefined ? {} : { path }),
        ref,
      });
    }
    for (const [i, file] of (m.files ?? []).entries()) {
      const path = paths[i];
      if (path === undefined) continue;
      // oxlint-disable-next-line no-await-in-loop -- see above
      const bytes = await readFile(path).catch(() => undefined);
      if (bytes !== undefined) out.push({ ...file, data: bytes.toString('base64'), path });
    }
    return out;
  }

  private setQueued(queued: QueuedMessage[]): void {
    if (queued.length > 0) this.info.queued = queued;
    else delete this.info.queued;
    this.showHeld();
    this.deps.host.changed('structure');
  }

  /**
   * Queues the message, which goes out as soon as the agent can take it (see
   * pump): at once when no turn runs. Returns the id of its UserItem. A `key`
   * seen before is answered with the id it got then, and sends nothing.
   */
  async send(text: string, attachments: Attachment[] | undefined, key?: string): Promise<string> {
    const sent = key === undefined ? undefined : this.sentKeys.get(key);
    if (sent !== undefined) return sent;
    const outcome = await this.runCommand(text);
    if (outcome === undefined) return this.enqueue(text, attachments, key, true);
    if (outcome.kind === 'send') return this.enqueue(text, attachments, key, true, undefined, outcome.text);
    // Nothing for the agent: what the user typed, and what came of it.
    await this.ensureLoaded();
    const id = `u_${randomId()}`;
    if (key !== undefined) this.remember(key, id);
    this.upsert({ id, ts: Date.now(), kind: 'user', text });
    if (outcome.kind === 'note') this.notice('info', outcome.text);
    if (outcome.kind === 'error') this.notice('error', outcome.text);
    return id;
  }

  /** A `chat.send` key, answered with `id` from now on. */
  private remember(key: string, id: string): void {
    this.sentKeys.set(key, id);
    for (const old of this.sentKeys.keys()) {
      if (this.sentKeys.size <= SENT_KEYS_MAX) break;
      this.sentKeys.delete(old);
    }
  }

  /**
   * `send`; with `release` false, a queue the user held stays held (the message waits in it).
   * `agentText`: what the agent gets instead of `text` (a mod's slash command made it).
   */
  private async enqueue(
    text: string,
    attachments: Attachment[] | undefined,
    key: string | undefined,
    release: boolean,
    from?: 'wandr',
    agentText?: string,
  ): Promise<string> {
    const sent = key === undefined ? undefined : this.sentKeys.get(key);
    if (sent !== undefined) return sent;
    const message: QueuedMessage = { id: `u_${randomId()}`, text, ...(from === undefined ? {} : { from }) };
    if (key !== undefined) this.remember(key, message.id);
    if (agentText !== undefined) this.expanded.set(message.id, agentText);
    try {
      await this.ensureLoaded();
      if (attachments !== undefined && attachments.length > 0) {
        // Stored now, so a file that cannot be attached fails this send, not a later one.
        const stored = await this.storeAttachments(attachments);
        if (stored.images.length > 0) message.images = stored.images;
        if (stored.files.length > 0) message.files = stored.files;
        if (stored.paths.length > 0) this.queuedFiles.set(message.id, stored.paths);
      }
    } catch (err) {
      if (key !== undefined) this.sentKeys.delete(key);
      this.expanded.delete(message.id);
      throw err;
    }
    // Sending to an archived chat brings it back to the sidebar.
    if (this.info.archived === true) delete this.info.archived;
    if (this.autoTitle && text.trim() !== '') {
      this.info.title = headLine(text, 60);
      this.autoTitle = false;
    }
    // A new message also lets go of what a stopped or failed turn left waiting, in order.
    if (release) this.held = false;
    this.setQueued([...(this.info.queued ?? []), message]);
    void this.pump();
    return message.id;
  }

  /** The message that goes out next. */
  private head(): QueuedMessage | undefined {
    return this.info.queued?.[0];
  }

  /** A turn runs (or waits for the user in the middle of one). */
  private busy(): boolean {
    return this.info.status === 'running' || this.info.status === 'waiting';
  }

  /** Can the first queued message go out now: no turn runs, or the agent takes one in the middle of its turn? */
  private canDeliver(): boolean {
    if (this.info.queued === undefined || this.held || this.disposed) return false;
    return !this.busy() || this.agent?.acceptsMessage?.() === true;
  }

  /**
   * Sends queued messages for as long as the agent can take one. Called whenever
   * that may have changed: a message joined the queue, the agent reported
   * something, the user let a held queue go.
   */
  private async pump(): Promise<void> {
    if (this.pumping || !this.canDeliver()) return;
    this.pumping = true;
    try {
      // Loaded already when the message was queued (enqueue): this waits for no timer, so a
      // message that can go out at once leaves the queue before the session list is sent, and
      // no app ever shows it waiting.
      await this.ensureLoaded();
      while (this.canDeliver()) {
        const next = this.head();
        if (next === undefined) break;
        if (!this.busy()) {
          // oxlint-disable-next-line no-await-in-loop -- one message after another
          await this.startTurn(next);
          continue;
        }
        // Taken into the turn that runs, which the agent said it can do now: it leaves the
        // queue once its files are read, and goes out without another wait.
        // oxlint-disable-next-line no-await-in-loop -- see above
        const attachments = await this.attachmentsOf(next, this.queuedFiles.get(next.id) ?? []);
        // The agent went on meanwhile, or the message was taken back: look again.
        if (!this.canDeliver() || this.head() !== next || !this.busy()) continue;
        // Its own turn comes after the one that runs.
        if (this.snapshotsOn()) void this.checkpoints?.follow(next.id);
        const body = this.take(next);
        // oxlint-disable-next-line no-await-in-loop -- see above
        await this.deliver(next.id, body, attachments, true, this.agent);
      }
    } finally {
      this.pumping = false;
    }
  }

  /** The message leaves the queue for the transcript, where its turn starts. What the agent gets. */
  private take(m: QueuedMessage): string {
    this.setQueued((this.info.queued ?? []).filter((q) => q !== m));
    this.queuedFiles.delete(m.id);
    const body = this.expanded.get(m.id) ?? m.text;
    this.expanded.delete(m.id);
    this.upsert({
      id: m.id,
      ts: Date.now(),
      kind: 'user',
      text: m.text,
      ...(m.from === undefined ? {} : { from: m.from }),
      ...(m.images === undefined ? {} : { images: m.images }),
      // Transcripts carry no inline bytes: only what the other files were.
      ...(m.files === undefined ? {} : { attachments: m.files }),
    });
    return body;
  }

  /**
   * A message that starts a turn. It is in the transcript, and the chat running, at
   * once; it goes to the agent once the agent runs, its files are read, and the
   * repository's snapshot is taken, or a moment has passed (git/checkpoints.ts).
   */
  private async startTurn(m: QueuedMessage): Promise<void> {
    const files = this.queuedFiles.get(m.id) ?? [];
    const body = this.take(m);
    this.setStatus('running');
    const launch = { id: m.id, stopped: false };
    this.launching = launch;
    const stops = this.stops;
    try {
      const snap = this.snapshotsOn() ? this.checkpoints?.start(m.id) : undefined;
      const [attachments, agent] = await Promise.all([
        this.attachmentsOf(m, files),
        this.agent ?? this.ensureAgent(),
      ]);
      if (snap !== undefined) await waitAtMost(snap, SNAPSHOT_WAIT_MS);
      if (this.disposed) return;
      // Stopped (or archived) before it went out: the turn ends here, and the agent never sees it.
      if (launch.stopped || stops !== this.stops || agent === undefined) {
        void this.checkpoints?.cancel(m.id);
        if (agent !== undefined)
          this.upsert({ id: `t_${randomId()}`, ts: Date.now(), kind: 'turn', outcome: 'interrupted' });
        if (this.info.status === 'running') this.setStatus('idle');
        return;
      }
      this.checkpoints?.sending(m.id);
      // From here on what the agent says of its status is news, and Stop is for the agent.
      this.launching = undefined;
      await this.deliver(m.id, body, attachments, false, agent);
    } finally {
      if (this.launching === launch) this.launching = undefined;
    }
  }

  private async deliver(
    id: string,
    text: string,
    attachments: AgentAttachment[],
    follows: boolean,
    agent: AgentSession | undefined,
  ): Promise<void> {
    if (agent === undefined) return;
    // A pending permission / question keeps the session `waiting`: the adapter only
    // reports status changes, so it would not correct an overwrite here.
    if (this.info.status !== 'waiting') this.setStatus('running');
    let body = text;
    if (this.fork !== undefined && 'seed' in this.fork) {
      body = `${this.fork.seed}${text}`;
      this.fork = undefined;
      this.deps.host.changed('structure');
    }
    this.liveTurns += 1;
    this.deps.mods?.()?.turnStart({ ...this.ref(), text });
    try {
      await agent.send(body, attachments.length > 0 ? attachments : undefined);
    } catch (err) {
      // No turn of it will end.
      this.liveTurns = Math.max(0, this.liveTurns - 1);
      if (follows) void this.checkpoints?.unfollow(id);
      this.notice('error', `Failed to send: ${err instanceof Error ? err.message : String(err)}`);
      this.setStatus('error');
    }
  }

  /** Take a message out of the queue (SessionInfo.queued). */
  unqueue(itemId: string): void {
    const queued = this.info.queued ?? [];
    if (!queued.some((m) => m.id === itemId)) return;
    this.setQueued(queued.filter((m) => m.id !== itemId));
    for (const path of this.queuedFiles.get(itemId) ?? [])
      void rm(path, { force: true }).catch(() => undefined);
    this.queuedFiles.delete(itemId);
    this.expanded.delete(itemId);
  }

  /** Send what the queue holds after a stopped or failed turn. */
  sendQueued(): void {
    this.held = false;
    void this.pump();
  }

  interrupt(): void {
    // Stop means stop: what waits in the queue stays there until the user sends it.
    this.held = true;
    // A message on its way to the agent does not go (startTurn ends its turn).
    if (this.launching !== undefined) {
      this.launching.stopped = true;
      return;
    }
    this.stopping = this.info.status === 'running' || this.info.status === 'waiting';
    this.agent?.interrupt().catch((err: unknown) => log.warn(`interrupt failed in ${this.info.id}`, err));
  }

  /** Stop one running item alone (ToolItem.stoppable); the turn and the rest go on. */
  async stopTask(itemId: string): Promise<void> {
    const at = this.index.get(itemId);
    const item = at === undefined ? undefined : this.items[at];
    if (item?.kind !== 'tool' || item.status !== 'running') throw new UserError('It is not running.');
    const agent = this.agent;
    if (agent?.stopTask === undefined || item.stoppable !== true)
      throw new UserError('This cannot be stopped on its own.');
    try {
      await agent.stopTask(itemId);
    } catch (err) {
      throw new UserError(`Could not stop it: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  resolvePermission(itemId: string, decision: PermissionDecision, message?: string): void {
    this.agent?.resolvePermission(itemId, decision, message);
  }

  answerQuestion(itemId: string, answers: Record<string, string>): void {
    this.agent?.answerQuestion(itemId, answers);
  }

  setMode(mode: PermissionMode): void {
    this.info.permissionMode = mode;
    this.deps.host.changed('structure');
    if (this.agent === undefined) this.latePicks.permissionMode = mode;
    this.agent?.setPermissionMode(mode).catch((err: unknown) => log.warn('setPermissionMode failed', err));
  }

  setModel(model: string): void {
    this.info.model = model;
    this.deps.host.changed('structure');
    if (this.agent === undefined) this.latePicks.model = model;
    this.agent?.setModel(model).catch((err: unknown) => log.warn('setModel failed', err));
  }

  setEffort(effort: string): void {
    this.info.effort = effort;
    this.deps.host.changed('structure');
    if (this.agent === undefined) this.latePicks.effort = effort;
    this.agent?.setEffort?.(effort).catch((err: unknown) => log.warn('setEffort failed', err));
  }

  setContextSize(size: number): void {
    this.info.contextSize = size;
    this.deps.host.changed('structure');
    if (this.agent === undefined) this.latePicks.contextSize = size;
    this.agent?.setContextSize?.(size).catch((err: unknown) => log.warn('setContextSize failed', err));
  }

  setFast(on: boolean): void {
    if (on) this.info.fast = true;
    else delete this.info.fast;
    this.deps.host.changed('structure');
    if (this.agent === undefined) this.latePicks.fast = on;
    this.agent?.setFast?.(on).catch((err: unknown) => log.warn('setFast failed', err));
  }

  /** The agent's own conversation id, once known (what history entries call resumeId). */
  get nativeId(): string | undefined {
    return this.nativeSessionId;
  }

  /** Slash commands the running agent reported, if it did. */
  get agentCommands(): SlashCommand[] | undefined {
    return this.commands;
  }

  /**
   * Archive (hide from the sidebar, stop the agent process, keep the
   * transcript) or bring back. The agent starts again, resuming the same
   * conversation, with the next message.
   */
  async setArchived(archived: boolean): Promise<void> {
    if (archived) {
      this.info.archived = true;
      this.info.unread = false;
      this.deps.host.changed('structure');
      await this.suspend();
    } else if (this.info.archived === true) {
      delete this.info.archived;
      this.deps.host.changed('structure');
    }
  }

  /**
   * Stop the agent, which starts again with the next message (its harness was
   * switched off or reloaded). Does nothing when it does not run.
   */
  async stopAgent(): Promise<void> {
    if (this.agent === undefined && this.starting === undefined) return;
    await this.suspend();
  }

  /** Stop the agent process but keep the session usable (it restarts lazily on the next message). */
  private async suspend(): Promise<void> {
    this.flushPending();
    const agent = this.agent ?? (await this.starting);
    this.agent = undefined;
    if (agent !== undefined) {
      await agent
        .dispose()
        .catch((err: unknown) => log.warn(`agent dispose failed for ${this.info.id}`, err));
    }
    // Late events of the stopped process are ignored from here on.
    this.generation += 1;
    this.stops += 1;
    this.commands = undefined;
    this.forgetModels();
    this.liveTurns = 0;
    // What is queued stays, and waits for the user.
    this.held = true;
    if (!this.disposed) this.setStatus('idle');
    await this.file.flush();
  }

  /** What the agent reported of its models is its own: without it, clients offer the agent's. */
  private forgetModels(): void {
    if (this.info.models === undefined && this.info.modelOptions === undefined) return;
    delete this.info.models;
    delete this.info.modelOptions;
    this.deps.host.changed('structure');
  }

  toRecord(): PersistedSession {
    return {
      info: withoutModels(this.info),
      seq: this.seq,
      titleLocked: this.titleLocked,
      ...(this.nativeSessionId === undefined ? {} : { nativeSessionId: this.nativeSessionId }),
      ...(this.fork === undefined ? {} : { fork: this.fork }),
      ...(this.queuedFiles.size === 0 ? {} : { queuedFiles: Object.fromEntries(this.queuedFiles) }),
      ...(this.expanded.size === 0 ? {} : { expanded: Object.fromEntries(this.expanded) }),
    };
  }

  /**
   * Where a side chat of this one starts (see fork.ts): a fork of the agent's
   * own conversation when it can and has saved one (after a first turn), else
   * the conversation's text. Undefined when nothing was said yet.
   */
  async forkStart(canFork: boolean): Promise<ForkStart | undefined> {
    await this.ensureLoaded();
    if (canFork && this.nativeSessionId !== undefined && this.items.some((i) => i.kind === 'turn'))
      return { from: this.nativeSessionId };
    const seed = contextSeed(this.items);
    return seed === undefined ? undefined : { seed };
  }

  async persist(): Promise<void> {
    this.flushPending();
    await this.file.flush();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.generation += 1;
    this.fanout.clear();
    this.flushPending();
    const agent = this.agent ?? (await this.starting);
    this.agent = undefined;
    if (agent !== undefined) {
      await agent
        .dispose()
        .catch((err: unknown) => log.warn(`agent dispose failed for ${this.info.id}`, err));
    }
    await this.file.flush();
  }

  /**
   * Start the agent now instead of with the next message: a chat followed from
   * another app (Cursor) gets events before anyone sends one. Does nothing when
   * it already runs.
   */
  async startAgentNow(): Promise<void> {
    await this.ensureAgent();
  }

  async removeFiles(opts: { snapshots?: boolean } = {}): Promise<void> {
    await Promise.all([
      opts.snapshots === false ? undefined : this.checkpoints?.drop(),
      this.file.remove(),
      this.deps.images.removeSession(this.info.id),
      rm(this.uploadsDir(), { recursive: true, force: true }),
    ]);
  }
}
