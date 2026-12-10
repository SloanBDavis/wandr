import type { ServerWebSocket } from 'bun';
import {
  PROTOCOL_VERSION,
  type ClientMessage,
  type ErrorCode,
  type HostInfo,
  type ModInfo,
  type ModsList,
  type PreviewInfo,
  type PreviewServer,
  type PreviewTicket,
  type ServerMessage,
  type SessionInfo,
} from '@wandr/protocol';
import type { DeviceRecord, DeviceStore } from './auth/devices.ts';
import { connectCursor, cursorStatus, disconnectCursor } from './cursor/hooks.ts';
import { listDirectory } from './fs-list.ts';
import { readChatFile } from './fs-read.ts';
import { commit, createPr, currentPr, GhUnavailable, push as pushBranch } from './git/actions.ts';
import { diffWorktree } from './git/diff.ts';
import { cleanDraft, commitPrompt, defaultBase, prPrompt } from './git/drafts.ts';
import { findRepo, type Repo } from './git/repo.ts';
import { readStatus } from './git/status.ts';
import type { HostInfoProvider } from './host-info.ts';
import type { Delegation } from './machines/delegate.ts';
import { splitId, type Hub, type Tunnels } from './machines/hub.ts';
import type { SessionFrame } from './machines/remote.ts';
import { log } from './log.ts';
import { TICKET_PARAM, type PreviewAuth } from './preview/auth.ts';
import type { PortScanner, SessionRoot } from './preview/ports.ts';
import { prefixOf } from './preview/rewrite.ts';
import type { PushService } from './push.ts';
import { BrowserSession, framing } from './sessions/browser.ts';
import { ChatSession } from './sessions/chat.ts';
import type { SessionManager } from './sessions/manager.ts';
import { TerminalSession } from './sessions/terminal.ts';
import type { LiveSession, Subscriber } from './sessions/types.ts';
import { UserError } from './util/errors.ts';
import { parseClientFrame, parsePushSubscription } from './validate.ts';

export const SESSIONS_TOPIC = 'sessions';
/** Like SESSIONS_TOPIC, with `sessions.update` instead of whole lists (`hello.sessionUpdates`). */
export const SESSION_UPDATES_TOPIC = 'session-updates';
/** A mod's events for its web code (`mods.event`): the connections that listen to it (`mods.listen`). */
export const modEventsTopic = (mod: string): string => `mod-events:${mod}`;
const HELLO_TIMEOUT_MS = 5000;
const PREAUTH_MAX_FRAME = 4096;
/** Above this many buffered bytes, session events are skipped and resynced on drain. */
const SOFT_BUFFER_LIMIT = 1_000_000;

export interface WsData {
  connId: number;
  ip: string;
  /**
   * Opened on this computer itself: from loopback, through no proxy, to a loopback
   * name. Phones reach wandr through a proxy (or over the network), so they never are.
   */
  local: boolean;
  conn?: Connection;
}

export interface ClientContext {
  devices: DeviceStore;
  manager: SessionManager;
  host: HostInfoProvider;
  push: PushService | undefined;
  registry: ConnectionRegistry;
  /** Linked computers. */
  hub: Hub;
  /** Chats that agents start for other agents (machines/delegate.ts). */
  delegation: Delegation;
  /** Every session the app lists: this computer's and the linked ones'. */
  sessions(): SessionInfo[];
  previews: { scanner: PortScanner; auth: PreviewAuth; info: () => PreviewInfo };
  /** The mods: anyone signed in sees them; only this computer itself switches them. */
  mods: {
    readonly dir: string;
    list(): ModInfo[];
    setEnabled(id: string, enabled: boolean): Promise<void>;
    reload(retry?: string): Promise<void>;
    themeFile(id: string): string | undefined;
    /** A running mod's web bundle with that hash (its code), else undefined. */
    webFile(id: string, hash: string): string | undefined;
    /** Calls a function a mod's daemon code gave its web code. */
    call(id: string, name: string, args: unknown, local: boolean): Promise<unknown>;
    /** A mod's web code failed on a device. */
    webFault(id: string, what: string, message: string): void;
  };
}

