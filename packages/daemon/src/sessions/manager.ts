import { mkdir } from 'node:fs/promises';
import { basename } from 'node:path';
import {
  DEFAULT_AGENT,
  type AgentId,
  type CreateSessionParams,
  type HistoryQuery,
  type HostSettings,
  type PermissionMode,
  type ResumableSession,
  type SessionInfo,
  type SlashCommand,
  type SessionWorktree,
} from '@wandr/protocol';
import { agentDisplayName, listAdapters, type AdapterRegistry, type McpServer } from '../agents/types.ts';
import { envFlag, SettingsFile, type StatePaths } from '../config.ts';
import { assertDirectory, expandPath } from '../fs-list.ts';
import { createWorktree, removeWorktree } from '../git/worktrees.ts';
import { HistoryService, type KnownSession } from '../history/service.ts';
import { userShell } from '../host-info.ts';
import { ImageStore } from '../images/store.ts';
import { log } from '../log.ts';
import { withModCommands } from '../mods/commands.ts';
import { UserError } from '../util/errors.ts';
import { JsonWriter, randomId, readJson } from '../util/files.ts';
import { isRecord } from '../util/guards.ts';
import { BrowserSession } from './browser.ts';
import { ChatSession, type ChatDeps } from './chat.ts';
import { PaneSession, paneRef } from './pane.ts';
import { TerminalSession, type TerminalDeps } from './terminal.ts';
import type { AttentionReason, ChangeKind, ChatMods, PersistedSession, SessionHost } from './types.ts';

const STRUCTURE_DEBOUNCE_MS = 30;
const ACTIVITY_DEBOUNCE_MS = 1000;
/**
 * How often activity alone (a newer preview and time) is saved. What else changes is
 * saved at once; shutting down saves everything.
 */
const ACTIVITY_SAVE_MS = 15_000;
/** A chat followed from another app that no phone opened in this long is let go (see pruneUnopened). */
const UNOPENED_KEEP_MS = 30 * 24 * 60 * 60_000;
/** What an agent offers when it does not say (SessionInfo.permissionModes). */
const DEFAULT_MODES: PermissionMode[] = ['default', 'acceptEdits', 'plan', 'bypassPermissions'];
const LOGIN_SHELLS = new Set(['bash', 'zsh', 'fish', 'sh', 'ksh', 'dash', 'tcsh', 'csh']);

export type AnySession = ChatSession | TerminalSession | BrowserSession | PaneSession;

export interface ManagerEvents {
  /** Session list changed (already debounced). */
  sessions(list: SessionInfo[]): void;
  attention(session: SessionInfo, reason: AttentionReason): void;
}

function isPersisted(v: unknown): v is PersistedSession {
  if (!isRecord(v) || !isRecord(v['info']) || typeof v['seq'] !== 'number') return false;
  const info = v['info'];
  return (
    typeof info['id'] === 'string' &&
    (info['kind'] === 'agent' ||
      info['kind'] === 'terminal' ||
      info['kind'] === 'browser' ||
      (info['kind'] === 'pane' && isRecord(info['pane'])))
  );
}

/** Environment for spawned shells: the daemon's own, minus its private knobs. */
function childEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith('WANDR_')) env[k] = v;
  }
  env['TERM'] = 'xterm-256color';
  env['COLORTERM'] = 'truecolor';
  env['TERM_PROGRAM'] = 'wandr';
  env['LANG'] ??= 'en_US.UTF-8';
  return env;
}

export class SessionManager implements SessionHost {
  private readonly sessions = new Map<string, AnySession>();
  private readonly writer: JsonWriter;
  private structureTimer: ReturnType<typeof setTimeout> | undefined;
  private activityTimer: ReturnType<typeof setTimeout> | undefined;
  private activitySaveTimer: ReturnType<typeof setTimeout> | undefined;
  readonly images: ImageStore;
  readonly historyIndex: HistoryService;
  /** Slash commands per agent known without a session (AgentInfo.commands), set by the host info. */
  catalogCommands: (agent: AgentId) => Promise<SlashCommand[] | undefined> = () => Promise.resolve(undefined);

  private constructor(
    private readonly paths: StatePaths,
    private readonly adapters: AdapterRegistry,
    private readonly events: ManagerEvents,
    /** wandr's settings on this computer (HostInfo.settings). */
    private readonly settingsFile: SettingsFile,
  ) {
    this.images = new ImageStore(paths.images);
    this.historyIndex = new HistoryService(paths, adapters);
    this.writer = new JsonWriter(paths.sessions, () => ({
      v: 1,
      sessions: [...this.sessions.values()].map((s) => s.toRecord()),
    }));
  }

