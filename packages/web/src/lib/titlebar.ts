/**
 * The Mac app's window has no title bar: its buttons (close, minimize, zoom) sit at the
 * left of the page's top row, and the empty parts of that row move the window, as a title
 * bar's would. The page lays its headers out at the very top (`html.mac-titlebar`, in
 * styles/shell.css), leaves room for the buttons, and tells the app which parts of the row
 * are empty: there the app takes the pointer to move the window; everywhere else it goes
 * to the page (apple/Wandr/Mac/WebShell.swift).
 *
 * Only an app that says so (`window.wandrNative.titlebar`) does this; an older one keeps a
 * strip of its own above the page, and the page leaves that strip empty (`html.mac-app`).
 * Comfortable density keeps the strip too: its headers float over the chat.
 */
import { effect, signal } from '@preact/signals';
import { compact } from '../ui/drawer';
import { overlayOpen } from '../ui/overlay';
import { ask, inMacApp } from './shell';

/** The top row's height (`--head-h` at compact density, styles/desktop.css), in CSS px. */
const ROW = 38;
/** How finely the row is looked at, in CSS px (the narrowest button is 26). */
const STEP = 8;
/** The page's own headers: where they are empty, the window moves. */
const BARS = '.sb-top-bar, .topbar, .browser-bar, .tool-pane .sheet-head, .tool-pane-head';
/** What in a header the pointer is for. */
/** What changes all the time and never changes the row: chats streaming, the list, terminals. */
const ELSEWHERE = '.chat-scroll, .sb-scroll, .xterm';
const CONTROLS =
  'button, a[href], input, select, textarea, label, summary, [contenteditable], [role="button"], [role="tab"], [tabindex]:not([tabindex="-1"])';

/** The page's top row has the Mac app's window buttons in it (`html.mac-titlebar`). */
export const titlebarInline = signal(false);

/** The parts of the top row that move the window: [from, to] in CSS px from the left. */
export function dragSpans(at: (x: number, y: number) => Element | null, width: number): [number, number][] {
  const spans: [number, number][] = [];
  let from = -1;
  for (let x = 0; x <= width; x += STEP) {
    const el = x < width ? at(x, ROW / 2) : null;
    const empty = el !== null && el.closest(BARS) !== null && el.closest(CONTROLS) === null;
    if (empty && from < 0) from = x;
    if (!empty && from >= 0) {
      // Short of the controls on either side by half a step: what is between belongs to them.
      const a = from === 0 ? 0 : from - STEP / 2;
      const b = x - STEP / 2;
      if (b - a >= 2 * STEP) spans.push([a, b]);
      from = -1;
    }
  }
  return spans;
}

/** A change that can change the row: not inside what changes all the time. */
function nearRow(r: MutationRecord): boolean {
  const el = r.target instanceof Element ? r.target : r.target.parentElement;
  return el !== null && el.closest(ELSEWHERE) === null;
}

/** Lays the page out under the Mac app's window buttons and keeps the app told where to move the window from. */
export function startTitlebar(): void {
  if (!inMacApp() || (window.wandrNative?.titlebar ?? 0) < 1) return;
  const root = document.documentElement;
  let sent = '';
  let timer: number | undefined;
  const report = (): void => {
    timer = undefined;
    const inline = root.classList.contains('mac-titlebar');
    // A menu or sheet open over the page: nothing moves the window (a menu under a header
    // reaches into the row).
    const drag = overlayOpen() ? [] : dragSpans((x, y) => document.elementFromPoint(x, y), innerWidth);
    const message = inline
      ? { type: 'titlebar', height: ROW, drag }
      : { type: 'titlebar', height: 0, drag: [] };
    const json = JSON.stringify(message);
    if (json === sent) return;
    sent = json;
    void ask(message).catch(() => undefined);
  };
  // By the next frame after anything that can change the row (a click after the sidebar is
  // shown must reach the button now there), once a frame at most.
  const soon = (): void => {
    timer ??= requestAnimationFrame(report);
  };
  effect(() => {
    titlebarInline.value = compact.value;
    root.classList.toggle('mac-titlebar', compact.value);
    soon();
  });
  addEventListener('resize', soon);
  // A sidebar sliding in or a pane fading: where it ends up.
  addEventListener('transitionend', soon, true);
  addEventListener('animationend', soon, true);
  new MutationObserver((records) => {
    if (records.some(nearRow)) soon();
  }).observe(document.body, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['class', 'style', 'hidden', 'inert'],
  });
}
