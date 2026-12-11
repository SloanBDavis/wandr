/**
 * The Mac app's own browser views (apple/Wandr/Mac/BrowserViews.swift). Sites
 * mostly refuse to be shown in a frame of another page, so inside the Mac app a
 * browser panel is a native web view the app lays exactly over a placeholder of
 * this page: a real browser, with its own history, logins and downloads.
 *
 * The page asks (`webkit.messageHandlers.wandr.postMessage`):
 *
 *   browser.attach    { id, url, rect, visible }  a view for this panel, loading `url`
 *   browser.frame     { id, rect, visible }       where it is now (CSS px of this page), and
 *                                                 whether it shows (hidden under the page's overlays)
 *   browser.navigate  { id, url }
 *   browser.back | browser.forward | browser.reload | browser.stop   { id }
 *   browser.snapshot  { id }                      answers a picture of the page (a data: URL), shown
 *                                                 in the placeholder while the view is hidden
 *   browser.focus     { id }                      the view takes the keyboard; `id: null` gives it
 *                                                 back to this page
 *   browser.detach    { id }                      the panel is gone: the view is destroyed
 *
 * The app tells the page, per view, through `window.wandrBrowserEvent({ id, kind, … })`:
 *
 *   kind 'state'   { url, title, loading, progress, canGoBack, canGoForward, favicon? }
 *   kind 'focus'   the view was clicked (its panel's tile is focused)
 *   kind 'failed'  { url, message }  the page could not be loaded
 *
 * Only an app that says so in its boot script (`window.wandrNative.browser`) has
 * them; an older one keeps the frames of screens/browser.tsx.
 */
import { isRecord, isString } from './guards';
import { ask, inMacApp } from './shell';

declare global {
  interface Window {
    /**
     * What the Mac app can do natively (its boot script): `browser` is the browser views'
     * version, `notifications` its own notifications' (lib/shell.ts), `titlebar` its window
     * buttons over the page's top row (lib/titlebar.ts).
     */
    wandrNative?: { browser?: number; notifications?: number; titlebar?: number };
    /** The Mac app reports its browser views' events here. */
    wandrBrowserEvent?: (event: unknown) => void;
  }
}

/** Inside a Mac app with browser views. */
export const hasNativeBrowser = (): boolean => inMacApp() && (window.wandrNative?.browser ?? 0) >= 1;

/** A placeholder's place on this page, in CSS px from the viewport's top left. */
export interface NativeRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** What a browser view shows. */
export interface PageState {
  url: string;
  title: string;
  loading: boolean;
  /** 0..1 while loading. */
  progress: number;
  canGoBack: boolean;
  canGoForward: boolean;
  /** The site's icon, when it has one. */
  favicon?: string;
}

export type NativeEvent =
  | ({ kind: 'state' } & PageState)
  | { kind: 'focus' }
  | { kind: 'failed'; url: string; message: string };

const num = (v: unknown, d: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : d);

function parse(e: unknown): { id: string; event: NativeEvent } | undefined {
  if (!isRecord(e) || !isString(e['id'])) return undefined;
  const id = e['id'];
  switch (e['kind']) {
    case 'state':
      return {
        id,
        event: {
          kind: 'state',
          url: isString(e['url']) ? e['url'] : '',
          title: isString(e['title']) ? e['title'] : '',
          loading: e['loading'] === true,
          progress: Math.min(1, Math.max(0, num(e['progress'], 1))),
          canGoBack: e['canGoBack'] === true,
          canGoForward: e['canGoForward'] === true,
          ...(isString(e['favicon']) && /^https?:/.test(e['favicon']) ? { favicon: e['favicon'] } : {}),
        },
      };
    case 'focus':
      return { id, event: { kind: 'focus' } };
    case 'failed':
      return {
        id,
        event: {
          kind: 'failed',
          url: isString(e['url']) ? e['url'] : '',
          message: isString(e['message']) ? e['message'] : 'The page could not be opened.',
        },
      };
    default:
      return undefined;
  }
}

const listeners = new Map<string, (event: NativeEvent) => void>();

/** Hears one view's events until the returned function is called. */
export function listenNative(id: string, fn: (event: NativeEvent) => void): () => void {
  window.wandrBrowserEvent ??= (raw: unknown): void => {
    const e = parse(raw);
    if (e) listeners.get(e.id)?.(e.event);
  };
  listeners.set(id, fn);
  return () => {
    if (listeners.get(id) === fn) listeners.delete(id);
  };
}

type Op =
  | 'attach'
  | 'frame'
  | 'navigate'
  | 'back'
  | 'forward'
  | 'reload'
  | 'stop'
  | 'snapshot'
  | 'focus'
  | 'detach';

/** Asks the app about a view; its answer (a snapshot's data: URL), or undefined. Never throws. */
export async function native(
  op: Op,
  body: { id: string | null } & Record<string, unknown>,
): Promise<unknown> {
  try {
    return await ask({ type: `browser.${op}`, ...body });
  } catch {
    // A view the app no longer has (the page was reloaded): nothing to do.
    return undefined;
  }
}

const round = (v: number): number => Math.round(v * 100) / 100;

/** An element's place, as the app is told it. */
export function rectOf(el: Element): NativeRect {
  const r = el.getBoundingClientRect();
  return { x: round(r.left), y: round(r.top), width: round(r.width), height: round(r.height) };
}