class RpcError extends UserError {}

type RoutedMessage = Exclude<ClientMessage, { t: 'hello' } | { t: 'ping' }>;

/** Live authenticated connections, by device (for revocation). */
export class ConnectionRegistry {
  private readonly conns = new Set<Connection>();

  add(c: Connection): void {
    this.conns.add(c);
  }

  delete(c: Connection): void {
    this.conns.delete(c);
  }

  closeDevice(deviceId: string): void {
    for (const c of this.conns) if (c.deviceId === deviceId) c.close(4401, 'revoked');
  }

  closeAll(): void {
    for (const c of this.conns) c.close(1001, 'daemon shutting down');
  }
}

export class Connection implements Subscriber {
  readonly connId: number;
  private device: DeviceRecord | undefined;
  private readonly subs = new Set<string>();
  private readonly stale = new Set<string>();
  private readying: Promise<void> | undefined;
  private helloTimer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  /** It takes `sessions.update` after the first list (`hello.sessionUpdates`). */
  private sessionUpdates = false;
  /** The mods whose events it takes (`mods.listen`). */
  private modsHeard = new Set<string>();
  /** This client's connections to linked computers, for their sessions (machines/hub.ts). */
  private readonly tunnels: Tunnels;

  constructor(
    private readonly ws: ServerWebSocket<WsData>,
    private readonly ctx: ClientContext,
  ) {
    this.connId = ws.data.connId;
    this.tunnels = ctx.hub.tunnels({
      frame: (f) => this.remoteFrame(f),
      send: (m) => this.send(m),
      subs: this.subs,
    });
    this.helloTimer = setTimeout(() => {
      if (this.device === undefined) this.fail('unauthorized', 'hello timeout', 4401);
    }, HELLO_TIMEOUT_MS);
  }

  get deviceId(): string | undefined {
    return this.device?.id;
  }

  // ------------------------------------------------------------- sending

  private send(msg: ServerMessage): void {
    if (this.closed) return;
    // 0 means Bun dropped it at the hard backpressure limit: the client is hopeless.
    if (this.ws.send(JSON.stringify(msg)) === 0) this.close(1013, 'backpressure');
  }

  sendFrame(frame: string): boolean {
    if (this.closed || this.ws.getBufferedAmount() > SOFT_BUFFER_LIMIT) return false;
    return this.ws.send(frame) !== 0;
  }

  markStale(sessionId: string): void {
    if (this.subs.has(sessionId)) this.stale.add(sessionId);
  }

  /**
   * A frame of a session on a linked computer, under the same soft limit as
   * this computer's: when the client is backed up, the subscription there is
   * dropped, and made again with a fresh snapshot once the socket drains.
   */
  private remoteFrame(f: SessionFrame): void {
    if (!this.subs.has(f.sessionId) || this.stale.has(f.sessionId)) return;
    if (this.sendFrame(JSON.stringify(f))) return;
    this.markStale(f.sessionId);
    const split = splitId(f.sessionId);
    if (split !== undefined) this.tunnels.send(split.machine, { t: 'unsub', sessionId: split.id });
  }

  /** The socket drained: resubscribe stale sessions with a fresh snapshot. */
  onDrain(): void {
    for (const id of Array.from(this.stale)) {
      if (this.ws.getBufferedAmount() > SOFT_BUFFER_LIMIT) return;
      this.stale.delete(id);
      if (!this.subs.has(id)) continue;
      const remote = splitId(id);
      if (remote !== undefined) {
        this.tunnels.send(remote.machine, { t: 'sub', sessionId: remote.id });
        continue;
      }
      const s = this.ctx.manager.get(id);
      if (s !== undefined) this.attach(s, id).catch((err: unknown) => log.warn('resubscribe failed', err));
    }
  }

