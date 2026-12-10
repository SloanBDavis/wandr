import { PROTOCOL_VERSION, type ClientMessage, type ServerMessage } from '@wandr/protocol';
import { isRecord, isString, parseJson } from './guards';
import type { Transport, TransportEvents, TransportStatus } from './transport';

/** Shape check at the wire boundary; the protocol package defines the members. */
function isServerMessage(v: unknown): v is ServerMessage {
  return isRecord(v) && isString(v.t);
}

const PING_EVERY = 15_000;
const DEAD_AFTER = 40_000;
const BACKOFF_MIN = 500;
const BACKOFF_MAX = 15_000;
const UNREACHABLE_AFTER = 5000;

export function wsUrl(): string {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}/ws`;
}

/**
 * WebSocket transport: authenticates with `hello`, keeps the link alive with
 * pings, and reconnects with jittered exponential backoff. Reconnects early
 * when the page becomes visible again or the network comes back.
 */
export class WsTransport implements Transport {
  readonly demo = false;
  private ws: WebSocket | null = null;
  private events: TransportEvents | null = null;
  private ready = false;
  private attempt = 0;
  private retryTimer: number | undefined;
  private pingTimer: number | undefined;
  private lastSeen = 0;
  private stopped = true;
  private everOpened = false;
  private unreachable = false;
  private reachTimer: number | undefined;

  constructor(
    private readonly token: string,
    private readonly url = wsUrl(),
  ) {}

  start(events: TransportEvents): void {
    this.events = events;
    this.stopped = false;
    addEventListener('online', this.onOnline);
    addEventListener('offline', this.onOffline);
    document.addEventListener('visibilitychange', this.onVisible);
    this.expectSoon();
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    removeEventListener('online', this.onOnline);
    removeEventListener('offline', this.onOffline);
    document.removeEventListener('visibilitychange', this.onVisible);
    clearTimeout(this.retryTimer);
    clearTimeout(this.reachTimer);
    clearInterval(this.pingTimer);
    this.ws?.close();
    this.ws = null;
  }

  send(msg: ClientMessage): boolean {
    if (!this.ws || !this.ready || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  buffered(): number {
    return this.ws?.bufferedAmount ?? 0;
  }

  /** `<img>` cannot send the bearer token, so images are fetched as blobs. */
  async image(sessionId: string, imageId: string, width?: number): Promise<Blob> {
    const q = width ? `?w=${Math.round(width)}` : '';
    const res = await fetch(
      `/api/sessions/${encodeURIComponent(sessionId)}/images/${encodeURIComponent(imageId)}${q}`,
      { headers: { authorization: `Bearer ${this.token}` } },
    );
    if (!res.ok) throw new Error(`Image not available (${res.status})`);
    return res.blob();
  }

  retryNow(): void {
    if (this.stopped) return;
    if (this.ws && this.ws.readyState <= WebSocket.OPEN && this.ready) return;
    clearTimeout(this.retryTimer);
    this.attempt = 0;
    this.expectSoon();
    this.connect();
  }

  /** What not being connected is called right now. */
  private away(): TransportStatus {
    if (!navigator.onLine) return 'offline';
    if (this.everOpened) return 'reconnecting';
    return this.unreachable ? 'unreachable' : 'connecting';
  }

  /** A first connection that takes more than a few seconds is called what it is, while the attempts go on. */
  private expectSoon(): void {
    clearTimeout(this.reachTimer);
    this.unreachable = false;
    this.reachTimer = window.setTimeout(() => {
      if (this.ready || this.everOpened || this.stopped) return;
      this.unreachable = true;
      this.events?.status(this.away());
    }, UNREACHABLE_AFTER);
  }

  private connect(): void {
    if (this.stopped) return;
    this.ws?.close();
    this.ready = false;
    this.events?.status(this.away());
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url);
    } catch {
      this.scheduleRetry();
      return;
    }
    this.ws = ws;
    ws.addEventListener('open', () => {
      ws.send(
        JSON.stringify({
          t: 'hello',
          v: PROTOCOL_VERSION,
          token: this.token,
          // After the first list, only what changed in it (client.ts).
          sessionUpdates: true,
        } satisfies ClientMessage),
      );
      this.lastSeen = Date.now();
    });
    ws.addEventListener('message', (ev: MessageEvent<unknown>) => {
      if (ws !== this.ws) return;
      this.lastSeen = Date.now();
      const msg = typeof ev.data === 'string' ? parseJson(ev.data) : undefined;
      if (!isServerMessage(msg)) return;
      if (msg.t === 'pong') return;
      if (msg.t === 'ready') {
        this.ready = true;
        this.everOpened = true;
        this.attempt = 0;
        this.startPing();
        this.events?.status('open');
      }
      if (msg.t === 'error' && msg.code === 'unauthorized') {
        this.stopped = true;
        this.events?.status('unauthorized', msg.message);
      }
      // This copy of the app is older than the computer's wandr: trying again cannot help, a reload does.
      if (msg.t === 'error' && msg.code === 'version') {
        this.stopped = true;
        this.events?.status('outdated');
      }
      this.events?.message(msg);
    });
    ws.addEventListener('close', () => {
      if (ws !== this.ws) return;
      this.ready = false;
      clearInterval(this.pingTimer);
      if (!this.stopped) this.scheduleRetry();
    });
    ws.addEventListener('error', () => ws.close());
  }

  private startPing(): void {
    clearInterval(this.pingTimer);
    this.pingTimer = window.setInterval(() => {
      if (Date.now() - this.lastSeen > DEAD_AFTER) {
        this.ws?.close();
        return;
      }
      this.send({ t: 'ping' });
    }, PING_EVERY);
  }

  private scheduleRetry(): void {
    clearTimeout(this.retryTimer);
    this.events?.status(this.away());
    // Without a network a timer has nothing to try: `online`, coming back to the page or
    // Retry tries again (wandr on this same computer answers without one).
    if (!navigator.onLine) return;
    const base = Math.min(BACKOFF_MAX, BACKOFF_MIN * 2 ** this.attempt);
    this.attempt++;
    const delay = base / 2 + Math.random() * (base / 2);
    this.retryTimer = window.setTimeout(() => this.connect(), delay);
  }

  private readonly onOnline = (): void => this.retryNow();
  private readonly onOffline = (): void => this.events?.status('offline');
  private readonly onVisible = (): void => {
    if (document.visibilityState !== 'visible') return;
    // iOS freezes sockets in the background; check liveness immediately.
    if (this.ready && Date.now() - this.lastSeen > PING_EVERY) {
      const probe = Date.now();
      this.send({ t: 'ping' });
      window.setTimeout(() => {
        if (this.lastSeen < probe) this.ws?.close();
      }, 4000);
    }
    if (!this.ready) this.retryNow();
  };
}
