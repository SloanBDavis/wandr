/**
 * A browser panel: a web page as a session of its own (kind `browser`), so it
 * is listed, tiled and opened again like a chat or a terminal. The daemon keeps
 * its address (and, from the Mac app, the page's title); this screen shows the page.
 *
 * - In the Mac app, the page is a real browser: a native web view the app lays
 *   over this panel's placeholder (lib/native-browser.ts). It loads any site,
 *   with its own history, logins and downloads. It steps aside (a snapshot in its
 *   place) while a menu, sheet or toast of this page is over it.
 * - Elsewhere (a phone, a browser), a server on this computer (`localhost:5173`, or
 *   just `5173`) loads through the daemon's preview proxy, on the previews' own
 *   origin and with a ticket of this device's, so it works from a phone too. Any
 *   other site loads in a frame when it allows that (the daemon asks it first,
 *   `browser.check`); one that refuses gets a short note and a way to open it in
 *   the real browser.
 *
 * In a frame, back and forward walk the addresses this panel went to (typed, or
 * reported by a local page as it moves): a frame's own history is the page's, and
 * going back in it could take this app's page back too.
 */
import type { JSX, TargetedKeyboardEvent, TargetedMouseEvent } from 'preact';
import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { PreviewServer, SessionInfo } from '@wandr/protocol';
import '../styles/browser.css';
import { archiveSession, deleteSession, renameSession } from '../lib/actions';
import { registerBrowser } from '../lib/browser-controls';
import { client } from '../lib/client';
import { isRecord, isString } from '../lib/guards';
import {
  hasNativeBrowser,
  listenNative,
  native,
  rectOf,
  type NativeEvent,
  type PageState,
} from '../lib/native-browser';
import { focusPane, isFocusedPane } from '../lib/nav';
import { conn, host, isDemo, sessionById, sessions } from '../lib/state';
import { load, save } from '../lib/storage';
import { copyText, haptic, soon } from '../lib/util';
import { PaneContext, drawerOpen, sessionDragging, usePaneButtons, wide } from '../ui/drawer';
import { Icon, type IconName } from '../ui/icons';
import { layerShown, openMenu, toast, toastShown } from '../ui/overlay';

const LOCAL_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\])$/i;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/** Where an address is shown from: a server on this computer (through the proxy), or the web. */
type Target = { kind: 'local'; port: number; path: string } | { kind: 'web'; url: string };

/**
 * What was typed, as an address: a port (`5173`, `:5173`), a local server
 * (`localhost:3000/x`), or a site (`https://…`, `example.com`). Null when it is
 * none of these.
 */
