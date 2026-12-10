import { signal, type Signal } from '@preact/signals';
import type { Attachment, ChatItem, HostInfo, SessionInfo, ToolDetail } from '@wandr/protocol';
import type { TransportStatus } from './transport';

/**
 * App state as signals. Each chat item lives in its own signal, so a
 * streaming delta re-renders exactly one item, never the whole transcript.
 */

export interface ConnState {
  status: TransportStatus | 'idle';
  detail?: string;
}

export const conn = signal<ConnState>({ status: 'idle' });
export const host = signal<HostInfo | null>(null);
export const deviceId = signal<string | null>(null);
export const vapidKey = signal<string | undefined>(undefined);
export const sessions = signal<SessionInfo[]>([]);
export const sessionsLoaded = signal(false);
export const isDemo = signal(false);

export interface PendingSend {
  /** Also the `key` it is sent with: sent again (Retry), the host still takes it once. */
  localId: string;
  text: string;
  /** What goes with it, as sent (a retry sends the same files under the same names). */
  attachments: Attachment[];
  images: string[]; // object/data URLs for preview
  ts: number;
  status: 'sending' | 'failed';
  /** Server item id, once the daemon acknowledged the send. */
  awaitId?: string;
  /** 0..1 while photos upload. */
  progress?: number;
  /** Why the host refused it (e.g. a photo it cannot take). */
  error?: string;
}

export interface ChatState {
  sessionId: string;
  /** Top-level item ids in transcript order (sub-agent children excluded). */
  ids: Signal<string[]>;
  items: Map<string, Signal<ChatItem>>;
  kinds: Map<string, ChatItem['kind']>;
  /** Task tool id -> ids of its nested calls. */
  children: Map<string, Signal<string[]>>;
  /** Ids of permission/question items that are pending. */
  asks: Signal<string[]>;
  loaded: Signal<boolean>;
  pending: Signal<PendingSend[]>;
}

const chats = new Map<string, ChatState>();

export function chatOf(sessionId: string): ChatState {
  let c = chats.get(sessionId);
  if (!c) {
    c = {
      sessionId,
      ids: signal([]),
      items: new Map(),
      kinds: new Map(),
      children: new Map(),
      asks: signal([]),
      loaded: signal(false),
      pending: signal([]),
    };
    chats.set(sessionId, c);
  }
  return c;
}

/**
 * The latest version of the document the agent wrote at `path` (a tool item with a
 * `document` detail), in any chat this phone has open: what a link to it opens.
 */
export function findDocument(path: string): Extract<ToolDetail, { type: 'document' }> | undefined {
  let found: { ts: number; detail: Extract<ToolDetail, { type: 'document' }> } | undefined;
  for (const c of chats.values()) {
    for (const s of c.items.values()) {
      const t = s.peek();
      if (t.kind !== 'tool' || t.detail?.type !== 'document' || t.detail.path !== path) continue;
      if (t.detail.text !== undefined && (found === undefined || t.ts >= found.ts))
        found = { ts: t.ts, detail: t.detail };
    }
  }
  return found?.detail;
}

export function dropChat(sessionId: string): void {
  chats.delete(sessionId);
}

export function childrenOf(c: ChatState, parentId: string): Signal<string[]> {
  let s = c.children.get(parentId);
  if (!s) {
    s = signal([]);
    c.children.set(parentId, s);
  }
  return s;
}

export function isPendingAsk(item: ChatItem): boolean {
  return (item.kind === 'permission' || item.kind === 'question') && item.status === 'pending';
}

function syncAsk(c: ChatState, item: ChatItem): void {
  if (item.kind !== 'permission' && item.kind !== 'question') return;
  const has = c.asks.value.includes(item.id);
  const want = isPendingAsk(item);
  if (want && !has) c.asks.value = [...c.asks.value, item.id];
  else if (!want && has) c.asks.value = c.asks.value.filter((x) => x !== item.id);
}

/**
 * The host has the message, in the transcript or in the queue (shown above the message
 * box): its optimistic bubble goes. Known by its id once the host has acknowledged the
 * send; before that (or when the acknowledgement was lost and the bubble says "Not
 * sent") it is the oldest unacknowledged one with the same text, as a message does not
 * carry the key it was sent with.
 */
function settlePending(c: ChatState, m: { id: string; text: string }): void {
  const p = c.pending.value;
  const sent =
    p.find((x) => x.awaitId === m.id) ?? p.find((x) => x.awaitId === undefined && x.text === m.text);
  if (sent) c.pending.value = p.filter((x) => x !== sent);
}

/** The card an item is shown inside: a sub-agent's calls and messages go under its Task. */
function parentOf(item: ChatItem): string | undefined {
  return (item.kind === 'tool' || item.kind === 'text' || item.kind === 'thinking') && item.parentId
    ? item.parentId
    : undefined;
}

