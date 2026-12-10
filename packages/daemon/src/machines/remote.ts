/**
 * The connection to one linked computer: this daemon is a paired device of
 * that one's wandr, over the same WebSocket protocol as a phone. It keeps
 * that computer's session list and host info, forwards what is asked of its
 * sessions, and passes back what they send. It reconnects by itself.
 */
import {
  answerWithinMs,
  PROTOCOL_VERSION,
  type ClientMessage,
  type HostInfo,
  type ServerMessage,
  type SessionInfo,
} from '@wandr/protocol';
import { log } from '../log.ts';
import { UserError } from '../util/errors.ts';
import { isRecord, parseJson } from '../util/guards.ts';
import type { MachineLink } from './links.ts';

/** How long an answer may take, unless the request is one that runs long (answerWithinMs). */
const RPC_TIMEOUT_MS = 60_000;
const MIN_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 60_000;

/** A frame about one of that computer's sessions (chat or terminal events). */
export type SessionFrame = Extract<ServerMessage, { sessionId: string }>;

export interface RemoteEvents {
  /** Its own sessions or host info changed, or it connected or went away. */
  changed(): void;
  /** A frame for a session there, with that computer's own session id. */
  frame(frame: SessionFrame): void;
  /** It is connected and signed in (the first time and after each reconnect): subscribe now. */
  ready(): void;
  /** It reported an error about something asked of it. */
  error?(frame: Extract<ServerMessage, { t: 'error' }>): void;
}

/** The close code of a daemon that no longer accepts the token. */
const REVOKED = 4401;

interface Pending {
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class RemoteMachine {
  private ws: WebSocket | undefined;
  private ready = false;
  private closed = false;
  private backoff: number;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private counter = 0;
  private readonly pending = new Map<string, Pending>();
  /** It refused the token: retrying would not help. */
  private refused = false;
  private readyWaiters: Array<{ ok(): void; fail(): void }> = [];
  host: HostInfo | undefined;
  /** Its own sessions (not the ones it shows from computers linked to it). */
  sessions: SessionInfo[] = [];
  error: string | undefined;

  constructor(
    readonly link: MachineLink,
    private readonly events: RemoteEvents,
  ) {
    this.backoff = MIN_BACKOFF_MS;
  }

  get online(): boolean {
    return this.ready;
  }

  connect(): void {
    if (this.closed || this.refused) return;
    const url = new URL('/ws', this.link.url);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    let ws: WebSocket;
    try {
      ws = new WebSocket(url.toString());
    } catch (err) {
      this.lost(err instanceof Error ? err.message : 'cannot connect');
      return;
    }
    this.ws = ws;
    ws.addEventListener('open', () => {
      const hello: ClientMessage = { t: 'hello', v: PROTOCOL_VERSION, token: this.link.token };
      ws.send(JSON.stringify(hello));
    });
    ws.addEventListener('message', (e) => {
      if (typeof e.data === 'string') this.onMessage(e.data);
    });
    ws.addEventListener('close', (e) => {
      if (this.ws !== ws) return;
      if (e.code === REVOKED) {
        // Unlinked or revoked there: the token will not work again, so stop asking.
        this.refused = true;
        log.warn(`${this.link.name} no longer accepts this computer; not retrying until it is linked again`);
        this.lost('no longer accepting this computer: link it again');
        return;
      }
      this.lost('not reachable');
    });
    ws.addEventListener('error', () => {
      // `close` follows; it says what happened.
    });
  }

  private lost(reason: string): void {
    const was = this.ready;
    this.ready = false;
    this.ws = undefined;
    this.error = reason;
    this.failPending(`${this.link.name} is ${reason}.`);
    if (was || this.refused) this.events.changed();
    if (this.closed || this.refused) {
      this.failWaiters();
      return;
    }
    this.retry = setTimeout(() => this.connect(), this.backoff);
    this.backoff = Math.min(MAX_BACKOFF_MS, this.backoff * 2);
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.retry);
    this.ws?.close();
    this.ws = undefined;
    this.ready = false;
    // Its `close` event is ignored now: what was asked would wait for its whole time.
    this.failPending(`${this.link.name} is not linked this way any more.`);
    this.failWaiters();
  }