  static async load(
    paths: StatePaths,
    adapters: AdapterRegistry,
    events: ManagerEvents,
  ): Promise<SessionManager> {
    const m = new SessionManager(paths, adapters, events, await SettingsFile.load(paths.settings));
    const data = await readJson(paths.sessions);
    const list =
      typeof data === 'object' && data !== null && 'sessions' in data && Array.isArray(data.sessions)
        ? (data.sessions as unknown[])
        : [];
    for (const raw of list) {
      if (!isPersisted(raw)) continue;
      const s =
        raw.info.kind === 'agent'
          ? ChatSession.restore(raw, m.chatDeps())
          : raw.info.kind === 'browser'
            ? BrowserSession.restore(raw, m)
            : raw.info.kind === 'pane'
              ? PaneSession.restore(raw, m)
              : TerminalSession.restore(raw, m.terminalDeps());
      m.sessions.set(raw.info.id, s);
    }
    await m.pruneUnopened();
    // Record the restored (jumped) seqs before any client can see them. Otherwise a
    // crash before the next write restores the same seqs again, over a transcript
    // that changed in between, and `afterSeq` resumes replay onto a stale base.
    if (m.sessions.size > 0) await m.writer.flush();
    return m;
  }

  /**
   * Chats followed from another app (Cursor's) that no phone ever opened, with nothing
   * new for UNOPENED_KEEP_MS: let go, with their files. Hundreds pile up otherwise, each
   * in every session list. Should the conversation go on in that app, it is followed
   * again as a new chat.
   */
  private async pruneUnopened(): Promise<void> {
    const before = Date.now() - UNOPENED_KEEP_MS;
    const stale = [...this.sessions.values()].filter(
      (s) =>
        s instanceof ChatSession &&
        s.info.unopened === true &&
        s.info.updatedAt < before &&
        s.info.queued === undefined &&
        s.info.parentId === undefined &&
        this.adapters[s.info.agent ?? DEFAULT_AGENT]?.external === true &&
        this.sideChats(s.info.id).length === 0,
    );
    if (stale.length === 0) return;
    for (const s of stale) this.sessions.delete(s.info.id);
    log.info(`let go of ${stale.length} chat(s) followed from another app and never opened here`);
    // No message went to them from here: they have no snapshots in a repository to remove.
    await Promise.all(stale.map((s) => s.removeFiles({ snapshots: false }).catch(() => undefined)));
  }

  /** wandr's settings on this computer, as they apply now. */
  settings(): HostSettings {
    return this.settingsFile.get();
  }

  async setSettings(patch: Partial<HostSettings>): Promise<HostSettings> {
    if (patch.checkpoints === true && envFlag('WANDR_NO_CHECKPOINTS'))
      throw new UserError('Snapshots are switched off on the computer (WANDR_NO_CHECKPOINTS).');
    return this.settingsFile.set(patch);
  }

  /** wandr's own tools for agents (set by the daemon): MCP servers for a chat. */
  agentTools: ((chatId: string) => McpServer[]) | undefined;
  /** The mods' hooks, policies and commands (set by the daemon). */
  mods: (ChatMods & { commands(): SlashCommand[] }) | undefined;
  /** Hidden chats asked something now (askAside): not listed, but stopped and removed on shutdown. */
  private readonly asides = new Set<ChatSession>();

  private chatDeps(): ChatDeps {
    return {
      host: this,
      adapters: this.adapters,
      transcriptsDir: this.paths.transcripts,
      images: this.images,
      // Looked up when an agent starts: chats restored at load are made before the daemon sets it.
      tools: (chatId) => this.agentTools?.(chatId) ?? [],
      // A setting, for repositories where even a quick snapshot costs too much.
      checkpoints: () => this.settingsFile.get().checkpoints,
      // Looked up when used, like the tools.
      mods: () => this.mods,
    };
  }

  private terminalDeps(): TerminalDeps {
    return { host: this, terminalsDir: this.paths.terminals };
  }

  // ----------------------------------------------------------- SessionHost