export function resetChat(sessionId: string, items: ChatItem[]): void {
  const c = chatOf(sessionId);
  c.items.clear();
  c.kinds.clear();
  c.children.clear();
  const top: string[] = [];
  const asks: string[] = [];
  for (const item of items) {
    c.items.set(item.id, signal(item));
    c.kinds.set(item.id, item.kind);
    const parent = parentOf(item);
    if (parent) {
      const ch = childrenOf(c, parent);
      ch.value = [...ch.value, item.id];
    } else top.push(item.id);
    if (isPendingAsk(item)) asks.push(item.id);
  }
  c.ids.value = top;
  c.asks.value = asks;
  c.loaded.value = true;
  const known = new Set(items.map((i) => i.id));
  c.pending.value = c.pending.value.filter((p) => !(p.awaitId && known.has(p.awaitId)));
}

export function upsertItem(sessionId: string, item: ChatItem): void {
  const c = chatOf(sessionId);
  const existing = c.items.get(item.id);
  if (existing) {
    const before = existing.value;
    existing.value = item;
    // A tool row can be nested later (ACP: under the question card that stands for it).
    const from = parentOf(before);
    const to = parentOf(item);
    if (from !== to) {
      if (from === undefined) c.ids.value = c.ids.value.filter((x) => x !== item.id);
      else {
        const old = childrenOf(c, from);
        old.value = old.value.filter((x) => x !== item.id);
      }
      if (to === undefined) c.ids.value = [...c.ids.value, item.id];
      else {
        const ch = childrenOf(c, to);
        ch.value = [...ch.value, item.id];
      }
    }
  } else {
    c.items.set(item.id, signal(item));
    c.kinds.set(item.id, item.kind);
    const parent = parentOf(item);
    if (parent) {
      const ch = childrenOf(c, parent);
      ch.value = [...ch.value, item.id];
    } else {
      c.ids.value = [...c.ids.value, item.id];
    }
    if (item.kind === 'user') settlePending(c, item);
  }
  syncAsk(c, item);
}

export function appendDelta(sessionId: string, itemId: string, text: string): void {
  const s = chatOf(sessionId).items.get(itemId);
  if (!s) return;
  const item = s.value;
  if (item.kind === 'text' || item.kind === 'thinking') s.value = { ...item, text: item.text + text };
}

/**
 * Sessions this phone just created, by id and time. A `sessions` push sent
 * before the create (e.g. right after a reconnect) can be applied after it;
 * it must not drop the new chat out from under the user for a moment.
 */
const justCreated = new Map<string, SessionInfo>();

export function rememberCreated(s: SessionInfo): void {
  justCreated.set(s.id, s);
  if (!sessions.peek().some((x) => x.id === s.id)) sessions.value = [s, ...sessions.peek()];
}

/** The daemon's list, plus any just-created session it does not list yet (for 15 s). */
export function applySessions(list: SessionInfo[]): void {
  const now = Date.now();
  const extra: SessionInfo[] = [];
  for (const [id, s] of justCreated) {
    if (list.some((x) => x.id === id) || now - s.createdAt > 15_000) justCreated.delete(id);
    else extra.push(s);
  }
  const before = queuedIds();
  sessions.value = extra.length ? [...extra, ...list] : list;
  settleQueued(before, list);
}

/**
 * What changed in the daemon's list since the last (`sessions.update`): sessions new or
 * changed, whole, and the ids of those that are gone. Newest activity first, as the daemon sorts it.
 */
export function applySessionUpdate(upsert: SessionInfo[], remove: string[]): void {
  const changed = new Map(upsert.map((s) => [s.id, s]));
  const gone = new Set(remove);
  for (const id of [...changed.keys(), ...gone]) justCreated.delete(id);
  const before = queuedIds();
  const kept = sessions.peek().filter((s) => !changed.has(s.id) && !gone.has(s.id));
  sessions.value = [...upsert, ...kept].toSorted((a, b) => b.updatedAt - a.updatedAt);
  settleQueued(before, upsert);
}

/** The ids of the messages queued in the sessions as they are now. */
function queuedIds(): Set<string> {
  return new Set(sessions.peek().flatMap((s) => (s.queued ?? []).map((m) => m.id)));
}

/** A message that joined a queue is with the host (see settlePending). */
function settleQueued(before: Set<string>, list: SessionInfo[]): void {
  for (const s of list) {
    const c = chats.get(s.id);
    if (c) for (const m of s.queued ?? []) if (!before.has(m.id)) settlePending(c, m);
  }
}

export function sessionById(id: string): SessionInfo | undefined {
  return sessions.value.find((s) => s.id === id);
}

/**
 * Messages wait for the user: a turn was stopped or failed (or the computer
 * restarted), and they stay until the user sends them.
 */
export function queueHeld(s: SessionInfo): boolean {
  if ((s.queued?.length ?? 0) === 0) return false;
  // Older daemons do not say: theirs waited whenever no turn ran.
  return s.queueHeld ?? (s.status !== 'running' && s.status !== 'waiting');
}

/** Local view of a message taken out of the queue, until the daemon's session list agrees. */
export function unqueueLocally(sessionId: string, itemId: string): void {
  const queued = sessionById(sessionId)?.queued?.filter((m) => m.id !== itemId) ?? [];
  // oxlint-disable-next-line oxc/no-map-spread -- a signal's value is replaced, never changed in place
  sessions.value = sessions.value.map((s) => (s.id === sessionId ? { ...s, queued } : s));
}
