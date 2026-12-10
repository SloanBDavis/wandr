import { batch } from '@preact/signals';
import {
  answerWithinMs,
  type Attachment,
  type ChatItem,
  type ClientMessage,
  type RpcResults,
  type ServerMessage,
} from '@wandr/protocol';
import {
  applySessions,
  applySessionUpdate,
  appendDelta,
  type ChatState,
  chatOf,
  conn,
  deviceId,
  host,
  isDemo,
  isPendingAsk,
  type PendingSend,
  resetChat,
  sessions,
  sessionsLoaded,
  upsertItem,
  vapidKey,
} from './state';
import type { Transport } from './transport';
import { soon } from './util';

type DistOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type RpcRequest = DistOmit<Extract<ClientMessage, { id: string }>, 'id'>;

export interface TermListener {
  snapshot(data: string, cols: number, rows: number): void;
  data(data: string): void;
  exit(code: number | null): void;
}

interface PendingRpc {
  /** Receives the daemon's result, typed by the protocol's RpcResults for that call. */
  resolve(v: never): void;
  reject(e: Error): void;
  timer: number;
}

const RPC_TIMEOUT = 20_000;

type Batched = Extract<
  ServerMessage,
  { t: 'sessions' | 'sessions.update' | 'chat.snapshot' | 'chat.item' | 'chat.delta' }
>;
type Decision = Extract<ClientMessage, { t: 'chat.permission' | 'chat.answer' }>;

/**
 * Sent now or not at all. Later they would act on a moment that has passed: a key typed
 * into a terminal, or Stop, or a word about the queue, minutes ago. Subscriptions are
 * made again on every connection.
 */
const NOW_OR_NEVER: ReadonlySet<ClientMessage['t']> = new Set([
  'ping',
  'hello',
  'sub',
  'unsub',
  'term.input',
  'term.clear',
  'chat.interrupt',
  'chat.unqueue',
  'chat.sendQueued',
  // Sent again after each `ready` (Client.listenMods).
  'mods.listen',
]);