  changed(kind: ChangeKind): void {
    if (kind === 'structure') {
      this.writer.schedule();
      this.structureTimer ??= setTimeout(() => this.broadcast(), STRUCTURE_DEBOUNCE_MS);
    } else {
      this.activityTimer ??= setTimeout(() => this.broadcast(), ACTIVITY_DEBOUNCE_MS);
      this.activitySaveTimer ??= setTimeout(() => {
        this.activitySaveTimer = undefined;
        this.writer.schedule();
      }, ACTIVITY_SAVE_MS);
    }
  }

  attention(session: SessionInfo, reason: AttentionReason): void {
    this.events.attention(session, reason);
  }

  private broadcast(): void {
    if (this.structureTimer !== undefined) clearTimeout(this.structureTimer);
    if (this.activityTimer !== undefined) clearTimeout(this.activityTimer);
    this.structureTimer = undefined;
    this.activityTimer = undefined;
    this.events.sessions(this.list());
  }

  // ------------------------------------------------------------------ API

  list(): SessionInfo[] {
    return [...this.sessions.values()].map((s) => s.info).toSorted((a, b) => b.updatedAt - a.updatedAt);
  }

  get(id: string): AnySession | undefined {
    return this.sessions.get(id);
  }

  /** The wandr session that already is this agent conversation, if any. */
  private findResumed(agent: AgentId, resumeId: string): ChatSession | undefined {
    for (const s of this.sessions.values()) {
      if (!(s instanceof ChatSession) || s.info.agent !== agent) continue;
      if (s.nativeId === resumeId || s.info.id === resumeId) return s;
    }
    return undefined;
  }

  async create(params: CreateSessionParams): Promise<SessionInfo> {
    if (params.kind === 'agent' && params.forkOf !== undefined) return this.createSide(params.forkOf, params);
    if (params.kind === 'agent' && params.resumeId !== undefined) {
      // Continuing a chat that is already a wandr session (in the sidebar or
      // archived) opens that session instead of making a duplicate.
      const existing = this.findResumed(params.agent ?? DEFAULT_AGENT, params.resumeId);
      if (existing !== undefined) {
        await existing.setArchived(false);
        return existing.info;
      }
    }
    let cwd = expandPath(params.cwd);
    await assertDirectory(cwd);
    const id = randomId(9);
    let session: AnySession;
    if (params.kind === 'agent') {
      const agent: AgentId = params.agent ?? DEFAULT_AGENT;
      if (this.adapters[agent] === undefined) throw new Error(`Unknown agent "${agent}"`);
      let worktree: SessionWorktree | undefined;
      if (params.worktree !== undefined) {
        ({ cwd, worktree } = await createWorktree(this.paths.root, cwd, params.worktree.name));
      }
      session = ChatSession.create(id, agent, cwd, params, this.chatDeps());
      if (worktree !== undefined) session.info.worktree = worktree;
    } else if (params.kind === 'browser') {
      const title = params.title?.trim();
      session = BrowserSession.create(id, params.url, cwd, title === '' ? undefined : title, this);
    } else if (params.kind === 'pane') {
      const title = params.title?.trim();
      session = PaneSession.create(id, paneRef(params.pane), cwd, title === '' ? undefined : title, this);
    } else {
      const shell = userShell();
      const loginArgs = LOGIN_SHELLS.has(basename(shell)) ? ['-l'] : [];
      const argv =
        params.command === undefined ? [shell, ...loginArgs] : [shell, ...loginArgs, '-c', params.command];
      const title = params.title?.trim();
      session = TerminalSession.create(
        id,
        { argv, cwd, env: childEnv(), cols: params.cols ?? 80, rows: params.rows ?? 24 },
        title === undefined || title === '' ? undefined : title,
        params.command,
        this.terminalDeps(),
      );
    }
    this.sessions.set(id, session);
    this.changed('structure');
    return session.info;
  }