  /**
   * `subscribe` may first wait for a restored transcript to load. If the client
   * unsubscribed or the socket closed meanwhile, undo the subscription it added.
   */
  private async attach(s: LiveSession, sessionId: string, afterSeq?: number): Promise<void> {
    await s.subscribe(this, afterSeq);
    if (this.closed || !this.subs.has(sessionId)) s.unsubscribe(this);
  }

  private error(code: ErrorCode, message: string): void {
    this.send({ t: 'error', code, message });
  }

  private fail(code: ErrorCode, message: string, closeCode: number): void {
    this.error(code, message);
    this.close(closeCode, message);
  }

  close(code: number, reason: string): void {
    if (this.closed) return;
    this.ws.close(code, reason);
    this.onClose();
  }

  onClose(): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.helloTimer);
    for (const id of this.subs) this.ctx.manager.get(id)?.unsubscribe(this);
    this.subs.clear();
    this.tunnels.close();
    this.ctx.registry.delete(this);
  }

  // ------------------------------------------------------------ receiving

  onMessage(raw: string | Buffer): void {
    if (typeof raw !== 'string') {
      this.error('bad_request', 'binary frames are not supported');
      return;
    }
    if (this.device === undefined && raw.length > PREAUTH_MAX_FRAME) {
      this.fail('unauthorized', 'hello required', 4401);
      return;
    }
    const parsed = parseClientFrame(raw);
    if (!parsed.ok) {
      if (parsed.id === undefined) this.error('bad_request', parsed.error);
      else this.send({ t: 'res', id: parsed.id, ok: false, error: parsed.error });
      return;
    }
    const msg = parsed.msg;
    if (msg.t === 'ping') {
      this.send({ t: 'pong' });
      return;
    }
    if (msg.t === 'hello') {
      this.sessionUpdates = msg.sessionUpdates === true;
      this.hello(msg.v, msg.token);
      return;
    }
    if (this.device === undefined) {
      this.fail('unauthorized', 'hello required', 4401);
      return;
    }
    const readying = this.readying;
    if (readying === undefined) {
      this.dispatch(msg);
    } else {
      void readying.then(() => this.dispatch(msg));
    }
  }

  private hello(v: number, token: string): void {
    if (this.device !== undefined) {
      this.error('bad_request', 'already authenticated');
      return;
    }
    if (v !== PROTOCOL_VERSION) {
      this.fail('version', `protocol version ${PROTOCOL_VERSION} required`, 4400);
      return;
    }
    const device = this.ctx.devices.authenticate(token);
    if (device === undefined) {
      log.info(`rejected websocket from ${this.ws.data.ip}: bad token`);
      this.fail('unauthorized', 'invalid token', 4401);
      return;
    }
    clearTimeout(this.helloTimer);
    this.device = device;
    this.ctx.registry.add(this);
    this.readying = this.ctx.host
      .full()
      .then((host) =>
        this.sendReady(
          { ...host, machines: this.ctx.hub.machines(), settings: this.ctx.manager.settings() },
          device,
        ),
      );
  }

  private sendReady(host: HostInfo, device: DeviceRecord): void {
    this.readying = undefined;
    if (this.closed) return;
    const push = this.ctx.push;
    // One write: host info can take file I/O (Cursor's hooks), and outside a socket
    // handler Bun would send each frame on its own; clients get both together.
    this.ws.cork(() => {
      this.send({
        t: 'ready',
        v: PROTOCOL_VERSION,
        host,
        deviceId: device.id,
        ...(push === undefined ? {} : { vapidPublicKey: push.publicKey }),
      });
      this.send({ t: 'sessions', sessions: this.ctx.sessions() });
    });
    this.ws.subscribe(this.sessionUpdates ? SESSION_UPDATES_TOPIC : SESSIONS_TOPIC);
  }

  private dispatch(msg: RoutedMessage): void {
    if (this.closed) return;
    try {
      this.route(msg);
    } catch (err) {
      log.error(`handler for ${msg.t} threw`, err);
      this.error('internal', 'internal error');
    }
  }

  private rpc(id: string, work: () => unknown): void {
    Promise.resolve()
      .then(work)
      .then(
        (data) =>
          this.send(data === undefined ? { t: 'res', id, ok: true } : { t: 'res', id, ok: true, data }),
        (err: unknown) => {
          const known = err instanceof UserError;
          if (!known) log.error('rpc failed', err);
          this.send({ t: 'res', id, ok: false, error: known ? err.message : 'internal error' });
        },
      );
  }

  private modsList(): ModsList {
    return { mods: this.ctx.mods.list(), canManage: this.ws.data.local, dir: this.ctx.mods.dir };
  }

  /** The repository a session's folder is in; fails when it is in none. */
  private async repoOf(sessionId: string): Promise<Repo> {
    const repo = await findRepo(this.sessionCwd(sessionId));
    if (repo === undefined) throw new RpcError('not in a git repository');
    return repo;
  }

  /** A session's folder, for the git requests. */
  private sessionCwd(sessionId: string): string {
    const s = this.ctx.manager.get(sessionId);
    if (s === undefined) throw new RpcError('session not found');
    return s.info.cwd;
  }

  private chat(sessionId: string): ChatSession | undefined {
    const s = this.ctx.manager.get(sessionId);
    if (s instanceof ChatSession) return s;
    this.error(s === undefined ? 'not_found' : 'bad_request', `no chat session ${sessionId}`);
    return undefined;
  }

  private terminal(sessionId: string): TerminalSession | undefined {
    const s = this.ctx.manager.get(sessionId);
    if (s instanceof TerminalSession) return s;
    this.error(s === undefined ? 'not_found' : 'bad_request', `no terminal session ${sessionId}`);
    return undefined;
  }

  /** The linked computer a message is for, if it is not for this one. */
  private remoteOf(msg: RoutedMessage): { machine: string; msg: RoutedMessage } | undefined {
    // Previews are of this computer's servers only (a port there is not a port here).
    if ('sessionId' in msg && msg.t !== 'preview.list') {
      const split = splitId(msg.sessionId);
      return split === undefined
        ? undefined
        : { machine: split.machine, msg: { ...msg, sessionId: split.id } };
    }
    if (msg.t === 'session.create') {
      // A side chat of a chat there starts there, beside it.
      const fork = msg.params.forkOf === undefined ? undefined : splitId(msg.params.forkOf);
      const { machine, ...params } = msg.params;
      if (fork !== undefined)
        return { machine: fork.machine, msg: { ...msg, params: { ...params, forkOf: fork.id } } };
      // A browser is this computer's (its local servers are the ones the preview proxy reaches), and
      // a mod's pane is this computer's mod's.
      if (machine !== undefined && params.kind !== 'browser' && params.kind !== 'pane')
        return { machine, msg: { ...msg, params } };
      return undefined;
    }
    if (
      (msg.t === 'fs.list' || msg.t === 'host.info' || msg.t === 'history.list') &&
      msg.machine !== undefined
    ) {
      const { machine, ...rest } = msg;
      return { machine, msg: rest };
    }
    return undefined;
  }

  /** A message for a linked computer: through this client's tunnel to it. */
  private forward(machine: string, msg: RoutedMessage, original: RoutedMessage): void {
    if (original.t === 'sub') this.subs.add(original.sessionId);
    if (original.t === 'unsub') this.subs.delete(original.sessionId);
    if (original.t === 'sub' || original.t === 'unsub') this.stale.delete(original.sessionId);
    if ('id' in msg) {
      this.rpc(msg.id, () => this.tunnels.rpc(machine, msg));
      return;
    }
    try {
      this.tunnels.send(machine, msg);
    } catch (err) {
      this.error('not_found', err instanceof Error ? err.message : 'not linked');
    }
  }

  /** Servers the sessions' processes listen on (all sessions, or one). */
  private async previewList(sessionId: string | undefined): Promise<PreviewServer[]> {
    const { manager, previews } = this.ctx;
    const roots = new Map<number, SessionRoot>();
    for (const info of manager.list()) {
      if (sessionId !== undefined && info.id !== sessionId) continue;
      for (const { pid, agent } of manager.get(info.id)?.pids() ?? [])
        roots.set(pid, { sessionId: info.id, agent: agent === true });
    }
    return roots.size === 0 ? [] : previews.scanner.servers(roots);
  }

  /** A ticket for this device to open a port's preview (preview/auth.ts). */
  private async previewOpen(port: number, path = '/'): Promise<PreviewTicket> {
    const device = this.device;
    if (device === undefined) throw new RpcError('not authenticated');
    const { origin, unavailable } = this.ctx.previews.info();
    if (origin === undefined) throw new RpcError(unavailable ?? 'Previews are not available.');
    const refusal = await this.ctx.previews.scanner.refusal(port);
    if (refusal === 'self') throw new RpcError(`localhost:${port} is wandr itself.`);
    if (refusal === 'nothing') throw new RpcError(`Nothing listens on localhost:${port}.`);
    if (refusal === 'foreign')
      throw new RpcError(`localhost:${port} belongs to another user of this computer.`);
    const { ticket } = this.ctx.previews.auth.mint(device.id, port);
    const at = new URL(path, 'http://localhost');
    const where = `${origin}${prefixOf(port)}${at.pathname}${at.search}`;
    const join = at.search === '' ? '?' : '&';
    return { url: `${where}${join}${TICKET_PARAM}=${ticket}${at.hash}` };
  }

  private route(msg: RoutedMessage): void {
    const remote = this.remoteOf(msg);
    if (remote !== undefined) {
      this.forward(remote.machine, remote.msg, msg);
      return;
    }
    const { manager, devices } = this.ctx;
    switch (msg.t) {
      case 'session.create':
        this.rpc(msg.id, () => manager.create(msg.params));
        return;
      case 'session.rename':
        this.rpc(msg.id, () => {
          const info = manager.rename(msg.sessionId, msg.title);
          if (info === undefined) throw new RpcError('session not found');
          return info;
        });
        return;
      case 'session.delete':
        this.rpc(msg.id, async () => {
          const deleted = await manager.delete(msg.sessionId);
          if (deleted === false) throw new RpcError('session not found');
          // Its side chats went with it (sessions on linked computers are not this computer's to drop).
          for (const id of this.subs)
            if (splitId(id) === undefined && manager.get(id) === undefined) this.subs.delete(id);
          return deleted.worktreeKept === undefined ? undefined : deleted;
        });
        return;
      case 'fs.list':
        this.rpc(msg.id, () => listDirectory(msg.path));
        return;
      case 'file.read':
        this.rpc(msg.id, () => readChatFile(this.sessionCwd(msg.sessionId), msg.path));
        return;
      case 'git.status':
        this.rpc(msg.id, async () => {
          const repo = await findRepo(this.sessionCwd(msg.sessionId));
          return repo === undefined ? null : readStatus(repo);
        });
        return;
      case 'git.commit':
        this.rpc(msg.id, async () => {
          const repo = await this.repoOf(msg.sessionId);
          await commit(repo, msg.message, msg.paths);
          return readStatus(repo);
        });
        return;
      case 'git.push':
        this.rpc(msg.id, async () => {
          const repo = await this.repoOf(msg.sessionId);
          await pushBranch(repo);
          return readStatus(repo);
        });
        return;
      case 'git.draft':
        this.rpc(msg.id, async () => {
          const repo = await this.repoOf(msg.sessionId);
          const prompt =
            msg.kind === 'commit' ? await commitPrompt(repo) : await prPrompt(repo, await defaultBase(repo));
          return { text: cleanDraft(await manager.askAside(msg.sessionId, prompt)) };
        });
        return;
      case 'git.pr':
        this.rpc(msg.id, async () => {
          const repo = await this.repoOf(msg.sessionId);
          try {
            const pr = await currentPr(repo);
            // The chat remembers it: an open one is watched from now on.
            const chat = manager.get(msg.sessionId);
            if (chat instanceof ChatSession && (pr !== undefined || chat.info.pr !== undefined))
              chat.setPr(pr);
            return pr === undefined ? {} : { pr };
          } catch (err) {
            if (err instanceof GhUnavailable) return { unavailable: err.message };
            throw err;
          }
        });
        return;
      case 'git.createPr':
        this.rpc(msg.id, async () => {
          const pr = await createPr(
            await this.repoOf(msg.sessionId),
            msg.title,
            msg.body,
            msg.draft === true,
          );
          const chat = manager.get(msg.sessionId);
          if (chat instanceof ChatSession) chat.setPr(pr);
          return pr;
        });
        return;
      case 'git.watch':
        this.rpc(msg.id, () => {
          const chat = manager.get(msg.sessionId);
          if (!(chat instanceof ChatSession)) throw new RpcError('no such chat');
          chat.setPrWatch(msg.mode);
          return chat.info;
        });
        return;
      case 'git.diff':
        this.rpc(msg.id, async () => {
          if (msg.scope.kind === 'turn') {
            const s = manager.get(msg.sessionId);
            if (!(s instanceof ChatSession)) throw new RpcError('no such chat');
            return s.turnDiff(msg.scope.checkpoint, msg.path);
          }
          return diffWorktree(await this.repoOf(msg.sessionId), msg.path);
        });
        return;
      case 'preview.list':
        this.rpc(msg.id, () => this.previewList(msg.sessionId));
        return;
      case 'preview.open':
        this.rpc(msg.id, () => this.previewOpen(msg.port, msg.path));
        return;
      case 'browser.go':
        this.rpc(msg.id, () => {
          const s = manager.get(msg.sessionId);
          if (!(s instanceof BrowserSession)) throw new RpcError('no such browser');
          s.go(msg.url, msg.title);
          return s.info;
        });
        return;
      case 'browser.check':
        this.rpc(msg.id, () => framing(msg.url));
        return;
      case 'cursor.connect':
        this.rpc(msg.id, async () => {
          await connectCursor();
          return cursorStatus();
        });
        return;
      case 'cursor.disconnect':
        this.rpc(msg.id, async () => {
          await disconnectCursor();
          return cursorStatus();
        });
        return;
      case 'host.info':
        this.rpc(msg.id, async () => ({
          ...(await this.ctx.host.refreshed()),
          machines: this.ctx.hub.machines(),
          settings: this.ctx.manager.settings(),
        }));
        return;
      case 'settings.set':
        this.rpc(msg.id, () => this.ctx.manager.setSettings(msg.settings));
        return;
      case 'mods.list':
        this.rpc(msg.id, () => this.modsList());
        return;
      case 'mods.enable':
        this.rpc(msg.id, async () => {
          // A mod runs as you, with all your access: only someone at this computer turns one on.
          if (!this.ws.data.local)
            throw new RpcError('Mods are switched on and off on the computer itself, not from a phone.');
          await this.ctx.mods.setEnabled(msg.mod, msg.enabled);
          return this.modsList();
        });
        return;
      case 'mods.call':
        // A mod's own web code calls its own functions; phones may (they drive agents too).
        this.rpc(msg.id, () => this.ctx.mods.call(msg.mod, msg.name, msg.args, this.ws.data.local));
        return;
      case 'mods.fault':
        this.ctx.mods.webFault(msg.mod, msg.what, msg.error);
        return;
      case 'mods.listen': {
        const next = new Set(msg.mods);
        for (const id of this.modsHeard) if (!next.has(id)) this.ws.unsubscribe(modEventsTopic(id));
        for (const id of next) if (!this.modsHeard.has(id)) this.ws.subscribe(modEventsTopic(id));
        this.modsHeard = next;
        return;
      }
      case 'machines.link':
        this.rpc(msg.id, () => this.ctx.hub.add(msg.url));
        return;
      case 'machines.unlink':
        this.rpc(msg.id, () => this.ctx.hub.remove(msg.machine));
        return;
      case 'history.list':
        this.rpc(msg.id, () => manager.history(msg.agent, msg.query));
        return;
      case 'session.archive':
        this.rpc(msg.id, async () => {
          const info = await manager.archive(msg.sessionId, msg.archived);
          if (info === undefined) throw new RpcError('session not found');
          return info;
        });
        return;
      case 'session.commands':
        this.rpc(msg.id, async () => {
          const list = await manager.commands(msg.sessionId);
          if (list === undefined) throw new RpcError('session not found');
          return list;
        });
        return;
      case 'sub': {
        const s = manager.get(msg.sessionId);
        if (s === undefined) {
          this.error('not_found', `no session ${msg.sessionId}`);
          return;
        }
        s.unsubscribe(this);
        this.subs.add(msg.sessionId);
        this.stale.delete(msg.sessionId);
        this.attach(s, msg.sessionId, msg.afterSeq).catch((err: unknown) => {
          log.error('subscribe failed', err);
          this.error('internal', 'subscribe failed');
        });
        return;
      }
      case 'unsub':
        manager.get(msg.sessionId)?.unsubscribe(this);
        this.subs.delete(msg.sessionId);
        this.stale.delete(msg.sessionId);
        return;
      case 'chat.send': {
        const s = this.chat(msg.sessionId);
        if (s === undefined) {
          this.send({ t: 'res', id: msg.id, ok: false, error: 'session not found' });
          return;
        }
        this.rpc(msg.id, async () => ({ itemId: await s.send(msg.text, msg.attachments, msg.key) }));
        return;
      }
      case 'chat.unqueue':
        this.chat(msg.sessionId)?.unqueue(msg.itemId);
        return;
      case 'chat.sendQueued':
        this.chat(msg.sessionId)?.sendQueued();
        return;
      case 'chat.interrupt':
        this.chat(msg.sessionId)?.interrupt();
        return;
      case 'chat.stopTask': {
        const s = this.chat(msg.sessionId);
        if (s === undefined) {
          this.send({ t: 'res', id: msg.id, ok: false, error: 'session not found' });
          return;
        }
        this.rpc(msg.id, async () => {
          await s.stopTask(msg.itemId);
          return undefined;
        });
        return;
      }
      case 'chat.permission':
        this.chat(msg.sessionId)?.resolvePermission(msg.itemId, msg.decision, msg.message);
        return;
      case 'chat.answer':
        this.chat(msg.sessionId)?.answerQuestion(msg.itemId, msg.answers);
        return;
      case 'chat.setMode':
        this.chat(msg.sessionId)?.setMode(msg.permissionMode);
        return;
      case 'chat.setModel':
        this.chat(msg.sessionId)?.setModel(msg.model);
        return;
      case 'chat.setEffort':
        this.chat(msg.sessionId)?.setEffort(msg.effort);
        return;
      case 'chat.setContextSize':
        this.chat(msg.sessionId)?.setContextSize(msg.contextSize);
        return;
      case 'chat.setFast':
        this.chat(msg.sessionId)?.setFast(msg.fast);
        return;
      case 'term.input':
        this.terminal(msg.sessionId)?.input(msg.data);
        return;
      case 'term.resize':
        this.terminal(msg.sessionId)?.resize(msg.cols, msg.rows);
        return;
      case 'term.clear':
        this.terminal(msg.sessionId)?.clear();
        return;
      case 'push.subscribe':
        this.rpc(msg.id, () => {
          const sub = parsePushSubscription(msg.subscription);
          if (sub === undefined) throw new RpcError('invalid push subscription');
          if (this.ctx.push === undefined) throw new RpcError('push is not available on this host');
          if (this.device !== undefined) devices.addPush(this.device, sub);
          return undefined;
        });
        return;
      case 'push.unsubscribe':
        this.rpc(msg.id, () => {
          devices.removePush(msg.endpoint);
          return undefined;
        });
        return;
    }
  }
}