export function parseAddress(typed: string): string | null {
  const t = typed.trim();
  if (t === '' || /\s/.test(t)) return null;
  const port = /^:?(\d{1,5})(\/\S*)?$/.exec(t);
  if (port) {
    const n = Number(port[1]);
    return n >= 1 && n <= 65535 ? `http://localhost:${n}${port[2] ?? '/'}` : null;
  }
  const schemed = /^[a-z][a-z0-9+.-]*:\/\//i.test(t);
  const bare = t.split(/[/:?#]/)[0] ?? '';
  // A local server or an IP address is plain http; a site is https unless it says otherwise.
  const guess = LOCAL_HOST.test(bare) || IPV4.test(bare) || t.startsWith('[') ? 'http' : 'https';
  let u: URL;
  try {
    u = new URL(schemed ? t : `${guess}://${t}`);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (!LOCAL_HOST.test(u.hostname) && !u.hostname.includes('.')) return null;
  return u.href;
}

function targetOf(url: string): Target {
  const u = new URL(url);
  if (u.protocol === 'http:' && LOCAL_HOST.test(u.hostname))
    return { kind: 'local', port: Number(u.port || 80), path: `${u.pathname}${u.search}${u.hash}` };
  return { kind: 'web', url: u.href };
}

/** The host (with its port) an address is on: what the bar shows while it is not being edited. */
function siteOf(url: string): string {
  try {
    return new URL(url).host.replace(/^www\./, '');
  } catch {
    return url;
  }
}

/** An address as a list shows it: without the scheme, and without a lone trailing slash. */
function shown(url: string): string {
  return url.replace(/^https?:\/\//, '').replace(/^([^/]+)\/$/, '$1');
}

/** The app's address inside a preview's prefix (`/about?x=1`), or undefined when it is elsewhere. */
function inside(where: string, prefix: string): string | undefined {
  const u = new URL(where, 'http://x');
  const p = u.pathname;
  const rest = p === prefix ? '/' : p.startsWith(`${prefix}/`) ? p.slice(prefix.length) : undefined;
  return rest === undefined ? undefined : `${rest}${u.search}${u.hash}`;
}

/**
 * A preview frame works only on this page's site (the same host on another
 * port): its cookie is SameSite=Strict. The demo's page is a data: URL.
 */
function framable(url: string): boolean {
  const u = new URL(url, location.href);
  return u.protocol === 'data:' || u.hostname === location.hostname;
}

/** This page is served from this computer itself: its local servers can be opened as they are. */
const onThisComputer = (): boolean => LOCAL_HOST.test(location.hostname);

/** The Mac app runs wandr on this Mac: a browser view opens local servers directly. */
const serversHere = (): boolean => window['__wandrLocal'] === true || onThisComputer();

// ------------------------------------------------------------ addresses

/** The addresses a panel went to, for back and forward in a frame. Kept while the app is open. */
interface Trail {
  list: string[];
  at: number;
}
const trails = new Map<string, Trail>();

function trailOf(id: string, start: string | undefined): Trail {
  return trails.get(id) ?? { list: start === undefined ? [] : [start], at: start === undefined ? -1 : 0 };
}

const RECENT = 'pc.browserRecent';
const isList = (v: unknown): v is string[] => Array.isArray(v) && v.every(isString);

/** An address visited on this device, for a new panel's suggestions. */
function remember(url: string): void {
  save(RECENT, [url, ...load(RECENT, [], isList).filter((u) => u !== url)].slice(0, 12));
}

/** Where to go from a new panel: addresses visited here, then other browsers' addresses. */
function recentAddresses(not: string): string[] {
  const all = [
    ...load(RECENT, [], isList),
    ...sessions.value
      .filter((s) => s.kind === 'browser' && s.id !== not && s.url !== undefined)
      .toSorted((a, b) => b.updatedAt - a.updatedAt)
      .map((s) => s.url ?? ''),
  ];
  return [...new Set(all)].filter((u) => u !== '' && targetOf(u).kind === 'web').slice(0, 6);
}

type View =
  | { state: 'blank' }
  | { state: 'loading' }
  | { state: 'frame'; src: string; local: boolean }
  /** A browser view of the Mac app: `n` counts the loads asked of it (the first one attaches it). */
  | { state: 'native'; src: string; n: number }
  | { state: 'refused' | 'unreachable' | 'insecure' | 'outside' | 'elsewhere' }
  | { state: 'error'; message: string };

// ------------------------------------------------------------ parts

/** A sandboxed frame: scripts run on the page's own origin, which reaches nothing of this one. */
function Frame({
  src,
  title,
  frameRef,
  onLoad,
}: {
  src: string;
  title: string;
  frameRef: { current: HTMLIFrameElement | null };
  onLoad: () => void;
}): JSX.Element {
  return (
    <iframe
      ref={frameRef}
      src={src}
      class="browser-frame"
      title={title}
      data-testid="browser-frame"
      allow="clipboard-write; fullscreen"
      referrerpolicy="strict-origin-when-cross-origin"
      // Without allow-top-navigation it cannot take this page away. allow-same-origin keeps
      // its own origin (never this page's), and its cookies with it.
      // oxlint-disable-next-line react/iframe-missing-sandbox -- the frame is another origin: scripts and same-origin together reach nothing of this page
      sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads allow-pointer-lock"
      onLoad={onLoad}
    />
  );
}

/** Whatever of this page is drawn over `el` now: a native view there would hide it. */
function useCovered(el: { current: HTMLElement | null }): boolean {
  const layer = layerShown.value;
  const drawer = drawerOpen.value && !wide.value;
  const dragging = sessionDragging.value;
  const toasting = toastShown.value;
  const [toastOver, setToastOver] = useState(false);
  useEffect(() => {
    if (!toasting) {
      setToastOver(false);
      return undefined;
    }
    // Once it is drawn: whether it is over this panel.
    const f = requestAnimationFrame(() => {
      const t = document.querySelector('[data-testid="toast"]')?.getBoundingClientRect();
      const b = el.current?.getBoundingClientRect();
      setToastOver(
        t !== undefined &&
          b !== undefined &&
          t.left < b.right &&
          t.right > b.left &&
          t.top < b.bottom &&
          t.bottom > b.top,
      );
    });
    return () => cancelAnimationFrame(f);
  }, [toasting, el]);
  return layer || drawer || dragging || (toasting && toastOver);
}

/**
 * The place of a browser view of the Mac app: the app lays the view over it and
 * moves it with it (a tile resized, the sidebar moved, the window resized). While
 * something of this page is over it, the view is hidden and a picture of it shows here.
 */
function NativePage({
  id,
  src,
  n,
  hidden,
  onEvent,
  claim,
  children,
}: {
  id: string;
  src: string;
  n: number;
  /** Not shown whatever covers it (a page that failed: the note is here instead). */
  hidden: boolean;
  onEvent: (e: NativeEvent) => void;
  /** Whether the page asked for takes the keyboard (asked for from the address or the start page). */
  claim: () => boolean;
  children?: JSX.Element | false;
}): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  const covered = useCovered(ref);
  const visible = !covered && !hidden;
  const [snap, setSnap] = useState<string | null>(null);
  const visibleRef = useRef(visible);
  const eventRef = useRef(onEvent);
  const claimRef = useRef(claim);
  const srcRef = useRef(src);
  const rectRef = useRef<ReturnType<typeof rectOf> | null>(null);
  useLayoutEffect(() => {
    eventRef.current = onEvent;
    claimRef.current = claim;
    srcRef.current = src;
  });

  // The view: made with the placeholder, moved with it, destroyed with it.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const off = listenNative(id, (e) => eventRef.current(e));
    let last = rectOf(el);
    rectRef.current = last;
    void native('attach', { id, url: srcRef.current, rect: last, visible: visibleRef.current });
    if (claimRef.current()) void native('focus', { id });
    const sync = (): void => {
      const r = rectOf(el);
      if (r.x === last.x && r.y === last.y && r.width === last.width && r.height === last.height) return;
      last = r;
      rectRef.current = r;
      void native('frame', { id, rect: r, visible: visibleRef.current });
    };
    // A size change (a tile's line dragged, the window resized) is followed frame by frame for
    // a moment, so a move that comes with it (a transition) is followed too.
    let until = 0;
    let frame = 0;
    const follow = (): void => {
      sync();
      frame = performance.now() < until ? requestAnimationFrame(follow) : 0;
    };
    const kick = (): void => {
      sync();
      until = performance.now() + 600;
      if (frame === 0) frame = requestAnimationFrame(follow);
    };
    const ro = new ResizeObserver(kick);
    ro.observe(el);
    addEventListener('resize', kick);
    // Anything else that moves it (a tile closed beside it): caught soon.
    const poll = setInterval(sync, 400);
    return () => {
      off();
      ro.disconnect();
      removeEventListener('resize', kick);
      clearInterval(poll);
      cancelAnimationFrame(frame);
      void native('detach', { id });
    };
  }, [id]);

  // Another page asked for (typed, or the address moved on elsewhere).
  const firstRef = useRef(true);
  useEffect(() => {
    if (firstRef.current) {
      firstRef.current = false;
      return;
    }
    void native('navigate', { id, url: srcRef.current });
    if (claimRef.current()) void native('focus', { id });
  }, [id, n]);

  // Covered: a picture of the page takes its place, then the view hides. Uncovered: back.
  useEffect(() => {
    if (visible === visibleRef.current) return undefined;
    const rect = (): ReturnType<typeof rectOf> | null =>
      ref.current ? rectOf(ref.current) : rectRef.current;
    if (visible) {
      visibleRef.current = true;
      void native('frame', { id, rect: rect(), visible: true });
      // The view is drawn over it again before the picture goes.
      const t = setTimeout(() => setSnap(null), 120);
      return () => clearTimeout(t);
    }
    const state = { hidden: false, cancelled: false };
    const hide = (): void => {
      if (state.hidden || state.cancelled) return;
      state.hidden = true;
      visibleRef.current = false;
      void native('frame', { id, rect: rect(), visible: false });
    };
    const picture = async (): Promise<void> => {
      const url = await native('snapshot', { id });
      if (typeof url !== 'string' || !url.startsWith('data:image/')) return hide();
      const img = new Image();
      img.src = url;
      await img.decode().catch(() => undefined);
      if (state.cancelled) return;
      setSnap(url);
      requestAnimationFrame(() => requestAnimationFrame(hide));
    };
    // Never long under the view: what covers it must be seen and reached.
    const late = setTimeout(hide, 200);
    if (hidden) hide();
    else void picture();
    return () => {
      clearTimeout(late);
      // Uncovered before it was hidden: it stays.
      state.cancelled = true;
    };
  }, [visible, hidden, id]);

  return (
    <div
      ref={ref}
      class="browser-native"
      data-testid="browser-native"
      data-visible={visible}
      data-session-id={id}
    >
      {snap !== null && !hidden && <img class="browser-snap" src={snap} alt="" data-testid="browser-snap" />}
      {children}
    </div>
  );
}

/** The page loading: a thin line along the bar's bottom edge. */
function Progress({
  loading,
  value,
  slow,
}: {
  loading: boolean;
  value: number;
  /** A frame, which says nothing of its progress: the line creeps on. */
  slow: boolean;
}): JSX.Element {
  const [run, setRun] = useState(0);
  const wasRef = useRef(loading);
  useLayoutEffect(() => {
    if (loading && !wasRef.current) setRun((r) => r + 1);
    wasRef.current = loading;
  }, [loading]);
  return (
    <div
      key={run}
      class={`browser-progress ${loading ? 'on' : ''} ${slow ? 'slow' : ''}`}
      style={{ '--p': String(loading ? Math.max(0.08, value) : 1) }}
      data-testid="browser-progress"
      data-loading={loading}
      aria-hidden="true"
    />
  );
}

/** A page that is not shown here, said in a line, with the way to see it. */
function Notice({
  testid,
  title,
  text,
  children,
}: {
  testid: string;
  title: string;
  text?: string;
  children?: JSX.Element | (JSX.Element | false)[] | false;
}): JSX.Element {
  return (
    <output class="browser-notice" data-testid={testid}>
      <p class="browser-notice-title">{title}</p>
      {text !== undefined && <p class="browser-notice-text">{text}</p>}
      <div class="browser-notice-actions">{children}</div>
    </output>
  );
}

/** A small button of a notice or the start page. */
function Pill({
  label,
  icon,
  primary = false,
  testid,
  onClick,
}: {
  label: string;
  icon?: IconName;
  primary?: boolean;
  testid: string;
  onClick: () => void;
}): JSX.Element {
  return (
    <button
      type="button"
      class={`browser-pill ${primary ? 'primary' : ''}`}
      data-testid={testid}
      onClick={onClick}
    >
      {label}
      {icon && <Icon name={icon} size={13} stroke={2.2} />}
    </button>
  );
}

/** A new panel: the servers running on this computer now, and addresses visited lately. */
function Start({
  go,
  machine,
  sessionId,
}: {
  go: (url: string) => void;
  machine?: string;
  sessionId: string;
}): JSX.Element {
  const [servers, setServers] = useState<PreviewServer[]>([]);
  const online = conn.value.status === 'open';
  useEffect(() => {
    if (!online || machine !== undefined) return undefined;
    let alive = true;
    const ask = async (): Promise<void> => {
      try {
        const list = await client.rpc({ t: 'preview.list' });
        if (alive) setServers(list.toSorted((a, b) => a.port - b.port));
      } catch {
        // An older wandr, or the connection went: no suggestions.
      }
    };
    void ask();
    // A server started meanwhile shows up.
    const every = setInterval(() => void ask(), 3000);
    return () => {
      alive = false;
      clearInterval(every);
    };
  }, [online, machine]);
  const recent = recentAddresses(sessionId);
  const name = host.value?.name ?? 'this computer';
  return (
    <div class="browser-start" data-testid="browser-blank">
      {servers.length > 0 && (
        <section class="browser-picks" aria-label={`Running on ${name}`}>
          <h3>Running on {name}</h3>
          {servers.map((s) => (
            <button
              key={s.port}
              type="button"
              class="browser-pick"
              data-testid="browser-server"
              data-port={s.port}
              onClick={() => go(`http://localhost:${s.port}/`)}
            >
              <span class="browser-pick-icon">
                <Icon name="code" size={15} stroke={2} />
              </span>
              <span class="browser-pick-label mono">localhost:{s.port}</span>
              {s.process !== undefined && <span class="browser-pick-hint">{s.process}</span>}
            </button>
          ))}
        </section>
      )}
      {recent.length > 0 && (
        <section class="browser-picks" aria-label="Recent">
          <h3>Recent</h3>
          {recent.map((url) => (
            <button
              key={url}
              type="button"
              class="browser-pick"
              data-testid="browser-recent"
              onClick={() => go(url)}
            >
              <span class="browser-pick-icon">
                <Icon name="globe" size={15} stroke={2} />
              </span>
              <span class="browser-pick-label">{siteOf(url)}</span>
              <span class="browser-pick-hint">{shown(url)}</span>
            </button>
          ))}
        </section>
      )}
      {servers.length === 0 && recent.length === 0 && (
        <p class="browser-start-hint">
          Type a port, like <code class="cmd">5173</code> for a server on {name}, or a web address.
        </p>
      )}
    </div>
  );
}

/** A toolbar button: small and quiet. */
function Tool({
  icon,
  label,
  testid,
  disabled = false,
  onClick,
}: {
  icon: IconName;
  label: string;
  testid: string;
  disabled?: boolean;
  onClick: (e: TargetedMouseEvent<HTMLButtonElement>) => void;
}): JSX.Element {
  return (
    <button
      type="button"
      class="browser-tool"
      aria-label={label}
      title={label}
      disabled={disabled}
      data-testid={testid}
      onClick={onClick}
    >
      <Icon name={icon} size={17} stroke={2.1} />
    </button>
  );
}

// ------------------------------------------------------------ the panel

export default function BrowserScreen({
  sessionId,
  top,
}: {
  sessionId: string;
  /** The focused pane: a blank one takes the keyboard for its address. */
  top: boolean;
}): JSX.Element | null {
  const s = sessionById(sessionId);
  const pane = usePaneButtons();
  const paneKey = useContext(PaneContext);
  const [nativeViews] = useState(hasNativeBrowser);
  const [trail, setTrailState] = useState(() => trailOf(sessionId, s?.url));
  const trailRef = useRef(trail);
  const setTrail = (next: Trail): void => {
    trailRef.current = next;
    trails.set(sessionId, next);
    setTrailState(next);
  };
  const [here, setHere] = useState<string | undefined>(trail.list[trail.at]);
  const [view, setView] = useState<View>(here === undefined ? { state: 'blank' } : { state: 'loading' });
  const [typed, setTyped] = useState('');
  const [editing, setEditing] = useState(false);
  // A reload of the same page makes a new frame.
  const [nonce, setNonce] = useState(0);
  const [loaded, setLoaded] = useState(false);
  // What a browser view shows (its own history, title, progress), and a load that failed.
  const [page, setPage] = useState<PageState | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [favicon, setFavicon] = useState<string | null>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const hereRef = useRef(here);
  const machine = s?.machine?.name;
  // Addresses this panel sent: the session list echoing them back is not a move from elsewhere.
  const sent = useRef(new Set<string>());
  const machineRef = useRef(machine);
  // A browser view on a preview's address (wandr on another computer): its pages map back to localhost.
  const previewAtRef = useRef<{ origin: string; port: number } | null>(null);
  // The address and title last kept by the daemon from a browser view.
  const keptRef = useRef<{ url: string; title: string } | null>(null);
  // The next page a browser view is asked for takes the keyboard, once it is asked for.
  const claimRef = useRef(false);
  const claim = (): boolean => {
    const c = claimRef.current;
    claimRef.current = false;
    return c;
  };
  useLayoutEffect(() => {
    hereRef.current = here;
    machineRef.current = machine;
  });

  /** A browser view loads `src`: attached the first time, asked to navigate after that. */
  const nav = (src: string): void => {
    setFailed(null);
    setView((v) =>
      v.state === 'native' ? { state: 'native', src, n: v.n + 1 } : { state: 'native', src, n: 0 },
    );
  };

  /** Shows `url`: in a browser view, through the proxy, in a frame when the site allows it, else a note. */
  const show = async (url: string): Promise<void> => {
    setLoaded(false);
    const t = targetOf(url);
    const still = (): boolean => hereRef.current === url;
    const local = t.kind === 'local';
    // A browser of a linked computer: its local servers are that computer's, not this one's.
    if (local && machineRef.current !== undefined) return setView({ state: 'elsewhere' });
    if (nativeViews && (!local || serversHere())) {
      previewAtRef.current = null;
      return nav(url);
    }
    if (!nativeViews) setView({ state: 'loading' });
    if (local) {
      try {
        const ticket = await client.rpc({ t: 'preview.open', port: t.port, path: t.path });
        if (!still()) return;
        const at = new URL(ticket.url, location.href);
        if (nativeViews) {
          previewAtRef.current = { origin: at.origin, port: t.port };
          return nav(at.href);
        }
        setView(
          framable(ticket.url) ? { state: 'frame', src: ticket.url, local: true } : { state: 'outside' },
        );
      } catch (err) {
        if (still())
          setView({
            state: 'error',
            message: err instanceof Error ? err.message : 'It could not be opened.',
          });
      }
      return;
    }
    // A secure page cannot show a plain http one (the browser blocks it as mixed content).
    if (location.protocol === 'https:' && t.url.startsWith('http:')) return setView({ state: 'insecure' });
    try {
      const f = await client.rpc({ t: 'browser.check', url: t.url });
      if (!still()) return;
      setView(f.frame === 'ok' ? { state: 'frame', src: t.url, local: false } : { state: f.frame });
    } catch {
      // An older wandr cannot ask: let the frame try.
      if (still()) setView({ state: 'frame', src: t.url, local: false });
    }
  };
  const showRef = useRef(show);
  useLayoutEffect(() => {
    showRef.current = show;
  });

  /** Kept by the daemon: the address, and the page's title when there is one. */
  const keep = (url: string, title?: string): void => {
    remember(url);
    const info = sessionById(sessionId);
    if (url === info?.url && (title === undefined || title === '' || title === info.title)) return;
    sent.current.add(url);
    client
      .rpc({ t: 'browser.go', sessionId, url, ...(title ? { title } : {}) })
      .catch((err: unknown) =>
        toast(err instanceof Error ? err.message : 'The address was not kept', 'warn'),
      );
  };

  /** Moves to `url`: on the trail (`push`), kept by the daemon, and shown unless it already is. */
  const go = (url: string, opts: { push?: boolean; load?: boolean; persist?: boolean } = {}): void => {
    const { push = true, load: andShow = true, persist = true } = opts;
    if (push && !nativeViews) {
      const t = trailRef.current;
      const list = [...t.list.slice(0, t.at + 1), url];
      setTrail({ list, at: list.length - 1 });
    }
    hereRef.current = url;
    setHere(url);
    if (andShow) void showRef.current(url);
    if (persist) keep(url);
  };
  const goRef = useRef(go);
  useLayoutEffect(() => {
    goRef.current = go;
  });

  /** A browser view's address as this panel knows it: a preview's maps back to its localhost. */
  const fromNative = (raw: string): string | undefined => {
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      return undefined;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
    const p = previewAtRef.current;
    if (p !== null && u.origin === p.origin) {
      u.searchParams.delete('wandr_preview');
      const rest = inside(`${u.pathname}${u.search}${u.hash}`, `/p/${p.port}`);
      return rest === undefined ? undefined : `http://localhost:${p.port}${rest}`;
    }
    return u.href;
  };

  const onNative = (e: NativeEvent): void => {
    if (e.kind === 'focus') {
      focusPane(paneKey);
      return;
    }
    if (e.kind === 'failed') {
      const at = fromNative(e.url);
      if (at !== undefined && at !== hereRef.current) go(at, { load: false, persist: false });
      setFailed(e.message);
      setPage((p) => (p === null ? null : { ...p, loading: false }));
      return;
    }
    setPage(e);
    if (e.loading) setFailed(null);
    if (e.favicon !== undefined) setFavicon(e.favicon);
    const at = fromNative(e.url);
    if (at === undefined) return;
    if (at !== hereRef.current) {
      if (siteOf(at) !== siteOf(hereRef.current ?? '')) setFavicon(e.favicon ?? null);
      go(at, { load: false, persist: false });
    }
    if (e.loading) return;
    // Loaded: kept with its title, once per address and title.
    const title = e.title.replace(/\s+/g, ' ').trim().slice(0, 200);
    const k = keptRef.current;
    if (k?.url === at && k.title === title) return;
    keptRef.current = { url: at, title };
    keep(at, title);
  };

  // First shown: the page it was at. A blank one asks for an address (in the focused
  // pane only, still so when the field takes the keyboard: a key pressed meanwhile may
  // have focused another tile, and focus moves the panes' focus too).
  const topRef = useRef(top);
  const paneRef = useRef(paneKey);
  useEffect(() => {
    const at = hereRef.current;
    if (at === undefined) {
      if (topRef.current)
        soon(() => {
          if (isFocusedPane(paneRef.current)) inputRef.current?.focus();
        });
    } else void showRef.current(at);
  }, []);

  // Moved to another address from another device: follow it.
  const keptUrl = s?.url;
  useEffect(() => {
    if (keptUrl === undefined || sent.current.delete(keptUrl) || keptUrl === hereRef.current) return;
    goRef.current(keptUrl, { persist: false });
  }, [keptUrl]);

  // A local page says where it is as it moves (the preview script, preview/rewrite.ts in the daemon).
  useEffect(() => {
    const onMessage = (e: MessageEvent): void => {
      const frame = frameRef.current;
      const at = hereRef.current;
      if (frame === null || at === undefined || e.source !== frame.contentWindow) return;
      const data: unknown = e.data;
      if (!isRecord(data) || typeof data['wandrPreview'] !== 'string') return;
      const t = targetOf(at);
      if (t.kind !== 'local') return;
      const path = inside(data['wandrPreview'], `/p/${t.port}`);
      if (path === undefined) return;
      const next = `http://localhost:${t.port}${path}`;
      if (next !== at) goRef.current(next, { load: false });
    };
    addEventListener('message', onMessage);
    return () => removeEventListener('message', onMessage);
  }, []);

  const isNative = view.state === 'native';
  const loading = isNative
    ? (page?.loading ?? true) && failed === null
    : view.state === 'loading' || (view.state === 'frame' && !loaded);

  const step = (by: 1 | -1): void => {
    if (isNative) {
      haptic('light');
      void native(by < 0 ? 'back' : 'forward', { id: sessionId });
      return;
    }
    const t = trailRef.current;
    const at = t.at + by;
    const url = t.list[at];
    if (url === undefined) return;
    haptic('light');
    setTrail({ list: t.list, at });
    go(url, { push: false });
  };

  const reload = (): void => {
    const at = hereRef.current;
    if (at === undefined) return;
    haptic('light');
    if (isNative) {
      setFailed(null);
      void native('reload', { id: sessionId });
      return;
    }
    setNonce((n) => n + 1);
    void show(at);
  };

  const stop = (): void => {
    void native('stop', { id: sessionId });
  };

  const focusAddress = (): void => {
    const el = inputRef.current;
    if (!el) return;
    // The keyboard is the page's again (a browser view may have it).
    if (isNative) void native('focus', { id: null });
    el.focus();
  };

  // The keyboard and the Mac app's menu reach this panel when its tile is focused.
  const controlsRef = useRef({
    focusAddress: (): void => undefined,
    focusPage: (): void => undefined,
    back: (): void => undefined,
    forward: (): void => undefined,
    reload: (): void => undefined,
  });
  useLayoutEffect(() => {
    const c = controlsRef.current;
    c.focusAddress = focusAddress;
    c.focusPage = () => {
      if (isNative) void native('focus', { id: sessionId });
      else frameRef.current?.focus();
    };
    c.back = () => step(-1);
    c.forward = () => step(1);
    c.reload = reload;
  });
  useEffect(() => registerBrowser(paneKey, controlsRef.current), [paneKey]);

  if (!s) return null;

  const submit = (): void => {
    const url = parseAddress(typed);
    if (url === null) {
      toast('Type a port, like 5173, or a web address', 'warn');
      return;
    }
    setEditing(false);
    inputRef.current?.blur();
    // The page has the keyboard once it is asked for, as in Safari.
    if (url === hereRef.current) {
      reload();
      if (isNative) void native('focus', { id: sessionId });
    } else {
      claimRef.current = nativeViews;
      go(url);
    }
  };

  const onKey = (e: TargetedKeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submit();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      setTyped(here ?? '');
      e.currentTarget.blur();
    }
  };

  /** The page in the real browser: a site as it is, a local server with a ticket of its own. */
  const openOutside = async (): Promise<void> => {
    if (here === undefined) return;
    const t = targetOf(here);
    if (t.kind === 'web' || onThisComputer()) {
      const tab = window.open(here, '_blank', 'noopener,noreferrer');
      // The Mac app hands links to the default browser and answers with no window.
      if (tab === null && !document.documentElement.classList.contains('mac-app'))
        toast('The browser did not open a new tab', 'warn');
      return;
    }
    if (isDemo.value) {
      toast('Opening in the browser is not in the demo', 'info');
      return;
    }
    // Opened in the tap (browsers allow a new tab only then); its address follows the ticket.
    const tab = window.open('about:blank', '_blank');
    if (tab === null) {
      toast('The browser did not open a new tab', 'warn');
      return;
    }
    try {
      const ticket = await client.rpc({ t: 'preview.open', port: t.port, path: t.path });
      tab.opener = null;
      tab.location.href = new URL(ticket.url, location.href).href;
    } catch (err) {
      tab.close();
      toast(err instanceof Error ? err.message : 'It could not be opened', 'warn');
    }
  };

  const more = (anchor: Element, info: SessionInfo): void =>
    openMenu(
      anchor,
      [
        {
          items: [
            ...(here === undefined
              ? []
              : [
                  {
                    label: 'Copy Link',
                    icon: 'link' as const,
                    onSelect: () => void copyText(here).then((ok) => ok && toast('Copied', 'check')),
                    testid: 'browser-copy',
                  },
                  {
                    label: 'Open in Browser',
                    icon: 'share' as const,
                    onSelect: () => void openOutside(),
                    testid: 'browser-open-browser',
                  },
                ]),
            {
              label: 'Rename',
              icon: 'pencil',
              onSelect: () => void renameSession(info),
              testid: 'menu-rename',
            },
            {
              label: 'Archive',
              icon: 'archive',
              onSelect: () => void archiveSession(info),
              testid: 'menu-archive',
            },
          ],
        },
        {
          items: [
            {
              label: 'Close Browser',
              icon: 'trash',
              destructive: true,
              onSelect: () => void deleteSession(info),
              testid: 'menu-delete',
            },
          ],
        },
      ],
      { testid: 'browser-menu' },
    );

  const site = here === undefined ? '' : siteOf(here);
  const openButton = (primary: boolean): JSX.Element => (
    <Pill
      label="Open in Browser"
      icon="share"
      primary={primary}
      testid="browser-open-outside"
      onClick={() => void openOutside()}
    />
  );
  const retry = <Pill label="Try Again" testid="browser-retry" onClick={reload} />;
  const canBack = isNative ? page?.canGoBack === true : trail.at > 0;
  const canForward = isNative ? page?.canGoForward === true : trail.at < trail.list.length - 1;
  const progress = isNative ? (page?.progress ?? 0.1) : view.state === 'loading' ? 0.15 : 0.7;

  return (
    <div
      class="screen browser-screen"
      data-testid="screen-browser"
      data-session-id={sessionId}
      data-state={view.state}
      data-native={nativeViews}
    >
      <div class="browser-bar">
        {pane.left}
        <div class="browser-tools">
          <Tool icon="back" label="Back" testid="browser-back" disabled={!canBack} onClick={() => step(-1)} />
          <Tool
            icon="forward"
            label="Forward"
            testid="browser-forward"
            disabled={!canForward}
            onClick={() => step(1)}
          />
          {here !== undefined &&
            (isNative && loading ? (
              <Tool icon="close" label="Stop" testid="browser-stop" onClick={stop} />
            ) : (
              <Tool icon="refresh" label="Reload" testid="browser-reload" onClick={reload} />
            ))}
        </div>
        <label
          class={`browser-address-box ${editing ? 'editing' : ''} ${here === undefined ? '' : 'has-site'}`}
        >
          {/* The site, centred over the field while it is not edited (the field keeps the whole address). */}
          {!editing && here !== undefined && (
            <span class="browser-site" data-testid="browser-site" aria-hidden="true">
              <span class="browser-address-lead">
                {favicon !== null ? (
                  <img
                    src={favicon}
                    alt=""
                    width={14}
                    height={14}
                    referrerpolicy="no-referrer"
                    onError={() => setFavicon(null)}
                  />
                ) : (
                  <Icon name={targetOf(here).kind === 'local' ? 'code' : 'globe'} size={13} stroke={2.1} />
                )}
              </span>
              <span class="browser-site-name">{site}</span>
            </span>
          )}
          <input
            ref={inputRef}
            class="browser-address"
            type="text"
            inputMode="url"
            enterKeyHint="go"
            autocomplete="off"
            autocapitalize="off"
            spellcheck={false}
            aria-label="Address"
            placeholder="Port or address"
            value={editing ? typed : (here ?? '')}
            data-testid="browser-address"
            onFocus={(e) => {
              setEditing(true);
              setTyped(hereRef.current ?? '');
              // All of it selected, after the click that focused it (which puts the caret back).
              const el = e.currentTarget;
              soon(() => el.select());
            }}
            onBlur={() => setEditing(false)}
            onInput={(e) => setTyped(e.currentTarget.value)}
            onKeyDown={onKey}
          />
        </label>
        <Tool icon="ellipsis" label="More" testid="browser-more" onClick={(e) => more(e.currentTarget, s)} />
        {wide.value && pane.right}
        <Progress loading={loading && here !== undefined} value={progress} slow={!isNative} />
      </div>
      <div class="browser-body">
        {view.state === 'blank' ? (
          <Start
            go={(url) => {
              claimRef.current = nativeViews;
              go(url);
            }}
            sessionId={sessionId}
            {...(machine === undefined ? {} : { machine })}
          />
        ) : view.state === 'native' ? (
          <NativePage
            id={sessionId}
            src={view.src}
            n={view.n}
            hidden={failed !== null}
            onEvent={onNative}
            claim={claim}
          >
            {failed !== null && (
              <Notice testid="browser-failed" title={`Couldn’t open ${site}`} text={failed}>
                {retry}
                {openButton(false)}
              </Notice>
            )}
          </NativePage>
        ) : view.state === 'frame' ? (
          <Frame
            key={`${view.src}#${nonce}`}
            src={view.src}
            title={site}
            frameRef={frameRef}
            onLoad={() => setLoaded(true)}
          />
        ) : view.state === 'refused' ? (
          <Notice
            testid="browser-refused"
            title={`${site} can’t be shown inside wandr`}
            text="The site doesn’t allow other apps to show it."
          >
            {openButton(true)}
          </Notice>
        ) : view.state === 'unreachable' ? (
          <Notice
            testid="browser-unreachable"
            title={`Couldn’t reach ${site}`}
            text="Check the address, or try again."
          >
            {retry}
            {openButton(false)}
          </Notice>
        ) : view.state === 'insecure' ? (
          <Notice
            testid="browser-insecure"
            title={`${site} isn’t secure`}
            text="wandr is on a secure connection, so only https sites show here."
          >
            {openButton(true)}
          </Notice>
        ) : view.state === 'outside' ? (
          <Notice
            testid="browser-outside"
            title="This server opens in your browser"
            text="Previews are on another address than wandr here."
          >
            {openButton(true)}
          </Notice>
        ) : view.state === 'elsewhere' ? (
          <Notice
            testid="browser-elsewhere"
            title={`${site} is on ${machine ?? 'another computer'}`}
            text="Its local servers show only in wandr on that computer."
          />
        ) : view.state === 'error' ? (
          <Notice testid="browser-error" title={`Couldn’t open ${site}`} text={view.message}>
            {retry}
          </Notice>
        ) : null}
      </div>
    </div>
  );
}