  /** A side chat of `parentId`: same agent and folder, starting from that conversation (sessions/fork.ts). */
  private async createSide(parentId: string, params: CreateSessionParams): Promise<SessionInfo> {
    const parent = this.sessions.get(parentId);
    if (!(parent instanceof ChatSession)) throw new UserError('That chat is not here any more.');
    const agent: AgentId = parent.info.agent ?? DEFAULT_AGENT;
    const adapter = this.adapters[agent];
    if (adapter === undefined || adapter.external === true)
      throw new UserError(`Side chats are not available for ${parent.info.agentName ?? agent}.`);
    const modes = parent.info.permissionModes ?? DEFAULT_MODES;
    const permissionMode =
      params.permissionMode ?? (modes.includes('plan') ? 'plan' : parent.info.permissionMode);
    const model = params.model ?? parent.info.model;
    const effort = params.effort ?? parent.info.effort;
    const contextSize = params.contextSize ?? parent.info.contextSize;
    const fast = params.fast ?? parent.info.fast;
    const fork = await parent.forkStart(adapter.canFork === true);
    const id = randomId(9);
    const session = ChatSession.create(
      id,
      agent,
      parent.info.cwd,
      {
        kind: 'agent',
        ...(params.title === undefined ? {} : { title: params.title }),
        ...(model === undefined ? {} : { model }),
        ...(effort === undefined ? {} : { effort }),
        ...(contextSize === undefined ? {} : { contextSize }),
        ...(fast === undefined ? {} : { fast }),
        ...(permissionMode === undefined ? {} : { permissionMode }),
      },
      this.chatDeps(),
      { parentId, fork },
    );
    this.sessions.set(id, session);
    this.changed('structure');
    return session.info;
  }

  /**
   * Asks `parentId`'s agent one thing in a side chat nobody sees: never listed,
   * never notifying, removed once it has answered. Its answer (the agent's last
   * message). Used to draft commit messages and pull requests.
   */
  async askAside(parentId: string, prompt: string, timeoutMs = 3 * 60_000): Promise<string> {
    const parent = this.sessions.get(parentId);
    if (!(parent instanceof ChatSession)) throw new UserError('That chat is not here any more.');
    const agent: AgentId = parent.info.agent ?? DEFAULT_AGENT;
    const adapter = this.adapters[agent];
    if (adapter === undefined || adapter.external === true)
      throw new UserError(`${parent.info.agentName ?? agent} cannot be asked from here.`);
    const modes = parent.info.permissionModes ?? DEFAULT_MODES;
    const quiet: SessionHost = { changed: () => undefined, attention: () => undefined };
    const fork = await parent.forkStart(adapter.canFork === true);
    const aside = ChatSession.create(
      randomId(9),
      agent,
      parent.info.cwd,
      {
        kind: 'agent',
        title: 'Draft',
        ...(parent.info.model === undefined ? {} : { model: parent.info.model }),
        ...(parent.info.effort === undefined ? {} : { effort: parent.info.effort }),
        ...(parent.info.contextSize === undefined ? {} : { contextSize: parent.info.contextSize }),
        ...(parent.info.fast === undefined ? {} : { fast: parent.info.fast }),
        // It writes text: nothing in the folder may change.
        ...(modes.includes('plan') ? { permissionMode: 'plan' as const } : {}),
      },
      // Nobody sees its turns: no snapshots of the repository for them. And no tools: it
      // only writes text, and each would be a process of its own.
      {
        host: quiet,
        adapters: this.adapters,
        transcriptsDir: this.paths.transcripts,
        images: this.images,
        checkpoints: false,
      },
      { parentId, fork },
    );
    this.asides.add(aside);
    try {
      return await aside.ask(prompt, timeoutMs);
    } finally {
      this.asides.delete(aside);
      await removeAside(aside);
    }
  }

  /** Side chats of a session. */
  private sideChats(id: string): AnySession[] {
    return [...this.sessions.values()].filter((s) => s.info.parentId === id);
  }

  rename(id: string, title: string): SessionInfo | undefined {
    const s = this.sessions.get(id);
    if (s === undefined) return undefined;
    s.rename(title.trim().slice(0, 200));
    return s.info;
  }

  async archive(id: string, archived: boolean): Promise<SessionInfo | undefined> {
    const s = this.sessions.get(id);
    if (s === undefined) return undefined;
    await s.setArchived(archived);
    // A chat's side chats go with it (and stay archived when it comes back).
    if (archived)
      await Promise.all(
        this.sideChats(id)
          .filter((c) => c.info.archived !== true)
          .map((c) => this.archive(c.info.id, true)),
      );
    return s.info;
  }

  /**
   * Slash commands of a session: the mods' (which wandr runs, for every agent), then what
   * its running agent reported, else what the agent offers in general.
   */
  async commands(id: string): Promise<SlashCommand[] | undefined> {
    const s = this.sessions.get(id);
    if (s === undefined) return undefined;
    if (!(s instanceof ChatSession)) return [];
    const own = s.agentCommands ?? (await this.catalogCommands(s.info.agent ?? DEFAULT_AGENT)) ?? [];
    return withModCommands(this.mods?.commands() ?? [], own);
  }

