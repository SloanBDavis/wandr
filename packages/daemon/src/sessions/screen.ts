/**
 * Main-thread side of the screen worker: one shared worker, one handle per
 * terminal session.
 */
import { SCREEN_WORKER_URL } from '../config.ts';
import { log } from '../log.ts';
import { isScreenEvent, type ScreenEvent, type ScreenReply, type ScreenRequest } from '../screen-protocol.ts';

/**
 * Safety valve for endless floods (`yes`): the PTY cannot be paused, so when
 * the worker falls this far behind we stop feeding it and keep only the most
 * recent output, which is what determines the screen anyway.
 */
const BACKLOG_HIGH = 16_000_000;
const BACKLOG_LOW = 1_000_000;
const DROP_TAIL = 256_000;

/** Ends any escape sequence the screen was in the middle of when output was skipped. */
const CANCEL = '\x18';

/** A terminal's screen + scrollback, serialized, and the size it is laid out for. */
export interface ScreenSnapshot {
  cols: number;
  rows: number;
  data: string;
}

/**
 * The last DROP_TAIL or so characters of `data`, starting where no escape
 * sequence (a color, a cursor move, a title) can be cut in half: after a line
 * break, else at the start of a sequence, else at least not inside a character.
 */
function keepTail(data: string): string {
  if (data.length <= DROP_TAIL) return data;
  const from = data.length - DROP_TAIL;
  const nl = data.indexOf('\n', from);
  if (nl !== -1) return data.slice(nl + 1);
  // An ESC followed by `\` ends a string sequence rather than starting one.
  for (let i = data.indexOf('\x1b', from); i !== -1; i = data.indexOf('\x1b', i + 1)) {
    if (data[i + 1] !== '\\') return data.slice(i);
  }
  const code = data.charCodeAt(from);
  return data.slice(code >= 0xdc00 && code <= 0xdfff ? from + 1 : from);
}

export class ScreenHandle {
  private backlog = 0;
  private dropping = false;
  private tail = '';

  constructor(
    private readonly host: ScreenWorker,
    readonly id: string,
    readonly onTitle: (title: string) => void,
  ) {}

  write(data: string): void {
    if (this.dropping) {
      this.tail = keepTail(this.tail + data);
      return;
    }
    if (this.backlog > BACKLOG_HIGH) {
      log.debug(`screen ${this.id} is behind by ${this.backlog} chars; skipping ahead`);
      this.dropping = true;
      this.tail = keepTail(data);
      return;
    }
    this.backlog += data.length;
    this.host.post({ op: 'write', id: this.id, data });
  }

  /** @internal */
  acked(chars: number): void {
    this.backlog -= chars;
    if (this.dropping && this.backlog < BACKLOG_LOW) {
      this.dropping = false;
      const tail = this.tail;
      this.tail = '';
      // The last chunk fed before the gap may have ended inside a sequence.
      this.write(CANCEL + tail);
    }
  }

  resize(cols: number, rows: number): void {
    this.host.post({ op: 'resize', id: this.id, cols, rows });
  }

  /** Serialized screen + scrollback, reflecting everything written so far; none once the worker is gone. */
  async snapshot(): Promise<ScreenSnapshot | undefined> {
    const ev = await this.host.request((req) => ({ op: 'snapshot', id: this.id, req }));
    return ev?.op === 'screen' ? { cols: ev.cols, rows: ev.rows, data: ev.data } : undefined;
  }

  async preview(): Promise<string> {
    const ev = await this.host.request((req) => ({ op: 'preview', id: this.id, req }));
    return ev?.op === 'reply' ? ev.text : '';
  }

  /** Forget the scrollback and what is above the cursor's line, after everything written so far. */
  clear(): void {
    this.host.post({ op: 'clear', id: this.id });
  }

  close(): void {
    this.host.post({ op: 'close', id: this.id });
    this.host.forget(this.id);
  }
}

export class ScreenWorker {
  private static instance: ScreenWorker | undefined;
  private readonly worker: Worker;
  private readonly handles = new Map<string, ScreenHandle>();
  private readonly replies = new Map<number, (ev: ScreenReply | undefined) => void>();
  private nextReq = 0;
  private dead = false;

  private constructor() {
    this.worker = new Worker(SCREEN_WORKER_URL);
    this.worker.addEventListener('message', (e: MessageEvent<unknown>) => {
      if (isScreenEvent(e.data)) this.onEvent(e.data);
    });
    this.worker.addEventListener('error', (e) => {
      log.error(`screen worker crashed: ${e.message}; terminal snapshots are unavailable`);
      this.dead = true;
      for (const resolve of this.replies.values()) resolve(undefined);
      this.replies.clear();
    });
  }

  /** The shared worker, started on first use (or early, to warm it). */
  static shared(): ScreenWorker {
    ScreenWorker.instance ??= new ScreenWorker();
    return ScreenWorker.instance;
  }

  open(id: string, cols: number, rows: number, onTitle: (title: string) => void): ScreenHandle {
    const handle = new ScreenHandle(this, id, onTitle);
    this.handles.set(id, handle);
    this.post({ op: 'open', id, cols, rows });
    return handle;
  }

  /** @internal */
  post(msg: ScreenRequest): void {
    // The empty transfer list is explicit: worker messages have no target origin.
    if (!this.dead) this.worker.postMessage(msg, []);
  }

  /** @internal Resolves with the worker's answer, or undefined once the worker is gone. */
  request(build: (req: number) => ScreenRequest): Promise<ScreenReply | undefined> {
    if (this.dead) return Promise.resolve(undefined);
    this.nextReq += 1;
    const req = this.nextReq;
    const { promise, resolve } = Promise.withResolvers<ScreenReply | undefined>();
    this.replies.set(req, resolve);
    this.post(build(req));
    return promise;
  }

  /** @internal */
  forget(id: string): void {
    this.handles.delete(id);
  }

  private onEvent(ev: ScreenEvent): void {
    switch (ev.op) {
      case 'ack':
        this.handles.get(ev.id)?.acked(ev.chars);
        return;
      case 'title':
        this.handles.get(ev.id)?.onTitle(ev.title);
        return;
      case 'reply':
      case 'screen': {
        const resolve = this.replies.get(ev.req);
        this.replies.delete(ev.req);
        resolve?.(ev);
        return;
      }
    }
  }

  terminate(): void {
    this.dead = true;
    this.worker.terminate();
  }
}