  /** No answer will come to what was asked. */
  private failPending(message: string): void {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new UserError(message));
    }
    this.pending.clear();
  }

  /** It will not connect again: nobody should wait for it. */
  private failWaiters(): void {
    for (const w of this.readyWaiters.splice(0)) w.fail();
  }

  private onMessage(text: string): void {
    const raw = parseJson(text);
    if (!isRecord(raw) || typeof raw['t'] !== 'string') return;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- frames from a wandr daemon, typed by the protocol
    const msg = raw as unknown as ServerMessage;
    switch (msg.t) {
      case 'ready':
        this.host = msg.host;
        this.ready = true;
        this.error = undefined;
        this.backoff = MIN_BACKOFF_MS;
        this.events.ready();
        for (const w of this.readyWaiters.splice(0)) w.ok();
        this.events.changed();
        return;
      case 'sessions': {
        // Only that computer's own: the ones it shows from its links are theirs to tell.
        const own = msg.sessions.filter((s) => s.machine === undefined);
        // Two computers linked both ways send each other every list they publish:
        // only a real change is news, or they would echo it back and forth for ever.
        if (JSON.stringify(own) === JSON.stringify(this.sessions)) return;
        this.sessions = own;
        this.events.changed();
        return;
      }
      case 'res': {
        const p = this.pending.get(msg.id);
        if (p === undefined) return;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg.data);
        else p.reject(new UserError(msg.error));
        return;
      }
      case 'error':
        log.debug(`${this.link.name}: ${msg.code}: ${msg.message}`);
        this.events.error?.(msg);
        return;
      case 'pong':
      // Its mods are its own: they change nothing on this computer (and it listens to none).
      case 'mods':
      case 'mods.event':
      // Not asked for (`hello` without sessionUpdates): its whole list comes each time.
      case 'sessions.update':
        return;
      case 'chat.snapshot':
      case 'chat.item':
      case 'chat.delta':
      case 'term.snapshot':
      case 'term.data':
      case 'term.exit':
        this.events.frame(msg);
        return;
      default: {
        const never: never = msg;
        return never;
      }
    }
  }

  /** Resolves once connected and signed in; fails after `timeoutMs`. */
  whenReady(timeoutMs = 15_000): Promise<void> {
    if (this.ready) return Promise.resolve();
    const failure = (): UserError => new UserError(`${this.link.name} is ${this.error ?? 'not reachable'}.`);
    if (this.closed || this.refused) return Promise.reject(failure());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.readyWaiters = this.readyWaiters.filter((w) => w !== waiter);
        reject(failure());
      }, timeoutMs);
      const waiter = {
        ok: (): void => {
          clearTimeout(timer);
          resolve();
        },
        fail: (): void => {
          clearTimeout(timer);
          reject(failure());
        },
      };
      this.readyWaiters.push(waiter);
    });
  }

  /** Sends a message that has no answer (an approval, a keystroke). False when not connected. */
  send(msg: ClientMessage): boolean {
    if (!this.ready || this.ws === undefined) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  /** Asks it something and resolves with its answer. `msg` gets an id of this connection. */
  rpc(
    msg: Extract<ClientMessage, { id: string }>,
    timeoutMs = answerWithinMs(msg) ?? RPC_TIMEOUT_MS,
  ): Promise<unknown> {
    if (!this.ready || this.ws === undefined) {
      return Promise.reject(new UserError(`${this.link.name} is ${this.error ?? 'not connected'}.`));
    }
    this.counter += 1;
    const id = `m${this.counter}`;
    const ws = this.ws;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new UserError(`${this.link.name} did not answer.`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ ...msg, id }));
    });
  }
}