let counter = 0;
export const uid = (prefix = 'c'): string =>
  `${prefix}${Date.now().toString(36)}${(counter++).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/**
 * Everything above the transport: rpc bookkeeping, ref-counted
 * subscriptions with resume-from-seq (held only while the page is on screen),
 * an outbox while disconnected, and per-frame batching of chat updates into
 * the signal store.
 */
class Client {
  private transport: Transport | null = null;
  private readonly rpcs = new Map<string, PendingRpc>();
  private outbox: ClientMessage[] = [];
  private readonly subs = new Map<string, number>();
  private readonly seqs = new Map<string, number>();
  private readonly term = new Map<string, Set<TermListener>>();
  /** Approvals and answers the daemon has not confirmed yet, by item id. */
  private readonly decisions = new Map<string, Decision>();
  private inbox: Batched[] = [];
  private flushScheduled = false;
  /** The mods whose events this device takes (`mods.listen`): those whose web code listens. */
  private modsHeard: readonly string[] = [];
  /** Where a mod's event goes (lib/mod-runtime.ts). */
  modEvent: ((mod: string, name: string, data: unknown) => void) | undefined;

  start(transport: Transport): void {
    this.stop();
    this.transport = transport;
    isDemo.value = transport.demo;
    transport.start({
      message: (m) => this.onMessage(m),
      status: (status, detail) => {
        conn.value = { status, detail };
      },
    });
    document.addEventListener('visibilitychange', this.onVisibility);
  }

  stop(): void {
    document.removeEventListener('visibilitychange', this.onVisibility);
    this.transport?.stop();
    this.transport = null;
    for (const p of this.rpcs.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('Disconnected'));
    }
    this.rpcs.clear();
    this.outbox = [];
    this.subs.clear();
    this.seqs.clear();
    this.decisions.clear();
    batch(() => {
      conn.value = { status: 'idle' };
      sessions.value = [];
      sessionsLoaded.value = false;
      host.value = null;
    });
  }

  retryNow(): void {
    this.transport?.retryNow();
  }

  /** An image stored for a session, as a blob (see lib/images.ts for the cache). */
  image(sessionId: string, imageId: string, width?: number): Promise<Blob> {
    if (!this.transport) return Promise.reject(new Error('Not connected'));
    return this.transport.image(sessionId, imageId, width);
  }

  /** Sends now, or once connected. False when it did neither (see NOW_OR_NEVER). */
  send(msg: ClientMessage): boolean {
    if (this.transport?.send(msg)) return true;
    if (NOW_OR_NEVER.has(msg.t)) return false;
    this.outbox.push(msg);
    return true;
  }

  /**
   * Answers an approval or a question. The card shows the answer at once and the daemon
   * confirms it by sending the item with its new status. Until it has, the answer is
   * kept and sent again when the connection is back: the first may have gone into a
   * dead socket, and answering twice does no harm.
   */
  decide(msg: Decision): void {
    this.decisions.set(msg.itemId, msg);
    this.transport?.send(msg);
  }

  rpc<R extends RpcRequest>(req: R): Promise<RpcResults[R['t']]> {
    const id = uid('r');
    // A long one (a commit running its hooks) gets its own time, and the usual on top: a
    // linked computer's session is asked through this one, which may wait to reach it.
    const wait = (answerWithinMs(req) ?? 0) + RPC_TIMEOUT;
    return new Promise<RpcResults[R['t']]>((resolve, reject) => {
      const expire = (): void => {
        // Still going out (photos on a slow link): the host has had nothing to answer
        // yet. Its time starts when the bytes have left.
        if ((this.transport?.buffered() ?? 0) > 0) {
          pending.timer = window.setTimeout(expire, wait);
          return;
        }
        this.rpcs.delete(id);
        this.outbox = this.outbox.filter((m) => !('id' in m) || m.id !== id);
        reject(new Error('The host did not answer in time'));
      };
      const pending = { resolve, reject, timer: window.setTimeout(expire, wait) };
      this.rpcs.set(id, pending);
      this.send({ ...req, id });
    });
  }

  /** Takes the events of these mods from now on (and after each reconnect), and no others. */
  listenMods(mods: readonly string[]): void {
    const next = mods.toSorted();
    if (next.join('\n') === this.modsHeard.join('\n')) return;
    this.modsHeard = next;
    this.send({ t: 'mods.listen', mods: [...next] });
  }

  /** Ref-counted; returns the unsubscribe function. */
  subscribe(sessionId: string): () => void {
    const n = this.subs.get(sessionId) ?? 0;
    this.subs.set(sessionId, n + 1);
    if (n === 0 && !document.hidden) this.sendSub(sessionId);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const left = (this.subs.get(sessionId) ?? 1) - 1;
      if (left > 0) {
        this.subs.set(sessionId, left);
        return;
      }
      this.subs.delete(sessionId);
      // Terminals need a fresh snapshot when remounted; chats keep their state.
      if (this.term.has(sessionId)) this.seqs.delete(sessionId);
      this.send({ t: 'unsub', sessionId });
    };
  }

  onTerm(sessionId: string, l: TermListener): () => void {
    let set = this.term.get(sessionId);
    if (!set) {
      set = new Set();
      this.term.set(sessionId, set);
    }
    set.add(l);
    return () => {
      set.delete(l);
      if (set.size > 0) return;
      this.term.delete(sessionId);
      // The next terminal view starts empty, so it needs a full snapshot, not a replay.
      this.seqs.delete(sessionId);
    };
  }

  /** Optimistic send: the bubble appears immediately and settles on ack. */
  async sendChat(sessionId: string, text: string, attachments: Attachment[] = []): Promise<void> {
    const c = chatOf(sessionId);
    const images = attachments.map((a) => `data:${a.mediaType};base64,${a.data}`);
    const p: PendingSend = {
      localId: uid('local'),
      text,
      attachments,
      images,
      ts: Date.now(),
      status: 'sending',
    };
    c.pending.value = [...c.pending.value, p];
    await this.deliver(c, p);
  }

  /** The same message again, under the same key: if the first did arrive, nothing is sent twice. */
  retrySend(sessionId: string, localId: string): void {
    const c = chatOf(sessionId);
    const p = c.pending.value.find((x) => x.localId === localId);
    if (p) void this.deliver(c, p);
  }

  private async deliver(c: ChatState, { localId, text, attachments }: PendingSend): Promise<void> {
    const patch = (v: Partial<PendingSend>): void => {
      c.pending.value = c.pending.value.map((x) => (x.localId === localId ? { ...x, ...v } : x));
    };
    patch({ status: 'sending', error: undefined });
    // Upload progress: how much of the message the socket has handed to the network.
    let timer: number | undefined;
    if (attachments.length) {
      const total = attachments.reduce((n, a) => n + a.data.length, text.length + 200);
      patch({ progress: 0 });
      timer = window.setInterval(() => {
        const left = this.transport?.buffered() ?? 0;
        patch({ progress: Math.max(0, Math.min(1, 1 - left / total)) });
      }, 120);
    }
    try {
      const res = await this.rpc({
        t: 'chat.send',
        sessionId: c.sessionId,
        text,
        ...(attachments.length ? { attachments } : {}),
        key: localId,
      }).finally(() => clearInterval(timer));
      if (c.items.has(res.itemId)) c.pending.value = c.pending.value.filter((x) => x.localId !== localId);
      else patch({ awaitId: res.itemId });
    } catch (e) {
      patch({ status: 'failed', progress: undefined, error: e instanceof Error ? e.message : undefined });
    }
  }

  private sendSub(sessionId: string): void {
    const afterSeq = this.seqs.get(sessionId);
    this.send(afterSeq === undefined ? { t: 'sub', sessionId } : { t: 'sub', sessionId, afterSeq });
  }

  private onMessage(m: ServerMessage): void {
    switch (m.t) {
      case 'ready': {
        batch(() => {
          host.value = m.host;
          deviceId.value = m.deviceId;
          vapidKey.value = m.vapidPublicKey;
        });
        const out = this.outbox;
        this.outbox = [];
        // Subscriptions first so queued sends land in a subscribed session.
        if (!document.hidden) for (const id of this.subs.keys()) this.sendSub(id);
        for (const msg of out) this.send(msg);
        for (const d of this.decisions.values()) this.transport?.send(d);
        if (this.modsHeard.length > 0) this.send({ t: 'mods.listen', mods: [...this.modsHeard] });
        return;
      }
      case 'mods.event':
        this.modEvent?.(m.mod, m.name, m.data);
        return;
      case 'res': {
        const p = this.rpcs.get(m.id);
        if (!p) return;
        this.rpcs.delete(m.id);
        clearTimeout(p.timer);
        // `data` is the result the protocol's RpcResults assigns to this call; the daemon is the source of truth.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- rpc result typed by the protocol contract
        if (m.ok) p.resolve(m.data as never);
        else p.reject(new Error(m.error));
        return;
      }
      case 'term.snapshot':
        this.seqs.set(m.sessionId, m.seq);
        for (const l of this.term.get(m.sessionId) ?? []) l.snapshot(m.data, m.cols, m.rows);
        return;
      case 'term.data':
        if (!this.fresh(m.sessionId, m.seq)) return;
        for (const l of this.term.get(m.sessionId) ?? []) l.data(m.data);
        return;
      case 'term.exit':
        for (const l of this.term.get(m.sessionId) ?? []) l.exit(m.exitCode);
        return;
      case 'error':
      case 'pong':
        return;
      case 'mods': {
        // A mod came, went or failed: its agents and commands change with it.
        const h = host.peek();
        if (h) host.value = { ...h, mods: m.mods };
        this.rpc({ t: 'host.info' }).then(
          (next) => {
            host.value = next;
            return next;
          },
          () => undefined,
        );
        return;
      }
      case 'sessions':
      case 'sessions.update':
      case 'chat.snapshot':
      case 'chat.item':
      case 'chat.delta':
        this.inbox.push(m);
        this.scheduleFlush();
        return;
      default: {
        const never: never = m;
        return never;
      }
    }
  }

  /**
   * A hidden page watches nothing, so the daemon knows nobody is looking and notifies.
   * Back on screen, each session resumes after the last event seen.
   */
  private readonly onVisibility = (): void => {
    for (const id of this.subs.keys()) {
      if (document.hidden) this.send({ t: 'unsub', sessionId: id });
      else this.sendSub(id);
    }
  };

  /** The daemon's word on an item: an approval or question it no longer waits on has its answer. */
  private confirm(item: ChatItem): void {
    if (!isPendingAsk(item)) this.decisions.delete(item.id);
  }

  private fresh(sessionId: string, seq: number): boolean {
    const last = this.seqs.get(sessionId);
    if (last !== undefined && seq <= last) return false;
    this.seqs.set(sessionId, seq);
    return true;
  }

  private scheduleFlush(): void {
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    // Next frame, or a timer when WebKit holds frames back (hidden, Low Power Mode).
    soon(() => this.flush(), 50);
  }

  private flush(): void {
    this.flushScheduled = false;
    const msgs = this.inbox;
    this.inbox = [];
    batch(() => {
      for (const m of msgs) {
        switch (m.t) {
          case 'sessions':
            applySessions(m.sessions);
            sessionsLoaded.value = true;
            break;
          case 'sessions.update':
            applySessionUpdate(m.upsert ?? [], m.remove ?? []);
            break;
          case 'chat.snapshot':
            this.seqs.set(m.sessionId, m.seq);
            resetChat(m.sessionId, m.items);
            for (const item of m.items) this.confirm(item);
            break;
          case 'chat.item':
            if (!this.fresh(m.sessionId, m.seq)) break;
            upsertItem(m.sessionId, m.item);
            this.confirm(m.item);
            break;
          case 'chat.delta':
            if (this.fresh(m.sessionId, m.seq)) appendDelta(m.sessionId, m.itemId, m.text);
            break;
          default: {
            const never: never = m;
            void never;
          }
        }
      }
    });
  }
}

export const client = new Client();