  /**
   * Stops the agents of the chats with one of these harnesses (switched off or
   * reloaded): each starts again, with whatever harness has its id then, with
   * the chat's next message.
   */
  async stopAgents(agents: ReadonlySet<AgentId>): Promise<void> {
    await Promise.all(
      [...this.sessions.values()]
        .flatMap((s) => (s instanceof ChatSession && agents.has(s.info.agent ?? DEFAULT_AGENT) ? [s] : []))
        .map((s) =>
          s.stopAgent().catch((err: unknown) => log.warn(`could not stop the agent of ${s.info.id}`, err)),
        ),
    );
  }

  /** False when there is no such session; else whether its worktree had to be kept (uncommitted work). */
  async delete(id: string): Promise<false | { worktreeKept?: string }> {
    const s = this.sessions.get(id);
    if (s === undefined) return false;
    await Promise.all(this.sideChats(id).map((c) => this.delete(c.info.id)));
    this.sessions.delete(id);
    this.changed('structure');
    await s.dispose();
    await s.removeFiles();
    const w = s.info.worktree;
    if (w === undefined) return {};
    const outcome = await removeWorktree(w).catch((err: unknown) => {
      log.warn(`could not remove the worktree at ${w.path}`, err);
      return 'kept' as const;
    });
    return outcome === 'kept' ? { worktreeKept: w.path } : {};
  }

  private known(): KnownSession[] {
    return [...this.sessions.values()].map((s) =>
      s instanceof ChatSession && s.nativeId !== undefined
        ? { info: s.info, nativeId: s.nativeId }
        : { info: s.info },
    );
  }

  /**
   * With a `query` (even `{}`): "All chats" across every agent, merged with
   * wandr's own sessions (history/service.ts). Without one, the older
   * resume picker: native agents only (or the one asked for), each entry that
   * already is a wandr session marked with its `sessionId`.
   */
  async history(agent: AgentId | undefined, query?: HistoryQuery): Promise<ResumableSession[]> {
    if (query !== undefined) return this.historyIndex.query(agent, query, this.known());
    // Without an agent: the native ones only (listing an ACP agent's sessions starts its process).
    const kinds: AgentId[] =
      agent === undefined
        ? listAdapters(this.adapters)
            .filter((a) => (a.impl ?? 'native') === 'native' && a.external !== true)
            .map((a) => a.kind)
        : [agent];
    const lists = await Promise.all(
      kinds.map((k) =>
        (this.adapters[k]?.listResumable(50) ?? Promise.resolve([])).catch((err: unknown) => {
          log.warn(`listResumable failed for ${k}`, err);
          return [];
        }),
      ),
    );
    const mine = new Map<string, SessionInfo>();
    for (const k of this.known()) {
      if (k.nativeId !== undefined && k.info.agent !== undefined)
        mine.set(`${k.info.agent}\u0000${k.nativeId}`, k.info);
    }
    // Copies: adapters may share the listed objects with other callers.
    const out: ResumableSession[] = [];
    for (const listed of lists.flat()) {
      const e: ResumableSession = Object.assign({}, listed, {
        agentName: agentDisplayName(this.adapters, listed.agent),
      });
      const s = mine.get(`${e.agent}\u0000${e.resumeId}`);
      if (s !== undefined) {
        e.sessionId = s.id;
        if (s.archived === true) e.archived = true;
      }
      out.push(e);
    }
    return out.toSorted((a, b) => b.updatedAt - a.updatedAt);
  }

  async ensureDirs(): Promise<void> {
    await Promise.all([
      mkdir(this.paths.transcripts, { recursive: true, mode: 0o700 }),
      mkdir(this.paths.terminals, { recursive: true, mode: 0o700 }),
    ]);
  }

  /** Persist everything and stop all processes. */
  async shutdown(): Promise<void> {
    // A draft in the middle of its answer: nobody will get it, and nothing of it may stay.
    const asides = [...this.asides];
    this.asides.clear();
    const all = [...this.sessions.values()];
    await Promise.all(all.map((s) => s.persist().catch((err: unknown) => log.warn('persist failed', err))));
    clearTimeout(this.activitySaveTimer);
    await this.writer.flush();
    await Promise.all([
      ...all.map((s) => s.dispose().catch((err: unknown) => log.warn('dispose failed', err))),
      ...asides.map(removeAside),
    ]);
  }
}

/** Stops a hidden chat and removes its files (transcript, images, uploads). */
async function removeAside(aside: ChatSession): Promise<void> {
  await aside.dispose().catch(() => undefined);
  await aside.removeFiles().catch(() => undefined);
}
